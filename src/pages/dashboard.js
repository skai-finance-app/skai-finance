// Главная: общий баланс, счета, первичная настройка

import { store, compareTx } from '../core/store.js';
import { openTxForm } from './tx-form.js';
import { MONTHS, monthAggregate, samePeriodPrev, forecastCurrentMonth, deltaPct } from '../core/analytics.js';
import { budgetsForMonth, subscriptionsSummary, detectSubscriptionCandidates, liveGoals, goalPlan } from '../core/planning.js';
import { dueLabel } from './subscriptions.js';
import { montazhSummary, payoutSuggestions, fmtRange, fmtRub } from '../core/montazh.js';
import { CURRENCY_CODES, CURRENCIES, formatMoney, parseAmount } from '../core/money.js';
import { esc, formatDateTime } from '../core/util.js';
import { icon } from '../ui/icons.js';
import { toast } from '../ui/ui.js';
import { accountRow, emptyState, txRow } from './common.js';
import { openAccountForm } from './account-form.js';

export const title = 'Главная';

// Счета пользователя из ТЗ; баланс вводит сам пользователь
const PRESETS = [
  { name: 'Карта Kapitalbank', type: 'card', bank: 'Kapitalbank', currency: 'UZS', color: '#0f9f6e' },
  { name: 'Вклад Kapitalbank', type: 'deposit', bank: 'Kapitalbank', currency: 'UZS', color: '#0d9488' },
  { name: 'Карта Uzum Bank', type: 'card', bank: 'Uzum Bank', currency: 'UZS', color: '#7c3aed' },
  { name: 'Наличные', type: 'cash', bank: '', currency: 'UZS', color: '#d97706' },
];

export function render(view) {
  const accounts = store.activeAccounts();
  if (!accounts.length && !store.state.settings.onboarded) return renderOnboarding(view);

  const { total, currency, missing } = store.totals();
  const recent = store.liveTransactions()
    .filter((t) => t.kind !== 'transfer' || t.direction === 'out' || !store.transferPair(t))
    .sort(compareTx).slice(0, 6);
  const rates = store.state.rates;
  view.innerHTML = `
    <section class="bank-card">
      <div class="card-top">
        <span class="card-label">Общий баланс · ${accounts.filter((a) => a.include_in_total !== false).length} сч.</span>
        <div class="seg" role="group" aria-label="Валюта отображения">
          ${CURRENCY_CODES.map((c) => `<button type="button" class="${c === currency ? 'active' : ''}" data-cur="${c}">${c}</button>`).join('')}
        </div>
      </div>
      <div class="card-amount">${formatMoney(total, currency)}</div>
      <div class="card-sub">
        ${missing.length
          ? `<span class="warn">${icon('info', 16)} Нет курса для ${esc(missing.join(', '))} — эти счета не вошли в сумму</span>`
          : rates
            ? `1 $ = ${formatMoney(Math.round(rates.values.USD * 100), 'UZS')} · 1 ₽ = ${formatMoney(Math.round(rates.values.RUB * 100), 'UZS')} · ${esc(rates.manual ? 'курс задан вручную' : 'ЦБ РУз, ' + formatDateTime(rates.fetchedAt))}`
            : 'Курсы валют ещё не загружены'}
      </div>
      <div class="card-actions">
        <button type="button" class="btn btn-sm btn-white" data-action="add-tx">${icon('plus', 16)} Операция</button>
        <button type="button" class="btn btn-sm" data-action="add-account">${icon('wallet', 16)} Новый счёт</button>
        <a class="btn btn-sm" href="#/settings/currency">${icon('refresh', 16)} Курсы валют</a>
      </div>
    </section>

    ${alertsPanel()}
    ${montazhPanel()}
    ${monthPanel(currency)}

    <section class="panel panel-flush">
      <div class="panel-head">
        <h2>Мои счета</h2>
        <a class="btn btn-ghost btn-sm" href="#/accounts">Все ${icon('chevron', 16)}</a>
      </div>
      ${accounts.length
        ? `<div class="acct-list">${accounts.map(accountRow).join('')}</div>`
        : emptyState({ iconName: 'wallet', title: 'Счетов пока нет', text: 'Нажмите «Новый счёт», чтобы видеть общий баланс.' })}
    </section>

    <section class="panel panel-flush" data-recent>
      <div class="panel-head">
        <h2>Последние операции</h2>
        <a class="btn btn-ghost btn-sm" href="#/transactions">Все ${icon('chevron', 16)}</a>
      </div>
      ${recent.length
        ? `<div class="tx-list">${recent.map((t) => txRow(t)).join('')}</div>`
        : emptyState({ iconName: 'list', title: 'Операций пока нет', text: 'Нажмите «Операция», чтобы добавить доход, расход или перевод.' })}
    </section>`;

  view.querySelector('[data-action=add-tx]').addEventListener('click', () => openTxForm());
  view.querySelector('[data-recent]').addEventListener('click', (e) => {
    const row = e.target.closest('[data-tx]');
    const t = row && store.getTransaction(row.dataset.tx);
    if (t) openTxForm(t);
  });

  view.querySelectorAll('[data-cur]').forEach((b) => b.addEventListener('click', async () => {
    await store.setSetting('displayCurrency', b.dataset.cur);
  }));
  view.querySelector('[data-action=add-account]').addEventListener('click', () => openAccountForm());
}

