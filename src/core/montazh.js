// Интеграция с сайтом учёта монтажа (skywhylone-coder.github.io/montazh,
// база Supabase «video-counter»).
//
// ТОЛЬКО ЧТЕНИЕ. Используются ровно два GET-запроса:
//   1) страница сайта — чтобы взять адрес базы, публичный anon-ключ и цену ролика
//      (ключ сайт и так отдаёт каждому посетителю; в коде SKAI он не хранится);
//   2) GET /rest/v1/docs?select=path,data — тот же запрос, которым сайт читает данные.
// Функции записи сайта (put_doc, patch_doc, del_doc, пароль редактора) не вызываются
// и не поддерживаются этим модулем в принципе.
//
// Ролики и периоды копируются в локальную базу SKAI по их ID с сайта — повторная
// синхронизация обновляет записи, а не создаёт дубли. Что исчезло с сайта, не
// стирается: помечается gone_at, история сохраняется.
//
// Три состояния денег — строго раздельно:
//   earned   — заработано за смонтированные ролики (ролики × цена), это не деньги;
//   expected — период закончился, выплата ожидается (тоже не деньги, в балансы не входит);
//   received — выплата сопоставлена с реальной операцией-доходом на счёте.

import { store } from './store.js';
import { db } from './db.js';
import { uid, nowIso } from './util.js';
import { convert, formatMoney } from './money.js';

export const SITE_URL = 'https://skywhylone-coder.github.io/montazh/';
export const DEFAULT_PRICE_RUB = 750; // если цену на странице сайта найти не удалось
const DAY = 864e5;
const STALE_MS = 5 * 60 * 1000;
const AUTO_MS = 10 * 60 * 1000;

/** Рубли для отображения: целые суммы без «,00» */
export const fmtRub = (minor) => formatMoney(minor, 'RUB').replace(/,00(?= ₽)/, '');

const cleanText = (s, max) => String(s ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);

async function fetchWithTimeout(url, opts = {}, ms = 12000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { ...opts, method: 'GET', cache: 'no-store', credentials: 'omit', signal: ctrl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('сервер не ответил вовремя');
    throw e;
  } finally {
    clearTimeout(t);
  }
}

function jwtRole(key) {
  try {
    const p = key.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(p + '='.repeat((4 - (p.length % 4)) % 4))).role;
  } catch { return null; }
}

/** Разбор страницы сайта: адрес базы, публичный ключ, цена ролика */
export function parseSitePage(html) {
  const url = html.match(/SB_URL\s*=\s*['"]([^'"]+)['"]/)?.[1];
  const key = html.match(/SB_KEY\s*=\s*['"]([^'"]+)['"]/)?.[1];
  const priceRaw = Number(html.match(/\bPRICE\s*=\s*(\d+(?:\.\d+)?)/)?.[1]);
  if (!url || !/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url)) throw new Error('на странице сайта не найден адрес базы — возможно, сайт изменился');
  if (!key) throw new Error('на странице сайта не найден публичный ключ базы');
  // Защита: работаем только с публичным ключом. Служебный ключ использовать нельзя.
  if (jwtRole(key) !== 'anon') throw new Error('ключ на странице сайта не публичный (anon) — синхронизация остановлена');
  const price = priceRaw > 0 && priceRaw < 1e6 ? priceRaw : null;
  return { url, key, price };
}

/**
 * Разбор строк таблицы docs в понятную структуру.
 * cfg/main: { period:{id,start,end}, past:[{id,start,end}], clients:[{id,name}] }
 * items/<id>: { client, ts, period, title, hidden? }
 */
