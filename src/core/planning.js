// Этап 5: цели накоплений, бюджеты по категориям, подписки и регулярные платежи.
// Все записи сначала сохраняются в IndexedDB, потом попадают в память (как в store.js).
// Удаление мягкое (deleted_at) — для будущей синхронизации.
//
// Доход пользователя нестабильный (монтаж роликов), поэтому фиксированный доход
// нигде не закладывается: используются только реальные поступления, а все
// прогнозы помечаются как приблизительные.

import { store } from './store.js';
import { db } from './db.js';
import { uid, nowIso } from './util.js';
import { CURRENCY_CODES, CURRENCIES, convert } from './money.js';
import { aggregate, monthAggregate, shiftMonth, daysInMonth, monthStart } from './analytics.js';

const DAY = 864e5;
const MAX_AMOUNT = 1e15;
const pad = (n) => String(n).padStart(2, '0');

// ---------- Даты (yyyy-mm-dd в местном времени) ----------
export const ymd = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const ym = (y, m) => `${y}-${pad(m + 1)}`;
export function parseYmd(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return null;
  const [y, m, d] = s.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d ? date : null;
}
const today0 = (now = new Date()) => new Date(now.getFullYear(), now.getMonth(), now.getDate());
/** Разница в днях между датами (b − a), по календарным дням */
export const daysBetween = (a, b) => Math.round((today0(b) - today0(a)) / DAY);

