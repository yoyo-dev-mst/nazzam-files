const state = {
  root: null,
  directory: null,
  stack: [],
  items: [],
  view: "files",
  layout: "grid",
  favorites: new Set(JSON.parse(localStorage.getItem("nazzam-favorites") || "[]")),
  recent: JSON.parse(localStorage.getItem("nazzam-recent") || "[]"),
  contextItem: null,
  deferredInstall: null
};

const $ = (selector) => document.querySelector(selector);
const grid = $("#fileGrid");
const emptyState = $("#emptyState");
const menu = $("#contextMenu");
const dialog = $("#nameDialog");
const nameInput = $("#nameInput");
const nameForm = $("#nameForm");

function openDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("nazzam-files", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("handles");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function saveHandle(handle) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("handles", "readwrite");
    tx.objectStore("handles").put(handle, "root");
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

async function loadHandle() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("handles", "readonly");
    const request = tx.objectStore("handles").get("root");
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error);
  });
}

async function ensurePermission(handle) {
  if (!handle) return false;
  const options = { mode: "readwrite" };
  if ((await handle.queryPermission(options)) === "granted") return true;
  return (await handle.requestPermission(options)) === "granted";
}

async function openFolder() {
  if (!("showDirectoryPicker" in window)) {
    showToast("متصفحك لا يدعم فتح مجلدات الجهاز. استخدم Chrome أو Edge.");
    return;
  }
  try {
    const handle = await window.showDirectoryPicker({ mode: "readwrite" });
    state.root = handle;
    state.directory = handle;
    state.stack = [{ name: handle.name, handle }];
    await saveHandle(handle);
    await refresh();
    showToast(`تم فتح مجلد ${handle.name}`);
  } catch (error) {
    if (error.name !== "AbortError") showToast("تعذر فتح المجلد.");
  }
}

async function readDirectory(directory) {
  const entries = [];
  for await (const [name, handle] of directory.entries()) {
    let kind = handle.kind;
    let size = 0;
    let modified = 0;
    if (kind === "file") {
      try {
        const file = await handle.getFile();
        size = file.size;
        modified = file.lastModified;
      } catch (_) {}
    }
    entries.push({
      name,
      kind,
      handle,
      size,
      modified,
      key: `${state.stack.map((part) => part.name).join("/")}/${name}`
    });
  }
  return entries;
}

function fileIcon(kind, name) {
  const ext = name.split(".").pop()?.toLowerCase();
  if (kind === "directory") {
    return `<svg viewBox="0 0 24 24"><path d="M3.5 6.5h6l2-2h9v15h-17z"/></svg>`;
  }
  if (["jpg","jpeg","png","gif","webp","svg"].includes(ext)) {
    return `<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8" cy="9" r="1.5"/><path d="m5 18 4-4 3 3 3-5 4 6"/></svg>`;
  }
  if (["pdf"].includes(ext)) {
    return `<svg viewBox="0 0 24 24"><path d="M6 3h9l3 3v15H6zM15 3v4h4"/><path d="M9 16h6M9 12h6"/></svg>`;
  }
  if (["zip","rar","7z","tar","gz"].includes(ext)) {
    return `<svg viewBox="0 0 24 24"><path d="M6 3h12v18H6zM12 3v4M12 7v3M12 10v3M12 13v3M12 16v5"/></svg>`;
  }
  if (["doc","docx","txt","md"].includes(ext)) {
    return `<svg viewBox="0 0 24 24"><path d="M6 3h9l3 3v15H6zM15 3v4h4M9 11h6M9 15h6"/></svg>`;
  }
  if (["mp3","wav","ogg","m4a"].includes(ext)) {
    return `<svg viewBox="0 0 24 24"><path d="M9 18V6l10-2v12"/><circle cx="6" cy="18" r="3"/><circle cx="16" cy="16" r="3"/></svg>`;
  }
  if (["mp4","mov","avi","mkv","webm"].includes(ext)) {
    return `<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m10 9 5 3-5 3z"/></svg>`;
  }
  return `<svg viewBox="0 0 24 24"><path d="M6 3h9l3 3v15H6zM15 3v4h4"/></svg>`;
}

