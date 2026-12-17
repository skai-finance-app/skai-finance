// Расчёты аналитики. Все цифры строятся только из сохранённых операций.
// Суммы в других валютах пересчитываются в валюту отображения по текущему
// курсу (исторические курсы пока не хранятся).

import { store } from './store.js';
import { convert } from './money.js';

const DAY = 864e5;

export const MONTHS = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];
export const MONTHS_SHORT = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

export const daysInMonth = (y, m) => new Date(y, m + 1, 0).getDate();
export const monthStart = (y, m) => new Date(y, m, 1).getTime();

/** Сдвиг месяца: shiftMonth(2026, 0, -1) → { y: 2025, m: 11 } */
export function shiftMonth(y, m, delta) {
  const d = new Date(y, m + delta, 1);
  return { y: d.getFullYear(), m: d.getMonth() };
}

/**
 * Итоги за интервал [from, to).
 * income — все доходы; earned — доходы без «переводов от людей»;
 * expense — покупки и услуги; p2p — переводы людям; переводы между своими
 * счетами не входят никуда, только счётчик transfers.
 */
export function aggregate(from, to, currency = store.state.settings.displayCurrency) {
  const rates = store.state.rates?.values;
  const r = {
    currency, income: 0, earned: 0, p2pIn: 0, expense: 0, p2p: 0, transfers: 0,
    count: 0, noRate: 0, byCat: new Map(), byPerson: new Map(), expenseDays: new Set(),
  };
  for (const t of store.state.transactions) {
    if (t.deleted_at) continue;
    const ms = new Date(t.date).getTime();
    if (ms < from || ms >= to) continue;
    if (t.kind === 'transfer') { if (t.direction === 'out') r.transfers++; continue; }
    const v = convert(t.amount, t.currency, currency, rates);
    if (Number.isNaN(v)) { r.noRate++; continue; }
    r.count++;
    if (t.kind === 'income') {
      r.income += v;
      if (store.getCategory(t.category_id)?.is_p2p) r.p2pIn += v; else r.earned += v;
    } else if (t.kind === 'p2p') {
      r.p2p += v;
      const name = (t.payee || '').trim() || 'Без имени';
      const key = name.toLowerCase();
      const p = r.byPerson.get(key) || { name, sum: 0, count: 0, last: 0 };
      p.sum += v; p.count++;
      if (ms >= p.last) { p.last = ms; p.name = name; } // имя — как в самой свежей операции
      r.byPerson.set(key, p);
    } else {
      r.expense += v;
      const c = store.getCategory(t.category_id);
      const parent = c?.parent_id ? store.getCategory(c.parent_id) : c;
      const key = parent?.id || 'none';
      const g = r.byCat.get(key) || { id: parent?.id || null, name: parent?.name || 'Без категории', icon: parent?.icon || '🏷️', sum: 0, count: 0, children: new Map() };
      g.sum += v; g.count++;
      if (c && c.parent_id) {
        const ch = g.children.get(c.id) || { id: c.id, name: c.name, icon: c.icon, sum: 0 };
        ch.sum += v;
        g.children.set(c.id, ch);
      }
      r.byCat.set(key, g);
    }
  }
  r.net = r.income - r.expense - r.p2p;
  return r;
}

export function monthAggregate(y, m, currency) {
  const s = shiftMonth(y, m, 1);
  return aggregate(monthStart(y, m), monthStart(s.y, s.m), currency);
}

/** Ряд по месяцам (старые → новые), n месяцев, заканчивая месяцем (y, m) */
export function monthlySeries(y, m, n, currency) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const k = shiftMonth(y, m, -i);
    const a = monthAggregate(k.y, k.m, currency);
    out.push({ y: k.y, m: k.m, label: `${MONTHS_SHORT[k.m]}${k.m === 0 || i === n - 1 ? ' ' + String(k.y).slice(2) : ''}`, full: `${MONTHS[k.m]} ${k.y}`, income: a.income, expense: a.expense, p2p: a.p2p, net: a.net });
  }
  return out;
}

/** Есть ли вообще операции до указанного момента (для честного прогноза) */
function hasDataBefore(ms) {
  return store.state.transactions.some((t) => !t.deleted_at && t.kind !== 'transfer' && new Date(t.date).getTime() < ms);
}

/**
 * Прогноз расходов (покупки и услуги) до конца текущего месяца.
 * Средний расход в день = в начале месяца больше опираемся на прошлые 3 месяца
 * (если есть данные), к 10-му числу — уже только на текущий месяц.
 * Переводы людям не прогнозируются (они нерегулярные), показываются по факту.
 */
export function forecastCurrentMonth(currency = store.state.settings.displayCurrency, now = new Date()) {
  const y = now.getFullYear(), m = now.getMonth();
  const D = daysInMonth(y, m);
  const elapsed = now.getDate(); // сегодняшний день считаем прошедшим
  const remaining = D - elapsed;
  const from = monthStart(y, m);
  const cur = aggregate(from, now.getTime() + 1, currency);
  const rateNow = cur.expense / elapsed;

  // история: до 3 полных предыдущих месяцев, только если в них были операции
  let histSum = 0, histDays = 0, histMonths = 0;
  for (let i = 1; i <= 3; i++) {
    const k = shiftMonth(y, m, -i);
    const s = shiftMonth(k.y, k.m, 1);
    if (!hasDataBefore(monthStart(s.y, s.m)) ) break;
    const a = aggregate(monthStart(k.y, k.m), monthStart(s.y, s.m), currency);
    if (!a.count) continue;
    histSum += a.expense; histDays += daysInMonth(k.y, k.m); histMonths++;
  }
  const rateHist = histDays ? histSum / histDays : null;
  const w = Math.min(elapsed / 10, 1);
  const daily = rateHist == null ? rateNow : w * rateNow + (1 - w) * rateHist;
  const projectedRest = Math.round(daily * remaining);
  const projected = cur.expense + projectedRest;

  let method;
  if (rateHist == null) method = `по средним тратам этого месяца (${elapsed} дн.)`;
  else if (w >= 1) method = `по средним тратам этого месяца (${elapsed} дн.)`;
  else method = `по тратам этого месяца и среднему за ${histMonths} прошл. мес.`;

  return {
    y, m, D, elapsed, remaining,
    spent: cur.expense, p2p: cur.p2p, income: cur.income,
    daily: Math.round(daily), projectedRest, projected,
    // сколько останется из доходов месяца, если траты пойдут по прогнозу
    leftAfterForecast: cur.income - projected - cur.p2p,
    lowConfidence: rateHist == null && elapsed < 7,
    method,
    hasAny: cur.count > 0 || rateHist != null,
  };
}

/** Тот же отрезок дней в предыдущем месяце (1..N), чтобы сравнение было честным */
export function samePeriodPrev(y, m, uptoDay, currency) {
  const p = shiftMonth(y, m, -1);
  const day = Math.min(uptoDay, daysInMonth(p.y, p.m));
  return aggregate(monthStart(p.y, p.m), new Date(p.y, p.m, day + 1).getTime(), currency);
}

/** Изменение в процентах; null, если сравнивать не с чем */
export function deltaPct(cur, prev) {
  if (!prev) return cur ? null : 0;
  return Math.round(((cur - prev) / Math.abs(prev)) * 100);
}

export { DAY };