function checkAmount(v, label) {
  if (!Number.isInteger(v) || v <= 0) throw new Error(`${label}: укажите сумму больше нуля`);
  if (v > MAX_AMOUNT) throw new Error(`${label}: слишком большая сумма`);
}
const cleanText = (s, max) => String(s ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
/** Округление вверх до минимальной единицы валюты (у сума — до целого сума) */
function ceilUnit(minor, currency) {
  const unit = 10 ** (2 - (CURRENCIES[currency]?.decimals ?? 2));
  return Math.ceil(minor / unit) * unit;
}

async function save(storeName, rows) {
  const list = Array.isArray(rows) ? rows : [rows];
  await db.putMany(storeName, list);
  for (const r of list) store._upsert(storeName, r);
  store.notify(storeName);
}

// =====================================================================
// Нестабильный доход: статистика только по фактическим поступлениям
// =====================================================================

/**
 * Доход за последние n полных месяцев (без «переводов от людей»).
 * Учитываются только месяцы, начиная с первого месяца, где вообще есть операции,
 * чтобы пустые месяцы «до начала учёта» не занижали среднее.
 */
export function incomeStats(currency = store.state.settings.displayCurrency, now = new Date(), n = 3) {
  const first = store.liveTransactions().filter((t) => t.kind !== 'transfer').reduce((min, t) => Math.min(min, new Date(t.date).getTime()), Infinity);
  const months = [];
  for (let i = 1; i <= n; i++) {
    const k = shiftMonth(now.getFullYear(), now.getMonth(), -i);
    const next = shiftMonth(k.y, k.m, 1);
    if (monthStart(next.y, next.m) <= first) break; // месяц целиком до начала учёта
    months.push({ ...k, earned: monthAggregate(k.y, k.m, currency).earned });
  }
  const cur = monthAggregate(now.getFullYear(), now.getMonth(), currency);
  if (!months.length) return { currency, months: 0, avg: null, min: null, max: null, thisMonth: cur.earned, thisMonthAll: cur.income };
  const vals = months.map((x) => x.earned);
  return {
    currency, months: months.length,
    avg: Math.round(vals.reduce((a, b) => a + b, 0) / vals.length),
    min: Math.min(...vals), max: Math.max(...vals),
    thisMonth: cur.earned, thisMonthAll: cur.income, list: months,
  };
}

// =====================================================================
// Цели накоплений
// =====================================================================

export const GOAL_ICONS = ['🎯', '💻', '📱', '🚗', '🏠', '✈️', '🎓', '💍', '🛡️', '🎁', '📷', '🎧'];

export function liveGoals() {
  return store.state.goals.filter((g) => !g.deleted_at)
    .sort((a, b) => (a.archived ? 1 : 0) - (b.archived ? 1 : 0) || (a.deadline || '9999').localeCompare(b.deadline || '9999') || a.created_at.localeCompare(b.created_at));
}
export const getGoal = (id) => store.state.goals.find((g) => g.id === id && !g.deleted_at) || null;
export function goalEntries(goalId) {
  return store.state.goal_entries.filter((e) => e.goal_id === goalId && !e.deleted_at)
    .sort((a, b) => b.date.localeCompare(a.date) || b.created_at.localeCompare(a.created_at));
}
export const goalSaved = (goalId) => goalEntries(goalId).reduce((s, e) => s + e.amount, 0);

export async function saveGoal(input) {
  const name = cleanText(input.name, 60);
  if (!name) throw new Error('Укажите название цели');
  if (!CURRENCY_CODES.includes(input.currency)) throw new Error('Неизвестная валюта');
  checkAmount(input.target, 'Сумма цели');
  let deadline = input.deadline || null;
  if (deadline && !parseYmd(deadline)) throw new Error('Некорректная дата срока');
  const existing = input.id ? getGoal(input.id) : null;
  if (input.id && !existing) throw new Error('Цель не найдена');
  if (!existing && deadline && parseYmd(deadline) < today0()) throw new Error('Срок цели уже прошёл — выберите будущую дату');
  if (existing && existing.currency !== input.currency && goalEntries(existing.id).length) {
    throw new Error('Нельзя сменить валюту цели, у которой уже есть пополнения');
  }
  const ts = nowIso();
  const row = {
    id: existing?.id || uid(),
    name,
    target: input.target,
    currency: input.currency,
    deadline,
    icon: GOAL_ICONS.includes(input.icon) ? input.icon : existing?.icon || GOAL_ICONS[0],
    note: cleanText(input.note, 300),
    // заметка-план для будущего AI-помощника (этап 8) — хранится вместе с целью
    ai_plan: existing?.ai_plan ?? null,
    archived: existing?.archived ?? false,
    created_at: existing?.created_at || ts,
    updated_at: ts,
    deleted_at: null,
  };
  await save('goals', row);
  return row;
}

export async function setGoalArchived(id, archived) {
  const g = getGoal(id);
  if (!g) throw new Error('Цель не найдена');
  await save('goals', { ...g, archived: !!archived, updated_at: nowIso() });
}

export async function deleteGoal(id) {
  const g = getGoal(id);
  if (!g) throw new Error('Цель не найдена');
  const ts = nowIso();
  const entries = goalEntries(id).map((e) => ({ ...e, deleted_at: ts, updated_at: ts }));
  if (entries.length) await db.putMany('goal_entries', entries);
  for (const e of entries) store._upsert('goal_entries', e);
  await save('goals', { ...g, deleted_at: ts, updated_at: ts });
  return { goalId: id, entryIds: entries.map((e) => e.id) };
}
export async function restoreGoal({ goalId, entryIds }) {
  const g = store.state.goals.find((x) => x.id === goalId);
  if (!g) throw new Error('Цель не найдена');
  const ts = nowIso();
  const entries = store.state.goal_entries.filter((e) => entryIds.includes(e.id)).map((e) => ({ ...e, deleted_at: null, updated_at: ts }));
  if (entries.length) await db.putMany('goal_entries', entries);
  for (const e of entries) store._upsert('goal_entries', e);
  await save('goals', { ...g, deleted_at: null, updated_at: ts });
}

/**
 * Пополнение (amount > 0) или снятие (amount < 0) с цели. Это отметка «отложено»:
 * деньги остаются на ваших счетах, поэтому пополнение цели — не расход и
 * балансы счетов не меняет.
 */
export async function saveGoalEntry(input) {
  const g = getGoal(input.goal_id);
  if (!g) throw new Error('Цель не найдена');
  if (!Number.isInteger(input.amount) || input.amount === 0) throw new Error('Укажите сумму больше нуля');
  if (Math.abs(input.amount) > MAX_AMOUNT) throw new Error('Слишком большая сумма');
  const date = parseYmd(input.date);
  if (!date) throw new Error('Укажите дату');
  if (date > today0()) throw new Error('Дата пополнения не может быть в будущем');
  const existing = input.id ? store.state.goal_entries.find((e) => e.id === input.id && !e.deleted_at) : null;
  if (input.id && !existing) throw new Error('Запись не найдена');
  const savedWithout = goalSaved(g.id) - (existing?.amount || 0);
  if (savedWithout + input.amount < 0) throw new Error('Нельзя снять больше, чем накоплено на цели');
  const ts = nowIso();
  const row = {
    id: existing?.id || uid(), goal_id: g.id, amount: input.amount, currency: g.currency,
    date: input.date, note: cleanText(input.note, 200),
    created_at: existing?.created_at || ts, updated_at: ts, deleted_at: null,
  };
  await save('goal_entries', row);
  return row;
}
export async function deleteGoalEntry(id) {
  const e = store.state.goal_entries.find((x) => x.id === id && !x.deleted_at);
  if (!e) throw new Error('Запись не найдена');
  // нельзя удалить пополнение, если после этого накопленное станет отрицательным
  if (e.amount > 0 && goalSaved(e.goal_id) - e.amount < 0) throw new Error('Сначала удалите снятия, которые были сделаны из этого пополнения');
  const ts = nowIso();
  await save('goal_entries', { ...e, deleted_at: ts, updated_at: ts });
}

/**
 * План накопления. Суммы в день / неделю / месяц — сколько нужно откладывать,
 * чтобы успеть к сроку. Темп — по фактическим пополнениям за последние 90 дней.
 */
export function goalPlan(goal, now = new Date()) {
  const saved = goalSaved(goal.id);
  const remaining = Math.max(0, goal.target - saved);
  const pct = goal.target ? Math.min(100, Math.floor((saved / goal.target) * 100)) : 0;
  const done = saved >= goal.target;
  const res = { saved, remaining, pct, done, currency: goal.currency, hasDeadline: !!goal.deadline };

  const dl = parseYmd(goal.deadline);
  if (dl) {
    const daysLeft = daysBetween(now, dl) + 1; // включая сегодня и день срока
    res.daysLeft = daysLeft;
    res.overdue = daysLeft < 1 && !done;
    if (!done && daysLeft >= 1) {
      res.perDay = ceilUnit(remaining / daysLeft, goal.currency);
      res.perWeek = Math.min(remaining, ceilUnit((remaining * 7) / daysLeft, goal.currency));
      res.perMonth = Math.min(remaining, ceilUnit((remaining * 30.44) / daysLeft, goal.currency));
    }
  }

  // Фактический темп: нетто-пополнения за последние 90 дней (или с момента создания цели)
  const since = Math.max(today0(now).getTime() - 89 * DAY, today0(new Date(goal.created_at)).getTime());
  const windowDays = Math.max(1, Math.round((today0(now).getTime() - since) / DAY) + 1);
  const recent = goalEntries(goal.id).filter((e) => parseYmd(e.date).getTime() >= since).reduce((s, e) => s + e.amount, 0);
  res.entriesCount = goalEntries(goal.id).length;
  if (recent > 0 && windowDays >= 7) {
    res.pacePerMonth = Math.round((recent / windowDays) * 30.44);
    res.paceDays = windowDays;
    if (!done) {
      const etaDays = Math.ceil(remaining / (recent / windowDays));
      res.eta = new Date(today0(now).getTime() + etaDays * DAY);
      if (dl) res.onTrack = res.eta <= dl;
    }
  }

  // Сравнение с реальным доходом (нестабильным) — только как ориентир
  if (res.perMonth) {
    const inc = incomeStats(goal.currency, now);
    if (inc.avg) {
      res.incomeAvg = inc.avg;
      res.incomeMonths = inc.months;
      res.shareOfIncome = Math.round((res.perMonth / inc.avg) * 100);
    }
  }
  return res;
}

// =====================================================================
// Бюджеты по категориям (лимит на месяц)
// =====================================================================

export const liveBudgets = () => store.state.budgets.filter((b) => !b.deleted_at);
export const getBudget = (id) => store.state.budgets.find((b) => b.id === id && !b.deleted_at) || null;

/**
 * Лимит на месяц. История лимитов хранится списком { from: 'yyyy-mm', amount }:
 * изменение действует с текущего месяца, прошлые месяцы сохраняют свой лимит.
 */
export function limitFor(budget, monthKey) {
  let found = null;
  for (const l of [...budget.limits].sort((a, b) => a.from.localeCompare(b.from))) if (l.from <= monthKey) found = l.amount;
  return found;
}

export async function saveBudget(input, now = new Date()) {
  const c = store.getCategory(input.category_id);
  if (!c) throw new Error('Выберите категорию');
  if (c.kind !== 'expense') throw new Error('Бюджет можно задать только для категории расходов');
  if (!CURRENCY_CODES.includes(input.currency)) throw new Error('Неизвестная валюта');
  checkAmount(input.amount, 'Лимит');
  const warn = Number(input.warn_pct ?? 80);
  if (!(warn >= 50 && warn <= 99)) throw new Error('Порог предупреждения — от 50 до 99%');
  const existing = input.id ? getBudget(input.id) : null;
  if (input.id && !existing) throw new Error('Бюджет не найден');
  const dup = liveBudgets().find((b) => b.category_id === c.id && b.id !== existing?.id);
  if (dup) throw new Error('Для этой категории бюджет уже есть — измените его');
  const from = ym(now.getFullYear(), now.getMonth());
  let limits;
  if (!existing) limits = [{ from, amount: input.amount }];
  else if (existing.currency !== input.currency) limits = [{ from: existing.limits[0]?.from || from, amount: input.amount }]; // смена валюты пересчитывает всю историю
  else limits = [...existing.limits.filter((l) => l.from < from), { from, amount: input.amount }];
  const ts = nowIso();
  const row = {
    id: existing?.id || uid(), category_id: c.id, currency: input.currency, limits, warn_pct: warn,
    created_at: existing?.created_at || ts, updated_at: ts, deleted_at: null,
  };
  await save('budgets', row);
  return row;
}

export async function deleteBudget(id) {
  const b = getBudget(id);
  if (!b) throw new Error('Бюджет не найден');
  const ts = nowIso();
  await save('budgets', { ...b, deleted_at: ts, updated_at: ts });
  return b.id;
}
export async function restoreBudget(id) {
  const b = store.state.budgets.find((x) => x.id === id);
  if (!b) return;
  if (liveBudgets().some((x) => x.category_id === b.category_id)) throw new Error('Для этой категории уже создан новый бюджет');
  await save('budgets', { ...b, deleted_at: null, updated_at: nowIso() });
}

/** Потрачено по категории (вместе с подкатегориями) за месяц, в валюте бюджета */
function spentInCategory(categoryId, from, to, currency) {
  const ids = new Set([categoryId, ...store.childCategories(categoryId).map((c) => c.id)]);
  const rates = store.state.rates?.values;
  let sum = 0, count = 0, noRate = 0;
  for (const t of store.state.transactions) {
    if (t.deleted_at || t.kind !== 'expense' || !ids.has(t.category_id)) continue;
    const ms = new Date(t.date).getTime();
    if (ms < from || ms >= to) continue;
    const v = convert(t.amount, t.currency, currency, rates);
    if (Number.isNaN(v)) { noRate++; continue; }
    sum += v; count++;
  }
  return { sum, count, noRate };
}

/** Состояние бюджета за месяц: ok / warn (≥ порога) / over (> лимита) */
export function budgetStatus(budget, y, m, now = new Date()) {
  const key = ym(y, m);
  const limit = limitFor(budget, key);
  if (limit == null) return null; // бюджета в этом месяце ещё не было
  const next = shiftMonth(y, m, 1);
  const s = spentInCategory(budget.category_id, monthStart(y, m), monthStart(next.y, next.m), budget.currency);
  const pct = Math.round((s.sum / limit) * 100);
  const level = s.sum > limit ? 'over' : pct >= budget.warn_pct ? 'warn' : 'ok';
  const res = { budget, limit, spent: s.sum, left: limit - s.sum, pct, level, count: s.count, noRate: s.noRate, currency: budget.currency };
  // Для текущего месяца — приблизительный прогноз по темпу трат
  if (y === now.getFullYear() && m === now.getMonth() && s.sum > 0 && level !== 'over') {
    const elapsed = now.getDate();
    const D = daysInMonth(y, m);
    const unit = 10 ** (2 - (CURRENCIES[budget.currency]?.decimals ?? 2));
    res.projected = Math.round((s.sum / elapsed) * D / unit) * unit;
    res.paceOver = res.projected > limit && elapsed >= 5; // по первым дням темп не показателен
    // дневной остаток — вниз до целого сума / цента, чтобы не вылезти за лимит
    res.perDayLeft = Math.floor((limit - s.sum) / (D - elapsed + 1) / unit) * unit;
  }
  return res;
}

export function budgetsForMonth(y, m, now = new Date()) {
  return liveBudgets().map((b) => budgetStatus(b, y, m, now)).filter(Boolean)
    .sort((a, b) => ({ over: 0, warn: 1, ok: 2 }[a.level] - { over: 0, warn: 1, ok: 2 }[b.level]) || b.pct - a.pct);
}

/** Бюджеты, затронутые расходом в этой категории (сама категория и её родитель) */
export function budgetsForCategory(categoryId, date = new Date()) {
  const c = store.getCategory(categoryId);
  if (!c) return [];
  const ids = [c.id, c.parent_id].filter(Boolean);
  return liveBudgets().filter((b) => ids.includes(b.category_id))
    .map((b) => budgetStatus(b, date.getFullYear(), date.getMonth()))
    .filter(Boolean);
}

// =====================================================================
// Подписки и регулярные платежи
// =====================================================================

export const PERIODS = {
  week: { label: 'Каждую неделю', short: 'нед.', perMonth: 52 / 12 },
  month: { label: 'Каждый месяц', short: 'мес.', perMonth: 1 },
  quarter: { label: 'Раз в 3 месяца', short: 'квартал', perMonth: 1 / 3 },
  year: { label: 'Раз в год', short: 'год', perMonth: 1 / 12 },
};

export const liveSubscriptions = () => store.state.subscriptions.filter((s) => !s.deleted_at);
export const getSubscription = (id) => store.state.subscriptions.find((s) => s.id === id && !s.deleted_at) || null;
export function subscriptionPayments(id) {
  return store.liveTransactions().filter((t) => t.subscription_id === id).sort((a, b) => b.date.localeCompare(a.date));
}

/** Следующая дата по периоду; день месяца берём из anchor_day (31 → 28/30 → снова 31) */
export function addPeriod(dateStr, period, anchorDay) {
  const d = parseYmd(dateStr);
  if (period === 'week') return ymd(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7));
  const months = { month: 1, quarter: 3, year: 12 }[period];
  const t = new Date(d.getFullYear(), d.getMonth() + months, 1);
  const day = Math.min(anchorDay || d.getDate(), daysInMonth(t.getFullYear(), t.getMonth()));
  return ymd(new Date(t.getFullYear(), t.getMonth(), day));
}

