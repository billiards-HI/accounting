/**
 * ==========================================================
 * IndexedDB 簡易ラッパー（ローカル保存の心臓部）
 * ==========================================================
 * v2：「テーブル管理」から「顧客（伝票）管理」へ設計変更。
 * 1つのテーブルに複数の伝票が同時に存在できるようにするため、
 * 主役のストアを tables → tickets に変更した。
 *
 * ストア構成：
 *  - settings : { key: 'config', value: {...} }  単一レコード
 *  - tickets  : { ticketId, tableId, status, ... }  現在進行中の伝票（複数可）
 *  - sales    : { sessionId, ... }                確定済み会計履歴
 *  - customers: { customerId, name, lastVisit, visitCount, ... }
 * ==========================================================
 */
(function (root, factory) {
  const mod = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = mod;
  } else {
    root.BilliardDB = mod;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DB_NAME = 'billiardShopDB';
  const DB_VERSION = 2; // v1(tables中心) → v2(tickets中心) へのスキーマ変更

  const STORE_DEFS = [
    { name: 'settings', keyPath: 'key' },
    { name: 'tickets', keyPath: 'ticketId' },
    { name: 'sales', keyPath: 'sessionId' },
    { name: 'customers', keyPath: 'customerId' },
  ];

  let dbPromise = null;

  /**
   * DBを開く（初回・バージョンアップ時はスキーマ作成）。以後は同じPromiseを再利用する。
   * @returns {Promise<IDBDatabase>}
   */
  function openDB() {
    if (dbPromise) return dbPromise;

    dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('この環境では IndexedDB が利用できません'));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);

      req.onupgradeneeded = (event) => {
        const db = event.target.result;
        STORE_DEFS.forEach((def) => {
          if (!db.objectStoreNames.contains(def.name)) {
            db.createObjectStore(def.name, { keyPath: def.keyPath });
          }
        });
        // 旧バージョン(v1)の 'tables' ストアは、存在しても実害がないためそのまま残す
        // （中身は今後参照されない。将来的に完全撤去したい場合はここでdeleteObjectStoreする）
      };

      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    return dbPromise;
  }

  /**
   * 単一レコードを取得する
   * @param {string} storeName
   * @param {string} key
   * @returns {Promise<object|undefined>}
   */
  async function get(storeName, key) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const req = store.get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  /**
   * ストア内の全レコードを取得する
   * @param {string} storeName
   * @returns {Promise<object[]>}
   */
  async function getAll(storeName) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  /**
   * レコードを保存（新規/更新どちらも可）する
   * @param {string} storeName
   * @param {object} value keyPathに対応するプロパティを含むオブジェクト
   * @returns {Promise<void>}
   */
  async function put(storeName, value) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      const req = store.put(value);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }

  /**
   * レコードを削除する
   * @param {string} storeName
   * @param {string} key
   * @returns {Promise<void>}
   */
  async function del(storeName, key) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      const req = store.delete(key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }

  /**
   * 複数の書き込みを「1つのトランザクション」で実行する。
   * 途中で1件でも失敗したら、すべて無かったことになる。
   * （会計の「売上記録」と「伝票の更新」がずれないようにするため）
   * @param {{store:string, type:'put'|'delete'|'clear', value?:any}[]} ops
   * guard を指定すると、保存先の版番号(rev)が想定どおりのときだけ書き込む
   * （別の画面で先に更新されていた場合の二重会計を防ぐ）
   * @param {{store:string, key:string, rev:number}} [guard]
   * @returns {Promise<void>}
   */
  async function commit(ops, guard) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const names = [...new Set(ops.map((o) => o.store).concat(guard ? guard.store : []))];
      const tx = db.transaction(names, 'readwrite');
      let failure = null;
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(failure || tx.error || new Error('保存を中止しました'));
      const fail = (err) => {
        failure = err;
        tx.abort();
      };
      const apply = () => {
        try {
          ops.forEach((o) => {
            const store = tx.objectStore(o.store);
            if (o.type === 'clear') store.clear();
            else if (o.type === 'delete') store.delete(o.value);
            else store.put(o.value);
          });
        } catch (err) {
          fail(err);
        }
      };
      if (!guard) return apply();
      const req = tx.objectStore(guard.store).get(guard.key);
      req.onsuccess = () => {
        if (!req.result || (req.result.rev || 0) !== guard.rev) {
          fail(new Error('この伝票は別の画面で更新されています。最新の内容を確認してから、やり直してください'));
        } else {
          apply();
        }
      };
    });
  }

  /**
   * ストア内の全データを丸ごと置き換える（JSON復元機能で使用）
   * @param {Record<string, object[]>} recordsByStore
   */
  function replaceStores(recordsByStore) {
    const ops = [];
    Object.entries(recordsByStore).forEach(([store, records]) => {
      ops.push({ store, type: 'clear' });
      records.forEach((value) => ops.push({ store, type: 'put', value }));
    });
    return commit(ops);
  }

  return { STORE_DEFS, DB_VERSION, openDB, get, getAll, put, delete: del, commit, replaceStores };
});