export function parseDocs(rows) {
  if (!Array.isArray(rows)) throw new Error('база вернула неожиданный ответ');
  const cfg = rows.find((r) => r.path === 'cfg/main')?.data;
  if (!cfg || !cfg.period?.id || !Number.isFinite(cfg.period.start)) throw new Error('в базе нет настроек периода (cfg/main) — формат сайта изменился');
  const pEnd = (p) => (Number.isFinite(p.end) ? p.end : p.start + 13 * DAY); // как на сайте
  const periods = [
    ...(Array.isArray(cfg.past) ? cfg.past : []).filter((p) => p?.id && Number.isFinite(p.start)).map((p) => ({ id: String(p.id), start: p.start, end: pEnd(p), current: false })),
    { id: String(cfg.period.id), start: cfg.period.start, end: pEnd(cfg.period), current: true },
  ];
  const clients = {};
  for (const c of Array.isArray(cfg.clients) ? cfg.clients : []) if (c?.id) clients[c.id] = cleanText(c.name || c.id, 60);
  const items = [];
  for (const r of rows) {
    if (typeof r.path !== 'string' || !r.path.startsWith('items/') || !r.data) continue;
    const d = r.data;
    const id = r.path.slice(6);
    if (!id || !d.period) continue;
    items.push({
      id, period: String(d.period), client: String(d.client || ''),
      ts: Number.isFinite(d.ts) ? d.ts : null, title: cleanText(d.title, 140), hidden: !!d.hidden,
    });
  }
  return { periods, items, clients };
}

/** Чистая функция слияния снимка с сохранёнными данными. Возвращает строки для записи и статистику. */
export function mergeSnapshot({ items: oldItems, periods: oldPeriods }, snap, price, ts = nowIso()) {
  const stats = { items: snap.items.length, newItems: 0, changedItems: 0, goneItems: 0, newPeriods: 0, closedPeriods: 0 };
  const putPeriods = [];
  const putItems = [];
  const seenP = new Set(snap.periods.map((p) => p.id));
  const oldP = new Map(oldPeriods.map((p) => [p.id, p]));
  for (const p of snap.periods) {
    const o = oldP.get(p.id);
    const status = p.current ? 'current' : 'closed';
    const row = {
      id: p.id,
      start: new Date(p.start).toISOString(),
      end: new Date(p.end).toISOString(),
      status,
      // текущий период берёт цену с сайта; у закрытого остаётся цена на момент закрытия
      price_rub: status === 'current' || !o ? price : o.price_rub,
      first_seen_at: o?.first_seen_at || ts,
      closed_at: status === 'closed' ? (o?.closed_at || (o ? ts : null)) : null,
      gone_at: null,
      updated_at: o?.updated_at || ts,
    };
    if (!o) stats.newPeriods++;
    else if (o.status === 'current' && status === 'closed') stats.closedPeriods++;
    const changed = !o || ['start', 'end', 'status', 'price_rub', 'gone_at'].some((k) => o[k] !== row[k]);
    if (changed) putPeriods.push({ ...row, updated_at: ts });
  }
  for (const o of oldPeriods) {
    if (!seenP.has(o.id) && !o.gone_at) putPeriods.push({ ...o, gone_at: ts, updated_at: ts });
  }

  const oldI = new Map(oldItems.map((i) => [i.id, i]));
  const seenI = new Set();
  for (const it of snap.items) {
    seenI.add(it.id);
    const o = oldI.get(it.id);
    const row = {
      id: it.id, period_id: it.period, client_id: it.client, client: snap.clients[it.client] || it.client,
      title: it.title, ts: it.ts ? new Date(it.ts).toISOString() : (o?.ts || ts), hidden: it.hidden,
      first_seen_at: o?.first_seen_at || ts, gone_at: null, updated_at: o?.updated_at || ts,
    };
    if (!o) { stats.newItems++; putItems.push({ ...row, updated_at: ts }); continue; }
    if (['period_id', 'client_id', 'client', 'title', 'ts', 'hidden', 'gone_at'].some((k) => o[k] !== row[k])) {
      stats.changedItems++;
      putItems.push({ ...row, updated_at: ts });
    }
  }
  for (const o of oldItems) {
    if (!seenI.has(o.id) && !o.gone_at) { stats.goneItems++; putItems.push({ ...o, gone_at: ts, updated_at: ts }); }
  }
  return { putPeriods, putItems, stats };
}

async function saveMeta(patch) {
  const next = { enabled: true, dismissed: [], ...(store.state.montazhSync || {}), ...patch };
  await db.setMeta('montazhSync', next);
  store.state.montazhSync = next;
}

let running = null;