export async function saveSubscription(input) {
  const name = cleanText(input.name, 60);
  if (!name) throw new Error('Укажите название');
  if (!CURRENCY_CODES.includes(input.currency)) throw new Error('Неизвестная валюта');
  checkAmount(input.amount, 'Стоимость');
  if (!PERIODS[input.period]) throw new Error('Выберите периодичность');
  const existing = input.id ? getSubscription(input.id) : null;
  if (input.id && !existing) throw new Error('Подписка не найдена');
  const status = input.status === 'cancelled' ? 'cancelled' : 'active';
  if (status === 'active' && !parseYmd(input.next_date)) throw new Error('Укажите дату следующего платежа');
  if (input.next_date && !parseYmd(input.next_date)) throw new Error('Некорректная дата');
  if (input.account_id && !store.getAccount(input.account_id)) throw new Error('Счёт не найден');
  if (input.category_id) {
    const c = store.getCategory(input.category_id);
    if (!c || c.kind !== 'expense') throw new Error('Выберите категорию расходов');
  }
  const dup = liveSubscriptions().find((s) => s.id !== existing?.id && s.status === 'active' && s.name.toLowerCase() === name.toLowerCase());
  if (dup && status === 'active') throw new Error('Активная подписка с таким названием уже есть');

  const ts = nowIso();
  const today = ymd();
  // История стоимости: новая запись, только если цена или валюта изменились
  let history = existing?.price_history ? [...existing.price_history] : [];
  const last = history[history.length - 1];
  if (!last || last.amount !== input.amount || last.currency !== input.currency) {
    history.push({ date: input.price_date && parseYmd(input.price_date) ? input.price_date : today, amount: input.amount, currency: input.currency });
  }
  const nextDate = input.next_date || existing?.next_date || null;
  const row = {
    id: existing?.id || uid(),
    name,
    amount: input.amount,
    currency: input.currency,
    period: input.period,
    next_date: nextDate,
    anchor_day: existing && existing.next_date === nextDate ? existing.anchor_day : parseYmd(nextDate)?.getDate() || null,
    account_id: input.account_id || null,
    category_id: input.category_id || null,
    status,
    cancelled_at: status === 'cancelled' ? existing?.cancelled_at || ts : null,
    price_history: history,
    note: cleanText(input.note, 300),
    source: existing?.source || input.source || 'manual',
    created_at: existing?.created_at || ts,
    updated_at: ts,
    deleted_at: null,
  };
  await save('subscriptions', row);
  return row;
}

