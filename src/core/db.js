// Тонкая promise-обёртка над IndexedDB — локальное хранилище на устройстве.
// Устройство — главное хранилище (local-first); облако получает копию изменений.

const DB_NAME = 'skai-finance';
// v2 (этап 5): цели, пополнения целей, бюджеты, подписки.
// v3 (этап 6): ролики и периоды с сайта учёта монтажа, сопоставления выплат.
// v4 (этап 2b): outbox — очередь изменений для отправки в облако.
// Обновление только добавляет новые хранилища — существующие данные не трогаются.
const DB_VERSION = 4;
export const STORES = [
  'accounts', 'transactions', 'categories', 'goals', 'goal_entries', 'budgets', 'subscriptions',
  'montazh_items', 'montazh_periods', 'montazh_matches',
];
/** Ключи meta, которые синхронизируются между устройствами (решения пользователя) */
export const SYNC_META = ['subsDismissed'];

let dbPromise = null;

// ---- Отслеживание изменений для облака ----
// Пока облако не подключено, очередь не ведётся. Когда подключено — каждая запись
// попадает в outbox в той же транзакции, что и сами данные: изменение не может
// сохраниться без отметки «отправить».
let tracking = false;
let onChange = null;
export function setSyncTracking(on, listener = null) {
  tracking = !!on;
  onChange = on ? listener : null;
}
export const isTracking = () => tracking;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!('indexedDB' in globalThis)) {
      reject(new Error('Браузер не поддерживает IndexedDB — данные негде хранить.'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const s of STORES) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s, { keyPath: 'id' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'key' });
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); location.reload(); };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('База открыта в другой вкладке со старой версией. Закройте другие вкладки.'));
  });
  return dbPromise;
}

function run(storeNames, mode, fn) {
  return open().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(storeNames, mode);
    let result;
    const out = fn(t);
    if (out && 'onsuccess' in out) out.onsuccess = () => { result = out.result; };
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Транзакция прервана'));
  }));
}

const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

function queue(t, store, ids) {
  const o = t.objectStore('outbox');
  const changed_at = new Date().toISOString();
  for (const id of ids) o.put({ key: `${store}/${id}`, store, id, changed_at });
}
const notifyChange = () => { if (tracking && onChange) try { onChange(); } catch (e) { console.error(e); } };

