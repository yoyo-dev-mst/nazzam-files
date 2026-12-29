const FAVORITES_KEY = "nazzam-favorites";
const RECENT_KEY = "nazzam-recent";

function readStoredArray(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || "[]");
    return Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
  } catch (_) {
    return [];
  }
}

function writeStoredArray(key, values) {
  try {
    localStorage.setItem(key, JSON.stringify(values));
  } catch (_) {}
}

const state = {
  root: null,
  directory: null,
  pendingHandle: null,
  stack: [],
  items: [],
  view: "files",
  layout: "grid",
  favorites: new Set(readStoredArray(FAVORITES_KEY)),
  recent: readStoredArray(RECENT_KEY),
  contextItem: null,
  contextTrigger: null,
  deferredInstall: null,
  previewUrls: [],
  renameTarget: null
};

const $ = (selector) => document.querySelector(selector);
const grid = $("#fileGrid");
const emptyState = $("#emptyState");
const menu = $("#contextMenu");
const dialog = $("#nameDialog");
const nameInput = $("#nameInput");
const nameForm = $("#nameForm");
const nameError = $("#nameError");
const saveNameButton = $("#saveNameButton");
const confirmDialog = $("#confirmDialog");
const deviceDialog = $("#deviceDialog");
const sidebar = $("#sidebar");
const sidebarOverlay = $("#sidebarOverlay");
const menuButton = $("#menuButton");
const searchInput = $("#searchInput");
const installButton = $("#installButton");

let renderVersion = 0;
let busyCount = 0;

/* ---------- IndexedDB helpers ---------- */