export async function setSubscriptionStatus(id, status, nextDate) {
  const s = getSubscription(id);
  if (!s) throw new Error('Подписка не найдена');
  if (status === 'active') {
    if (!parseYmd(nextDate || s.next_date)) throw new Error('Укажите дату следующего платежа');
    if (liveSubscriptions().some((x) => x.id !== id && x.status === 'active' && x.name.toLowerCase() === s.name.toLowerCase())) throw new Error('Активная подписка с таким названием уже есть');
  }
  const ts = nowIso();
  const nd = status === 'active' ? nextDate || s.next_date : s.next_date;
  await save('subscriptions', {
    ...s, status, cancelled_at: status === 'cancelled' ? ts : null,
    next_date: nd, anchor_day: nd !== s.next_date ? parseYmd(nd).getDate() : s.anchor_day, updated_at: ts,
  });
}

export async function deleteSubscription(id) {
  const s = getSubscription(id);
  if (!s) throw new Error('Подписка не найдена');
  const ts = nowIso();
  await save('subscriptions', { ...s, deleted_at: ts, updated_at: ts });
}

/**
 * Отметить платёж: создаётся реальная операция-расход на счёте (с привязкой к
 * подписке), дата следующего платежа сдвигается на период. Если сумма другая и
 * выбрано «новая цена» — стоимость обновляется с записью в историю.
 */
