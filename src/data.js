// The Data dialog: folders of the visitor's computer that they share with this page, to browse, to
// load scenes and files from and - those shared for saving too - to save the scene in. The browser keeps the link to a folder (a handle, in IndexedDB,
// for this site only) and asks the visitor again before the page reads it in a later visit. Nothing
// is read until they browse or load, and nothing is sent anywhere by this: files are loaded into
// Slicer, which runs in this browser. Where the browser has no such folders (Firefox, Safari), files
// and folders can be chosen to load once.

const canShare = () => typeof window.showDirectoryPicker === "function";
const isCancelled = (e) => e instanceof DOMException && e.name === "AbortError";
const MAX_SHOWN = 1000; // entries of one folder

// ------------------------------------------------------------------ the shared folders, kept
function store(mode) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("slicerdome.data", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("folders", { autoIncrement: true });
    open.onsuccess = () => resolve(open.result.transaction("folders", mode).objectStore("folders"));
    open.onerror = () => reject(open.error);
  });
}
const request = (r) => new Promise((resolve, reject) => {
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});

/** The shared folders: [{key, handle, write}], in the order they were added; write: shared for saving too. */
async function sharedFolders() {
  const s = await store("readonly");
  const [keys, values] = await Promise.all([request(s.getAllKeys()), request(s.getAll())]);
  // (kept as {handle, write}; a folder shared before there was saving is kept as its handle alone)
  return keys.map((key, i) => (values[i].handle ? { key, handle: values[i].handle, write: !!values[i].write } : { key, handle: values[i], write: false }));
}

/** Whether the page may read a folder, or write to it too; asks the visitor when ask is true (only in a click). */
async function mayUse(handle, write, ask) {
  if (!handle.queryPermission) return true;
  const mode = { mode: write ? "readwrite" : "read" };
  if ((await handle.queryPermission(mode)) === "granted") return true;
  return ask && (await handle.requestPermission(mode)) === "granted";
}

