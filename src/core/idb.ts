/** Runs one request on a database's only object store, which is created on first use, and closes the database. */
export function idbRequest<T>(dbName: string, storeName: string, mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(dbName, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(storeName);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const close = () => db.close();
      try {
        const tx = db.transaction(storeName, mode);
        const req = run(tx.objectStore(storeName));
        tx.oncomplete = () => (close(), resolve(req.result));
        tx.onabort = () => (close(), reject(tx.error ?? req.error));
      } catch (e) {
        close();
        reject(e);
      }
    };
  });
}
