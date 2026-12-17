// Облако SKAI (Supabase): вход, синхронизация между устройствами.
// Без сторонних библиотек: прямые запросы к Auth (GoTrue) и REST (PostgREST).
//
// Модель (local-first):
//  * главное хранилище — устройство (IndexedDB); каждая запись при изменении попадает
//    в очередь outbox (db.js) и отправляется в облако пачками;
//  * другие устройства забирают всё, что новее их курсора (rev);
//  * конфликт решается по времени изменения: побеждает более позднее (на сервере, push_records);
//  * восстановление копии / очистка = «полная замена»: облако приводится к этому устройству.
//
// Ключи: клиент принимает ТОЛЬКО публичный ключ (anon JWT или sb_publishable_…).
// Секретный ключ (service_role / sb_secret_…) отвергается и никуда не сохраняется.
// Сессия (токены входа) хранится в localStorage этого браузера; пароль не хранится.

import { db, setSyncTracking } from './db.js';
import { store } from './store.js';
import { uid } from './util.js';

const CFG_KEY = 'skai-cloud';
const SES_KEY = 'skai-cloud-session';
const BATCH = 200;
const PULL_LIMIT = 1000;
const REV_OVERLAP = 50; // перечитываем последние ревизии — на случай одновременной записи с двух устройств
const AUTO_MS = 60 * 1000;

const read = (k) => { try { return JSON.parse(localStorage.getItem(k)) || null; } catch { return null; } };
const write = (k, v) => (v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)));
const emit = () => store.notify('cloud');

export const getConfig = () => read(CFG_KEY);
const getSession = () => read(SES_KEY);
function saveConfig(patch) {
  const c = { ...(getConfig() || {}), ...patch };
  write(CFG_KEY, c);
  emit();
  return c;
}

// ---------------------------------------------------------------------
// Проект и ключ
// ---------------------------------------------------------------------

function jwtPayload(token) {
  try {
    const p = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(decodeURIComponent(escape(atob(p + '='.repeat((4 - (p.length % 4)) % 4)))));
  } catch { return null; }
}

/** Проверяет адрес проекта и ключ. Принимает только публичный ключ. */
export function validateProject(urlRaw, keyRaw) {
  let url = String(urlRaw || '').trim().replace(/\/+$/, '').replace(/\/(rest|auth)\/v1$/, '');
  const key = String(keyRaw || '').trim();
  if (!/^https:\/\/[a-z0-9]{20}\.supabase\.co$/.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost):54321$/.test(url)) {
    throw new Error('Адрес проекта должен выглядеть так: https://abcdefghijklmnopqrst.supabase.co (Project URL в настройках проекта)');
  }
  if (!key) throw new Error('Вставьте публичный ключ проекта');
  if (/^sb_secret_/.test(key)) throw new Error('Это СЕКРЕТНЫЙ ключ (sb_secret_…). Его нельзя вставлять в приложение. Нужен публичный: sb_publishable_… или anon public.');
  if (!/^sb_publishable_[A-Za-z0-9_-]{10,}$/.test(key)) {
    const role = jwtPayload(key)?.role;
    if (role === 'service_role') throw new Error('Это ключ service_role — он даёт полный доступ к базе в обход защиты. Его нельзя вставлять в приложение. Нужен ключ anon public.');
    if (role !== 'anon') throw new Error('Не похоже на публичный ключ. Нужен «Publishable key» (sb_publishable_…) или «anon public».');
  }
  return { url, key };
}

export function setProject(urlRaw, keyRaw) {
  const { url, key } = validateProject(urlRaw, keyRaw);
  const prev = getConfig();
  write(SES_KEY, null);
  setSyncTracking(false);
  return saveConfig({ url, key, deviceId: prev?.deviceId || uid(), linked: false, cursor: 0, lastSyncAt: null, lastError: null, email: null });
}

/** Отключить облако на этом устройстве. Данные на устройстве остаются. */
export async function forgetProject() {
  await signOut().catch(() => {});
  write(CFG_KEY, null);
  emit();
}

// ---------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------