export async function paySubscription(id, { account_id, amount, date, newPrice = false }) {
  const s = getSubscription(id);
  if (!s) throw new Error('Подписка не найдена');
  if (s.status !== 'active') throw new Error('Подписка отменена');
  const acc = store.getAccount(account_id);
  if (!acc) throw new Error('Выберите счёт списания');
  checkAmount(amount, 'Сумма');
  const category_id = s.category_id || store.liveCategories('expense').find((c) => c.name === 'Подписки и сервисы')?.id || null;
  const tx = await store.saveTransaction({
    kind: 'expense', account_id: acc.id, amount, category_id,
    date, payee: s.name, note: '', subscription_id: s.id,
  });
  const fresh = getSubscription(id);
  const ts = nowIso();
  const history = [...fresh.price_history];
  let price = fresh.amount, currency = fresh.currency;
  // новая цена фиксируется только в валюте счёта списания = валюте подписки
  if (newPrice && acc.currency === fresh.currency && amount !== fresh.amount) {
    price = amount;
    history.push({ date: ymd(new Date(date)), amount, currency });
  }
  await save('subscriptions', {
    ...fresh, amount: price, price_history: history, account_id: fresh.account_id || acc.id,
    next_date: addPeriod(fresh.next_date, fresh.period, fresh.anchor_day), updated_at: ts,
  });
  return tx;
}

