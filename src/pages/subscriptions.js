// Раздел «Подписки»: подписки и регулярные платежи, история цены и оплат,
// возможные подписки — только на проверку пользователем.

import { store } from '../core/store.js';
import { formatMoney, parseAmount, toInputValue, CURRENCIES, CURRENCY_CODES } from '../core/money.js';
import { esc, formatDate } from '../core/util.js';
import { icon } from '../ui/icons.js';
import { openModal, toast, confirmDialog } from '../ui/ui.js';
import { navigate } from '../core/router.js';
import { emptyState, txRow } from './common.js';
import { openTxForm } from './tx-form.js';
import {
  PERIODS, liveSubscriptions, getSubscription, subscriptionPayments, saveSubscription, setSubscriptionStatus,
  deleteSubscription, paySubscription, skipSubscription, subscriptionsSummary, detectSubscriptionCandidates,
  dismissCandidate, confirmCandidate, ymd, parseYmd, daysBetween,
} from '../core/planning.js';

export const title = 'Подписки';

export function dueLabel(dateStr, now = new Date()) {
  const d = parseYmd(dateStr);
  if (!d) return { text: '—', cls: '' };
  const n = daysBetween(now, d);
  if (n < 0) return { text: `просрочено на ${-n} дн. — отметьте оплату или пропуск`, cls: 'neg' };
  if (n === 0) return { text: 'сегодня', cls: 'warn-line' };
  if (n === 1) return { text: 'завтра', cls: 'warn-line' };
  if (n <= 3) return { text: `через ${n} дн.`, cls: 'warn-line' };
  const short = d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
  return { text: `через ${n} дн. · ${short}`, short: `через ${n} дн.`, cls: 'muted' };
}
const plural = (n, one, few, many) => { const a = n % 100, b = n % 10; return a > 10 && a < 20 ? many : b === 1 ? one : b >= 2 && b <= 4 ? few : many; };

export function render(view, params) {
  if (params?.id) return renderSub(view, params.id);
  const cur = store.state.settings.displayCurrency;
  const subs = liveSubscriptions();
  const active = subs.filter((s) => s.status === 'active').sort((a, b) => a.next_date.localeCompare(b.next_date));
  const cancelled = subs.filter((s) => s.status === 'cancelled');
  const sum = subscriptionsSummary(cur);
  const cands = detectSubscriptionCandidates();

  view.innerHTML = `
    ${active.length ? `<section class="stats3">
      <div class="stat"><span>Активных подписок</span><b>${active.length}</b></div>
      <div class="stat"><span>В месяц (в среднем)</span><b>${formatMoney(sum.monthly, cur)}</b><small>годовые и квартальные — в пересчёте на месяц</small></div>
      <div class="stat stat-wide"><span>Платежи в ближайшие 30 дней</span><b>${formatMoney(sum.upcoming, cur)}</b>${sum.noRate ? `<small>без курса: ${sum.noRate}</small>` : ''}</div>
    </section>` : ''}

    ${cands.length ? `<section class="panel review-panel">
      <div class="panel-head"><h2>${icon('alert', 18)} На проверку: похоже на подписку</h2><span class="tag tag-warn">${cands.length}</span></div>
      <p class="muted small">Найдены повторяющиеся платежи одному получателю. Это <b>не подтверждённые подписки</b> — они не учитываются, пока вы их не подтвердите.</p>
      <div class="cand-list">${cands.map((c) => `
        <div class="cand-row">
          <div class="grow"><b>${esc(c.name)}</b>
            <small class="muted">${c.count} ${plural(c.count, 'платёж', 'платежа', 'платежей')} · примерно ${esc(PERIODS[c.period].label.toLowerCase())} · ${c.minAmount === c.maxAmount ? formatMoney(c.amount, c.currency) : `${formatMoney(c.minAmount, c.currency)} – ${formatMoney(c.maxAmount, c.currency)}`} · последний ${esc(formatDate(parseYmd(c.lastDate)))}</small></div>
          <div class="row-gap">
            <button type="button" class="btn btn-sm btn-primary" data-confirm="${esc(c.key)}">${icon('check', 15)} Это подписка</button>
            <button type="button" class="btn btn-sm" data-dismiss="${esc(c.key)}">Не подписка</button>
          </div>
        </div>`).join('')}</div>
    </section>` : ''}

    <section class="panel panel-flush">
      <div class="panel-head">
        <h2>Подписки и регулярные платежи</h2>
        <button type="button" class="btn btn-primary btn-sm" data-new>${icon('plus', 16)} Добавить</button>
      </div>
      ${active.length ? `<div class="sub-list">${active.map(subRow).join('')}</div>`
        : emptyState({ iconName: 'repeat', title: 'Подписок пока нет', text: 'Добавьте регулярные платежи — Adobe, Claude, связь, интернет, аренду. Приложение напомнит о дате платежа и сохранит историю цены.' })}
    </section>
    ${cancelled.length ? `<details class="panel panel-flush"><summary class="section-title pad">Отменённые (${cancelled.length})</summary><div class="sub-list">${cancelled.map(subRow).join('')}</div></details>` : ''}
    <p class="muted small">«Оплачено» создаёт настоящую операцию-расход на выбранном счёте и переносит дату следующего платежа. «Пропустить» — только переносит дату, без операции.</p>`;

  view.querySelector('[data-new]').addEventListener('click', () => openSubForm());
  view.querySelectorAll('[data-sub]').forEach((row) => row.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    navigate('/subscriptions/' + row.dataset.sub);
  }));
  bindRowActions(view);
  view.querySelectorAll('[data-dismiss]').forEach((b) => b.addEventListener('click', async () => {
    try { await dismissCandidate(b.dataset.dismiss); toast('Больше не будем предлагать', 'success'); } catch (e) { toast(e.message, 'error'); }
  }));
  view.querySelectorAll('[data-confirm]').forEach((b) => b.addEventListener('click', () => {
    const c = cands.find((x) => x.key === b.dataset.confirm);
    if (c) openSubForm(null, c);
  }));
}

