// Talking to SlicerWeb's Python. SlicerWeb exposes `window.slicerWeb` to pages of its own origin,
// so the chat page embeds a copy served from the same origin (see dev-server.mjs) and calls it
// through the iframe's window.

// Runs the agent's code in __main__ (so variables persist between calls), captures stdout,
// stderr and warnings from logging, and returns the value of a trailing expression like a
// notebook cell. The result comes back base64-encoded JSON, because SlicerWeb returns the repr
// of an eval and that is easy to decode only for plain ASCII.
const HELPER = String.raw`
def __agent_attr_hint(e):
    # For "X has no attribute Y": a method of that name on what X holds (a volume node's image
    # data, a node's display node, ...) or a close spelling. Small models often call vtkImageData
    # methods on a volume node and the like.
    import difflib
    obj, name = getattr(e, "obj", None), getattr(e, "name", None)
    if obj is None or not name:
        return None
    try:
        names = dir(obj)
    except Exception:
        return None
    found = []
    for acc in names:
        if not acc.startswith("Get") or not acc.endswith(("Node", "Data", "Segmentation", "Mesh", "Camera", "Renderer")):
            continue
        try:
            held = getattr(obj, acc)()
        except Exception:
            continue
        if held is not None and hasattr(held, name):
            found.append(f".{acc}().{name}")
        if len(found) >= 3:
            break
    close = difflib.get_close_matches(name, names, n=3, cutoff=0.75)
    parts = []
    if found:
        parts.append(f"{type(obj).__name__} has no {name}, but these do: " + ", ".join(found))
    if close:
        parts.append("Similar names: " + ", ".join(close))
    return "Hint: " + ". ".join(parts) if parts else None

def __agent_scene():
    # What a user sees in the Data module: the nodes they would refer to, briefly.
    import slicer
    kinds = [("vtkMRMLLabelMapVolumeNode", "labelmap volume"), ("vtkMRMLScalarVolumeNode", "volume"),
             ("vtkMRMLVolumeNode", "volume"), ("vtkMRMLSegmentationNode", "segmentation"), ("vtkMRMLModelNode", "model"),
             ("vtkMRMLMarkupsNode", "markups"), ("vtkMRMLTransformNode", "transform"), ("vtkMRMLTableNode", "table"),
             ("vtkMRMLSequenceNode", "sequence")]
    lines = []
    scene = slicer.mrmlScene
    for i in range(scene.GetNumberOfNodes()):
        n = scene.GetNthNode(i)
        if n.GetHideFromEditors():
            continue
        kind = next((k for c, k in kinds if n.IsA(c)), None)
        if kind is None:
            continue
        info = ""
        try:
            if kind.endswith("volume") and n.GetImageData():
                d = n.GetImageData().GetDimensions()
                sp = n.GetSpacing()
                info = f", {d[0]}x{d[1]}x{d[2]} voxels, spacing {sp[0]:.3g}x{sp[1]:.3g}x{sp[2]:.3g} mm"
            elif kind == "segmentation":
                seg = n.GetSegmentation()
                names = [seg.GetNthSegment(j).GetName() for j in range(seg.GetNumberOfSegments())]
                info = f", segments: {', '.join(names) if names else 'none'}"
            elif kind == "markups":
                info = f", {n.GetClassName().replace('vtkMRMLMarkups', '').replace('Node', '') or 'markups'}, {n.GetNumberOfControlPoints()} points"
        except Exception:
            pass
        lines.append(f'- {kind} "{n.GetName()}" ({n.GetID()}{info})')
        if len(lines) >= 25:
            lines.append("- ...")
            break
    return "\n".join(lines) if lines else "The scene is empty."

def __agent_run(b64, limit=60):
    import ast, base64, io, json, linecache, logging, sys, time, traceback
    src = base64.b64decode(b64).decode("utf-8")
    name = "<cell>"
    linecache.cache[name] = (len(src), None, src.splitlines(True), name)
    buf = io.StringIO()
    old = sys.stdout, sys.stderr
    handler = logging.StreamHandler(buf)
    handler.setLevel(logging.WARNING)
    logging.getLogger().addHandler(handler)
    sys.stdout = sys.stderr = buf
    g = sys.modules["__main__"].__dict__
    ok, result = True, None
    t0 = time.time()
    deadline = t0 + limit

    # Python runs on the page's main thread here, so nothing outside can interrupt it. Stop the
    # cell's own code once it runs past the limit (library code is not traced, to stay fast).
    def line_tracer(frame, event, arg):
        if time.time() > deadline:
            raise TimeoutError(f"stopped after {limit} s; make the code faster or do less per call")
        return line_tracer

    def call_tracer(frame, event, arg):
        return line_tracer if frame.f_code.co_filename == name else None

    sys.settrace(call_tracer)
    try:
        tree = ast.parse(src, name, "exec")
        last = None
        if tree.body and isinstance(tree.body[-1], ast.Expr):
            last = ast.Expression(tree.body.pop().value)
        exec(compile(tree, name, "exec"), g)
        if last is not None:
            value = eval(compile(last, name, "eval"), g)
            if value is not None:
                result = repr(value)
    except SyntaxError:
        ok = False
        traceback.print_exc(limit=0)
    except BaseException as e:
        ok = False
        etype, value, tb = sys.exc_info()
        while tb is not None and tb.tb_frame.f_code.co_filename != name:
            tb = tb.tb_next
        traceback.print_exception(etype, value, tb)
        if isinstance(e, AttributeError):
            try:
                hint = __agent_attr_hint(e)
                if hint:
                    print(hint)
            except Exception:
                pass
    finally:
        sys.settrace(None)
        sys.stdout, sys.stderr = old
        logging.getLogger().removeHandler(handler)
    out = {"ok": ok, "output": buf.getvalue(), "result": result, "seconds": round(time.time() - t0, 3)}
    return base64.b64encode(json.dumps(out).encode("utf-8")).decode("ascii")

def __agent_load_files(b64):
    # Files dropped on the page, already copied into the browser's file system. DICOM files
    # (.dcm, .ima, no extension, or any file no reader claims) are sorted into series and each
    # series is loaded as a volume named like desktop Slicer's DICOM module does; other files go
    # to the IO manager as the Data panel's do.
    import base64, json, os, slicer, vtk
    paths = json.loads(base64.b64decode(b64).decode("utf-8"))
    io = slicer.app.coreIOManager()
    dicom, others = [], []
    for p in paths:
        ext = os.path.splitext(p)[1].lower()
        (dicom if ext in (".dcm", ".ima", "") or io.fileType(p) == "NoFile" else others).append(p)
    series, unreadable, problems = {}, [], []
    if dicom:
        import pydicom
        for p in dicom:
            try:
                ds = pydicom.dcmread(p, stop_before_pixels=True, specific_tags=["SeriesInstanceUID", "SeriesNumber", "SeriesDescription", "Modality"])
                uid = str(ds.SeriesInstanceUID)
            except Exception:
                unreadable.append(os.path.basename(p))
                continue
            number, desc, modality = (str(ds.get(k, "") or "") for k in ("SeriesNumber", "SeriesDescription", "Modality"))
            name = f"{number}: {desc or modality}" if number else (desc or modality)
            series.setdefault(uid, {"files": [], "name": name, "modality": modality})["files"].append(p)
    messages = slicer.vtkMRMLMessageCollection()
    loaded = []
    for uid, s in series.items():
        nodes = vtk.vtkCollection()
        io.loadNodes("VolumeFile", {"fileName": s["files"][0], "fileNames": s["files"], "singleFile": False}, nodes, messages)
        if not nodes.GetNumberOfItems():
            problems.append(f"DICOM series {s['name'] or uid} ({s['modality']}, {len(s['files'])} files) could not be loaded as a volume")
        for i in range(nodes.GetNumberOfItems()):
            node = nodes.GetItemAsObject(i)
            if s["name"]:
                node.SetName(s["name"])
            loaded.append(node.GetID())
    if others:
        loaded += list(io.loadFiles(others, {}, messages) or [])
    shown = [n for i in loaded for n in [slicer.mrmlScene.GetNodeByID(i)]
             if n and n.IsA("vtkMRMLScalarVolumeNode") and not n.IsA("vtkMRMLLabelMapVolumeNode")]
    if shown:
        slicer.util.setSliceViewerLayers(background=shown[0], fit=True)
    nodes = [[i, n.GetName(), n.GetClassName()] for i in loaded for n in [slicer.mrmlScene.GetNodeByID(i)] if n]
    out = {"nodes": nodes, "unreadable": unreadable, "problems": problems,
           "messages": messages.GetAllMessagesAsString() if messages.GetNumberOfMessages() else ""}
    return base64.b64encode(json.dumps(out).encode("utf-8")).decode("ascii")

def __agent_reset():
    # An empty scene, the default layout and none of the variables earlier code defined.
    import sys, slicer
    slicer.mrmlScene.Clear(0)
    slicer.app.layoutManager().setLayout(slicer.vtkMRMLLayoutNode.SlicerLayoutFourUpView)
    g = sys.modules["__main__"].__dict__
    for k in list(g):
        if k not in __agent_baseline:
            del g[k]

def __agent_chat_node():
    # The chat kept in the scene: a text node marked as Slicerdome's.
    import slicer
    for node in slicer.util.getNodesByClass("vtkMRMLTextNode"):
        if node.GetAttribute("Slicerdome.Chat"):
            return node
    return None

def __agent_keep_chat(b64):
    # A text node saved with the scene (in an .mrb or a scene folder: SlicerdomeChat.json), so that
    # opening the scene again brings the chat back.
    import base64, slicer
    node = __agent_chat_node()
    if node is None:
        node = slicer.mrmlScene.AddNewNodeByClass("vtkMRMLTextNode", "Slicerdome chat")
        node.SetAttribute("Slicerdome.Chat", "1")
        node.SetForceCreateStorageNode(slicer.vtkMRMLTextNode.CreateStorageNodeAlways)
    if node.GetStorageNode() is None:
        node.AddDefaultStorageNode()
    storage = node.GetStorageNode()
    if storage is not None and not storage.GetFileName():
        storage.SetSupportedWriteFileExtensions(["json"])  # a JSON file in an .mrb too, which writes the default kind
        storage.SetFileName("SlicerdomeChat.json")
    node.SetText(base64.b64decode(b64).decode("utf-8"))

def __agent_kept_chat():
    import base64
    node = __agent_chat_node()
    text = node.GetText() if node is not None else ""
    return base64.b64encode(text.encode("utf-8")).decode() if text else ""

__agent_modules_root = "/home/pyodide/SlicerData/Modules"

def __agent_modules():
    # The modules kept in the browser's storage, a folder each: their files, and whether they are loaded.
    import os, json, slicer
    out = []
    root = __agent_modules_root
    for name in sorted(os.listdir(root)) if os.path.isdir(root) else []:
        folder = os.path.join(root, name)
        if not os.path.isdir(folder):
            continue
        files = []
        for d, dirs, names in os.walk(folder):
            dirs[:] = [x for x in dirs if x != "__pycache__"]
            for n in names:
                p = os.path.join(d, n)
                files.append([os.path.relpath(p, folder), os.path.getsize(p), os.path.getmtime(p)])
        manager = slicer.app.moduleManager()
        out.append({"name": name, "folder": folder, "files": sorted(files),
                    "loaded": manager.module(name) is not None and getattr(manager.module(name), "path", "").startswith(folder + "/")})
    return json.dumps(out)

def __agent_module_text(name):
    # The text files of a module (its code, its .ui, notes), as {path: text}, for a review.
    import os, json
    folder = os.path.join(__agent_modules_root, name)
    texts = {}
    for d, dirs, names in os.walk(folder):
        dirs[:] = [x for x in dirs if x != "__pycache__"]
        for n in sorted(names):
            p = os.path.join(d, n)
            if os.path.splitext(n)[1].lower() in (".py", ".ui", ".txt", ".md", ".json", ".cmake", ".xml", ".qss") or n == "CMakeLists.txt":
                with open(p, encoding="utf-8", errors="replace") as f:
                    texts[os.path.relpath(p, folder)] = f.read()
    return json.dumps(texts)

def __agent_zip_module(name):
    # The module's folder as a .zip (where the browser cannot write a folder), for a download.
    import os, zipfile
    folder = os.path.join(__agent_modules_root, name)
    os.makedirs("/data/save", exist_ok=True)
    path = f"/data/save/{name}.zip"
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        for d, dirs, names in os.walk(folder):
            dirs[:] = [x for x in dirs if x != "__pycache__"]
            for n in names:
                p = os.path.join(d, n)
                z.write(p, os.path.join(name, os.path.relpath(p, folder)))
    return path

def __agent_delete_module(name):
    import os, shutil
    shutil.rmtree(os.path.join(__agent_modules_root, name), ignore_errors=True)

import sys as __agent_sys
__agent_baseline = set(__agent_sys.modules["__main__"].__dict__) | {"__agent_baseline", "__agent_sys"}
`;

