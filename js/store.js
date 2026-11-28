// Stockage local (IndexedDB) : tout reste dans le navigateur du téléphone.
const DB_NAME = 'foulee';
let dbp;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('routes', { keyPath: 'id', autoIncrement: true });
      db.createObjectStore('activities', { keyPath: 'id', autoIncrement: true });
      db.createObjectStore('kv');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

async function tx(store, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    const r = fn(s);
    t.oncomplete = () => resolve(r && 'result' in r ? r.result : undefined);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const all = (store) => tx(store, 'readonly', (s) => s.getAll());
export const get = (store, id) => tx(store, 'readonly', (s) => s.get(id));
export const put = (store, obj) => tx(store, 'readwrite', (s) => s.put(obj));
export const del = (store, id) => tx(store, 'readwrite', (s) => s.delete(id));
export const clear = (store) => tx(store, 'readwrite', (s) => s.clear());

export async function getSetting(key, fallback) {
  try {
    const v = await tx('kv', 'readonly', (s) => s.get(key));
    return v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}
export const setSetting = (key, value) => tx('kv', 'readwrite', (s) => s.put(value, key));
export const delSetting = (key) => tx('kv', 'readwrite', (s) => s.delete(key));

/** Demande au navigateur de ne pas effacer les données (Safari les protège si l'appli est sur l'écran d'accueil). */
export async function persist() {
  try {
    if (navigator.storage?.persist) return await navigator.storage.persist();
  } catch {}
  return false;
}
