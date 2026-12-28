// IndexedDB storage of snapshots: { ts, category, channels: [{ login, displayName, total, chat, lang, title, startedAt, rank }] }
// Works in the service worker and in the dashboard page (same extension origin).
(function (root) {
  const DB_NAME = 'category-scanner';
  const STORE = 'snapshots';
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'ts' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { dbPromise = null; reject(req.error); };
    });
    return dbPromise;
  }

  async function tx(mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const store = t.objectStore(STORE);
      let result;
      Promise.resolve(fn(store, r => { result = r; })).catch(reject);
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }

  const ScannerDB = {
    put: snapshot => tx('readwrite', store => { store.put(snapshot); }),
    putMany: snapshots => tx('readwrite', store => { for (const s of snapshots) store.put(s); }),
    // Snapshots with ts >= from (all when from is null), oldest first
    list: (from = null) => tx('readonly', (store, done) => {
      const range = from ? IDBKeyRange.lowerBound(from) : null;
      const req = store.getAll(range);
      req.onsuccess = () => done(req.result || []);
    }),
    // Up to `limit` snapshots with ts > after (from the start when after is null), oldest first: for reading a big
    // base in pieces without loading all of it
    page: (after, limit) => tx('readonly', (store, done) => {
      const range = after == null ? null : IDBKeyRange.lowerBound(after, true);
      const req = store.getAll(range, limit);
      req.onsuccess = () => done(req.result || []);
    }),
    count: () => tx('readonly', (store, done) => { const r = store.count(); r.onsuccess = () => done(r.result); }),
    pruneOlderThan: ts => tx('readwrite', store => { store.delete(IDBKeyRange.upperBound(ts, true)); }),
    clear: () => tx('readwrite', store => { store.clear(); })
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = ScannerDB;
  if (root) root.ScannerDB = ScannerDB;
})(typeof window !== 'undefined' ? window : (typeof self !== 'undefined' ? self : null));