function subRow(s) {
  const due = s.status === 'active' ? dueLabel(s.next_date) : { text: `отменена ${formatDate(s.cancelled_at)}`, cls: 'muted' };
  const changed = s.price_history.length > 1;
  return `
    <div class="sub-row ${s.status === 'cancelled' ? 'is-cancelled' : ''}" data-sub="${esc(s.id)}" role="link" tabindex="0">
      <span class="tx-ic tx-ic-transfer">${icon('repeat', 18)}</span>
      <span class="tx-main"><b>${esc(s.name)}${changed ? ' <span class="tag">цена менялась</span>' : ''}</b>
        <small class="${due.cls}">${s.status === 'active' ? `${icon('calendar', 13)} ` : ''}${esc(due.text)}</small></span>
      <span class="tx-sum"><b class="tx-amt">${formatMoney(s.amount, s.currency)}</b><small>${esc(PERIODS[s.period].short)}</small></span>
      ${s.status === 'active' ? `<span class="sub-actions">
        <button type="button" class="btn btn-sm" data-pay="${esc(s.id)}">${icon('check', 15)} Оплачено</button>
        <button type="button" class="btn btn-ghost btn-sm" data-skip="${esc(s.id)}">Пропустить</button>
      </span>` : ''}
    </div>`;
}

function bindRowActions(root) {
  root.querySelectorAll('[data-pay]').forEach((b) => b.addEventListener('click', () => openPayForm(getSubscription(b.dataset.pay))));
  root.querySelectorAll('[data-skip]').forEach((b) => b.addEventListener('click', async () => {
    const s = getSubscription(b.dataset.skip);
    const ok = await confirmDialog({ title: 'Пропустить платёж?', text: `Платёж «${s.name}» от ${formatDate(parseYmd(s.next_date))} будет пропущен без операции, следующая дата сдвинется на период.`, confirmText: 'Пропустить' });
    if (!ok) return;
    try { await skipSubscription(s.id); toast('Дата следующего платежа перенесена', 'success'); } catch (e) { toast(e.message, 'error'); }
  }));
}

