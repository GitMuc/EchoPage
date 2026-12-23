/**
 * EchoPage - IndexedDB persistence layer
 * Stores book metadata, large audio/sync payloads, and per-book playback progress offline.
 */
window.EchoPageDB = (() => {
  const DB_NAME = "EchoPageDB";
  const DB_VERSION = 1;

  let dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains("books")) {
          db.createObjectStore("books", { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains("bookData")) {
          db.createObjectStore("bookData", { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains("progress")) {
          db.createObjectStore("progress", { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  function txPromise(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
    });
  }

  function reqPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function saveBook(bookMeta, bookData) {
    const db = await openDB();
    const tx = db.transaction(["books", "bookData"], "readwrite");
    tx.objectStore("books").put(bookMeta);
    tx.objectStore("bookData").put(bookData);
    await txPromise(tx);
  }

  async function listBooks() {
    const db = await openDB();
    const tx = db.transaction(["books", "progress"], "readonly");
    const books = await reqPromise(tx.objectStore("books").getAll());
    const progresses = await reqPromise(tx.objectStore("progress").getAll());
    const progMap = new Map(progresses.map((p) => [p.id, p]));
    return books
      .map((b) => ({
        ...b,
        progress: progMap.get(b.id) || { id: b.id, currentTime: 0, playbackRate: 1.0 }
      }))
      .sort((a, b) => (b.lastPlayedAt || b.addedAt || 0) - (a.lastPlayedAt || a.addedAt || 0));
  }

  async function getBookFull(id) {
    const db = await openDB();
    const tx = db.transaction(["books", "bookData", "progress"], "readonly");
    const [meta, data, progress] = await Promise.all([
      reqPromise(tx.objectStore("books").get(id)),
      reqPromise(tx.objectStore("bookData").get(id)),
      reqPromise(tx.objectStore("progress").get(id))
    ]);
    if (!meta || !data) return null;
    return {
      meta,
      data,
      progress: progress || { id, currentTime: 0, playbackRate: 1.0 }
    };
  }

  async function saveProgress(id, currentTime, playbackRate) {
    const db = await openDB();
    const tx = db.transaction(["progress", "books"], "readwrite");
    const now = Date.now();
    tx.objectStore("progress").put({
      id,
      currentTime: Number(currentTime) || 0,
      playbackRate: Number(playbackRate) || 1.0,
      updatedAt: now
    });
    const bookStore = tx.objectStore("books");
    const bookReq = bookStore.get(id);
    bookReq.onsuccess = () => {
      if (bookReq.result) {
        bookReq.result.lastPlayedAt = now;
        bookStore.put(bookReq.result);
      }
    };
    await txPromise(tx);
  }

  async function deleteBook(id) {
    const db = await openDB();
    const tx = db.transaction(["books", "bookData", "progress"], "readwrite");
    tx.objectStore("books").delete(id);
    tx.objectStore("bookData").delete(id);
    tx.objectStore("progress").delete(id);
    await txPromise(tx);
  }

  return {
    saveBook,
    listBooks,
    getBookFull,
    saveProgress,
    deleteBook
  };
})();