/** Пропустить платёж (не было списания) — только сдвиг даты */
export async function skipSubscription(id) {
  const s = getSubscription(id);
  if (!s) throw new Error('Подписка не найдена');
  await save('subscriptions', { ...s, next_date: addPeriod(s.next_date, s.period, s.anchor_day), updated_at: nowIso() });
}

/** Сводка: стоимость активных подписок в месяц и ближайшие платежи */
export function subscriptionsSummary(currency = store.state.settings.displayCurrency, now = new Date(), horizonDays = 30) {
  const rates = store.state.rates?.values;
  let monthly = 0, noRate = 0, upcoming = 0;
  const due = [];
  for (const s of liveSubscriptions()) {
    if (s.status !== 'active') continue;
    const v = convert(s.amount, s.currency, currency, rates);
    if (Number.isNaN(v)) { noRate++; continue; }
    monthly += v * PERIODS[s.period].perMonth;
    const d = parseYmd(s.next_date);
    const days = d ? daysBetween(now, d) : null;
    if (days != null && days <= horizonDays) {
      // все платежи в горизонте (недельная подписка — несколько раз)
      let date = s.next_date, k = 0;
      while (parseYmd(date) && daysBetween(now, parseYmd(date)) <= horizonDays && k < 10) {
        upcoming += v; k++;
        date = addPeriod(date, s.period, s.anchor_day);
      }
      due.push({ sub: s, days });
    }
  }
  due.sort((a, b) => a.days - b.days);
  const unit = 10 ** (2 - (CURRENCIES[currency]?.decimals ?? 2));
  return { monthly: Math.round(monthly / unit) * unit, upcoming, due, noRate, currency };
}