const b64encode = (s) => {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
const b64decode = (s) => new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));

export class SlicerBridge {
  /** @param {HTMLIFrameElement} frame an iframe showing SlicerWeb from this page's origin */
  constructor(frame) {
    this.frame = frame;
    this.initialized = false;
  }

  get web() {
    try {
      return this.frame.contentWindow?.slicerWeb ?? null;
    } catch {
      return null; // a cross-origin frame: SlicerWeb must be served from this origin
    }
  }

  get status() {
    return this.web?.store?.status ?? "loading";
  }

  async ready({ timeout = 180000 } = {}) {
    const t0 = Date.now();
    while (this.status !== "ready") {
      if (Date.now() - t0 > timeout) throw new Error(`SlicerWeb is not ready (status: ${this.status})`);
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!this.initialized) {
      await this.web.bridge.callYielding("evalPython", [HELPER, "exec"]);
      this.initialized = true;
    }
  }

  /**
   * Run Python in the live scene. Returns {ok, output, result, seconds}. As in SlicerWeb's own
   * Python console, code that stops at a missing module (an import, or slicer.util.pip_install,
   * which raises ModuleNotFoundError in the browser) gets the package installed (Pyodide's
   * packages, else pure-Python wheels from PyPI) and is run again. onInstall(name) is told first.
   */
  async run(code, { onInstall } = {}) {
    await this.ready();
    const notes = [];
    const tried = new Set();
    for (;;) {
      const r = await this.runOnce(code);
      // A missing submodule ("x.y") means the package is there: nothing to install.
      const name = !r.ok && /ModuleNotFoundError: No module named '([\w-]+)'/.exec(r.output)?.[1];
      if (!name || tried.has(name) || tried.size >= 5 || typeof this.web?.ensurePythonPackage !== "function") {
        if (notes.length) r.output = `${notes.join("\n")}\n${r.output}`;
        return r;
      }
      tried.add(name);
      onInstall?.(name);
      if (!(await this.web.ensurePythonPackage(name).catch(() => false))) {
        r.output += `\n[The page could not install "${name}": in the browser only Pyodide's packages and pure-Python wheels from PyPI can be installed.]`;
        if (notes.length) r.output = `${notes.join("\n")}\n${r.output}`;
        return r;
      }
      notes.push(`[Installed the Python package "${name}", then ran the code again from the start.]`);
    }
  }

