// The Modules dialog: scripted modules kept in SlicerWeb's storage in this browser (a folder each
// in /home/pyodide/SlicerData/Modules) - ones the model wrote, or that the visitor opened from their
// computer. Each can be loaded into Slicer, reviewed by a model, saved to the visitor's computer
// (after a warning: the code was written by a model, and desktop Slicer runs it with all of their
// permissions), or deleted. Where the browser cannot write a folder, saving downloads a .zip.

const canWriteFolders = () => typeof window.showDirectoryPicker === "function";
const isCancelled = (e) => e instanceof DOMException && e.name === "AbortError";

/**
 * $: getElementById; slicer: the SlicerBridge; escapeHtml; review(name): have a model review a
 * module (the chat shows it).
 */
export function setupModules({ $, slicer, escapeHtml, review }) {
  let saving = null; // the module whose saving waits for the warning to be read

  const status = (text) => ($("mdStatus").textContent = text);

  async function refresh() {
    const list = $("mdList");
    list.innerHTML = `<div class="md-empty">Waiting for Slicer…</div>`;
    let modules;
    try {
      if (!(await slicer.ready().then(() => !!slicer.web?.local))) {
        list.innerHTML = `<div class="md-empty">This Slicer cannot keep modules: it is a version without them.</div>`;
        return;
      }
      modules = await slicer.modules();
    } catch (e) {
      list.innerHTML = `<div class="md-empty">${escapeHtml(String(e.message ?? e))}</div>`;
      return;
    }
    if (!modules.length) {
      list.innerHTML = `<div class="md-empty">No modules yet. Ask the model for one ("write a module that…"), or open a module's folder.</div>`;
      return;
    }
    list.innerHTML = modules.map((m) => {
      const changed = Math.max(...m.files.map((f) => f[2]));
      const when = new Date(changed * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
      const name = escapeHtml(m.name);
      return `<div class="md-row" data-name="${name}">
        <span class="md-name">${name}</span>${m.loaded ? `<span class="md-loaded">loaded</span>` : ""}
        <span class="md-meta">${m.files.length} file${m.files.length === 1 ? "" : "s"} · changed ${escapeHtml(when)}</span>
        <button type="button" data-act="load" title="Load it into Slicer (again, after a change) and open it">${m.loaded ? "Reload" : "Load"}</button>
        <button type="button" data-act="review" title="Have a model look for harmful code and suggest improvements (Settings → Agent → Reviewer)">Review</button>
        <button type="button" data-act="save" title="Save it to your computer, for desktop Slicer">${canWriteFolders() ? "Save to computer…" : "Download…"}</button>
        <button type="button" data-act="delete" title="Delete it from this browser">Delete</button>
      </div>`;
    }).join("");
  }

  $("modules").onclick = () => {
    $("mdWarning").hidden = true;
    saving = null;
    status(`Kept in this browser, for ${location.host}.`);
    $("modulesDialog").showModal();
    refresh();
  };

  $("mdList").addEventListener("click", async (ev) => {
    const button = ev.target.closest("button[data-act]");
    if (!button) return;
    const name = button.closest(".md-row").dataset.name;
    const act = button.dataset.act;
    try {
      if (act === "load") {
        status(`Loading ${name}…`);
        const names = await slicer.loadModule(name);
        status(names.length ? `${names.join(", ")} loaded.` : `${name} holds no scripted module (a <Name>.py with a class <Name>).`);
        await refresh();
      } else if (act === "review") {
        $("modulesDialog").close();
        review(name);
      } else if (act === "save") {
        saving = name;
        $("mdSave").textContent = canWriteFolders() ? `Choose a folder for ${name}` : `Download ${name}.zip`;
        $("mdWarning").hidden = false;
        $("mdSave").focus();
      } else if (act === "delete") {
        if (!confirm(`Delete the module ${name} from this browser?`)) return;
        await slicer.deleteModule(name);
        status(`${name} deleted.`);
        await refresh();
      }
    } catch (e) {
      status(`${name}: ${e.message ?? e}`);
    }
  });

  $("mdCancel").onclick = () => {
    $("mdWarning").hidden = true;
    saving = null;
  };

  // The warning read: the folder is chosen at once, in the click (a browser opens its picker only then)
  $("mdSave").onclick = async () => {
    const name = saving;
    if (!name) return;
    try {
      if (!canWriteFolders()) {
        await slicer.downloadModule(name);
        status(`${name}.zip downloaded.`);
      } else {
        const parent = await window.showDirectoryPicker({ mode: "readwrite", id: "slicerdome-modules" });
        const written = await slicer.saveModuleTo(name, parent);
        status(`${written.length} file${written.length === 1 ? "" : "s"} saved in ${parent.name}/${name}.`);
      }
      $("mdWarning").hidden = true;
      saving = null;
    } catch (e) {
      if (!isCancelled(e)) status(`${name}: ${e.message ?? e}`);
    }
  };

  $("mdOpen").onclick = async () => {
    if (!canWriteFolders()) return $("mdFolderInput").click();
    try {
      const handle = await window.showDirectoryPicker({ id: "slicerdome-modules" });
      status(`Opening ${handle.name}…`);
      const names = await slicer.addModuleFolder(handle);
      status(names.length ? `${names.join(", ")} loaded.` : `${handle.name} holds no scripted module.`);
      await refresh();
    } catch (e) {
      if (!isCancelled(e)) status(String(e.message ?? e));
    }
  };
  $("mdFolderInput").onchange = async (ev) => {
    const files = Array.from(ev.target.files ?? []);
    ev.target.value = "";
    if (!files.length) return;
    try {
      const names = await slicer.addModuleFiles(files);
      status(names.length ? `${names.join(", ")} loaded.` : "That folder holds no scripted module.");
      await refresh();
    } catch (e) {
      status(String(e.message ?? e));
    }
  };

  return { refresh };
}
