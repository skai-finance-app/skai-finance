// Список счетов

import { store } from '../core/store.js';
import { icon } from '../ui/icons.js';
import { accountRow, emptyState } from './common.js';
import { openAccountForm } from './account-form.js';
import { formatMoney } from '../core/money.js';

export const title = 'Счета';

export function render(view) {
  const active = store.activeAccounts();
  const archived = store.archivedAccounts();
  const { total, currency, missing } = store.totals();

  view.innerHTML = `
    <section class="panel panel-flush">
      <div class="panel-head">
        <div>
          <h2>Активные счета</h2>
          <p class="muted small">В общем балансе: <b class="num">${formatMoney(total, currency)}</b>${missing.length ? ' (без счетов без курса)' : ''}</p>
        </div>
        <button type="button" class="btn btn-primary btn-sm" data-action="add">${icon('plus', 16)} Добавить счёт</button>
      </div>
      ${active.length
        ? `<div class="acct-list">${active.map(accountRow).join('')}</div>`
        : emptyState({ iconName: 'wallet', title: 'Нет активных счетов', text: 'Нажмите «Добавить счёт», чтобы создать первый.' })}
    </section>
    ${archived.length ? `
      <details class="panel">
        <summary><h2 class="inline">Архив (${archived.length})</h2></summary>
        <div class="acct-list">${archived.map(accountRow).join('')}</div>
      </details>` : ''}`;

  view.querySelector('[data-action=add]').addEventListener('click', () => openAccountForm());
}