// ---------- Поиск возможных подписок (только на проверку!) ----------

const normPayee = (s) => String(s || '').toLowerCase().replace(/[*#№"'«»]/g, ' ').replace(/\d{3,}/g, ' ').replace(/\s+/g, ' ').trim();
const median = (a) => { const s = [...a].sort((x, y) => x - y); const h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };
const PERIOD_DAYS = [['week', 7, 1], ['month', 30.4, 3], ['quarter', 91, 6], ['year', 365, 10]];

/**
 * Ищет повторяющиеся расходы, похожие на подписку: один и тот же получатель,
 * не меньше 2 платежей (для недельных — 3), ровный интервал и близкие суммы.
 * Это ТОЛЬКО кандидаты — они не считаются подписками, пока пользователь
 * их не подтвердит. Отклонённые («это не подписка») больше не предлагаются.
 */
export function detectSubscriptionCandidates(now = new Date()) {
  const known = new Set(liveSubscriptions().map((s) => normPayee(s.name)));
  const dismissed = new Set(store.state.subsDismissed);
  const groups = new Map();
  for (const t of store.liveTransactions()) {
    if (t.kind !== 'expense' || t.subscription_id) continue;
    const key = normPayee(t.payee);
    if (key.length < 2) continue;
    const g = groups.get(key + '|' + t.currency) || [];
    g.push(t);
    groups.set(key + '|' + t.currency, g);
  }
  const out = [];
  for (const [gkey, txs] of groups) {
    const [key] = gkey.split('|');
    if (known.has(key) || dismissed.has(gkey)) continue;
    if (txs.length < 2) continue;
    txs.sort((a, b) => a.date.localeCompare(b.date));
    const intervals = [];
    for (let i = 1; i < txs.length; i++) intervals.push(daysBetween(new Date(txs[i - 1].date), new Date(txs[i].date)));
    const med = median(intervals);
    const p = PERIOD_DAYS.find(([, d, tol]) => Math.abs(med - d) <= tol);
    if (!p) continue;
    const [period, pd, tol] = p;
    if (period === 'week' && txs.length < 3) continue;
    if (!intervals.every((x) => Math.abs(x - pd) <= tol * 1.5)) continue;
    const amounts = txs.map((t) => t.amount);
    const mAmt = median(amounts);
    if (!amounts.every((a) => Math.abs(a - mAmt) <= mAmt * 0.2)) continue;
    const lastTx = txs[txs.length - 1];
    // давно не было платежей — скорее всего уже не активна, не предлагаем
    if (daysBetween(new Date(lastTx.date), now) > pd * 2 + tol) continue;
    out.push({
      key: gkey,
      name: lastTx.payee.trim(),
      period,
      currency: lastTx.currency,
      amount: lastTx.amount,
      minAmount: Math.min(...amounts), maxAmount: Math.max(...amounts),
      count: txs.length,
      txIds: txs.map((t) => t.id),
      lastDate: ymd(new Date(lastTx.date)),
      nextDate: addPeriod(ymd(new Date(lastTx.date)), period, new Date(lastTx.date).getDate()),
      account_id: lastTx.account_id,
      category_id: lastTx.category_id,
    });
  }
  return out.sort((a, b) => b.count - a.count);
}

export async function dismissCandidate(key) {
  const list = [...new Set([...store.state.subsDismissed, key])];
  await db.setMeta('subsDismissed', list);
  store.state.subsDismissed = list;
  store.notify('subscriptions');
}
export async function undismissCandidate(key) {
  const list = store.state.subsDismissed.filter((k) => k !== key);
  await db.setMeta('subsDismissed', list);
  store.state.subsDismissed = list;
  store.notify('subscriptions');
}

/** Подтверждение кандидата: создаётся подписка, найденные платежи привязываются к ней */
export async function confirmCandidate(candidate, input) {
  const sub = await saveSubscription({ ...input, source: 'detected' });
  const ts = nowIso();
  const rows = store.liveTransactions().filter((t) => candidate.txIds.includes(t.id) && !t.subscription_id)
    .map((t) => ({ ...t, subscription_id: sub.id, updated_at: ts }));
  if (rows.length) await save('transactions', rows);
  return sub;
}

export { aggregate };