function renderSub(view, id) {
  const s = getSubscription(id);
  if (!s) {
    view.innerHTML = emptyState({ iconName: 'repeat', title: 'Подписка не найдена', text: 'Возможно, она была удалена.', actionHtml: '<a class="btn btn-primary" href="#/subscriptions">К подпискам</a>' });
    return;
  }
  const pays = subscriptionPayments(s.id);
  const due = s.status === 'active' ? dueLabel(s.next_date) : null;
  const cat = store.getCategory(s.category_id);
  const acc = store.getAccount(s.account_id);
  view.innerHTML = `
    <a class="back-link" href="#/subscriptions">${icon('back', 18)} Все подписки</a>
    <section class="panel">
      <div class="goal-top">
        <span class="tx-ic tx-ic-transfer">${icon('repeat', 20)}</span>
        <div class="grow"><h2>${esc(s.name)} ${s.status === 'cancelled' ? '<span class="tag">отменена</span>' : '<span class="tag tag-ok">активна</span>'}</h2>
          <small class="muted">${esc(PERIODS[s.period].label)}${s.source === 'detected' ? ' · найдена по операциям, подтверждена вами' : ''}</small></div>
        <b class="goal-pct">${formatMoney(s.amount, s.currency)}</b>
      </div>
      <div class="kv mt">
        <div><span>Следующий платёж</span><b class="${due?.cls === 'neg' ? 'neg' : ''}">${s.status === 'active' ? esc(formatDate(parseYmd(s.next_date))) : '—'}</b>${due ? `<small class="${due.cls}">${esc(due.short || due.text)}</small>` : ''}</div>
        <div><span>Счёт списания</span><b>${esc(acc?.name || 'не указан')}</b></div>
        <div><span>Категория</span><b>${esc(cat ? store.categoryLabel(cat.id) : 'Подписки и сервисы')}</b></div>
        <div><span>Оплат в учёте</span><b>${pays.length}</b></div>
      </div>
      ${s.note ? `<p class="muted small mt">${esc(s.note)}</p>` : ''}
      <div class="row-gap wrap mt">
        ${s.status === 'active' ? `<button type="button" class="btn btn-primary btn-sm" data-pay="${esc(s.id)}">${icon('check', 16)} Оплачено</button>
          <button type="button" class="btn btn-sm" data-skip="${esc(s.id)}">Пропустить платёж</button>` : ''}
        <button type="button" class="btn btn-sm" data-act="edit">${icon('edit', 16)} Изменить</button>
        <button type="button" class="btn btn-sm" data-act="status">${s.status === 'active' ? 'Отменить подписку' : 'Возобновить'}</button>
        <button type="button" class="btn btn-sm btn-danger-ghost" data-act="delete">${icon('trash', 16)} Удалить</button>
      </div>
    </section>
    <section class="panel">
      <div class="panel-head"><h2>История стоимости</h2></div>
      <div class="table-wrap"><table class="data-table">
        <thead><tr><th>С даты</th><th>Стоимость</th><th>Изменение</th></tr></thead>
        <tbody>${[...s.price_history].reverse().map((h, i, arr) => {
          const prev = arr[i + 1];
          const diff = prev && prev.currency === h.currency ? h.amount - prev.amount : null;
          return `<tr><td>${esc(formatDate(parseYmd(h.date)))}</td><td class="num">${formatMoney(h.amount, h.currency)}</td><td class="num">${diff == null ? (prev ? 'смена валюты' : 'начальная') : diff ? `<span class="${diff > 0 ? 'neg' : 'pos'}">${formatMoney(diff, h.currency, { sign: true })} (${diff > 0 ? '+' : ''}${Math.round((diff / prev.amount) * 100)}%)</span>` : '—'}</td></tr>`;
        }).join('')}</tbody>
      </table></div>
    </section>
    <section class="panel panel-flush">
      <div class="panel-head"><h2>Оплаты${pays.length ? ` <span class="tag">${pays.length}</span>` : ''}</h2></div>
      ${pays.length ? `<div class="tx-list">${pays.map((t) => txRow(t)).join('')}</div>` : '<p class="muted pad">Оплат пока нет. Нажмите «Оплачено», когда пройдёт списание.</p>'}
    </section>`;

  bindRowActions(view);
  view.querySelectorAll('[data-tx]').forEach((r) => r.addEventListener('click', () => { const t = store.getTransaction(r.dataset.tx); if (t) openTxForm(t); }));
  const act = (n, fn) => view.querySelector(`[data-act=${n}]`).addEventListener('click', fn);
  act('edit', () => openSubForm(s));
  act('status', async () => {
    if (s.status === 'active') {
      const ok = await confirmDialog({ title: 'Отменить подписку?', text: `«${s.name}» будет отмечена отменённой и исчезнет из ближайших платежей. История сохранится, подписку можно возобновить.`, confirmText: 'Отменить подписку', danger: true });
      if (!ok) return;
      try { await setSubscriptionStatus(s.id, 'cancelled'); toast('Подписка отменена', 'success'); } catch (e) { toast(e.message, 'error'); }
    } else {
      openModal({
        title: 'Возобновить подписку', submitText: 'Возобновить',
        body: `<label class="field"><span>Дата следующего платежа</span><input type="date" name="next" value="${esc(s.next_date && parseYmd(s.next_date) >= parseYmd(ymd()) ? s.next_date : ymd())}"></label>`,
        onSubmit: async (f) => { await setSubscriptionStatus(s.id, 'active', f.next.value); toast('Подписка снова активна', 'success'); },
      });
    }
  });
  act('delete', async () => {
    const ok = await confirmDialog({ title: 'Удалить подписку?', text: `«${s.name}» будет удалена вместе с историей цены. Операции-оплаты (${pays.length}) останутся в истории операций. Если подписка просто закончилась — лучше «Отменить».`, confirmText: 'Удалить', danger: true });
    if (!ok) return;
    try { await deleteSubscription(s.id); toast('Подписка удалена', 'success'); navigate('/subscriptions'); } catch (e) { toast(e.message, 'error'); }
  });
}

