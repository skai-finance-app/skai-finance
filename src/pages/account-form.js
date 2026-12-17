// Форма создания / редактирования счёта

import { store, ACCOUNT_TYPES, ACCOUNT_COLORS } from '../core/store.js';
import { CURRENCIES, parseAmount, toInputValue } from '../core/money.js';
import { esc } from '../core/util.js';
import { openModal, toast } from '../ui/ui.js';
import { navigate } from '../core/router.js';

export function openAccountForm(account = null) {
  const a = account || { name: '', type: 'card', bank: '', currency: 'UZS', opening_balance: 0, color: ACCOUNT_COLORS[0], include_in_total: true };
  const hasTx = account ? store.accountTransactions(account.id).length > 0 : false;

  const body = `
    <label class="field"><span>Название *</span>
      <input name="name" required maxlength="60" value="${esc(a.name)}" placeholder="Например: Карта Kapitalbank" autocomplete="off"></label>
    <div class="grid-2">
      <label class="field"><span>Тип</span>
        <select name="type">${Object.entries(ACCOUNT_TYPES).map(([k, v]) => `<option value="${k}" ${k === a.type ? 'selected' : ''}>${v.label}</option>`).join('')}</select></label>
      <label class="field"><span>Валюта</span>
        <select name="currency" ${hasTx ? 'disabled' : ''}>${Object.values(CURRENCIES).map((c) => `<option value="${c.code}" ${c.code === a.currency ? 'selected' : ''}>${c.code} — ${c.name}</option>`).join('')}</select>
        ${hasTx ? '<small class="hint">Валюту нельзя менять: по счёту есть операции</small>' : ''}</label>
    </div>
    <label class="field"><span>Банк / организация</span>
      <input name="bank" maxlength="60" value="${esc(a.bank)}" list="bank-list" placeholder="Необязательно" autocomplete="off">
      <datalist id="bank-list"><option value="Kapitalbank"><option value="Uzum Bank"><option value="Payme"></datalist></label>
    <label class="field"><span>${account ? 'Начальный остаток' : 'Текущий баланс'}</span>
      <input name="opening_balance" inputmode="decimal" value="${esc(toInputValue(a.opening_balance))}" placeholder="0" autocomplete="off">
      <small class="hint">${account ? 'Остаток на момент создания счёта. Текущий баланс = начальный остаток + операции.' : 'Сколько денег на счёте прямо сейчас. Можно с минусом.'}</small></label>
    <div class="field"><span>Цвет</span>
      <div class="color-row">${ACCOUNT_COLORS.map((c) => `<label class="color-dot" style="--c:${c}"><input type="radio" name="color" value="${c}" ${c === a.color ? 'checked' : ''}><i></i></label>`).join('')}</div></div>
    <label class="check"><input type="checkbox" name="include_in_total" ${a.include_in_total !== false ? 'checked' : ''}> Учитывать в общем балансе</label>`;

  openModal({
    title: account ? 'Редактировать счёт' : 'Новый счёт',
    body,
    submitText: account ? 'Сохранить' : 'Создать счёт',
    onSubmit: async (f) => {
      const amount = parseAmount(f.opening_balance.value || '0');
      if (Number.isNaN(amount)) throw new Error('Сумма указана неверно. Пример: 1 500 000 или 120,50');
      const saved = await store.saveAccount({
        id: account?.id,
        name: f.name.value,
        type: f.type.value,
        bank: f.bank.value,
        currency: hasTx ? account.currency : f.currency.value,
        opening_balance: amount,
        color: f.color.value,
        include_in_total: f.include_in_total.checked,
      });
      toast(account ? 'Счёт сохранён' : 'Счёт создан', 'success');
      if (!account) navigate('/accounts/' + saved.id);
    },
  });
}