/** Важное: бюджеты у лимита, ближайшие платежи, подписки на проверку, цели с прошедшим сроком */
function alertsPanel() {
  const n = new Date();
  const items = [];
  for (const b of budgetsForMonth(n.getFullYear(), n.getMonth())) {
    if (b.level === 'ok') continue;
    const name = store.categoryLabel(b.budget.category_id);
    items.push(b.level === 'over'
      ? { cls: 'lvl-over', ic: 'alert', href: '#/budgets', text: `Бюджет «${name}» превышен: ${formatMoney(b.spent, b.currency)} из ${formatMoney(b.limit, b.currency)}` }
      : { cls: 'lvl-warn', ic: 'alert', href: '#/budgets', text: `Бюджет «${name}»: потрачено ${b.pct}%, осталось ${formatMoney(b.left, b.currency)}` });
  }
  for (const { sub, days } of subscriptionsSummary(undefined, n, 3).due) {
    const d = dueLabel(sub.next_date, n);
    items.push({ cls: days < 0 ? 'lvl-over' : 'lvl-warn', ic: 'calendar', href: `#/subscriptions/${sub.id}`, text: `${sub.name} — ${formatMoney(sub.amount, sub.currency)}, ${d.text}` });
  }
  const cands = detectSubscriptionCandidates(n).length;
  if (cands) items.push({ cls: 'lvl-warn', ic: 'info', href: '#/subscriptions', text: `Похоже на подписку: ${cands} — нужна ваша проверка` });
  for (const g of liveGoals()) {
    if (g.archived) continue;
    const p = goalPlan(g, n);
    if (p.overdue) items.push({ cls: 'lvl-over', ic: 'target', href: `#/goals/${g.id}`, text: `Срок цели «${g.name}» прошёл, осталось собрать ${formatMoney(p.remaining, g.currency)}` });
  }
  if (!items.length) return '';
  return `<section class="panel alerts">
    <div class="panel-head"><h2>Требует внимания</h2></div>
    ${items.map((i) => `<a class="alert-row ${i.cls}" href="${esc(i.href)}">${icon(i.ic, 18)}<span class="grow">${esc(i.text)}</span>${icon('chevron', 16)}</a>`).join('')}
  </section>`;
}

/** Монтаж: заработано и ожидается — отдельно от денег на счетах */
function montazhPanel() {
  const s = montazhSummary();
  if (!s.hasData) return '';
  const uz = (r) => { const v = s.toUzs(r); return Number.isFinite(v) ? `≈ ${formatMoney(Math.round(v / 100) * 100, 'UZS')}` : ''; };
  const sugg = payoutSuggestions().length;
  const c = s.current;
  return `
    <section class="panel">
      <div class="panel-head">
        <h2>Монтаж</h2>
        <a class="btn btn-ghost btn-sm" href="#/montazh">Подробнее ${icon('chevron', 16)}</a>
      </div>
      <div class="mini-stats">
        <div><span>Текущий период${c ? ` · ${fmtRange(c)}` : ''}</span><b>${c ? fmtRub(c.earned) : '—'}</b><small class="muted">${c ? `${c.count} шт. · ${uz(c.earned)}` : ''}</small></div>
        <div><span>Ожидается выплата</span><b>${fmtRub(s.expectedRub)}</b><small class="muted">${s.expectedRub ? uz(s.expectedRub) + ' · не на счёте' : 'нет'}</small></div>
        <div><span>За ${MONTHS[new Date().getMonth()].toLowerCase()}</span><b>${fmtRub(s.month.earned)}</b><small class="muted">${s.month.count} шт. · ${uz(s.month.earned)}</small></div>
        <div><span>Получено на счёт</span><b>${formatMoney(s.receivedUzs, 'UZS')}</b><small class="muted">${sugg ? `${icon('alert', 13)} есть похожая выплата — проверьте` : 'реальные поступления'}</small></div>
      </div>
    </section>`;
}

