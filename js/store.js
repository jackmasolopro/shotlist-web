// Local storage in IndexedDB. Nothing here ever leaves the device.
const DB = 'shotlist', VER = 1;
let dbp;

function open() {
  dbp ??= new Promise((res, rej) => {
    const r = indexedDB.open(DB, VER);
    r.onupgradeneeded = () => {
      const db = r.result;
      db.createObjectStore('samples', { keyPath: 'id' });
      db.createObjectStore('bursts', { keyPath: 'id' });
      db.createObjectStore('photos', { keyPath: 'id' }).createIndex('burst', 'burstId');
      db.createObjectStore('events', { autoIncrement: true });
      db.createObjectStore('kv');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}

const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

async function tx(store, mode, fn) {
  const db = await open();
  const t = db.transaction(store, mode);
  const out = fn(t.objectStore(store));
  const val = out instanceof IDBRequest ? req(out) : Promise.resolve(out);
  await new Promise((res, rej) => { t.oncomplete = res; t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); });
  return val;
}

export const put = (store, v, key) => tx(store, 'readwrite', (s) => s.put(v, key));
export const get = (store, key) => tx(store, 'readonly', (s) => s.get(key));
export const del = (store, key) => tx(store, 'readwrite', (s) => s.delete(key));
export const all = (store) => tx(store, 'readonly', (s) => s.getAll());
export const clear = (store) => tx(store, 'readwrite', (s) => s.clear());
export const photosOf = (burstId) => tx('photos', 'readonly', (s) => s.index('burst').getAll(burstId))
  .then((a) => a.sort((x, y) => x.idx - y.idx));
export const countPhotos = (burstId) => tx('photos', 'readonly', (s) => s.index('burst').count(burstId));

export async function deleteBurst(id) {
  for (const p of await photosOf(id)) await del('photos', p.id);
  await del('bursts', id);
}

export async function clearAll() {
  for (const s of ['samples', 'bursts', 'photos', 'events']) await clear(s);
}

/** Append-only field log. Mirrors EventLog.swift. */
export function log(event, props = {}) {
  const e = { event, ts: Date.now(), ...props };
  put('events', e).catch(() => {});
  return e;
}

export const uid = () => (crypto.randomUUID?.() ?? Date.now().toString(36) + Math.random().toString(36).slice(2));