export const db = {
  getAll: (store) => run(store, 'readonly', (t) => t.objectStore(store).getAll()),
  get: (store, key) => run(store, 'readonly', (t) => t.objectStore(store).get(key)),
  put(store, value) { return this.putMany(store, [value]); },
  delete(store, key) {
    const track = tracking && STORES.includes(store);
    return run(track ? [store, 'outbox'] : store, 'readwrite', (t) => {
      t.objectStore(store).delete(key);
      // удаление записи целиком (не мягкое) передаётся «надгробием»
      if (track) t.objectStore('outbox').put({ key: `${store}/${key}`, store, id: key, changed_at: new Date().toISOString(), deleted: true });
    }).then((r) => { if (track) notifyChange(); return r; });
  },
  /** Атомарная запись нескольких строк: либо сохраняются все, либо ни одна */
  putMany(store, rows) {
    const track = tracking && STORES.includes(store);
    return run(track ? [store, 'outbox'] : store, 'readwrite', (t) => {
      const s = t.objectStore(store);
      for (const r of rows) s.put(r);
      if (track) queue(t, store, rows.map((r) => r.id));
    }).then((r) => { if (track) notifyChange(); return r; });
  },
  getMeta: (key) => run('meta', 'readonly', (t) => t.objectStore('meta').get(key)).then((r) => r?.value),
  setMeta(key, value) {
    const track = tracking && SYNC_META.includes(key);
    return run(track ? ['meta', 'outbox'] : 'meta', 'readwrite', (t) => {
      t.objectStore('meta').put({ key, value });
      if (track) queue(t, '_meta', [key]);
    }).then((r) => { if (track) notifyChange(); return r; });
  },

  /**
   * Атомарно заменяет все данные (импорт резервной копии / очистка).
   * Если облако подключено, ставится отметка «полная замена»: при следующей
   * синхронизации облако приводится к состоянию этого устройства.
   */
  replaceAll(data) {
    const all = [...STORES, 'meta', 'outbox'];
    const track = tracking;
    return run(all, 'readwrite', (t) => {
      for (const s of all) t.objectStore(s).clear();
      for (const s of STORES) for (const row of data[s] || []) t.objectStore(s).put(row);
      for (const [key, value] of Object.entries(data.meta || {})) t.objectStore('meta').put({ key, value });
      if (track) t.objectStore('meta').put({ key: 'syncFullReplace', value: new Date().toISOString() });
    }).then((r) => { if (track) notifyChange(); return r; });
  },

  // ---- Для модуля синхронизации ----
  outboxAll: () => run('outbox', 'readonly', (t) => t.objectStore('outbox').getAll()),
  outboxCount: () => run('outbox', 'readonly', (t) => t.objectStore('outbox').count()),
  /** Убирает из очереди отправленные записи — только если с тех пор их не меняли снова */
  async outboxAck(entries) {
    await run('outbox', 'readwrite', (t) => {
      const o = t.objectStore('outbox');
      for (const e of entries) {
        const g = o.get(e.key);
        g.onsuccess = () => { if (g.result && g.result.changed_at === e.changed_at) o.delete(e.key); };
      }
    });
  },
  outboxClear: () => run('outbox', 'readwrite', (t) => t.objectStore('outbox').clear()),
  /** Ставит в очередь все перечисленные записи (используется при подключении устройства) */
  outboxEnqueue: (entries) => run('outbox', 'readwrite', (t) => { const o = t.objectStore('outbox'); for (const e of entries) o.put(e); }),

  /**
   * Применяет изменения из облака одной транзакцией, НЕ ставя их в очередь отправки.
   * rows: [{ store, id, data, deleted }]
   */
  applyRemote(rows) {
    return run([...STORES, 'meta'], 'readwrite', (t) => {
      for (const r of rows) {
        if (r.store === '_meta') {
          if (!SYNC_META.includes(r.id)) continue;
          if (r.deleted) t.objectStore('meta').delete(r.id);
          else t.objectStore('meta').put({ key: r.id, value: r.data });
        } else if (STORES.includes(r.store)) {
          if (r.deleted) t.objectStore(r.store).delete(r.id);
          else t.objectStore(r.store).put(r.data);
        }
      }
    });
  },
  /** Полная замена разделов данными из облака (второе устройство). Настройки, курсы — не трогаются. */
  replaceStoresFromRemote(rows) {
    return run([...STORES, 'meta', 'outbox'], 'readwrite', (t) => {
      for (const s of STORES) t.objectStore(s).clear();
      t.objectStore('outbox').clear();
      for (const k of SYNC_META) t.objectStore('meta').delete(k);
      t.objectStore('meta').put({ key: 'categoriesSeeded', value: true });
      t.objectStore('meta').delete('syncFullReplace');
      for (const r of rows) {
        if (r.deleted) continue;
        if (r.store === '_meta') { if (SYNC_META.includes(r.id)) t.objectStore('meta').put({ key: r.id, value: r.data }); }
        else if (STORES.includes(r.store)) t.objectStore(r.store).put(r.data);
      }
    });
  },
  /** Все локальные записи синхронизируемых разделов */
  async allLocal() {
    const d = await open();
    const t = d.transaction([...STORES, 'meta'], 'readonly');
    const out = [];
    await Promise.all([
      ...STORES.map((s) => reqP(t.objectStore(s).getAll()).then((rows) => { for (const r of rows) out.push({ store: s, id: r.id, data: r }); })),
      ...SYNC_META.map((k) => reqP(t.objectStore('meta').get(k)).then((r) => { if (r) out.push({ store: '_meta', id: k, data: r.value }); })),
    ]);
    return out;
  },
};