/** Итоги текущего месяца — только из реальных операций */
function monthPanel(cur) {
  const n = new Date();
  const a = monthAggregate(n.getFullYear(), n.getMonth(), cur);
  const prev = samePeriodPrev(n.getFullYear(), n.getMonth(), n.getDate(), cur);
  const fc = forecastCurrentMonth(cur);
  if (!a.count && !fc.hasAny) return '';
  const d = deltaPct(a.expense, prev.expense);
  return `
    <section class="panel">
      <div class="panel-head">
        <h2>${MONTHS[n.getMonth()]}</h2>
        <a class="btn btn-ghost btn-sm" href="#/analytics">Аналитика ${icon('chevron', 16)}</a>
      </div>
      <div class="mini-stats">
        <div><span>Доходы</span><b class="pos">+${formatMoney(a.income, cur)}</b></div>
        <div><span>Расходы</span><b>−${formatMoney(a.expense, cur)}</b>
          ${d === null || d === 0 ? '' : `<small class="delta ${d > 0 ? 'delta-bad' : 'delta-good'}">${d > 0 ? '▲' : '▼'} ${Math.abs(d)}% к тем же дням прошлого месяца</small>`}</div>
        <div><span>Переводы людям</span><b>−${formatMoney(a.p2p, cur)}</b></div>
        <div><span>Осталось из доходов</span><b class="${a.net < 0 ? 'neg' : ''}">${formatMoney(a.net, cur, { sign: true })}</b></div>
      </div>
      ${fc.hasAny ? `<p class="muted small mt">Прогноз расходов на покупки до конца месяца: <b>${formatMoney(fc.projected, cur)}</b> (ещё ≈ ${formatMoney(fc.projectedRest, cur)} за ${fc.remaining} дн.)${fc.lowConfidence ? ' — пока приблизительно' : ''}.</p>` : ''}
    </section>`;
}

function renderOnboarding(view) {
  view.innerHTML = `
    <section class="panel onboarding">
      <div class="onb-head">
        <div class="onb-badge">${icon('sparkles', 22)}</div>
        <div>
          <h2>Добро пожаловать в SKAI FINANCE</h2>
          <p class="muted">Создадим ваши счета. Укажите текущий баланс каждого — его можно будет изменить позже.
          Снимите галочку со счёта, который не нужен.</p>
        </div>
      </div>
      <form class="onb-form" novalidate>
        ${PRESETS.map((p, i) => `
          <div class="onb-row">
            <label class="check"><input type="checkbox" name="use${i}" checked> <b>${esc(p.name)}</b></label>
            <input name="bal${i}" inputmode="decimal" placeholder="Баланс, например 1 500 000" autocomplete="off" aria-label="Баланс: ${esc(p.name)}">
            <select name="cur${i}" aria-label="Валюта: ${esc(p.name)}">${CURRENCY_CODES.map((c) => `<option ${c === p.currency ? 'selected' : ''}>${c}</option>`).join('')}</select>
          </div>`).join('')}
        <p class="form-error" data-error hidden></p>
        <div class="row-gap end">
          <button type="button" class="btn btn-ghost" data-action="skip">Создам счета сам</button>
          <button type="submit" class="btn btn-primary">Создать счета</button>
        </div>
      </form>
    </section>`;

  const form = view.querySelector('form');
  const err = view.querySelector('[data-error]');
  form.addEventListener('input', () => form.setAttribute('data-dirty', ''));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.hidden = true;
    const chosen = [];
    for (let i = 0; i < PRESETS.length; i++) {
      if (!form[`use${i}`].checked) continue;
      const amount = parseAmount(form[`bal${i}`].value || '0');
      if (Number.isNaN(amount)) {
        err.textContent = `«${PRESETS[i].name}»: сумма указана неверно. Пример: 1 500 000 или 120,50`;
        err.hidden = false;
        return;
      }
      chosen.push({ ...PRESETS[i], currency: form[`cur${i}`].value, opening_balance: amount });
    }
    if (!chosen.length) { err.textContent = 'Отметьте хотя бы один счёт или нажмите «Создам счета сам»'; err.hidden = false; return; }
    const btn = form.querySelector('[type=submit]');
    btn.disabled = true;
    try {
      for (const a of chosen) await store.saveAccount(a);
      form.removeAttribute('data-dirty');
      await store.setSetting('onboarded', true);
      toast(`Создано счетов: ${chosen.length}`, 'success');
    } catch (ex) {
      err.textContent = ex.message; err.hidden = false;
    } finally { btn.disabled = false; }
  });
  view.querySelector('[data-action=skip]').addEventListener('click', async () => {
    form.removeAttribute('data-dirty');
    await store.setSetting('onboarded', true);
  });
  void CURRENCIES;
}
