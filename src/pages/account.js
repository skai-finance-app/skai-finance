// Карточка отдельного счёта: баланс, действия, история

import { store, ACCOUNT_TYPES } from '../core/store.js';
import { formatMoney, convert, CURRENCIES, parseAmount, toInputValue } from '../core/money.js';
import { esc, formatDate, dayKey, formatDayHeader } from '../core/util.js';
import { icon } from '../ui/icons.js';
import { confirmDialog, toast, openModal } from '../ui/ui.js';
import { navigate } from '../core/router.js';
import { emptyState, txRow } from './common.js';
import { openAccountForm } from './account-form.js';
import { openTxForm } from './tx-form.js';

export function groupByDay(txs) {
  const m = new Map();
  for (const t of txs) {
    const k = dayKey(t.date);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(t);
  }
  return [...m];
}

export const title = 'Счёт';

export function render(view, params) {
  const a = store.getAccount(params.id);
  if (!a) {
    view.innerHTML = emptyState({ iconName: 'info', title: 'Счёт не найден', text: 'Возможно, он был удалён.', actionHtml: '<a class="btn btn-primary" href="#/accounts">К списку счетов</a>' });
    return;
  }
  const t = ACCOUNT_TYPES[a.type] || ACCOUNT_TYPES.other;
  const bal = store.balance(a.id);
  const disp = store.state.settings.displayCurrency;
  const conv = a.currency !== disp ? convert(bal, a.currency, disp, store.state.rates?.values) : NaN;
  const txs = store.accountTransactions(a.id);

  view.innerHTML = `
    <a class="back-link" href="#/accounts">${icon('back', 18)} Все счета</a>
    <section class="bank-card" style="--c:${esc(a.color)}">
      <div class="card-head">
        <span class="acct-ic lg">${icon(t.icon, 22)}</span>
        <div class="grow">
          <h2>${esc(a.name)}${a.archived ? ' <span class="tag">в архиве</span>' : ''}</h2>
          <span class="card-sub">${esc([t.label, a.bank, CURRENCIES[a.currency].name].filter(Boolean).join(' · '))}</span>
        </div>
      </div>
      <div class="card-amount">${formatMoney(bal, a.currency)}</div>
      <div class="card-sub">
        ${Number.isNaN(conv) ? '' : `≈ ${formatMoney(conv, disp)} · `}Начальный остаток ${formatMoney(a.opening_balance, a.currency)} · создан ${esc(formatDate(a.created_at))}
        ${a.include_in_total === false ? ' · не учитывается в общем балансе' : ''}
      </div>
      <div class="card-actions">
        <button type="button" class="btn btn-sm" data-action="edit">${icon('edit', 16)} Изменить</button>
        <button type="button" class="btn btn-sm" data-action="archive">${icon('archive', 16)} ${a.archived ? 'Вернуть из архива' : 'В архив'}</button>
        <button type="button" class="btn btn-sm" data-action="delete">${icon('trash', 16)} Удалить</button>
      </div>
    </section>

    <section class="panel panel-flush">
      <div class="panel-head">
        <h2>История операций${txs.length ? ` <span class="tag">${txs.length}</span>` : ''}</h2>
        <div class="row-gap">
          <button type="button" class="btn btn-sm" data-action="reconcile">Сверить баланс</button>
          <button type="button" class="btn btn-primary btn-sm" data-action="add-tx">${icon('plus', 16)} Операция</button>
        </div>
      </div>
      ${txs.length
        ? groupByDay(txs).map(([k, items]) => `<div class="day-head"><span>${esc(formatDayHeader(k))}</span></div>
            <div class="tx-list">${items.map((t) => txRow(t, { contextAccountId: a.id })).join('')}</div>`).join('')
        : emptyState({ iconName: 'list', title: 'Операций пока нет', text: 'Добавьте доход, расход или перевод — баланс счёта пересчитается автоматически.' })}
    </section>`;

  view.querySelector('[data-action=add-tx]').addEventListener('click', () => openTxForm(null, { account_id: a.id }));
  view.querySelector('.panel-flush').addEventListener('click', (e) => {
    const row = e.target.closest('[data-tx]');
    if (!row) return;
    const t = store.getTransaction(row.dataset.tx);
    if (t) openTxForm(t);
  });
  view.querySelector('[data-action=reconcile]').addEventListener('click', () => {
    openModal({
      title: 'Сверить баланс',
      body: `<p class="muted small">Сейчас по данным приложения: <b>${formatMoney(bal, a.currency)}</b>. Введите, сколько денег на счёте на самом деле (посмотрите в приложении банка). Начальный остаток будет скорректирован — операции не создаются, доходы и расходы не изменятся.</p>
        <label class="field mt"><span>Фактический баланс, ${esc(a.currency)}</span><input name="actual" inputmode="decimal" autocomplete="off" value="${esc(toInputValue(bal))}"></label>`,
      submitText: 'Сохранить',
      onSubmit: async (f) => {
        const v = parseAmount(f.actual.value);
        if (Number.isNaN(v)) throw new Error('Сумма указана неверно. Пример: 1 500 000 или −20 000');
        await store.reconcileBalance(a.id, v);
        toast(`Баланс: ${formatMoney(v, a.currency)}`, 'success');
      },
    });
  });

  view.querySelector('[data-action=edit]').addEventListener('click', () => openAccountForm(a));
  view.querySelector('[data-action=archive]').addEventListener('click', async () => {
    try {
      await store.setAccountArchived(a.id, !a.archived);
      toast(a.archived ? 'Счёт возвращён из архива' : 'Счёт перемещён в архив', 'success');
    } catch (e) { toast(e.message, 'error'); }
  });
  view.querySelector('[data-action=delete]').addEventListener('click', async () => {
    if (txs.length) {
      toast('По счёту есть операции. Удалите их или отправьте счёт в архив.', 'error', { timeout: 5000 });
      return;
    }
    const ok = await confirmDialog({ title: 'Удалить счёт?', text: `Счёт «${a.name}» будет удалён. Это действие нельзя отменить.`, confirmText: 'Удалить', danger: true });
    if (!ok) return;
    try {
      await store.deleteAccount(a.id);
      toast('Счёт удалён', 'success');
      navigate('/accounts');
    } catch (e) { toast(e.message, 'error'); }
  });
}
