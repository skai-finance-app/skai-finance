// Вкладка «Бюджеты»: месячные лимиты расходов по категориям.

import { store } from '../core/store.js';
import { formatMoney, parseAmount, toInputValue, CURRENCIES, CURRENCY_CODES } from '../core/money.js';
import { esc } from '../core/util.js';
import { icon } from '../ui/icons.js';
import { openModal, toast, confirmDialog } from '../ui/ui.js';
import { navigate } from '../core/router.js';
import { emptyState } from './common.js';
import { planTabs, incomeNote } from './goals.js';
import { MONTHS, shiftMonth, daysInMonth } from '../core/analytics.js';
import { budgetsForMonth, saveBudget, deleteBudget, restoreBudget, getBudget, liveBudgets, limitFor, ym } from '../core/planning.js';
import { convert } from '../core/money.js';

export const title = 'Цели';

const now0 = new Date();
let sel = { y: now0.getFullYear(), m: now0.getMonth() };
const isCurrent = (s) => { const n = new Date(); return s.y === n.getFullYear() && s.m === n.getMonth(); };

export const LEVEL = {
  ok: { label: 'В пределах лимита', icon: 'check', cls: 'lvl-ok' },
  warn: { label: 'Приближается к лимиту', icon: 'alert', cls: 'lvl-warn' },
  over: { label: 'Лимит превышен', icon: 'alert', cls: 'lvl-over' },
};

export function render(view) {
  const cur = store.state.settings.displayCurrency;
  const current = isCurrent(sel);
  const list = budgetsForMonth(sel.y, sel.m);
  const rates = store.state.rates?.values;
  const sum = (k) => list.reduce((s, b) => { const v = convert(b[k], b.currency, cur, rates); return Number.isNaN(v) ? s : s + v; }, 0);
  const totalLimit = sum('limit'), totalSpent = sum('spent');
  const over = list.filter((b) => b.level === 'over').length;
  const warn = list.filter((b) => b.level === 'warn').length;
  const hasAny = liveBudgets().length > 0;

  view.innerHTML = `
    ${planTabs('budgets')}
    <section class="panel month-nav">
      <button type="button" class="icon-btn" data-month="-1" aria-label="Предыдущий месяц">${icon('back')}</button>
      <div class="month-title"><b>${MONTHS[sel.m]} ${sel.y}</b>${current ? '<small class="muted">текущий месяц</small>' : ''}</div>
      <button type="button" class="icon-btn" data-month="1" aria-label="Следующий месяц" ${current ? 'disabled' : ''}>${icon('chevron')}</button>
    </section>
    ${list.length ? `<section class="stats3">
      <div class="stat"><span>Лимиты на месяц</span><b>${formatMoney(totalLimit, cur)}</b></div>
      <div class="stat"><span>Потрачено в этих категориях</span><b>${formatMoney(totalSpent, cur)}</b></div>
      <div class="stat stat-wide"><span>Осталось по лимитам</span><b class="${totalLimit - totalSpent < 0 ? 'neg' : ''}">${formatMoney(totalLimit - totalSpent, cur, { sign: totalLimit - totalSpent < 0 })}</b>
        <small>${over ? `превышено: ${over}` : ''}${over && warn ? ' · ' : ''}${warn ? `близко к лимиту: ${warn}` : ''}${!over && !warn ? 'все бюджеты в пределах лимита' : ''}</small></div>
    </section>` : ''}
    <section class="panel">
      <div class="panel-head">
        <h2>Бюджеты по категориям</h2>
        <button type="button" class="btn btn-primary btn-sm" data-new>${icon('plus', 16)} Добавить бюджет</button>
      </div>
      ${list.length ? `<div class="budget-list">${list.map((b) => budgetRow(b, current)).join('')}</div>`
        : hasAny ? `<p class="muted">В этом месяце бюджетов ещё не было — они начинают действовать с месяца создания.</p>`
        : emptyState({ iconName: 'target', title: 'Бюджетов пока нет', text: 'Задайте месячный лимит для категории, например «Кафе и рестораны — 800 000 сум». Приложение покажет, сколько потрачено и сколько осталось, и предупредит при приближении к лимиту.' })}
    </section>
    ${incomeNote(cur)}
    <p class="muted small">Лимиты считают только расходы на покупки в выбранной категории и её подкатегориях. Переводы людям и между своими счетами в бюджеты не входят. Изменённый лимит действует с текущего месяца, прошлые месяцы сохраняют свой лимит.</p>`;

  view.querySelectorAll('[data-month]').forEach((b) => b.addEventListener('click', () => {
    const n = shiftMonth(sel.y, sel.m, Number(b.dataset.month));
    const t = new Date();
    if (n.y > t.getFullYear() || (n.y === t.getFullYear() && n.m > t.getMonth())) return;
    sel = n; render(view);
  }));
  view.querySelector('[data-new]').addEventListener('click', () => openBudgetForm());
  view.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => openBudgetForm(getBudget(b.dataset.edit))));
  view.querySelectorAll('[data-ops]').forEach((b) => b.addEventListener('click', () => {
    const pad = (n) => String(n).padStart(2, '0');
    const f = { q: '', period: 'custom', from: `${sel.y}-${pad(sel.m + 1)}-01`, to: `${sel.y}-${pad(sel.m + 1)}-${pad(daysInMonth(sel.y, sel.m))}`, kind: 'expense', account: 'all', category: b.dataset.ops };
    sessionStorage.setItem('skai-tx-filters', JSON.stringify(f));
    sessionStorage.setItem('skai-tx-filters-fresh', '1');
    navigate('/transactions');
  }));
}