/** A name the visitor typed for a file or folder, as it can be used; "" if it cannot. */
const safeName = (name) => ((name = name.trim()) && !/[\\/:*?"<>|]/.test(name) && !name.startsWith(".") ? name : "");

/** The files of a folder and of the folders in it, each with its path from prefix (dot files left out). */
async function filesIn(directory, prefix, files = []) {
  for await (const [name, entry] of directory.entries()) {
    if (name.startsWith(".")) continue;
    if (entry.kind === "directory") await filesIn(entry, `${prefix}${name}/`, files);
    else {
      const file = await entry.getFile();
      Object.defineProperty(file, "webkitRelativePath", { value: prefix + name });
      files.push(file);
    }
  }
  return files;
}

const size = (n) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(0)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`);

/**
 * $: getElementById; slicer: the SlicerBridge; escapeHtml; loadFiles(files): load files into Slicer
 * and say in the chat what was loaded (as for dropped files); say(html), sayError(html): a line in
 * the chat.
 */
export function setupData({ $, slicer, escapeHtml, loadFiles, say, sayError }) {
  let trail = []; // the folder being browsed: handles from a shared folder down to it; empty for the list
  let writable = false; // whether the shared folder being browsed is one for saving too
  const status = (text) => ($("dtStatus").textContent = text);
  const dialog = $("dataDialog");

  async function showList() {
    trail = [];
    $("dtPath").hidden = true;
    $("dtShare").hidden = $("dtWriteLabel").hidden = $("dtAdvice").hidden = !canShare();
    $("dtOnce").hidden = canShare();
    const list = $("dtList");
    if (!canShare()) {
      list.innerHTML = `<div class="md-empty">This browser cannot keep folders shared with a page (Chrome and Edge can). You can choose files or a folder to load now, or drop them on the page.</div>`;
      return;
    }
    let folders;
    try {
      folders = await sharedFolders();
    } catch (e) {
      list.innerHTML = `<div class="md-empty">${escapeHtml(String(e.message ?? e))}</div>`;
      return;
    }
    if (!folders.length) {
      list.innerHTML = `<div class="md-empty">No folders shared yet. Share one to browse it here and load scenes and files from it.</div>`;
      return;
    }
    list.innerHTML = folders.map(({ key, handle, write }) => `<div class="md-row" data-key="${key}">
        <span class="md-name">${escapeHtml(handle.name)}</span><span class="md-meta">${write ? "for reading and saving" : "for reading only"}</span>
        <button type="button" data-act="browse" title="Show what is in it. In a new visit, the browser first asks whether this page may ${write ? "read and change" : "read"} it">Browse</button>
        <button type="button" data-act="${write ? "readonly" : "writable"}" title="${write ? "The page may then only read this folder" : "The page may then also write to this folder: scenes can be saved in it"}">${write ? "Make read only" : "Allow saving"}</button>
        <button type="button" data-act="unshare" title="Take it off this list. Nothing is deleted on your computer">Stop sharing</button>
      </div>`).join("");
  }

  /** Show the folder at the end of the trail. */
  async function showFolder() {
    const here = trail.at(-1);
    $("dtShare").hidden = $("dtWriteLabel").hidden = $("dtOnce").hidden = true;
    const path = $("dtPath");
    path.hidden = false;
    path.innerHTML = `<button type="button" data-depth="0">Shared folders</button>` + trail.map((h, i) =>
      ` / ${i === trail.length - 1 ? `<b>${escapeHtml(h.name)}</b>` : `<button type="button" data-depth="${i + 1}">${escapeHtml(h.name)}</button>`}`).join("");
    const list = $("dtList");
    list.innerHTML = `<div class="md-empty">Reading ${escapeHtml(here.name)}…</div>`;
    const folders = [];
    const files = [];
    let more = 0;
    try {
      for await (const [name, entry] of here.entries()) {
        if (name.startsWith(".")) continue;
        if (folders.length + files.length >= MAX_SHOWN) more++;
        else if (entry.kind === "directory") folders.push({ name });
        else files.push({ name, size: (await entry.getFile()).size });
      }
    } catch (e) {
      list.innerHTML = `<div class="md-empty">${escapeHtml(here.name)} could not be read: ${escapeHtml(String(e.message ?? e))}</div>`;
      return;
    }
    if (trail.at(-1) !== here) return; // moved on meanwhile
    const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });
    folders.sort(byName);
    files.sort(byName);
    const scenes = files.filter((f) => /\.mrml$/i.test(f.name));
    const rows = [];
    if (files.length) {
      rows.push(`<div class="md-row dt-all"><span class="md-meta">${scenes.length === 1
        ? `This folder is a scene (${escapeHtml(scenes[0].name)}).`
        : `${files.length} file${files.length === 1 ? "" : "s"} here${folders.length ? ", more in its folders" : ""}.`}</span>
        <button type="button" data-act="all" title="${scenes.length === 1 ? "Load the scene. Saving it in Slicer then writes back to this folder" : "Load every file in this folder and the folders in it: a DICOM study, for example"}">${scenes.length === 1 ? "Open this scene" : "Load all of this folder"}</button></div>`);
    }
    if (writable && slicer.web?.local) {
      rows.push(scenes.length === 1
        ? `<div class="md-row dt-save"><span class="md-meta">Save the scene that is in Slicer now over this one.</span>
        <button type="button" data-act="save-here" title="Writes what is new or changed in the scene to this folder">Save the scene here</button></div>`
        : `<div class="md-row dt-save"><span class="md-meta">Save the scene here as</span>
        <input type="text" id="dtSaveName" value="Scene" aria-label="Name for the saved scene" spellcheck="false">
        <button type="button" data-act="save-folder" title="A new folder with the scene file and one file for each volume, model and so on">A folder</button>
        <button type="button" data-act="save-file" title="One .mrb file with everything in it">An .mrb file</button></div>`);
    }
    for (const f of folders) {
      rows.push(`<div class="md-row dt-entry" data-name="${escapeHtml(f.name)}" data-kind="directory">
        <button type="button" class="dt-link" data-act="enter">${escapeHtml(f.name)}/</button><span class="md-meta"></span></div>`);
    }
    for (const f of files) {
      const scene = /\.(mrb|mrml)$/i.test(f.name);
      rows.push(`<div class="md-row dt-entry" data-name="${escapeHtml(f.name)}" data-kind="file">
        <span class="dt-file">${escapeHtml(f.name)}</span><span class="md-meta">${size(f.size)}</span>
        <button type="button" data-act="load">${scene ? "Open scene" : "Load"}</button></div>`);
    }
    if (more) rows.push(`<div class="md-empty">… and ${more} more, not shown.</div>`);
    list.innerHTML = rows.join("") || `<div class="md-empty">This folder is empty.</div>`;
    status("");
  }

  /** Open a scene (a .mrb file, or a folder with its .mrml), so that saving it goes back there; true when done. */
  async function openScene(handle, label) {
    await slicer.ready();
    if (!slicer.web?.local) return false; // a SlicerWeb without scene places: loaded as files
    dialog.close();
    say(`Opening the scene <b>${escapeHtml(label)}</b>…`);
    try {
      const ids = await slicer.web.local.open([handle]);
      say(`The scene <b>${escapeHtml(label)}</b> is open (${ids.length} node${ids.length === 1 ? "" : "s"} loaded). Saving it in Slicer writes back to where it came from.`);
    } catch (e) {
      sayError(`Opening ${escapeHtml(label)} failed: ${escapeHtml(String(e.message ?? e))}`);
    }
    return true;
  }

  async function load(files) {
    if (!files.length) return status("There are no files to load.");
    dialog.close();
    await loadFiles(files);
  }

  $("data").onclick = () => {
    status(canShare() ? `Files are read only when you browse or load, and stay in this browser.` : "");
    dialog.showModal();
    showList();
  };

  /** Save the scene in Slicer to a folder or an .mrb file of the visitor's, and say so in the chat. */
  async function saveScene(handle, label) {
    await slicer.ready();
    status(`Saving the scene to ${label}…`);
    const written = await slicer.web.local.save(handle);
    status("");
    dialog.close();
    say(`The scene is saved to <b>${escapeHtml(label)}</b> (${written.length} file${written.length === 1 ? "" : "s"} written). Saving it in Slicer writes there from now on.`);
  }

  $("dtShare").onclick = async () => {
    try {
      const write = $("dtWrite").checked;
      const handle = await window.showDirectoryPicker({ id: "slicerdome-data", mode: write ? "readwrite" : "read" });
      const folders = await sharedFolders();
      for (const f of folders) if (await f.handle.isSameEntry(handle)) return status(`${handle.name} is shared already.`);
      await request((await store("readwrite")).add({ handle, write }));
      status(`${handle.name} is shared with this page, ${write ? "for reading and saving" : "for reading only"}.`);
      await showList();
    } catch (e) {
      if (!isCancelled(e)) status(String(e.message ?? e));
    }
  };

  $("dtPath").addEventListener("click", (ev) => {
    const depth = ev.target.closest("button[data-depth]")?.dataset.depth;
    if (depth === undefined) return;
    trail = trail.slice(0, Number(depth));
    if (trail.length) showFolder();
    else showList();
  });

  $("dtList").addEventListener("click", async (ev) => {
    const button = ev.target.closest("button[data-act]");
    if (!button) return;
    const act = button.dataset.act;
    const row = button.closest(".md-row");
    try {
      if (act === "browse" || act === "unshare" || act === "writable" || act === "readonly") {
        const key = Number(row.dataset.key);
        const folder = (await sharedFolders()).find((f) => f.key === key);
        if (!folder) return showList();
        if (act === "unshare") {
          await request((await store("readwrite")).delete(key));
          status(`${folder.handle.name} is no longer shared.`);
          return showList();
        }
        if (act === "writable" || act === "readonly") {
          const write = act === "writable";
          // (a browser that has allowed writing in this visit keeps that until the page is closed)
          if (write && !(await mayUse(folder.handle, true, true))) return status(`The browser did not let this page write to ${folder.handle.name}.`);
          await request((await store("readwrite")).put({ handle: folder.handle, write }, key));
          status(`${folder.handle.name} is now ${write ? "for reading and saving" : "for reading only"}.`);
          return showList();
        }
        if (!(await mayUse(folder.handle, folder.write, true))) return status(`The browser did not let this page ${folder.write ? "read and change" : "read"} ${folder.handle.name}.`);
        trail = [folder.handle];
        writable = folder.write;
        return showFolder();
      }
      const here = trail.at(-1);
      if (act === "save-here" && !confirm(`Replace the scene in ${here.name} with the scene that is in Slicer now?`)) return;
      if (act === "save-here") return await saveScene(here, trail.map((h) => h.name).join("/"));
      if (act === "save-folder" || act === "save-file") {
        let name = safeName($("dtSaveName").value);
        if (!name) return status("Give the scene a name, without / \\ : * ? \" < > | and not starting with a dot.");
        if (act === "save-file" && !/\.mrb$/i.test(name)) name += ".mrb";
        const exists = await (act === "save-file" ? here.getFileHandle(name) : here.getDirectoryHandle(name)).then(() => true, () => false);
        if (exists && !confirm(`${name} is there already. ${act === "save-file" ? "Replace it?" : "Save the scene into it?"}`)) return;
        const target = await (act === "save-file" ? here.getFileHandle(name, { create: true }) : here.getDirectoryHandle(name, { create: true }));
        return await saveScene(target, `${trail.map((h) => h.name).join("/")}/${name}`);
      }
      if (act === "enter") {
        trail.push(await here.getDirectoryHandle(row.dataset.name));
        return showFolder();
      }
      const path = trail.map((h) => h.name).join("/");
      if (act === "all") {
        status(`Reading ${here.name}…`);
        const files = await filesIn(here, `${here.name}/`);
        const scenes = files.filter((f) => new RegExp(`^[^/]+/[^/]+\\.mrml$`, "i").test(f.webkitRelativePath));
        if (scenes.length === 1 && (await openScene(here, path))) return;
        return load(files);
      }
      if (act === "load") {
        const name = row.dataset.name;
        const handle = await here.getFileHandle(name);
        if (/\.mrb$/i.test(name) && (await openScene(handle, `${path}/${name}`))) return;
        if (/\.mrml$/i.test(name)) {
          // A scene file reads the files beside it: the folder is loaded, without its other scene files
          status(`Reading ${here.name}…`);
          const top = new RegExp(`^[^/]+/[^/]+\\.mrml$`, "i");
          const files = await filesIn(here, `${here.name}/`);
          const others = files.filter((f) => top.test(f.webkitRelativePath) && f.name !== name);
          if (!others.length && (await openScene(here, `${path}/${name}`))) return;
          return load(files.filter((f) => !others.includes(f)));
        }
        return load([await handle.getFile()]);
      }
    } catch (e) {
      if (!isCancelled(e)) status(String(e.message ?? e));
    }
  });

  // Without shared folders: choose once
  $("dtFiles").onclick = () => $("dtFilesInput").click();
  $("dtFolder").onclick = () => $("dtFolderInput").click();
  for (const id of ["dtFilesInput", "dtFolderInput"]) {
    $(id).onchange = (ev) => {
      const files = Array.from(ev.target.files ?? []).filter((f) => !f.name.startsWith("."));
      ev.target.value = "";
      if (files.length) load(files);
    };
  }
}
