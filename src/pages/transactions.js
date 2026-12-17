// Раздел «Операции»: история, поиск, фильтры, итоги за период.

import { store, compareTx } from '../core/store.js';
import { formatMoney, convert } from '../core/money.js';
import { esc, dayKey, formatDayHeader } from '../core/util.js';
import { icon } from '../ui/icons.js';
import { txRow, emptyState } from './common.js';
import { openTxForm } from './tx-form.js';

export const title = 'Операции';

const DEFAULT_F = { q: '', period: 'month', from: '', to: '', kind: 'all', account: 'all', category: 'all' };
const SS_KEY = 'skai-tx-filters';
let F = loadFilters();

function loadFilters() {
  try { return { ...DEFAULT_F, ...JSON.parse(sessionStorage.getItem(SS_KEY) || '{}') }; } catch { return { ...DEFAULT_F }; }
}
function saveFilters() {
  try { sessionStorage.setItem(SS_KEY, JSON.stringify(F)); } catch { /* ignore */ }
}

const PERIODS = {
  month: 'Этот месяц',
  prev: 'Прошлый месяц',
  d30: 'Последние 30 дней',
  year: 'Этот год',
  all: 'Всё время',
  custom: 'Свой период',
};

/** Границы периода в мс [from, to) по местному времени */
export function periodRange(p, from, to) {
  const now = new Date();
  const y = now.getFullYear(), m = now.getMonth();
  switch (p) {
    case 'month': return [new Date(y, m, 1).getTime(), new Date(y, m + 1, 1).getTime()];
    case 'prev': return [new Date(y, m - 1, 1).getTime(), new Date(y, m, 1).getTime()];
    case 'd30': { const s = new Date(y, m, now.getDate() - 29); return [s.getTime(), new Date(y, m, now.getDate() + 1).getTime()]; }
    case 'year': return [new Date(y, 0, 1).getTime(), new Date(y + 1, 0, 1).getTime()];
    case 'custom': {
      const a = from ? new Date(from + 'T00:00').getTime() : -Infinity;
      const b = to ? new Date(to + 'T00:00').getTime() + 864e5 : Infinity;
      return [a, b];
    }
    default: return [-Infinity, Infinity];
  }
}

function normalize(s) {
  return String(s || '').toLowerCase().replace(/ё/g, 'е');
}

function filtered() {
  let rows = store.liveTransactions();
  // Без фильтра по счёту перевод показываем одной строкой (по стороне списания)
  if (F.account !== 'all') rows = rows.filter((t) => t.account_id === F.account);
  else rows = rows.filter((t) => t.kind !== 'transfer' || t.direction === 'out' || !store.transferPair(t));

  const [a, b] = periodRange(F.period, F.from, F.to);
  rows = rows.filter((t) => { const ms = new Date(t.date).getTime(); return ms >= a && ms < b; });

  if (F.kind !== 'all') rows = rows.filter((t) => t.kind === F.kind);

  if (F.category !== 'all') {
    if (F.category === 'none') rows = rows.filter((t) => (t.kind === 'income' || t.kind === 'expense') && !t.category_id);
    else {
      const ids = new Set([F.category, ...store.childCategories(F.category).map((c) => c.id)]);
      rows = rows.filter((t) => ids.has(t.category_id));
    }
  }

  const q = normalize(F.q.trim());
  if (q) {
    const qNum = q.replace(/[\s ]/g, '').replace(',', '.');
    const isNum = /^\d+(\.\d*)?$/.test(qNum);
    rows = rows.filter((t) => {
      const parts = [t.payee, t.note];
      if (t.kind === 'transfer') {
        const legs = store.transferLegs(t);
        parts.push(store.getAccount(legs.out?.account_id)?.name, store.getAccount(legs.in?.account_id)?.name, 'перевод');
      } else if (t.kind === 'p2p') {
        parts.push('перевод человеку', store.getAccount(t.account_id)?.name);
      } else {
        parts.push(store.categoryLabel(t.category_id), store.getAccount(t.account_id)?.name);
      }
      if (normalize(parts.join(' ')).includes(q)) return true;
      // «150000», «150 000», «12,5» — ищем по сумме
      return isNum && String(t.amount / 100).includes(qNum);
    });
  }
  return rows.sort(compareTx);
}

function summary(rows) {
  const disp = store.state.settings.displayCurrency;
  const rates = store.state.rates?.values;
  let income = 0, expense = 0, p2p = 0, transfers = 0, noRate = false;
  for (const t of rows) {
    if (t.kind === 'transfer') { transfers++; continue; }
    const v = convert(t.amount, t.currency, disp, rates);
    if (Number.isNaN(v)) { noRate = true; continue; }
    if (t.kind === 'income') income += v;
    else if (t.kind === 'p2p') p2p += v;
    else expense += v;
  }
  return { income, expense, p2p, net: income - expense - p2p, transfers, noRate, disp };
}

function filtersActive() {
  return Object.keys(DEFAULT_F).some((k) => F[k] !== DEFAULT_F[k]);
}