function budgetRow(s, current) {
  const b = s.budget;
  const c = store.getCategory(b.category_id);
  const lv = LEVEL[s.level];
  const width = Math.min(100, s.pct);
  return `
    <div class="budget-row ${lv.cls}">
      <div class="bar-label"><span>${esc(c?.icon || '🏷️')} ${esc(store.categoryLabel(b.category_id) || 'Категория удалена')}</span>
        <span class="num">${formatMoney(s.spent, b.currency)} из ${formatMoney(s.limit, b.currency)}</span></div>
      <div class="bar-track budget-track" role="img" aria-label="${s.pct}% лимита"><i style="width:${width}%"></i><em style="left:${b.warn_pct}%"></em></div>
      <div class="budget-meta">
        <span class="lvl">${icon(lv.icon, 15)} ${lv.label} · ${s.pct}%</span>
        <span>${s.left >= 0 ? `осталось <b>${formatMoney(s.left, b.currency)}</b>` : `перерасход <b class="neg">${formatMoney(-s.left, b.currency)}</b>`}</span>
      </div>
      ${current && s.perDayLeft > 0 && s.level !== 'over' ? `<small class="muted">Можно тратить ≈ ${formatMoney(s.perDayLeft, b.currency)} в день до конца месяца${s.paceOver ? ` · <span class="warn-line">при нынешнем темпе к концу месяца ≈ ${formatMoney(s.projected, b.currency)} — больше лимита (прогноз приблизительный)</span>` : ''}</small>` : ''}
      ${s.noRate ? `<small class="warn-line">Часть операций в другой валюте без курса не учтена (${s.noRate})</small>` : ''}
      <div class="row-gap">
        <button type="button" class="btn btn-ghost btn-sm" data-ops="${esc(b.category_id)}">Операции (${s.count})</button>
        <button type="button" class="btn btn-ghost btn-sm" data-edit="${esc(b.id)}">${icon('edit', 15)} Изменить</button>
      </div>
    </div>`;
}