/** Синхронизация с сайтом (только чтение). Повторный вызов во время работы ждёт текущий. */
export function syncMontazh({ fetchImpl } = {}) {
  if (running) return running;
  running = (async () => {
    const started = nowIso();
    try {
      const get = fetchImpl || fetchWithTimeout;
      const html = await (await get(SITE_URL + '?skai=' + Date.now())).text();
      const site = parseSitePage(html);
      const headers = { apikey: site.key, Authorization: 'Bearer ' + site.key, Accept: 'application/json' };
      const rows = await (await get(`${site.url}/rest/v1/docs?select=path,data`, { headers })).json();
      const snap = parseDocs(rows);
      const price = site.price ?? DEFAULT_PRICE_RUB;
      const { putPeriods, putItems, stats } = mergeSnapshot({ items: store.state.montazh_items, periods: store.state.montazh_periods }, snap, price, started);
      if (putPeriods.length) await db.putMany('montazh_periods', putPeriods);
      if (putItems.length) await db.putMany('montazh_items', putItems);
      for (const r of putPeriods) store._upsert('montazh_periods', r);
      for (const r of putItems) store._upsert('montazh_items', r);
      await saveMeta({ lastSyncAt: started, lastOkAt: started, lastError: null, price, priceFromSite: site.price != null, lastStats: stats });
      return stats;
    } catch (e) {
      const msg = e?.message === 'Failed to fetch' ? 'нет соединения с сайтом или базой' : (e?.message || String(e));
      await saveMeta({ lastSyncAt: started, lastError: msg });
      throw new Error('Не удалось обновить данные монтажа: ' + msg);
    } finally {
      running = null;
      store.notify('montazh'); // уже после завершения — чтобы экран не показывал «обновляю…»
    }
  })();
  return running;
}

export const isSyncing = () => !!running;

/** Автообновление: при запуске, при возврате на вкладку и раз в 10 минут, пока приложение открыто */
export function startMontazhAutoSync() {
  const tick = (force) => {
    const s = store.state.montazhSync;
    if (s && s.enabled === false) return;
    if (!navigator.onLine) return;
    if (!force && s?.lastSyncAt && Date.now() - new Date(s.lastSyncAt).getTime() < STALE_MS) return;
    syncMontazh().catch((e) => console.warn(e.message));
  };
  tick(false);
  setInterval(() => { if (document.visibilityState === 'visible') tick(true); }, AUTO_MS);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') tick(false); });
  window.addEventListener('online', () => tick(false));
}

export async function setMontazhEnabled(enabled) {
  await saveMeta({ enabled: !!enabled });
  store.notify('montazh');
}

// =====================================================================
// Расчёты (всё из сохранённых роликов; ожидаемое — не деньги)
// =====================================================================

/**
 * Учитывается ли ролик в заработке: не скрыт и не удалён с сайта. Исключение — ролик
 * пропал вместе со всем своим периодом (архив стёрли на сайте): тогда это сохранённая
 * история, она учитывается. Ролик, удалённый раньше периода, остаётся удалённым.
 */
function countable(item, periodsById) {
  if (item.hidden) return false;
  if (!item.gone_at) return true;
  const pGone = periodsById.get(item.period_id)?.gone_at;
  return !!pGone && item.gone_at >= pGone;
}

const rub = (count, price) => Math.round(count * price * 100); // в копейках

/**
 * Действующие сопоставления: операция существует и это доход. Если операцию удалили,
 * период снова становится «ожидается выплата». Если после восстановления операции
 * период оказался привязан дважды — действует более новая привязка.
 */
export function liveMatches() {
  const claimed = new Set();
  const out = [];
  const list = store.state.montazh_matches
    .filter((m) => !m.deleted_at && store.getTransaction(m.transaction_id)?.kind === 'income')
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  for (const m of list) {
    if (m.period_ids.some((id) => claimed.has(id))) continue;
    m.period_ids.forEach((id) => claimed.add(id));
    out.push(m);
  }
  return out;
}
function matchByPeriod() {
  const map = new Map();
  for (const m of liveMatches()) for (const id of m.period_ids) map.set(id, m);
  return map;
}

