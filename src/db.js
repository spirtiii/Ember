// Tiny IndexedDB wrapper. Stores: tracks, playlists, kv, web (Web Agent cache).
const DB_NAME = "ember", DB_VER = 2;
let dbp;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, DB_VER);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains("tracks")) d.createObjectStore("tracks", { keyPath: "id" });
      if (!d.objectStoreNames.contains("playlists")) d.createObjectStore("playlists", { keyPath: "id" });
      if (!d.objectStoreNames.contains("kv")) d.createObjectStore("kv");
      if (!d.objectStoreNames.contains("web")) d.createObjectStore("web", { keyPath: "k" });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}

function req(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }

async function store(name, mode = "readonly") { return (await open()).transaction(name, mode).objectStore(name); }

export const db = {
  async all(name) { return req((await store(name)).getAll()); },
  async get(name, key) { return req((await store(name)).get(key)); },
  async put(name, val, key) { return req((await store(name, "readwrite")).put(val, key)); },
  async del(name, key) { return req((await store(name, "readwrite")).delete(key)); },
  async clear(name) { return req((await store(name, "readwrite")).clear()); }
};

export async function persist() {
  try { if (navigator.storage?.persist) await navigator.storage.persist(); } catch {}
}

export async function usage() {
  try { const e = await navigator.storage.estimate(); return e.usage || 0; } catch { return 0; }
}