function formatSize(bytes) {
  if (!bytes) return "0 ب";
  if (bytes < 1024) return `${bytes} ب`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} ك ب`;
  if (bytes < 1073741824) return `${(bytes / 1048576).toFixed(1)} م ب`;
  return `${(bytes / 1073741824).toFixed(1)} ج ب`;
}

function formatDate(timestamp) {
  if (!timestamp) return "فقط";
  return new Intl.DateTimeFormat("ar", { month: "short", day: "numeric" }).format(timestamp);
}

async function refresh() {
  if (!state.directory) {
    renderItems([]);
    return;
  }
  if (!(await ensurePermission(state.directory))) {
    showToast("يجب السماح بالوصول إلى المجلد.");
    return;
  }
  state.items = await readDirectory(state.directory);
  renderItems(state.items);
  updateBreadcrumb();
}

function visibleItems(items) {
  let result = [...items];
  const query = $("#searchInput").value.trim().toLowerCase();
  if (query) result = result.filter((item) => item.name.toLowerCase().includes(query));
  if (state.view === "recent") {
    const recentKeys = new Set(state.recent);
    result = result.filter((item) => recentKeys.has(item.key));
  }
  if (state.view === "favorites") {
    result = result.filter((item) => state.favorites.has(item.key));
  }

  const sort = $("#sortSelect").value;
  result.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
    if (sort === "size") return b.size - a.size;
    if (sort === "modified") return b.modified - a.modified;
    if (sort === "kind") return a.name.split(".").pop().localeCompare(b.name.split(".").pop());
    return a.name.localeCompare(b.name, "ar");
  });
  return result;
}

async function renderItems(items) {
  const visible = visibleItems(items);
  grid.classList.toggle("list-layout", state.layout === "list");
  grid.querySelectorAll(".file-card").forEach((card) => card.remove());

  let folderCount = 0;
  let fileCount = 0;
  let totalSize = 0;
  if (items) {
    folderCount = items.filter((item) => item.kind === "directory").length;
    fileCount = items.filter((item) => item.kind === "file").length;
    totalSize = items.reduce((sum, item) => sum + item.size, 0);
  }
  $("#folderCount").textContent = folderCount;
  $("#fileCount").textContent = fileCount;
  $("#fileSize").textContent = formatSize(totalSize);
  $("#storageText").textContent = state.directory ? `${formatSize(totalSize)} في هذا المجلد` : "افتح مجلدًا للبدء";
  $("#storageFill").style.width = state.directory ? "38%" : "0";
  $("#usedPercent").textContent = state.directory ? "38%" : "—";
  $("#newFolderButton").disabled = !state.directory || state.view !== "files";

  if (!visible.length) {
    if (emptyState) emptyState.hidden = false;
    if (grid.querySelector(".empty-state") === null) grid.prepend(emptyState);
    if (state.directory) {
      emptyState.querySelector("h3").textContent = state.view === "files" ? "لا توجد عناصر مطابقة" : "لا توجد عناصر هنا";
      emptyState.querySelector("p").textContent = $("#searchInput").value ? "جرّب كلمة بحث أخرى." : "أضف مجلدًا أو ملفًا إلى المجلد الحالي.";
      emptyState.querySelector("button").hidden = true;
    }
    return;
  }
  if (emptyState) emptyState.hidden = true;

  for (const item of visible) {
    const card = document.createElement("article");
    card.className = `file-card ${item.kind === "directory" ? "folder" : ""}`;
    card.dataset.key = item.key;

    let preview = fileIcon(item.kind, item.name);
    if (item.kind === "file" && /\.(jpg|jpeg|png|gif|webp)$/i.test(item.name)) {
      try {
        const file = await item.handle.getFile();
        const url = URL.createObjectURL(file);
        preview = `<img src="${url}" alt="" />`;
        card._previewUrl = url;
      } catch (_) {}
    }

    card.innerHTML = `
      ${state.favorites.has(item.key) ? `<span class="favorite-mark" title="مفضلة"><svg viewBox="0 0 24 24"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9z"/></svg></span>` : ""}
      <button class="file-card-main" aria-label="${item.name}">
        <span class="file-preview ${preview.startsWith("<img") ? "image-preview" : ""}">${preview}</span>
        <span class="file-info">
          <span class="file-name">${escapeHTML(item.name)}</span>
          <span class="file-meta">${item.kind === "directory" ? "مجلد" : `${formatSize(item.size)} · ${formatDate(item.modified)}`}</span>
        </span>
      </button>
      <button class="more-button" aria-label="خيارات ${item.name}">•••</button>
    `;
    card.querySelector(".file-card-main").addEventListener("click", () => openItem(item));
    card.querySelector(".more-button").addEventListener("click", (event) => openContext(event, item));
    card.addEventListener("contextmenu", (event) => openContext(event, item));
    grid.append(card);
  }
}

function escapeHTML(value) {
  const div = document.createElement("div");
  div.textContent = value;
  return div.innerHTML;
}

async function openItem(item) {
  if (item.kind === "directory") {
    state.directory = item.handle;
    state.stack.push({ name: item.name, handle: item.handle });
    await refresh();
  } else {
    try {
      const file = await item.handle.getFile();
      const url = URL.createObjectURL(file);
      window.open(url, "_blank", "noopener");
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      state.recent.unshift(item.key);
      state.recent = [...new Set(state.recent)].slice(0, 50);
      localStorage.setItem("nazzam-recent", JSON.stringify(state.recent));
    } catch (_) {
      showToast("تعذر فتح الملف.");
    }
  }
}

function updateBreadcrumb() {
  const breadcrumb = $("#breadcrumb");
  breadcrumb.innerHTML = "";
  state.stack.forEach((part, index) => {
    const button = document.createElement("button");
    button.textContent = part.name;
    button.addEventListener("click", async () => {
      state.stack = state.stack.slice(0, index + 1);
      state.directory = part.handle;
      await refresh();
    });
    breadcrumb.append(button);
    if (index < state.stack.length - 1) {
      const separator = document.createElement("span");
      separator.textContent = "‹";
      breadcrumb.append(separator);
    }
  });
}

function openContext(event, item) {
  event.preventEvent?.();
  event.preventDefault();
  state.contextItem = item;
  menu.hidden = false;
  const x = Math.min(event.clientX, window.innerWidth - 160);
  const y = Math.min(event.clientY, window.innerHeight - 130);
  menu.style.right = `${window.innerWidth - x - 150}px`;
  menu.style.left = "auto";
  menu.style.top = `${y}px`;
}

async function newFolder() {
  if (!state.directory) return;
  $("#nameDialogTitle").textContent = "مجلد جديد";
  nameInput.value = "";
  dialog.dataset.mode = "create";
  dialog.showModal();
  setTimeout(() => nameInput.focus(), 50);
}

async function renameItem(item) {
  $("#nameDialogTitle").textContent = "إعادة تسمية";
  nameInput.value = item.name;
  dialog.dataset.mode = "rename";
  dialog.showModal();
  setTimeout(() => nameInput.select(), 50);
}

async function deleteItem(item) {
  if (!confirm(`حذف "${item.name}"؟`)) return;
  try {
    await state.directory.removeEntry(item.name, { recursive: item.kind === "directory" });
    state.favorites.delete(item.key);
    localStorage.setItem("nazzam-favorites", JSON.stringify([...state.favorites]));
    await refresh();
    showToast("تم الحذف.");
  } catch (_) {
    showToast("تعذر حذف العنصر.");
  }
}

function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove("show"), 2600);
}

$("#openFolderButton").addEventListener("click", openFolder);
$("#emptyOpenButton").addEventListener("click", openFolder);
$("#newFolderButton").addEventListener("click", newFolder);
$("#searchInput").addEventListener("input", () => renderItems(state.items));
$("#sortSelect").addEventListener("change", () => renderItems(state.items));

document.querySelectorAll("[data-layout]").forEach((button) => {
  button.addEventListener("click", () => {
    state.layout = button.dataset.layout;
    document.querySelectorAll("[data-layout]").forEach((item) => item.classList.toggle("active", item === button));
    renderItems(state.items);
  });
});

document.querySelectorAll(".nav-item").forEach((button) => {
  button.addEventListener("click", async () => {
    document.querySelectorAll(".nav-item").forEach((item) => item.classList.remove("active"));
    button.classList.add("active");
    state.view = button.dataset.view;
    $("#pageTitle").textContent = button.textContent.trim();
    $("#eyebrow").textContent = state.view === "files" ? "المجلد الرئيسي" : "المكتبة";
    $("#sectionTitle").textContent = state.view === "recent" ? "مفتوحة مؤخرًا" : state.view === "favorites" ? "عناصر مفضلة" : "كل العناصر";
    await renderItems(state.items);
    $("#sidebar").classList.remove("open");
  });
});

$("#menuButton").addEventListener("click", () => $("#sidebar").classList.toggle("open"));
document.addEventListener("click", (event) => {
  if (!menu.contains(event.target) && !event.target.closest(".more-button") && !event.target.closest(".file-card")) menu.hidden = true;
});

menu.addEventListener("click", async (event) => {
  const action = event.target.dataset.action;
  if (!action || !state.contextItem) return;
  menu.hidden = true;
  if (action === "rename") await renameItem(state.contextItem);
  if (action === "delete") await deleteItem(state.contextItem);
  if (action === "favorite") {
    const key = state.contextItem.key;
    if (state.favorites.has(key)) state.favorites.delete(key);
    else state.favorites.add(key);
    localStorage.setItem("nazzam-favorites", JSON.stringify([...state.favorites]));
    await renderItems(state.items);
  }
});

nameForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const name = nameInput.value.trim();
  if (!name) return;
  try {
    if (dialog.dataset.mode === "rename" && state.contextItem) {
      const item = state.contextItem;
      if (item.kind === "directory") {
        const source = await state.directory.getDirectoryHandle(item.name);
        const target = await state.directory.getDirectoryHandle(name, { create: true });
        await copyDirectory(source, target);
        await state.directory.removeEntry(item.name, { recursive: true });
      } else {
        const source = await state.directory.getFileHandle(item.name);
        const file = await source.getFile();
        const target = await state.directory.getFileHandle(name, { create: true });
        const writable = await target.createWritable();
        await writable.write(file);
        await writable.close();
        await state.directory.removeEntry(item.name);
      }
    } else {
      await state.directory.getDirectoryHandle(name, { create: true });
    }
    dialog.close();
    await refresh();
    showToast(dialog.dataset.mode === "rename" ? "تمت إعادة التسمية." : "تم إنشاء المجلد.");
  } catch (_) {
    showToast("تعذر حفظ التغيير.");
  }
});

async function copyDirectory(source, target) {
  for await (const [name, handle] of source.entries()) {
    if (handle.kind === "directory") {
      await copyDirectory(handle, await target.getDirectoryHandle(name, { create: true }));
    } else {
      const file = await handle.getFile();
      const writableHandle = await target.getFileHandle(name, { create: true });
      const writable = await writableHandle.createWritable();
      await writable.write(file);
      await writable.close();
    }
  }
}

$("#cancelName").addEventListener("click", () => dialog.close());

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  state.deferredInstall = event;
  $("#installButton").hidden = false;
});

$("#installButton").addEventListener("click", async () => {
  if (!state.deferredInstall) {
    showToast("من قائمة المتصفح اختر «تثبيت التطبيق».");
    return;
  }
  state.deferredInstall.prompt();
  await state.deferredInstall.userChoice;
  state.deferredInstall = null;
  $("#installButton").hidden = true;
});

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => navigator.serviceWorker.register("./sw.js").catch(() => {}));
}

(async () => {
  try {
    const handle = await loadHandle();
    if (handle && (await ensurePermission(handle))) {
      state.root = handle;
      state.directory = handle;
      state.stack = [{ name: handle.name, handle }];
      await refresh();
    }
  } catch (_) {}
})();