export function render(view) {
  // фильтры, переданные из аналитики (клик по категории или человеку)
  if (sessionStorage.getItem('skai-tx-filters-fresh')) {
    sessionStorage.removeItem('skai-tx-filters-fresh');
    F = loadFilters();
  }
  const accounts = store.state.accounts.filter((a) => !a.deleted_at);
  const catOpts = (kind) => store.categoryTree(kind).map((p) =>
    `<option value="${esc(p.id)}">${esc(p.icon)} ${esc(p.name)}</option>` +
    p.children.map((c) => `<option value="${esc(c.id)}">    ${esc(c.icon)} ${esc(c.name)}</option>`).join('')).join('');
  const problems = store.transferProblems();

  view.innerHTML = `
    ${problems.length ? `<div class="info-line warn-line">${icon('info', 18)}<span>Найдено переводов без второй половины: ${problems.length}. Откройте такую операцию и сохраните её заново или удалите.</span></div>` : ''}
    <section class="panel">
      <div class="tx-toolbar">
        <label class="search">${icon('search', 18)}<input type="search" name="q" placeholder="Поиск: получатель, комментарий, категория, сумма" value="${esc(F.q)}" autocomplete="off" aria-label="Поиск по операциям"></label>
        <a class="btn btn-sm" href="#/settings/categories">Категории</a>
        <button type="button" class="btn btn-primary btn-sm only-desktop" data-add>${icon('plus', 16)} Операция</button>
      </div>
      <div class="filters">
        <select name="period" aria-label="Период">${Object.entries(PERIODS).map(([k, l]) => `<option value="${k}" ${k === F.period ? 'selected' : ''}>${l}</option>`).join('')}</select>
        <select name="kind" aria-label="Тип">
          <option value="all">Все типы</option><option value="expense">Расходы</option><option value="income">Доходы</option><option value="p2p">Переводы людям</option><option value="transfer">Между своими счетами</option>
        </select>
        <select name="account" aria-label="Счёт"><option value="all">Все счета</option>${accounts.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}${a.archived ? ' (архив)' : ''}</option>`).join('')}</select>
        <select name="category" aria-label="Категория"><option value="all">Все категории</option><option value="none">Без категории</option>
          <optgroup label="Расходы">${catOpts('expense')}</optgroup><optgroup label="Доходы">${catOpts('income')}</optgroup></select>
        <span class="custom-range" ${F.period === 'custom' ? '' : 'hidden'}>
          <input type="date" name="from" value="${esc(F.from)}" aria-label="С даты"><span class="muted">—</span><input type="date" name="to" value="${esc(F.to)}" aria-label="По дату">
        </span>
        <button type="button" class="btn btn-ghost btn-sm" data-reset hidden>Сбросить</button>
      </div>
    </section>
    <section class="stats3" data-summary></section>
    <section class="panel panel-flush" data-list></section>
    <button type="button" class="fab only-mobile" data-add aria-label="Добавить операцию">${icon('plus', 26)}</button>`;

  const setSel = (name, val) => {
    const el = view.querySelector(`[name=${name}]`);
    el.value = val;
    if (el.value !== val) { F[name] = DEFAULT_F[name]; el.value = F[name]; } // значение исчезло (удалённый счёт/категория)
  };
  setSel('kind', F.kind); setSel('account', F.account); setSel('category', F.category);

  const update = () => { saveFilters(); renderResults(view); };
  view.querySelector('[name=q]').addEventListener('input', (e) => { F.q = e.target.value; update(); });
  for (const name of ['period', 'kind', 'account', 'category', 'from', 'to']) {
    view.querySelector(`[name=${name}]`).addEventListener('change', (e) => {
      F[name] = e.target.value;
      if (name === 'period') view.querySelector('.custom-range').hidden = F.period !== 'custom';
      update();
    });
  }
  view.querySelector('[data-reset]').addEventListener('click', () => { F = { ...DEFAULT_F }; saveFilters(); render(view); });
  view.querySelectorAll('[data-add]').forEach((b) => b.addEventListener('click', () => openTxForm(null, F.account !== 'all' ? { account_id: F.account } : {})));
  view.querySelector('[data-list]').addEventListener('click', (e) => {
    const row = e.target.closest('[data-tx]');
    if (!row) return;
    const t = store.getTransaction(row.dataset.tx);
    if (t) openTxForm(t);
  });
  renderResults(view);
}

function renderResults(view) {
  const rows = filtered();
  const s = summary(rows);
  view.querySelector('[data-reset]').hidden = !filtersActive();
  view.querySelector('[data-summary]').innerHTML = `
    <div class="stat"><span>Доходы</span><b class="pos">+${formatMoney(s.income, s.disp)}</b></div>
    <div class="stat"><span>Расходы</span><b>−${formatMoney(s.expense, s.disp)}</b></div>
    <div class="stat"><span>Переводы людям</span><b>−${formatMoney(s.p2p, s.disp)}</b></div>
    <div class="stat stat-wide"><span>Итого движение</span><b class="${s.net < 0 ? 'neg' : ''}">${formatMoney(s.net, s.disp, { sign: true })}</b>
      <small>${s.transfers ? `между своими счетами: ${s.transfers} (не входят в итоги)` : 'переводы между своими счетами не входят в итоги'}${s.noRate ? ' · часть сумм без курса' : ''}</small></div>`;

  const list = view.querySelector('[data-list]');
  if (!rows.length) {
    const none = !store.liveTransactions().length;
    list.innerHTML = emptyState({
      iconName: 'list',
      title: none ? 'Операций пока нет' : 'Ничего не найдено',
      text: none ? 'Нажмите «+ Операция», чтобы добавить первый доход, расход или перевод.' : 'Измените поиск или фильтры.',
    });
    return;
  }
  const ctx = F.account !== 'all' ? F.account : null;
  const groups = new Map();
  for (const t of rows) {
    const k = dayKey(t.date);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(t);
  }
  list.innerHTML = [...groups].map(([k, items]) => {
    const day = summary(items);
    const net = day.net;
    return `<div class="day-head"><span>${esc(formatDayHeader(k))}</span>${day.income || day.expense || day.p2p ? `<span class="${net < 0 ? '' : 'pos'}">${formatMoney(net, day.disp, { sign: true })}</span>` : ''}</div>
      <div class="tx-list">${items.map((t) => txRow(t, { contextAccountId: ctx })).join('')}</div>`;
  }).join('');
}