  async runOnce(code) {
    const raw = await this.web.bridge.callYielding("evalPython", [`__agent_run(${JSON.stringify(b64encode(code))})`, "eval"]);
    // what the code wrote to the browser's storage (a module's files, say) is kept for the next visit
    this.web.persistFileSystem?.();
    const m = /^'?([A-Za-z0-9+/=]+)'?$/.exec(String(raw).trim());
    if (!m) throw new Error(`unexpected reply from SlicerWeb: ${String(raw).slice(0, 200)}`);
    return JSON.parse(b64decode(m[1]));
  }

  /**
   * Load files (File objects; a folder's files carry webkitRelativePath) into the scene, like
   * SlicerWeb's Data panel, except that DICOM files are sorted into series first (see
   * __agent_load_files). onProgress(message) gets loading messages. Returns {nodes: [{id, name,
   * kind}], unreadable: [file names], problems: [text], messages: text from the readers}.
   */
  async loadFiles(files, { onProgress } = {}) {
    await this.ready();
    const web = this.web;
    const off = web.bridge.events?.on?.("loading-progress", (e) => e?.message && onProgress?.(e.message));
    try {
      onProgress?.(`Reading ${files.length === 1 ? files[0].name : `${files.length} files`}`);
      const paths = await web.writeFiles(files);
      onProgress?.(`Loading ${files.length === 1 ? files[0].name : `${files.length} files`}`);
      const call = `__agent_load_files(${JSON.stringify(b64encode(JSON.stringify(paths)))})`;
      let raw;
      for (let attempt = 0; ; attempt++) {
        try {
          raw = await web.bridge.callYielding("evalPython", [call, "eval"]);
          break;
        } catch (e) {
          // DICOM files are sorted into series with pydicom, installed on first use
          if (attempt === 0 && /No module named 'pydicom'/.test(String(e.message ?? e)) && (await web.ensurePythonPackage?.("pydicom"))) continue;
          throw e;
        }
      }
      const r = JSON.parse(b64decode(String(raw).trim().replace(/^'|'$/g, "")));
      r.nodes = r.nodes.map(([id, name, cls]) => ({ id, name, kind: cls.replace(/^vtkMRML|Node$/g, "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase() }));
      return r;
    } finally {
      if (typeof off === "function") off();
    }
  }

  /** Start over: clear the scene, restore the layout, drop variables from earlier code. */
  async resetScene() {
    await this.ready();
    await this.web.bridge.callYielding("evalPython", ["__agent_reset()", "exec"]);
  }

  /** A short list of the scene's nodes, as the user would see them in the Data module. */
  async sceneSummary() {
    await this.ready();
    const raw = await this.web.bridge.callYielding("evalPython", ["__import__('base64').b64encode(__agent_scene().encode()).decode()", "eval"]);
    const m = /^'?([A-Za-z0-9+/=]*)'?$/.exec(String(raw).trim());
    return m ? b64decode(m[1]) : "";
  }

  /** Keep the chat in the scene (text, JSON): a text node that is saved with the scene. */
  async keepChat(text) {
    await this.ready();
    await this.web.bridge.callYielding("evalPython", [`__agent_keep_chat(${JSON.stringify(b64encode(text))})`, "exec"]);
  }

  /** The chat kept in the scene, as the text it was kept as ("" when the scene has none). */
  async keptChat() {
    await this.ready();
    const raw = await this.web.bridge.callYielding("evalPython", ["__agent_kept_chat()", "eval"]);
    const m = /^'?([A-Za-z0-9+/=]*)'?$/.exec(String(raw ?? "").trim());
    return m && m[1] ? b64decode(m[1]) : "";
  }

  // ------------------------------------------------------------------ modules kept in the browser
  // Scripted modules the model (or the visitor) writes are kept in SlicerWeb's own storage, a folder
  // each in /home/pyodide/SlicerData/Modules, from one visit to the next.

  async python(expression) {
    await this.ready();
    const raw = await this.web.bridge.callYielding("evalPython", [`__import__('base64').b64encode((${expression}).encode()).decode()`, "eval"]);
    const m = /^'?([A-Za-z0-9+/=]*)'?$/.exec(String(raw ?? "").trim());
    return m ? b64decode(m[1]) : "";
  }

  /** [{name, folder, files: [[path, bytes, mtime]], loaded}] */
  async modules() {
    return JSON.parse((await this.python("__agent_modules()")) || "[]");
  }

  /** The text files of a module, {path: text}. */
  async moduleText(name) {
    return JSON.parse((await this.python(`__agent_module_text(${JSON.stringify(name)})`)) || "{}");
  }

  /** Load a module of the browser's storage (again, if it is loaded), and open it. */
  async loadModule(name) {
    await this.ready();
    const names = await this.web.bridge.call("loadModuleFolder", [`/home/pyodide/SlicerData/Modules/${name}`]);
    if (names?.length) this.web.store.activeModule = names.includes(name) ? name : names[0];
    return names;
  }

  async deleteModule(name) {
    await this.python(`__agent_delete_module(${JSON.stringify(name)}) or ""`);
    this.web.persistFileSystem?.();
  }

  /** The module as a .zip download (for browsers that cannot write a folder). */
  async downloadModule(name) {
    const path = await this.python(`__agent_zip_module(${JSON.stringify(name)})`);
    this.web.saveFileToDisk(path);
  }

  /** Copy a folder of the visitor's into the browser's storage as a module, and load it. */
  async addModuleFolder(handle) {
    await this.ready();
    const folder = `/home/pyodide/SlicerData/Modules/${handle.name}`;
    await this.python(`__import__('shutil').rmtree(${JSON.stringify(folder)}, ignore_errors=True) or ""`);
    await this.web.local.readFolder(handle, folder);
    this.web.persistFileSystem?.();
    return this.loadModule(handle.name);
  }

  /** Copy files the visitor chose (a folder, from <input webkitdirectory>) into the browser's storage as a module, and load it. */
  async addModuleFiles(files) {
    await this.ready();
    const name = (files[0]?.webkitRelativePath || "").split("/")[0];
    if (!name) throw new Error("Choose the folder of a module.");
    const FS = this.web.pyodide.FS;
    for (const file of files) {
      const path = `/home/pyodide/SlicerData/Modules/${file.webkitRelativePath}`;
      FS.mkdirTree(path.slice(0, path.lastIndexOf("/")));
      FS.writeFile(path, new Uint8Array(await file.arrayBuffer()));
    }
    this.web.persistFileSystem?.();
    return this.loadModule(name);
  }

  /** Write a module into a folder of the visitor's: a folder of its name inside the one they chose. */
  async saveModuleTo(name, parent) {
    const target = await parent.getDirectoryHandle(name, { create: true });
    return this.web.local.writeFolder(`/home/pyodide/SlicerData/Modules/${name}`, target);
  }

  /** Forget the helper, for example after the frame reloads. */
  reset() {
    this.initialized = false;
  }
}