const accOptions = (sel, cur) => store.activeAccounts().map((a) => `<option value="${esc(a.id)}" data-cur="${a.currency}" ${a.id === sel ? 'selected' : ''}>${esc(a.name)} · ${a.currency}</option>`).join('');
function catOptions(sel) {
  const def = sel || store.liveCategories('expense').find((c) => c.name === 'Подписки и сервисы')?.id;
  return store.categoryTree('expense').map((p) => [p, ...p.children].map((c, i) => `<option value="${esc(c.id)}" ${c.id === def ? 'selected' : ''}>${i && c.parent_id ? '    ' : ''}${esc(c.icon)} ${esc(c.name)}</option>`).join('')).join('');
}

/** Форма подписки. cand — подтверждаемый кандидат (предзаполнение). */
export function openSubForm(sub = null, cand = null) {
  const v = sub || {
    name: cand?.name || '', amount: cand?.amount || null, currency: cand?.currency || store.state.settings.displayCurrency,
    period: cand?.period || 'month', next_date: cand?.nextDate || '', account_id: cand?.account_id || store.activeAccounts()[0]?.id || '',
    category_id: cand?.category_id || null, note: '',
  };
  openModal({
    title: sub ? 'Изменить подписку' : cand ? 'Подтвердить подписку' : 'Новая подписка',
    submitText: sub ? 'Сохранить' : cand ? 'Подтвердить' : 'Добавить',
    body: `
      ${cand ? `<p class="info-line mb">${icon('info', 18)}<span>Найдено похожих платежей: ${cand.count}. Проверьте данные — после подтверждения эти операции будут привязаны к подписке как её оплаты.</span></p>` : ''}
      <label class="field"><span>Название</span><input name="name" maxlength="60" autocomplete="off" value="${esc(v.name)}" placeholder="Например, Adobe Premiere Pro"></label>
      <div class="grid-2">
        <label class="field"><span>Стоимость</span><input name="amount" inputmode="decimal" autocomplete="off" placeholder="0" value="${v.amount ? esc(toInputValue(v.amount)) : ''}"></label>
        <label class="field"><span>Валюта</span><select name="currency">${CURRENCY_CODES.map((k) => `<option value="${k}" ${k === v.currency ? 'selected' : ''}>${k} · ${esc(CURRENCIES[k].name)}</option>`).join('')}</select></label>
      </div>
      ${sub ? '<p class="hint mb">Если цена изменилась — просто укажите новую: старая останется в истории стоимости.</p>' : ''}
      <div class="grid-2">
        <label class="field"><span>Периодичность</span><select name="period">${Object.entries(PERIODS).map(([k, p]) => `<option value="${k}" ${k === v.period ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}</select></label>
        <label class="field"><span>Следующий платёж</span><input type="date" name="next_date" value="${esc(v.next_date || '')}"></label>
      </div>
      <div class="grid-2">
        <label class="field"><span>Счёт списания</span><select name="account_id"><option value="">Не указан</option>${accOptions(v.account_id)}</select></label>
        <label class="field"><span>Категория</span><select name="category_id">${catOptions(v.category_id)}</select></label>
      </div>
      <label class="field"><span>Заметка</span><input name="note" maxlength="300" autocomplete="off" value="${esc(v.note || '')}" placeholder="Необязательно"></label>`,
    onSubmit: async (f) => {
      const amount = parseAmount(f.amount.value);
      if (Number.isNaN(amount) || amount <= 0) throw new Error('Укажите стоимость больше нуля');
      if (!sub || sub.status === 'active') { if (!f.next_date.value) throw new Error('Укажите дату следующего платежа'); }
      const input = {
        id: sub?.id, name: f.name.value, amount, currency: f.currency.value, period: f.period.value,
        next_date: f.next_date.value || sub?.next_date, account_id: f.account_id.value || null,
        category_id: f.category_id.value || null, note: f.note.value, status: sub?.status || 'active',
      };
      if (cand) {
        input.price_date = cand.lastDate;
        await confirmCandidate(cand, input);
        toast('Подписка подтверждена, платежи привязаны', 'success');
      } else {
        await saveSubscription(input);
        toast(sub ? 'Подписка сохранена' : 'Подписка добавлена', 'success');
      }
    },
  });
}

/** Отметить оплату: создаёт реальную операцию-расход */
export function openPayForm(s) {
  if (!s) return;
  if (!store.activeAccounts().length) { toast('Сначала создайте счёт', 'error'); return; }
  const accId = store.getAccount(s.account_id) ? s.account_id : store.activeAccounts()[0].id;
  const due = parseYmd(s.next_date);
  const dateDefault = due && due <= new Date() ? s.next_date : ymd();
  openModal({
    title: `Оплата: ${s.name}`, submitText: 'Записать оплату',
    body: `
      <p class="muted small mb">Платёж по графику: ${esc(formatDate(due))}. Будет создан расход на выбранном счёте, а дата следующего платежа сдвинется на период.</p>
      <label class="field"><span>Сумма</span><div class="amount-input"><input name="amount" inputmode="decimal" autocomplete="off" value="${esc(toInputValue(s.amount))}"><b data-cur></b></div></label>
      <label class="check mb" data-newprice hidden><input type="checkbox" name="newprice" checked> Это новая стоимость подписки (сохранить в историю цены)</label>
      <label class="field"><span>Счёт списания</span><select name="account_id">${accOptions(accId)}</select></label>
      <p class="hint mb" data-curhint hidden></p>
      <label class="field"><span>Дата оплаты</span><input type="date" name="date" value="${esc(dateDefault)}" max="${ymd()}"></label>`,
    onMount: (f) => {
      const sync = () => {
        const cur = f.account_id.selectedOptions[0]?.dataset.cur;
        f.querySelector('[data-cur]').textContent = CURRENCIES[cur]?.symbol || '';
        const same = cur === s.currency;
        const amt = parseAmount(f.amount.value);
        f.querySelector('[data-newprice]').hidden = !(same && !Number.isNaN(amt) && amt !== s.amount);
        const h = f.querySelector('[data-curhint]');
        h.hidden = same;
        h.textContent = same ? '' : `Счёт в ${cur}, подписка в ${s.currency}: укажите сумму, которая списалась в ${cur}. Стоимость подписки не изменится.`;
      };
      f.amount.addEventListener('input', sync);
      f.account_id.addEventListener('change', sync);
      sync();
    },
    onSubmit: async (f) => {
      const amount = parseAmount(f.amount.value);
      if (Number.isNaN(amount) || amount <= 0) throw new Error('Укажите сумму больше нуля');
      if (!f.date.value) throw new Error('Укажите дату оплаты');
      const [y, m, d] = f.date.value.split('-').map(Number);
      const now = new Date();
      const date = new Date(y, m - 1, d, now.getHours(), now.getMinutes()).toISOString();
      await paySubscription(s.id, { account_id: f.account_id.value, amount, date, newPrice: !f.querySelector('[data-newprice]').hidden && f.newprice.checked });
      toast('Оплата записана в операции', 'success');
    },
  });
}
