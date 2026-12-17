// Общие фрагменты разметки страниц

import { store, ACCOUNT_TYPES } from '../core/store.js';
import { formatMoney, convert } from '../core/money.js';
import { esc } from '../core/util.js';
import { icon } from '../ui/icons.js';

export function accountRow(a) {
  const bal = store.balance(a.id);
  const disp = store.state.settings.displayCurrency;
  const conv = a.currency !== disp ? convert(bal, a.currency, disp, store.state.rates?.values) : NaN;
  const t = ACCOUNT_TYPES[a.type] || ACCOUNT_TYPES.other;
  return `
    <a class="acct-row" href="#/accounts/${esc(a.id)}">
      <span class="acct-ic" style="--c:${esc(a.color)}">${icon(t.icon)}</span>
      <span class="acct-main">
        <b>${esc(a.name)}</b>
        <small>${esc([t.label, a.bank].filter(Boolean).join(' · '))}${a.include_in_total === false ? ' · не в общем балансе' : ''}</small>
      </span>
      <span class="acct-bal">
        <b class="${bal < 0 ? 'neg' : ''}">${formatMoney(bal, a.currency)}</b>
        ${Number.isNaN(conv) ? '' : `<small>≈ ${formatMoney(conv, disp)}</small>`}
      </span>
      ${icon('chevron', 18)}
    </a>`;
}

/**
 * Строка операции. Перевод показывается одной строкой «Откуда → Куда»
 * (contextAccountId — в истории счёта показываем только его сторону со знаком).
 */
export function txRow(t, { contextAccountId = null } = {}) {
  let title, sub, amountHtml, iconHtml;
  const acc = store.getAccount(t.account_id);
  if (t.kind === 'transfer') {
    const legs = store.transferLegs(t);
    const from = store.getAccount(legs.out?.account_id);
    const to = store.getAccount(legs.in?.account_id);
    title = t.payee || 'Перевод между счетами';
    sub = `${from?.name || '?'} → ${to?.name || '?'}`;
    iconHtml = `<span class="tx-ic tx-ic-transfer">${icon('repeat', 18)}</span>`;
    if (contextAccountId) {
      const sign = t.direction === 'in' ? '+' : '−';
      amountHtml = `<b class="tx-amt">${sign}${formatMoney(t.amount, t.currency)}</b>`;
    } else {
      const outA = legs.out ? formatMoney(legs.out.amount, legs.out.currency) : '';
      const inA = legs.in && legs.out && legs.in.currency !== legs.out.currency ? `<small>→ ${formatMoney(legs.in.amount, legs.in.currency)}</small>` : '';
      amountHtml = `<b class="tx-amt">${outA}</b>${inA}`;
    }
  } else if (t.kind === 'p2p') {
    title = t.payee || 'Перевод человеку';
    sub = ['Перевод человеку', contextAccountId ? '' : acc?.name].filter(Boolean).join(' · ');
    iconHtml = `<span class="tx-ic tx-ic-p2p">${icon('user', 18)}</span>`;
    amountHtml = `<b class="tx-amt">−${formatMoney(t.amount, t.currency)}</b>`;
  } else {
    const c = store.getCategory(t.category_id);
    title = t.payee || (c ? c.name : t.kind === 'income' ? 'Доход' : 'Расход');
    sub = [c ? store.categoryLabel(c.id) : 'Без категории', contextAccountId ? '' : acc?.name].filter(Boolean).join(' · ');
    iconHtml = `<span class="tx-ic" style="--c:${esc(c?.color || '#52525b')}">${c ? esc(c.icon) : icon(t.kind === 'income' ? 'plus' : 'card', 18)}</span>`;
    amountHtml = `<b class="tx-amt ${t.kind === 'income' ? 'pos' : ''}">${t.kind === 'income' ? '+' : '−'}${formatMoney(t.amount, t.currency)}</b>`;
  }
  const note = t.note ? `<small class="tx-note">${esc(t.note)}</small>` : '';
  const review = t.status === 'needs_review' ? '<span class="tag tag-warn">проверить</span>' : '';
  return `
    <button type="button" class="tx-row" data-tx="${esc(t.id)}">
      ${iconHtml}
      <span class="tx-main"><b>${esc(title)} ${review}</b><small>${esc(sub)} · ${new Date(t.date).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}</small>${note}</span>
      <span class="tx-sum">${amountHtml}</span>
    </button>`;
}

export function emptyState({ iconName = 'info', title, text, actionHtml = '' }) {
  return `<div class="empty">
    <div class="empty-ic">${icon(iconName, 28)}</div>
    <h3>${esc(title)}</h3>
    ${text ? `<p>${esc(text)}</p>` : ''}
    ${actionHtml}
  </div>`;
}
