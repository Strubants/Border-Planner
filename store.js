// Persistence in IndexedDB (handles photos, unlike localStorage).
// Data model (JSON, kept platform-neutral so a native app can reuse it):
// { version, plants:[{ id, name, color:'#rrggbb', bloomFrom:1-12|0, bloomTo:1-12|0, foliageFrom:1-12|0, foliageTo:1-12|0, water, sun, height, plantingDistance, plantingDepth (cm, 0 = unknown), notes, photos }],
//   borders: [{ id, name, photo (legacy), photos, points:[{x,y}], geo:{gardenId,x,y,rot}|null, zones:[{ id, name, points, plants:[
//   { id, plantId (-> plants[].id), planted:'YYYY-MM-DD', note }] }] }],
//   gardens:[{ id, address, location, parcel, planning: { viewMode, showGrid, snapToGrid,
//   imageBoundary:[{x,y}]|null, gardenBoundary:[{x,y}]|null, showOfficialParcel,
//   placements:[{id,borderId,x,y,rotation}] } }], activeGardenId, garden:<active garden>|null }
// Geolocated borders appear automatically in their garden; saved placements are retained for older borders.
// photos is an array of { id, date:'YYYY-MM-DD', image (JPEG data URL) }.

const DB_NAME = 'borderplanner';
const STORE = 'kv';
const KEY = 'data';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export const emptyData = () => ({ version: 3, plants: [], borders: [], garden: null });

export async function loadData() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE).objectStore(STORE).get(KEY);
    req.onsuccess = () => resolve(req.result || emptyData());
    req.onerror = () => reject(req.error);
  });
}

export async function saveData(data) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(data, KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function saveRecovery(userId, data) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const key = `recovery:${userId}`;
    const req = store.get(key);
    req.onsuccess = () => {
      const backups = req.result || [];
      backups.push({ savedAt: new Date().toISOString(), data });
      store.put(backups, key);
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Could not preserve local data.'));
  });
}

export async function loadRecoveries(userId) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE).objectStore(STORE).get(`recovery:${userId}`);
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

export const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