async function http(url, opts = {}, ms = 15000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, cache: 'no-store', credentials: 'omit', signal: ctrl.signal });
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('сервер не ответил вовремя');
    throw new Error(navigator.onLine === false ? 'нет интернета' : 'нет соединения с облаком');
  } finally {
    clearTimeout(t);
  }
}

const AUTH_ERRORS = [
  [/invalid login credentials/i, 'Неверный email или пароль'],
  [/email not confirmed/i, 'Email не подтверждён — откройте письмо от Supabase и нажмите ссылку'],
  [/already registered|already exists/i, 'Такой пользователь уже есть — нажмите «Войти»'],
  [/password should be at least|weak.?password/i, 'Слишком простой пароль: минимум 8 символов, буквы и цифры'],
  [/rate limit|too many/i, 'Слишком много попыток, подождите минуту'],
  [/invalid api key|no api key/i, 'Неверный ключ проекта'],
  [/signups not allowed/i, 'Регистрация в проекте выключена (Authentication → Sign In / Providers)'],
];
async function errorText(r) {
  let j = null;
  try { j = await r.json(); } catch { /* пусто */ }
  const raw = j?.error_description || j?.msg || j?.message || j?.error || `HTTP ${r.status}`;
  for (const [re, ru] of AUTH_ERRORS) if (re.test(raw)) return ru;
  return String(raw);
}

function cfgOrThrow() {
  const c = getConfig();
  if (!c?.url || !c?.key) throw new Error('Облако не настроено');
  return c;
}

async function authPost(path, body, token) {
  const c = cfgOrThrow();
  const headers = { apikey: c.key, 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const r = await http(`${c.url}/auth/v1${path}`, { method: 'POST', headers, body: JSON.stringify(body || {}) });
  if (!r.ok) {
    const e = new Error(await errorText(r));
    e.status = r.status;
    throw e;
  }
  return r.status === 204 ? null : r.json();
}

function keepSession(j) {
  if (!j?.access_token) return null;
  const s = {
    access_token: j.access_token,
    refresh_token: j.refresh_token,
    expires_at: j.expires_at || Math.floor(Date.now() / 1000) + (j.expires_in || 3600),
    user: { id: j.user?.id, email: j.user?.email },
  };
  write(SES_KEY, s);
  saveConfig({ email: s.user.email });
  return s;
}

// ---------------------------------------------------------------------
// Вход
// ---------------------------------------------------------------------

function checkCreds(email, password) {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim())) throw new Error('Укажите email');
  if (String(password || '').length < 8) throw new Error('Пароль — минимум 8 символов');
}

export async function signUp(email, password) {
  checkCreds(email, password);
  const j = await authPost('/signup', { email: email.trim(), password });
  if (keepSession(j)) return { signedIn: true };
  return { needConfirm: true }; // включено подтверждение email — сессии пока нет
}

export async function signIn(email, password) {
  checkCreds(email, password);
  keepSession(await authPost('/token?grant_type=password', { email: email.trim(), password }));
  return { signedIn: true };
}