/** Периоды с расчётами, новые сверху */
export function montazhPeriods(now = new Date()) {
  const periodsById = new Map(store.state.montazh_periods.map((p) => [p.id, p]));
  const byPeriod = new Map();
  for (const it of store.state.montazh_items) {
    if (!countable(it, periodsById)) continue;
    if (!byPeriod.has(it.period_id)) byPeriod.set(it.period_id, []);
    byPeriod.get(it.period_id).push(it);
  }
  const matches = matchByPeriod();
  return store.state.montazh_periods.map((p) => {
    const items = (byPeriod.get(p.id) || []).sort((a, b) => a.ts.localeCompare(b.ts));
    const earned = rub(items.length, p.price_rub);
    const ended = p.status === 'closed' || new Date(p.end).getTime() < now.getTime();
    const match = matches.get(p.id) || null;
    const state = match ? 'received' : !ended ? 'accruing' : items.length ? 'expected' : 'empty';
    const clients = {};
    for (const it of items) clients[it.client] = (clients[it.client] || 0) + 1;
    return { ...p, items, count: items.length, earned, ended, state, match, clients };
  }).sort((a, b) => b.start.localeCompare(a.start));
}

/** Ролики и заработок по календарным месяцам (по дате ролика) */
export function montazhMonth(y, m) {
  const periodsById = new Map(store.state.montazh_periods.map((p) => [p.id, p]));
  const from = new Date(y, m, 1).getTime();
  const to = new Date(y, m + 1, 1).getTime();
  let count = 0;
  let earned = 0;
  for (const it of store.state.montazh_items) {
    const t = new Date(it.ts).getTime();
    if (t < from || t >= to || !countable(it, periodsById)) continue;
    count++;
    earned += rub(1, periodsById.get(it.period_id)?.price_rub ?? DEFAULT_PRICE_RUB);
  }
  return { y, m, count, earned };
}

export function montazhSummary(now = new Date()) {
  const periods = montazhPeriods(now);
  const current = periods.find((p) => p.status === 'current' && !p.gone_at) || null;
  const expected = periods.filter((p) => p.state === 'expected');
  const received = periods.filter((p) => p.state === 'received');
  const rates = store.state.rates?.values;
  const toUzs = (minorRub) => convert(minorRub, 'RUB', 'UZS', rates);
  let receivedUzs = 0;
  for (const m of liveMatches()) {
    const t = store.getTransaction(m.transaction_id);
    receivedUzs += convert(t.amount, t.currency, 'UZS', rates);
  }
  return {
    periods, current, expected, received,
    expectedRub: expected.reduce((s, p) => s + p.earned, 0),
    receivedUzs,
    month: montazhMonth(now.getFullYear(), now.getMonth()),
    toUzs,
    hasData: store.state.montazh_periods.length > 0,
  };
}

// =====================================================================
// Сопоставление выплат с реальными поступлениями
// =====================================================================

/** Категория дохода «Монтаж роликов», если она есть */
export function montageCategory() {
  return store.liveCategories('income').find((c) => c.name === 'Монтаж роликов') || null;
}

/** Доходы, которые можно привязать к выплате: не переводы от людей и ещё не привязанные */
export function matchableIncomes(now = new Date(), days = 120) {
  const used = new Set(liveMatches().map((m) => m.transaction_id));
  const since = now.getTime() - days * DAY;
  return store.liveTransactions()
    .filter((t) => t.kind === 'income' && !used.has(t.id) && new Date(t.date).getTime() >= since && !store.getCategory(t.category_id)?.is_p2p)
    .sort((a, b) => b.date.localeCompare(a.date));
}

function checkPeriods(periodIds, ignoreMatchId = null) {
  if (!Array.isArray(periodIds) || !periodIds.length) throw new Error('Выберите период выплаты');
  const all = montazhPeriods();
  return periodIds.map((id) => {
    const p = all.find((x) => x.id === id);
    if (!p) throw new Error('Период не найден');
    if (!p.ended) throw new Error('Период ещё идёт — выплату за него пока сопоставлять рано');
    if (p.match && p.match.id !== ignoreMatchId) throw new Error(`Период ${fmtRange(p)} уже сопоставлен с выплатой`);
    return p;
  });
}

const fmtRange = (p) => `${new Date(p.start).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' })}–${new Date(p.end).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' })}`;
export { fmtRange };