function openDB() {
  return new Promise((resolve, reject) => {
    if (!("indexedDB" in window)) {
      reject(new Error("IndexedDB is not available"));
      return;
    }
    const request = indexedDB.open("nazzam-files", 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains("handles")) {
        request.result.createObjectStore("handles");
      }
    };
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

async function clearSavedHandle() {
  try {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction("handles", "readwrite");
      tx.objectStore("handles").delete("root");
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  } catch (_) {}
}

/* ---------- Folder access ---------- */

async function queryPermission(handle) {
  if (!handle) return "denied";
  try {
    if (typeof handle.queryPermission === "function") {
      return await handle.queryPermission({ mode: "readwrite" });
    }
    return "granted";
  } catch (_) {
    return "denied";
  }
}

async function ensurePermission(handle) {
  if (!handle) return false;
  if ((await queryPermission(handle)) === "granted") return true;
  try {
    return (await handle.requestPermission({ mode: "readwrite" })) === "granted";
  } catch (_) {
    return false;
  }
}

function setBusy(isBusy) {
  busyCount = Math.max(0, busyCount + (isBusy ? 1 : -1));
  const busy = busyCount > 0;
  $("#loadingBar").hidden = !busy;
  grid.setAttribute("aria-busy", busy ? "true" : "false");
}

function attachRoot(handle) {
  state.root = handle;
  state.directory = handle;
  state.pendingHandle = null;
  state.stack = [{ name: handle.name, handle }];
}

async function openFolder() {
  if (!("showDirectoryPicker" in window)) {
    showToast("متصفحك لا يدعم فتح مجلدات الجهاز. استخدم Chrome أو Edge.");
    return;
  }
  try {
    const handle = await window.showDirectoryPicker({ mode: "readwrite" });
    attachRoot(handle);
    try {
      await saveHandle(handle);
    } catch (_) {}
    await refresh();
    showToast(`تم فتح مجلد ${handle.name}`);
  } catch (error) {
    if (error && error.name !== "AbortError") showToast("تعذر فتح المجلد.");
  }
}

async function restorePendingFolder() {
  const handle = state.pendingHandle;
  if (!handle) return;
  const allowed = await ensurePermission(handle);
  if (!allowed) {
    showToast("لم يتم منح الإذن للوصول إلى المجلد.");
    return;
  }
  attachRoot(handle);
  await refresh();
  showToast(`تم فتح مجلد ${handle.name}`);
}

async function readDirectory(directory) {
  const entries = [];
  for await (const [name, handle] of directory.entries()) {
    const kind = handle.kind;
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

async function getEntryKind(directory, name) {
  try {
    await directory.getFileHandle(name);
    return "file";
  } catch (error) {
    if (error && error.name === "TypeMismatchError") return "directory";
    if (!error || error.name !== "NotFoundError") throw error;
  }
  try {
    await directory.getDirectoryHandle(name);
    return "directory";
  } catch (error) {
    if (error && error.name === "TypeMismatchError") return "file";
    if (error && error.name === "NotFoundError") return null;
    throw error;
  }
}

/* ---------- Formatting ---------- */

function fileIcon(kind, name) {
  const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
  if (kind === "directory") {
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 6.5h6l2-2h9v15h-17z"/></svg>`;
  }
  if (["jpg", "jpeg", "png", "gif", "webp", "svg"].includes(ext)) {
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8" cy="9" r="1.5"/><path d="m5 18 4-4 3 3 3-5 4 6"/></svg>`;
  }
  if (["pdf"].includes(ext)) {
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h9l3 3v15H6zM15 3v4h4"/><path d="M9 16h6M9 12h6"/></svg>`;
  }
  if (["zip", "rar", "7z", "tar", "gz"].includes(ext)) {
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h12v18H6zM12 3v4M12 7v3M12 10v3M12 13v3M12 16v5"/></svg>`;
  }
  if (["doc", "docx", "txt", "md"].includes(ext)) {
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h9l3 3v15H6zM15 3v4h4M9 11h6M9 15h6"/></svg>`;
  }
  if (["mp3", "wav", "ogg", "m4a"].includes(ext)) {
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18V6l10-2v12"/><circle cx="6" cy="18" r="3"/><circle cx="16" cy="16" r="3"/></svg>`;
  }
  if (["mp4", "mov", "avi", "mkv", "webm"].includes(ext)) {
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m10 9 5 3-5 3z"/></svg>`;
  }
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h9l3 3v15H6zM15 3v4h4"/></svg>`;
}

function formatSize(bytes) {
  if (!bytes) return "0 ب";
  if (bytes < 1024) return `${bytes} ب`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} ك ب`;
  if (bytes < 1073741824) return `${(bytes / 1048576).toFixed(1)} م ب`;
  return `${(bytes / 1073741824).toFixed(1)} ج ب`;
}

function formatDate(timestamp) {
  if (!timestamp) return "غير معروف";
  try {
    return new Intl.DateTimeFormat("ar", { month: "short", day: "numeric" }).format(timestamp);
  } catch (_) {
    return "غير معروف";
  }
}

function escapeHTML(value) {
  const div = document.createElement("div");
  div.textContent = String(value);
  return div.innerHTML.replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/* ---------- Storage info ---------- */

async function getStorageEstimate() {
  if (!navigator.storage || typeof navigator.storage.estimate !== "function") return null;
  try {
    const { usage = 0, quota = 0 } = await navigator.storage.estimate();
    return quota > 0 ? { usage, quota } : null;
  } catch (_) {
    return null;
  }
}

async function updateStorageCard() {
  const estimate = await getStorageEstimate();
  const fill = $("#storageFill");
  const percent = $("#usedPercent");
  const text = $("#storageText");
  const track = $("#storageTrack");
  if (estimate) {
    const pct = Math.min(100, Math.max(0, Math.round((estimate.usage / estimate.quota) * 100)));
    percent.textContent = `${pct}%`;
    fill.style.width = `${pct}%`;
    track.setAttribute("aria-valuenow", String(pct));
    text.textContent = `${formatSize(estimate.usage)} من ${formatSize(estimate.quota)}`;
    return;
  }
  const total = state.items.reduce((sum, item) => sum + (item.size || 0), 0);
  percent.textContent = "—";
  fill.style.width = "0%";
  track.setAttribute("aria-valuenow", "0");
  text.textContent = state.directory ? `حجم عناصر المجلد: ${formatSize(total)}` : "افتح مجلدًا للبدء";
}

/* ---------- Rendering ---------- */

async function refresh() {
  if (!state.directory) {
    state.items = [];
    await renderItems([]);
    updateBreadcrumb();
    await updateStorageCard();
    return;
  }
  setBusy(true);
  try {
    if (!(await ensurePermission(state.directory))) {
      showToast("يجب السماح بالوصول إلى المجلد.");
      return;
    }
    const items = await readDirectory(state.directory);
    state.items = items;
    await renderItems(items);
    updateBreadcrumb();
    await updateStorageCard();
  } catch (error) {
    console.error(error);
    showToast("تعذر قراءة محتويات المجلد.");
  } finally {
    setBusy(false);
  }
}

function visibleItems(items) {
  let result = [...items];
  const query = searchInput.value.trim().toLowerCase();
  if (query) result = result.filter((item) => item.name.toLowerCase().includes(query));
  if (state.view === "recent") {
    const recentKeys = new Set(state.recent);
    result = result.filter((item) => recentKeys.has(item.key));
  }
  if (state.view === "favorites") {
    result = result.filter((item) => state.favorites.has(item.key));
  }

  const sort = $("#sortSelect").value;
  const extOf = (name) => (name.includes(".") ? name.split(".").pop().toLowerCase() : "");
  result.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
    if (sort === "size") return (b.size || 0) - (a.size || 0);
    if (sort === "modified") return (b.modified || 0) - (a.modified || 0);
    if (sort === "kind") return extOf(a.name).localeCompare(extOf(b.name), "ar") || a.name.localeCompare(b.name, "ar");
    return a.name.localeCompare(b.name, "ar");
  });
  return result;
}

function revokePreviews() {
  state.previewUrls.forEach((url) => URL.revokeObjectURL(url));
  state.previewUrls = [];
}

function updateEmptyState(hasDirectory) {
  const title = $("#emptyTitle");
  const text = $("#emptyText");
  const button = $("#emptyOpenButton");
  if (!hasDirectory) {
    if (state.pendingHandle) {
      title.textContent = "المجلد الأخير بانتظار الإذن";
      text.textContent = `اضغط لاستعادة مجلد «${state.pendingHandle.name}» ومتابعة التنظيم.`;
      button.textContent = "استعادة المجلد";
    } else {
      title.textContent = "لا يزال المجلد فارغًا";
      text.textContent = "افتح مجلدًا من جهازك لبدء التنظيم.";
      button.textContent = "اختر مجلدًا";
    }
    button.hidden = false;
    return;
  }
  const query = searchInput.value.trim();
  if (query) {
    title.textContent = "لا توجد نتائج مطابقة";
    text.textContent = "جرّب كلمة بحث أخرى أو امسح البحث.";
  } else if (state.view === "recent") {
    title.textContent = "لا توجد عناصر مفتوحة مؤخرًا";
    text.textContent = "افتح ملفًا أو مجلدًا من «ملفاتي» ليظهر هنا.";
  } else if (state.view === "favorites") {
    title.textContent = "لا توجد عناصر مفضلة";
    text.textContent = "أضف عناصر إلى المفضلة من زر الخيارات (•••).";
  } else {
    title.textContent = "هذا المجلد فارغ";
    text.textContent = "أضف مجلدًا أو ملفًا إلى المجلد الحالي.";
  }
  button.hidden = true;
}

async function renderItems(items) {
  const version = ++renderVersion;
  const safeItems = Array.isArray(items) ? items : [];
  const visible = visibleItems(safeItems);

  grid.classList.toggle("list-layout", state.layout === "list");
  grid.querySelectorAll(".file-card").forEach((card) => card.remove());
  revokePreviews();

  const folderCount = safeItems.filter((item) => item.kind === "directory").length;
  const fileCount = safeItems.filter((item) => item.kind === "file").length;
  const totalSize = safeItems.reduce((sum, item) => sum + (item.size || 0), 0);
  $("#folderCount").textContent = String(folderCount);
  $("#fileCount").textContent = String(fileCount);
  $("#fileSize").textContent = formatSize(totalSize);
  $("#newFolderButton").disabled = !state.directory || state.view !== "files";

  if (!visible.length) {
    updateEmptyState(Boolean(state.directory));
    emptyState.hidden = false;
    if (emptyState.parentElement !== grid) grid.prepend(emptyState);
    return;
  }
  emptyState.hidden = true;

  const previews = await Promise.all(
    visible.map(async (item) => {
      if (item.kind === "file" && /\.(jpg|jpeg|png|gif|webp)$/i.test(item.name)) {
        try {
          const file = await item.handle.getFile();
          return URL.createObjectURL(file);
        } catch (_) {}
      }
      return null;
    })
  );

  if (version !== renderVersion) {
    previews.forEach((url) => url && URL.revokeObjectURL(url));
    return;
  }
  state.previewUrls = previews.filter(Boolean);

  const fragment = document.createDocumentFragment();
  visible.forEach((item, index) => {
    const previewUrl = previews[index];
    const safeName = escapeHTML(item.name);
    const favorite = state.favorites.has(item.key);
    const preview = previewUrl
      ? `<img src="${previewUrl}" alt="" loading="lazy" decoding="async" />`
      : fileIcon(item.kind, item.name);

    const card = document.createElement("article");
    card.className = `file-card ${item.kind === "directory" ? "folder" : ""}`;
    card.dataset.key = item.key;
    card.innerHTML = `
      ${favorite ? `<span class="favorite-mark" title="مفضلة" aria-label="مفضلة"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9z"/></svg></span>` : ""}
      <button class="file-card-main" type="button" aria-label="فتح ${safeName}">
        <span class="file-preview ${previewUrl ? "image-preview" : ""}">${preview}</span>
        <span class="file-info">
          <span class="file-name">${safeName}</span>
          <span class="file-meta">${item.kind === "directory" ? "مجلد" : `${formatSize(item.size)} · ${formatDate(item.modified)}`}</span>
        </span>
      </button>
      <button class="more-button" type="button" aria-label="خيارات ${safeName}" aria-haspopup="menu" aria-expanded="false">•••</button>
    `;
    card.querySelector(".file-card-main").addEventListener("click", () => openItem(item));
    const moreButton = card.querySelector(".more-button");
    moreButton.addEventListener("click", (event) => {
      event.stopPropagation();
      const rect = moreButton.getBoundingClientRect();
      openContext(rect.left, rect.bottom + 4, item, moreButton);
    });
    card.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      openContext(event.clientX, event.clientY, item, moreButton);
    });
    fragment.append(card);
  });
  grid.append(fragment);
}

/* ---------- Actions ---------- */

async function openItem(item) {
  if (item.kind === "directory") {
    addRecent(item.key);
    state.directory = item.handle;
    state.stack.push({ name: item.name, handle: item.handle });
    await refresh();
    if (state.view === "recent") await renderItems(state.items);
    return;
  }
  try {
    const file = await item.handle.getFile();
    const url = URL.createObjectURL(file);
    let win = null;
    try {
      win = window.open(url, "_blank");
      if (win) win.opener = null;
    } catch (_) {}
    if (!win) {
      const link = document.createElement("a");
      link.href = url;
      link.download = item.name;
      link.click();
      showToast("تعذر فتح الملف في تبويب جديد، فتم تنزيله.");
    }
    setTimeout(() => URL.revokeObjectURL(url), 300000);
    addRecent(item.key);
    if (state.view === "recent") await renderItems(state.items);
  } catch (_) {
    showToast("تعذر فتح الملف.");
  }
}

function addRecent(key) {
  state.recent = [key, ...state.recent.filter((entry) => entry !== key)].slice(0, 50);
  writeStoredArray(RECENT_KEY, state.recent);
}

function toggleFavorite(item) {
  if (state.favorites.has(item.key)) {
    state.favorites.delete(item.key);
    showToast("تمت الإزالة من المفضلة.");
  } else {
    state.favorites.add(item.key);
    showToast("تمت الإضافة إلى المفضلة.");
  }
  writeStoredArray(FAVORITES_KEY, [...state.favorites]);
}

function migrateStoredKeys(oldKey, newKey) {
  const replace = (key) => {
    if (key === oldKey) return newKey;
    if (key.startsWith(`${oldKey}/`)) return newKey + key.slice(oldKey.length);
    return key;
  };
  state.favorites = new Set([...state.favorites].map(replace));
  state.recent = state.recent.map(replace);
  writeStoredArray(FAVORITES_KEY, [...state.favorites]);
  writeStoredArray(RECENT_KEY, state.recent);
}

function removeStoredKeys(key) {
  const matches = (entry) => entry === key || entry.startsWith(`${key}/`);
  state.favorites = new Set([...state.favorites].filter((entry) => !matches(entry)));
  state.recent = state.recent.filter((entry) => !matches(entry));
  writeStoredArray(FAVORITES_KEY, [...state.favorites]);
  writeStoredArray(RECENT_KEY, state.recent);
}

function updateBreadcrumb() {
  const breadcrumb = $("#breadcrumb");
  breadcrumb.innerHTML = "";
  state.stack.forEach((part, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = part.name;
    if (index === state.stack.length - 1) {
      button.setAttribute("aria-current", "location");
      button.classList.add("current");
    }
    button.addEventListener("click", async () => {
      state.stack = state.stack.slice(0, index + 1);
      state.directory = part.handle;
      await refresh();
    });
    breadcrumb.append(button);
    if (index < state.stack.length - 1) {
      const separator = document.createElement("span");
      separator.textContent = "‹";
      separator.setAttribute("aria-hidden", "true");
      breadcrumb.append(separator);
    }
  });
}

/* ---------- Context menu ---------- */

function openContext(x, y, item, trigger) {
  if (state.contextTrigger && state.contextTrigger !== trigger) {
    state.contextTrigger.setAttribute("aria-expanded", "false");
  }
  state.contextItem = item;
  state.contextTrigger = trigger || null;
  if (state.contextTrigger) state.contextTrigger.setAttribute("aria-expanded", "true");
  $("#favoriteAction").textContent = state.favorites.has(item.key) ? "إزالة من المفضلة" : "إضافة للمفضلة";
  menu.hidden = false;
  const rect = menu.getBoundingClientRect();
  const width = rect.width || 170;
  const height = rect.height || 130;
  const left = Math.max(8, Math.min(x, window.innerWidth - width - 8));
  const top = Math.max(8, Math.min(y, window.innerHeight - height - 8));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.style.right = "auto";
}

function closeContext() {
  if (menu.hidden) return;
  menu.hidden = true;
  if (state.contextTrigger) state.contextTrigger.setAttribute("aria-expanded", "false");
  state.contextTrigger = null;
  state.contextItem = null;
}

/* ---------- Dialogs ---------- */

function validateName(name) {
  if (!name) return "أدخل اسمًا.";
  if (name === "." || name === "..") return "هذا الاسم غير صالح.";
  if (/[\\/]/.test(name)) return "لا يمكن أن يحتوي الاسم على / أو \\.";
  if (name.length > 255) return "الاسم طويل جدًا.";
  return "";
}

function showNameError(message) {
  nameError.textContent = message;
  nameError.hidden = !message;
  nameInput.setAttribute("aria-invalid", message ? "true" : "false");
}

function setNameBusy(busy) {
  saveNameButton.disabled = busy;
  saveNameButton.textContent = busy ? "جارٍ الحفظ..." : "حفظ";
  nameInput.disabled = busy;
}

function openNameDialog(mode, item) {
  if (dialog.open) return;
  state.renameTarget = mode === "rename" ? item : null;
  dialog.dataset.mode = mode;
  $("#nameDialogTitle").textContent = mode === "rename" ? "إعادة تسمية" : "مجلد جديد";
  nameInput.value = mode === "rename" && item ? item.name : "";
  showNameError("");
  dialog.showModal();
  setTimeout(() => {
    if (mode === "rename") nameInput.select();
    else nameInput.focus();
  }, 50);
}

function askConfirm(title, message, confirmLabel) {
  return new Promise((resolve) => {
    $("#confirmTitle").textContent = title;
    $("#confirmMessage").textContent = message;
    $("#confirmOkButton").textContent = confirmLabel || "تأكيد";
    confirmDialog.returnValue = "cancel";
    confirmDialog.addEventListener(
      "close",
      () => resolve(confirmDialog.returnValue === "confirm"),
      { once: true }
    );
    confirmDialog.showModal();
  });
}

async function renameItem(item, name) {
  if (typeof item.handle.move === "function") {
    try {
      await item.handle.move(name);
      return;
    } catch (error) {
      if (error && (error.name === "NotSupportedError" || error.name === "TypeError")) {
        // Fall through to copy + delete.
      } else {
        throw error;
      }
    }
  }
  const directory = state.directory;
  if (item.kind === "directory") {
    const target = await directory.getDirectoryHandle(name, { create: true });
    try {
      await copyDirectory(item.handle, target);
    } catch (error) {
      try {
        await directory.removeEntry(name, { recursive: true });
      } catch (_) {}
      throw error;
    }
    await directory.removeEntry(item.name, { recursive: true });
  } else {
    const source = item.handle;
    const file = await source.getFile();
    const target = await directory.getFileHandle(name, { create: true });
    const writable = await target.createWritable();
    try {
      await writable.write(file);
      await writable.close();
    } catch (error) {
      try {
        await writable.abort();
        await directory.removeEntry(name);
      } catch (_) {}
      throw error;
    }
    await directory.removeEntry(item.name);
  }
}

async function copyDirectory(source, target) {
  for await (const [name, handle] of source.entries()) {
    if (handle.kind === "directory") {
      await copyDirectory(handle, await target.getDirectoryHandle(name, { create: true }));
    } else {
      const file = await handle.getFile();
      const writableHandle = await target.getFileHandle(name, { create: true });
      const writable = await writableHandle.createWritable();
      try {
        await writable.write(file);
        await writable.close();
      } catch (error) {
        try {
          await writable.abort();
        } catch (_) {}
        throw error;
      }
    }
  }
}

async function deleteItem(item) {
  const isFolder = item.kind === "directory";
  const ok = await askConfirm(
    "حذف العنصر؟",
    isFolder
      ? `سيتم حذف المجلد «${item.name}» وكل ما يحتويه نهائيًا. لا يمكن التراجع.`
      : `سيتم حذف الملف «${item.name}» نهائيًا. لا يمكن التراجع.`,
    "حذف"
  );
  if (!ok) return;
  setBusy(true);
  try {
    await state.directory.removeEntry(item.name, { recursive: isFolder });
    removeStoredKeys(item.key);
    await refresh();
    showToast("تم حذف العنصر.");
  } catch (_) {
    showToast("تعذر حذف العنصر.");
  } finally {
    setBusy(false);
  }
}

function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove("show"), 2800);
}

/* ---------- Sidebar / views / device ---------- */

function setSidebar(open) {
  sidebar.classList.toggle("open", open);
  sidebarOverlay.hidden = !open;
  menuButton.setAttribute("aria-expanded", open ? "true" : "false");
  document.body.classList.toggle("sidebar-open", open);
}

function setView(view, button) {
  state.view = view;
  document.querySelectorAll(".nav-item").forEach((item) => {
    const active = item === button;
    item.classList.toggle("active", active);
    if (active) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  });
  $("#pageTitle").textContent = button.textContent.trim();
  $("#eyebrow").textContent = view === "files" ? "المجلد الرئيسي" : "المكتبة";
  $("#sectionTitle").textContent =
    view === "recent" ? "مفتوحة مؤخرًا" : view === "favorites" ? "عناصر مفضلة" : "كل العناصر";
  document.title = `${button.textContent.trim()} — نَظّم`;
}

async function openDeviceDialog() {
  const storage = await getStorageEstimate();
  $("#deviceFolder").textContent = state.directory
    ? state.directory.name
    : state.pendingHandle
      ? `${state.pendingHandle.name} (بانتظار الإذن)`
      : "لا يوجد";
  $("#deviceFavCount").textContent = String(state.favorites.size);
  $("#deviceRecentCount").textContent = String(state.recent.length);
  $("#deviceStorage").textContent = storage
    ? `${formatSize(storage.usage)} من ${formatSize(storage.quota)}`
    : "غير متاح";
  if (!deviceDialog.open) deviceDialog.showModal();
}

function resetWorkspace() {
  state.root = null;
  state.directory = null;
  state.pendingHandle = null;
  state.stack = [];
  state.items = [];
  setView("files", $('.nav-item[data-view="files"]'));
  const breadcrumb = $("#breadcrumb");
  breadcrumb.innerHTML = "";
  renderItems([]);
  updateStorageCard();
}

/* ---------- Event wiring ---------- */

$("#openFolderButton").addEventListener("click", openFolder);
$("#emptyOpenButton").addEventListener("click", () => {
  if (!state.directory && state.pendingHandle) restorePendingFolder();
  else openFolder();
});
$("#newFolderButton").addEventListener("click", () => {
  if (state.directory && state.view === "files") openNameDialog("create");
});

let searchTimer;
searchInput.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => renderItems(state.items), 120);
});

$("#sortSelect").addEventListener("change", () => renderItems(state.items));

document.querySelectorAll("[data-layout]").forEach((button) => {
  button.addEventListener("click", () => {
    state.layout = button.dataset.layout;
    document.querySelectorAll("[data-layout]").forEach((item) => {
      const active = item === button;
      item.classList.toggle("active", active);
      item.setAttribute("aria-pressed", active ? "true" : "false");
    });
    renderItems(state.items);
  });
});

document.querySelectorAll(".nav-item").forEach((button) => {
  button.addEventListener("click", async () => {
    setView(button.dataset.view, button);
    await renderItems(state.items);
    setSidebar(false);
  });
});

menuButton.addEventListener("click", () => setSidebar(!sidebar.classList.contains("open")));
$("#sidebarClose").addEventListener("click", () => setSidebar(false));
sidebarOverlay.addEventListener("click", () => setSidebar(false));

document.addEventListener("pointerdown", (event) => {
  if (!menu.hidden && !menu.contains(event.target)) closeContext();
  if (sidebar.classList.contains("open") && !sidebar.contains(event.target) && !menuButton.contains(event.target)) {
    setSidebar(false);
  }
});

window.addEventListener("resize", () => {
  closeContext();
  if (window.innerWidth > 980) setSidebar(false);
});
window.addEventListener("scroll", () => closeContext(), true);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    closeContext();
    if (sidebar.classList.contains("open")) setSidebar(false);
    return;
  }
  const target = event.target;
  const typing = target instanceof HTMLElement && (target.matches("input, textarea, select") || target.isContentEditable);
  if (typing || dialog.open || confirmDialog.open || deviceDialog.open) return;
  if (event.key === "/" || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k")) {
    event.preventDefault();
    searchInput.focus();
    searchInput.select();
  }
});
searchInput.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && searchInput.value) {
    event.preventDefault();
    searchInput.value = "";
    renderItems(state.items);
  }
});

menu.addEventListener("click", async (event) => {
  const action = event.target.closest("button[data-action]")?.dataset.action;
  const item = state.contextItem;
  closeContext();
  if (!action || !item) return;
  if (action === "rename") {
    openNameDialog("rename", item);
  } else if (action === "delete") {
    await deleteItem(item);
  } else if (action === "favorite") {
    toggleFavorite(item);
    await renderItems(state.items);
  }
});

nameInput.addEventListener("input", () => showNameError(""));

nameForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!state.directory || saveNameButton.disabled) return;
  const mode = dialog.dataset.mode;
  const name = nameInput.value.trim();
  const item = state.renameTarget;
  if (mode === "rename" && item && name === item.name) {
    dialog.close();
    return;
  }
  const validation = validateName(name);
  if (validation) {
    showNameError(validation);
    nameInput.focus();
    return;
  }
  setNameBusy(true);
  let errorMessage = "";
  try {
    const existing = await getEntryKind(state.directory, name);
    if (existing) {
      errorMessage = "يوجد عنصر بهذا الاسم بالفعل.";
    } else if (mode === "rename" && item) {
      const oldKey = item.key;
      await renameItem(item, name);
      const newKey = oldKey.slice(0, oldKey.length - item.name.length) + name;
      migrateStoredKeys(oldKey, newKey);
    } else {
      await state.directory.getDirectoryHandle(name, { create: true });
    }
  } catch (error) {
    errorMessage = error && error.name === "InvalidModificationError"
      ? "لا يمكن نقل المجلد إلى داخل نفسه."
      : "تعذر حفظ التغيير.";
  }
  setNameBusy(false);
  if (errorMessage) {
    showNameError(errorMessage);
    nameInput.focus();
    return;
  }
  dialog.close();
  await refresh();
  showToast(mode === "rename" ? "تمت إعادة التسمية." : "تم إنشاء المجلد.");
});

$("#cancelName").addEventListener("click", () => dialog.close());
$("#confirmCancelButton").addEventListener("click", () => confirmDialog.close("cancel"));
$("#confirmOkButton").addEventListener("click", () => confirmDialog.close("confirm"));

function bindBackdropClose(dialogElement, onBackdrop) {
  dialogElement.addEventListener("click", (event) => {
    if (event.target !== dialogElement) return;
    const rect = dialogElement.getBoundingClientRect();
    const inside =
      event.clientX >= rect.left &&
      event.clientX <= rect.right &&
      event.clientY >= rect.top &&
      event.clientY <= rect.bottom;
    if (!inside) onBackdrop();
  });
}

bindBackdropClose(dialog, () => dialog.close());
bindBackdropClose(confirmDialog, () => confirmDialog.close("cancel"));
bindBackdropClose(deviceDialog, () => deviceDialog.close());

$("#avatarButton").addEventListener("click", openDeviceDialog);
$("#closeDeviceButton").addEventListener("click", () => deviceDialog.close());
$("#clearPrefsButton").addEventListener("click", async () => {
  state.favorites.clear();
  state.recent = [];
  writeStoredArray(FAVORITES_KEY, []);
  writeStoredArray(RECENT_KEY, []);
  await renderItems(state.items);
  showToast("تم مسح المفضلة وسجل الفتح.");
  deviceDialog.close();
  updateStorageCard();
});
$("#forgetFolderButton").addEventListener("click", async () => {
  deviceDialog.close();
  const ok = await askConfirm(
    "إلغاء ربط المجلد",
    "سيتم إزالة ربط المجلد من التطبيق فقط. لن تُحذف ملفاتك من جهازك.",
    "إلغاء الربط"
  );
  if (!ok) return;
  await clearSavedHandle();
  resetWorkspace();
  showToast("تم إلغاء ربط المجلد.");
});

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  state.deferredInstall = event;
  installButton.hidden = false;
});
window.addEventListener("appinstalled", () => {
  state.deferredInstall = null;
  installButton.hidden = true;
  showToast("تم تثبيت التطبيق.");
});

installButton.addEventListener("click", async () => {
  if (!state.deferredInstall) {
    showToast("من قائمة المتصفح اختر «تثبيت التطبيق».");
    return;
  }
  installButton.disabled = true;
  try {
    state.deferredInstall.prompt();
    await state.deferredInstall.userChoice;
  } catch (_) {}
  state.deferredInstall = null;
  installButton.disabled = false;
  installButton.hidden = true;
});

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  });
}

/* ---------- Init ---------- */

(async () => {
  await renderItems([]);
  await updateStorageCard();
  try {
    const handle = await loadHandle();
    if (!handle) return;
    const permission = await queryPermission(handle);
    if (permission === "granted") {
      attachRoot(handle);
      await refresh();
    } else {
      state.pendingHandle = handle;
      await renderItems([]);
    }
  } catch (_) {}
})();