let refreshing = null;
async function refresh() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const s = getSession();
    if (!s?.refresh_token) throw new Error('Нужно войти заново');
    try {
      return keepSession(await authPost('/token?grant_type=refresh_token', { refresh_token: s.refresh_token }));
    } catch (e) {
      if (e.status === 400 || e.status === 401 || e.status === 403) {
        write(SES_KEY, null);
        emit();
        throw new Error('Сессия истекла — войдите заново');
      }
      throw e;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

async function accessToken(force = false) {
  const s = getSession();
  if (!s) throw new Error('Войдите в облако');
  if (force || s.expires_at * 1000 < Date.now() + 60_000) return (await refresh()).access_token;
  return s.access_token;
}

/** Выход: синхронизация на этом устройстве останавливается, данные на устройстве остаются */
export async function signOut() {
  const s = getSession();
  setSyncTracking(false);
  await db.outboxClear().catch(() => {});
  write(SES_KEY, null);
  saveConfig({ linked: false, cursor: 0, email: null });
  if (s?.access_token) await authPost('/logout', {}, s.access_token).catch(() => {});
}

// ---------------------------------------------------------------------
// REST
// ---------------------------------------------------------------------

async function api(path, { method = 'GET', body, headers = {}, raw = false } = {}) {
  const c = cfgOrThrow();
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await accessToken(attempt > 0);
    const r = await http(`${c.url}${path}`, {
      method,
      headers: { apikey: c.key, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (r.status === 401 && attempt === 0) continue; // токен устарел — обновим и повторим
    if (!r.ok) throw new Error(await errorText(r));
    if (raw) return r;
    return r.status === 204 ? null : r.json();
  }
  throw new Error('Нет доступа к облаку — войдите заново');
}

/** Запрос к облаку от имени вошедшего пользователя (для модулей вне синхронизации, напр. bank.js) */
export const cloudApi = (path, opts) => api(path, opts);

/** Сколько живых записей в облаке у этого пользователя */
export async function remoteCount() {
  const r = await api('/rest/v1/sync_records?select=id&deleted=eq.false&limit=1', { headers: { Prefer: 'count=exact' }, raw: true });
  const m = /\/(\d+)$/.exec(r.headers.get('content-range') || '');
  return m ? Number(m[1]) : (await r.json()).length;
}

async function pullSince(rev, select = 'store,id,data,deleted,changed_at,rev') {
  const out = [];
  let cur = rev;
  for (;;) {
    const rows = await api(`/rest/v1/sync_records?select=${select}&rev=gt.${cur}&order=rev.asc&limit=${PULL_LIMIT}`);
    out.push(...rows);
    if (rows.length < PULL_LIMIT) break;
    cur = rows[rows.length - 1].rev;
  }
  return out;
}

async function pushRecords(records) {
  const c = cfgOrThrow();
  let applied = 0;
  for (let i = 0; i < records.length; i += BATCH) {
    applied += await api('/rest/v1/rpc/push_records', { method: 'POST', body: { p_records: records.slice(i, i + BATCH), p_device: c.deviceId } });
  }
  return applied;
}

// ---------------------------------------------------------------------
// Синхронизация
// ---------------------------------------------------------------------

/** Сравнение без учёта порядка ключей (jsonb в Postgres хранит ключи в своём порядке) */
function canon(v) {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

async function localRecord(store_, id) {
  if (store_ === '_meta') return db.getMeta(id);
  return db.get(store_, id);
}

let running = null;
let lastStats = null;
export const isSyncing = () => !!running;
export const lastSyncStats = () => lastStats;

export function cloudStatus() {
  const c = getConfig();
  const s = getSession();
  return {
    configured: !!c?.url, url: c?.url || null, signedIn: !!s, email: s?.user?.email || c?.email || null,
    linked: !!c?.linked, lastSyncAt: c?.lastSyncAt || null, lastError: c?.lastError || null, syncing: !!running,
  };
}

/** Одна синхронизация: полная замена (если была) → отправка очереди → получение изменений */
export function syncNow() {
  if (running) return running;
  running = (async () => {
    const stats = { pushed: 0, accepted: 0, pulled: 0, applied: 0, fullReplace: false };
    try {
      const c = cfgOrThrow();
      if (!c.linked) throw new Error('Устройство ещё не подключено к облаку');

      // 1. Полная замена после восстановления копии / очистки
      if (await db.getMeta('syncFullReplace')) {
        stats.fullReplace = true;
        const before = await db.outboxAll();
        const local = await db.allLocal();
        const now = new Date().toISOString();
        const have = new Set(local.map((r) => `${r.store}/${r.id}`));
        const remote = (await pullSince(0, 'store,id,deleted,rev')).filter((r) => !r.deleted);
        const recs = [
          ...local.map((r) => ({ store: r.store, id: r.id, data: r.data, deleted: false, changed_at: now })),
          ...remote.filter((r) => !have.has(`${r.store}/${r.id}`)).map((r) => ({ store: r.store, id: r.id, deleted: true, changed_at: now })),
        ];
        stats.pushed += recs.length;
        stats.accepted += await pushRecords(recs);
        await db.outboxAck(before);
        await db.setMeta('syncFullReplace', null);
      }

      // 2. Отправка очереди
      const entries = await db.outboxAll();
      if (entries.length) {
        const recs = [];
        for (const e of entries) {
          const data = e.deleted ? undefined : await localRecord(e.store, e.id);
          recs.push(data == null
            ? { store: e.store, id: e.id, deleted: true, changed_at: e.changed_at }
            : { store: e.store, id: e.id, data, deleted: false, changed_at: e.changed_at });
        }
        stats.pushed += recs.length;
        stats.accepted += await pushRecords(recs);
        await db.outboxAck(entries);
      }

      // 3. Получение изменений
      const from = Math.max(0, (c.cursor || 0) - REV_OVERLAP);
      const rows = await pullSince(from);
      stats.pulled = rows.length;
      if (rows.length) {
        const pending = new Map((await db.outboxAll()).map((e) => [e.key, e.changed_at]));
        const apply = [];
        for (const r of rows) {
          const loc = pending.get(`${r.store}/${r.id}`);
          if (loc && loc > r.changed_at) continue; // локальное изменение новее — оно уйдёт следующим
          const cur = await localRecord(r.store, r.id);
          if (r.deleted ? cur == null : canon(cur) === canon(r.data)) continue;
          apply.push(r);
        }
        if (apply.length) {
          await db.applyRemote(apply);
          stats.applied = apply.length;
        }
        saveConfig({ cursor: Math.max(c.cursor || 0, ...rows.map((r) => r.rev)) });
        if (apply.length) await store.init(); // перечитать состояние и перерисовать экран
      }
      lastStats = stats;
      saveConfig({ lastSyncAt: new Date().toISOString(), lastError: null });
      return stats;
    } catch (e) {
      saveConfig({ lastError: e.message });
      throw e;
    } finally {
      running = null;
      emit();
    }
  })();
  return running;
}

let timer = null;
function scheduleSoon() {
  clearTimeout(timer);
  timer = setTimeout(() => { if (getSession()) syncNow().catch((e) => console.warn('Облако:', e.message)); }, 1500);
}

/**
 * Подключение этого устройства к облаку после входа.
 *  upload  — облако пустое: отправить все данные этого устройства;
 *  replace — взять данные из облака, данные этого устройства заменяются (второе устройство);
 *  merge   — объединить: при совпадении записей остаётся более новая версия.
 */
export async function linkDevice(mode) {
  cfgOrThrow();
  if (!getSession()) throw new Error('Сначала войдите');
  if (mode === 'replace') {
    const rows = await pullSince(0);
    await db.replaceStoresFromRemote(rows);
    saveConfig({ linked: true, cursor: rows.reduce((m, r) => Math.max(m, r.rev), 0) });
    setSyncTracking(true, scheduleSoon);
    await store.init();
    saveConfig({ lastSyncAt: new Date().toISOString(), lastError: null });
    return { pulled: rows.length };
  }
  const local = await db.allLocal();
  const old = '2000-01-01T00:00:00.000Z';
  await db.outboxEnqueue(local.map((r) => ({
    key: `${r.store}/${r.id}`, store: r.store, id: r.id,
    // при объединении «возраст» записи — её собственное время изменения: новее побеждает
    changed_at: mode === 'upload' ? new Date().toISOString() : (r.data?.updated_at || r.data?.created_at || old),
  })));
  saveConfig({ linked: true, cursor: 0 });
  setSyncTracking(true, scheduleSoon);
  return syncNow();
}

export async function pendingCount() {
  return getConfig()?.linked ? db.outboxCount() : 0;
}

/** Вызывается до store.init(): если устройство подключено, изменения сразу пишутся в очередь */
export function initCloudTracking() {
  if (getConfig()?.linked) setSyncTracking(true, scheduleSoon);
}

/** Автосинхронизация: при запуске, при возврате в приложение, раз в минуту и после изменений */
export function startCloudSync() {
  const tick = () => {
    const c = getConfig();
    if (!c?.linked || !getSession() || document.visibilityState !== 'visible' || navigator.onLine === false) return;
    syncNow().catch((e) => console.warn('Облако:', e.message));
  };
  tick();
  setInterval(tick, AUTO_MS);
  document.addEventListener('visibilitychange', tick);
  window.addEventListener('online', tick);
}