/** Привязывает существующий доход к одному или нескольким периодам */
export async function matchPayout({ period_ids, transaction_id }) {
  const t = store.getTransaction(transaction_id);
  if (!t || t.kind !== 'income') throw new Error('Выберите операцию-доход');
  if (liveMatches().some((m) => m.transaction_id === t.id)) throw new Error('Эта операция уже привязана к другой выплате');
  const ps = checkPeriods(period_ids);
  const ts = nowIso();
  const row = {
    id: uid(), period_ids: ps.map((p) => p.id), transaction_id: t.id,
    expected_rub: ps.reduce((s, p) => s + p.earned, 0), count: ps.reduce((s, p) => s + p.count, 0),
    created_at: ts, updated_at: ts, deleted_at: null,
  };
  await db.put('montazh_matches', row);
  store._upsert('montazh_matches', row);
  store.notify('montazh');
  return row;
}

/** Записывает поступление зарплаты на счёт (реальная операция-доход) и сразу привязывает к периодам */
export async function recordPayout({ period_ids, account_id, amount, date, note }) {
  checkPeriods(period_ids); // проверяем до создания операции
  const cat = montageCategory();
  const ps = montazhPeriods().filter((p) => period_ids.includes(p.id));
  const tx = await store.saveTransaction({
    kind: 'income', account_id, amount, date, category_id: cat?.id || null,
    payee: 'Выплата за монтаж', note: note || `Периоды: ${ps.map(fmtRange).join(', ')}`, source: 'montazh',
  });
  return matchPayout({ period_ids, transaction_id: tx.id });
}

export async function unmatchPayout(matchId) {
  const m = store.state.montazh_matches.find((x) => x.id === matchId && !x.deleted_at);
  if (!m) throw new Error('Сопоставление не найдено');
  const ts = nowIso();
  const row = { ...m, deleted_at: ts, updated_at: ts };
  await db.put('montazh_matches', row);
  store._upsert('montazh_matches', row);
  store.notify('montazh');
  return row;
}

/**
 * Подсказки «похоже на выплату»: доход после окончания периода(ов), сумма в рублях
 * по текущему курсу в пределах ±tol от ожидаемой. Только подсказка — привязывает пользователь.
 * Проверяются 1–3 подряд идущих ожидающих периода (выплату могли задержать и объединить).
 */
export function payoutSuggestions(now = new Date(), tol = 0.1) {
  const rates = store.state.rates?.values;
  if (!rates?.RUB) return [];
  const dismissed = new Set(store.state.montazhSync?.dismissed || []);
  const expected = montazhPeriods(now).filter((p) => p.state === 'expected').sort((a, b) => a.start.localeCompare(b.start));
  if (!expected.length) return [];
  // все пары «доход ↔ группа периодов» в допуске; затем самые близкие по сумме, без пересечений
  const pairs = [];
  for (const t of matchableIncomes(now)) {
    const gotRub = convert(t.amount, t.currency, 'RUB', rates);
    const tTime = new Date(t.date).getTime();
    for (let i = 0; i < expected.length; i++) {
      for (let n = 1; n <= 3 && i + n <= expected.length; n++) {
        const group = expected.slice(i, i + n);
        const endT = new Date(group[group.length - 1].end).getTime();
        if (tTime < endT - DAY || tTime > endT + 35 * DAY) continue;
        const exp = group.reduce((s, p) => s + p.earned, 0);
        const diff = Math.abs(gotRub - exp) / exp;
        const key = `${t.id}:${group.map((p) => p.id).join(',')}`;
        if (diff <= tol && !dismissed.has(key)) pairs.push({ key, tx: t, periods: group, expectedRub: exp, gotRub, diff });
      }
    }
  }
  pairs.sort((a, b) => a.diff - b.diff || b.periods.length - a.periods.length);
  const out = [];
  const usedP = new Set();
  const usedT = new Set();
  for (const p of pairs) {
    if (usedT.has(p.tx.id) || p.periods.some((x) => usedP.has(x.id))) continue;
    usedT.add(p.tx.id);
    p.periods.forEach((x) => usedP.add(x.id));
    out.push({ ...p, diffPct: Math.round(((p.gotRub - p.expectedRub) / p.expectedRub) * 1000) / 10 });
  }
  return out.sort((a, b) => b.tx.date.localeCompare(a.tx.date));
}

export async function dismissSuggestion(key) {
  const list = [...new Set([...(store.state.montazhSync?.dismissed || []), key])];
  await saveMeta({ dismissed: list });
  store.notify('montazh');
}