function categoryOptions(selected) {
  const used = new Set(liveBudgets().map((b) => b.category_id));
  const opt = (c, indent) => `<option value="${esc(c.id)}" ${c.id === selected ? 'selected' : ''} ${used.has(c.id) && c.id !== selected ? 'disabled' : ''}>${indent ? '    ' : ''}${esc(c.icon)} ${esc(c.name)}${used.has(c.id) && c.id !== selected ? ' — уже есть' : ''}</option>`;
  return '<option value="">Выберите категорию</option>' + store.categoryTree('expense').map((p) => opt(p, false) + p.children.map((c) => opt(c, true)).join('')).join('');
}

export function openBudgetForm(budget = null, preset = {}) {
  const n = new Date();
  const curLimit = budget ? limitFor(budget, ym(n.getFullYear(), n.getMonth())) : null;
  const history = budget ? [...budget.limits].sort((a, b) => b.from.localeCompare(a.from)) : [];
  const cur = budget?.currency || store.state.settings.displayCurrency;
  openModal({
    title: budget ? 'Изменить бюджет' : 'Новый бюджет',
    submitText: budget ? 'Сохранить' : 'Создать',
    body: `
      <label class="field"><span>Категория расходов</span><select name="category_id" ${budget ? 'disabled' : ''}>${categoryOptions(budget?.category_id || preset.category_id)}</select></label>
      <p class="hint mb">Бюджет на основную категорию включает её подкатегории.</p>
      <div class="grid-2">
        <label class="field"><span>Лимит на месяц</span><input name="amount" inputmode="decimal" autocomplete="off" placeholder="0" value="${curLimit ? esc(toInputValue(curLimit)) : ''}"></label>
        <label class="field"><span>Валюта</span><select name="currency">${CURRENCY_CODES.map((k) => `<option value="${k}" ${k === cur ? 'selected' : ''}>${k} · ${esc(CURRENCIES[k].name)}</option>`).join('')}</select></label>
      </div>
      <label class="field"><span>Предупреждать, когда потрачено</span><select name="warn_pct">${[70, 80, 90].map((p) => `<option value="${p}" ${p === (budget?.warn_pct ?? 80) ? 'selected' : ''}>${p}% лимита</option>`).join('')}</select></label>
      ${budget ? `<p class="hint">Новый лимит действует с текущего месяца (${MONTHS[n.getMonth()].toLowerCase()} ${n.getFullYear()}); прошлые месяцы сохранят прежний лимит. Смена валюты пересчитывает всю историю.</p>
        ${history.length > 1 ? `<details class="mb"><summary class="small">История лимитов (${history.length})</summary><ul class="small muted">${history.map((l) => `<li>с ${esc(l.from)}: ${formatMoney(l.amount, budget.currency)}</li>`).join('')}</ul></details>` : ''}
        <button type="button" class="btn btn-danger-ghost btn-sm" data-delete>Удалить бюджет</button>` : ''}`,
    onMount: (f, close) => {
      f.querySelector('[data-delete]')?.addEventListener('click', async () => {
        const ok = await confirmDialog({ title: 'Удалить бюджет?', text: `Бюджет на «${store.categoryLabel(budget.category_id)}» будет удалён. Операции не изменятся.`, confirmText: 'Удалить', danger: true });
        if (!ok) return;
        try {
          const id = await deleteBudget(budget.id);
          close();
          toast('Бюджет удалён', 'success', { timeout: 6000, action: { label: 'Отменить', onClick: () => restoreBudget(id).then(() => toast('Восстановлено', 'success')).catch((e) => toast(e.message, 'error')) } });
        } catch (e) { toast(e.message, 'error'); }
      });
    },
    onSubmit: async (f) => {
      const amount = parseAmount(f.amount.value);
      if (Number.isNaN(amount) || amount <= 0) throw new Error('Укажите лимит больше нуля');
      await saveBudget({ id: budget?.id, category_id: budget?.category_id || f.category_id.value, amount, currency: f.currency.value, warn_pct: Number(f.warn_pct.value) });
      toast(budget ? 'Бюджет сохранён' : 'Бюджет создан', 'success');
    },
  });
}
