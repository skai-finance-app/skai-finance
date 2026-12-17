// Форма операции: расход / доход / перевод между своими счетами.

import { store } from '../core/store.js';
import { parseAmount, toInputValue, convert, formatMoney, CURRENCIES } from '../core/money.js';
import { esc, toLocalInput } from '../core/util.js';
import { openModal, toast, confirmDialog } from '../ui/ui.js';
import { budgetsForCategory } from '../core/planning.js';

const KIND_LABELS = { expense: 'Расход', income: 'Доход', p2p: 'Человеку', transfer: 'Между счетами' };
const KIND_SAVED = { expense: 'Расход добавлен', income: 'Доход добавлен', p2p: 'Перевод человеку добавлен', transfer: 'Перевод между счетами добавлен' };
const LAST_ACC = 'skai-last-account';

function categoryOptions(kind, selected) {
  const tree = store.categoryTree(kind);
  const opt = (c, indent) => `<option value="${esc(c.id)}" ${c.id === selected ? 'selected' : ''}>${indent ? '    ' : ''}${esc(c.icon)} ${esc(c.name)}</option>`;
  return `<option value="">Без категории</option>` + tree.map((p) => opt(p, false) + p.children.map((c) => opt(c, true)).join('')).join('');
}

function accountOptions(selected, extraIds = []) {
  const list = store.activeAccounts();
  for (const id of extraIds) {
    const a = store.getAccount(id);
    if (a && !list.includes(a)) list.push(a);
  }
  return list.map((a) => `<option value="${esc(a.id)}" data-cur="${a.currency}" ${a.id === selected ? 'selected' : ''}>${esc(a.name)} · ${a.currency}${a.archived ? ' (архив)' : ''}</option>`).join('');
}

/**
 * Открыть форму. tx — существующая запись (любая половина перевода) или null.
 * preset — значения по умолчанию для новой операции ({ kind, account_id }).
 */
export function openTxForm(tx = null, preset = {}) {
  if (!store.activeAccounts().length && !tx) {
    toast('Сначала создайте хотя бы один счёт', 'error');
    return;
  }
  // У перевода форма всегда показывает направление «откуда → куда»
  let v;
  if (tx?.kind === 'transfer') {
    const legs = store.transferLegs(tx);
    v = {
      id: tx.id, kind: 'transfer', account_id: legs.out?.account_id, to_account_id: legs.in?.account_id,
      amount: legs.out?.amount, to_amount: legs.in?.amount, date: tx.date, payee: tx.payee, note: tx.note,
    };
  } else if (tx) {
    v = { ...tx };
  } else {
    const last = localStorage.getItem(LAST_ACC);
    const accId = preset.account_id || (store.getAccount(last) && !store.getAccount(last).archived ? last : store.activeAccounts()[0].id);
    v = { kind: preset.kind || 'expense', account_id: accId, date: new Date().toISOString(), payee: '', note: '' };
  }
  const involved = [v.account_id, v.to_account_id].filter(Boolean);
  if (!v.to_account_id) v.to_account_id = store.activeAccounts().find((a) => a.id !== v.account_id)?.id || '';

  const body = `
    <input type="hidden" name="kind" value="${v.kind}">
    <div class="seg seg-lg seg-full" role="tablist" aria-label="Тип операции">
      ${Object.entries(KIND_LABELS).map(([k, l]) => `<button type="button" role="tab" data-kind="${k}" class="${k === v.kind ? 'active' : ''}">${l}</button>`).join('')}
    </div>
    <label class="field mt"><span data-amount-label>Сумма</span>
      <div class="amount-input"><input name="amount" inputmode="decimal" autocomplete="off" placeholder="0" value="${v.amount ? esc(toInputValue(v.amount)) : ''}"><b data-cur-from></b></div></label>
    <label class="field"><span data-from-label>Счёт</span>
      <select name="account_id">${accountOptions(v.account_id, involved)}</select></label>
    <div data-transfer>
      <label class="field"><span>Куда (свой счёт)</span>
        <select name="to_account_id">${accountOptions(v.to_account_id, involved)}</select></label>
      <label class="field" data-to-amount><span>Зачислено на счёт</span>
        <div class="amount-input"><input name="to_amount" inputmode="decimal" autocomplete="off" placeholder="0" value="${v.to_amount ? esc(toInputValue(v.to_amount)) : ''}"><b data-cur-to></b></div>
        <small class="hint" data-rate-hint></small></label>
      <p class="hint mb">Перевод между своими счетами не считается ни доходом, ни расходом. Перевод на чужую карту — выберите вкладку «Человеку».</p>
    </div>
    <p class="hint mb" data-p2p-hint>Деньги уходят со счёта, но это не покупка: в аналитике переводы людям показываются отдельно от расходов.</p>
    <label class="field" data-category><span>Категория</span>
      <select name="category_id"></select></label>
    <div class="grid-2">
      <label class="field"><span>Дата и время</span><input type="datetime-local" name="date" value="${esc(toLocalInput(v.date))}" required></label>
      <label class="field"><span data-payee-label>Получатель / источник</span><input name="payee" maxlength="80" autocomplete="off" value="${esc(v.payee || '')}" placeholder="Необязательно"></label>
    </div>
    <label class="field"><span>Комментарий</span><input name="note" maxlength="300" autocomplete="off" value="${esc(v.note || '')}" placeholder="Необязательно"></label>
    ${tx ? '<button type="button" class="btn btn-danger-ghost btn-sm" data-delete>Удалить операцию</button>' : ''}`;

  openModal({
    title: tx ? 'Изменить операцию' : 'Новая операция',
    body,
    submitText: tx ? 'Сохранить' : 'Добавить',
    onMount: (f, close) => {
      let toAmountTouched = !!v.to_amount && tx?.kind === 'transfer';
      const curOf = (sel) => sel.selectedOptions[0]?.dataset.cur || 'UZS';
      const sync = () => {
        const kind = f.kind.value;
        f.querySelectorAll('[data-kind]').forEach((b) => b.classList.toggle('active', b.dataset.kind === kind));
        f.querySelector('[data-transfer]').hidden = kind !== 'transfer';
        f.querySelector('[data-category]').hidden = kind === 'transfer' || kind === 'p2p';
        f.querySelector('[data-p2p-hint]').hidden = kind !== 'p2p';
        f.querySelector('[data-from-label]').textContent = kind === 'transfer' ? 'Откуда' : kind === 'income' ? 'На счёт' : 'Со счёта';
        f.querySelector('[data-payee-label]').textContent = { income: 'Источник', expense: 'Получатель', p2p: 'Кому', transfer: 'Описание' }[kind];
        f.payee.placeholder = kind === 'p2p' ? 'Имя человека' : 'Необязательно';
        const fromCur = curOf(f.account_id);
        const toCur = curOf(f.to_account_id);
        f.querySelector('[data-cur-from]').textContent = CURRENCIES[fromCur].symbol;
        f.querySelector('[data-cur-to]').textContent = CURRENCIES[toCur].symbol;
        const diff = kind === 'transfer' && fromCur !== toCur;
        f.querySelector('[data-to-amount]').hidden = !diff;
        const hint = f.querySelector('[data-rate-hint]');
        hint.textContent = '';
        if (diff) {
          const amt = parseAmount(f.amount.value);
          const est = Number.isNaN(amt) ? NaN : convert(amt, fromCur, toCur, store.state.rates?.values);
          if (!Number.isNaN(est)) {
            hint.textContent = `По курсу ЦБ ≈ ${formatMoney(est, toCur)}. Укажите сумму, которая реально пришла.`;
            if (!toAmountTouched) f.to_amount.value = toInputValue(est);
          } else hint.textContent = 'Укажите сумму, которая реально пришла на счёт.';
        }
      };
      const fillCategories = () => {
        const kind = f.kind.value;
        if (kind === 'transfer' || kind === 'p2p') return;
        const keep = f.category_id.value || (kind === v.kind ? v.category_id : '');
        f.category_id.innerHTML = categoryOptions(kind, keep);
      };
      f.querySelectorAll('[data-kind]').forEach((b) => b.addEventListener('click', () => {
        f.kind.value = b.dataset.kind;
        f.category_id.value = '';
        fillCategories();
        sync();
      }));
      f.amount.addEventListener('input', sync);
      f.to_amount.addEventListener('input', () => { toAmountTouched = true; });
      f.account_id.addEventListener('change', () => { toAmountTouched = false; sync(); });
      f.to_account_id.addEventListener('change', () => { toAmountTouched = false; sync(); });
      fillCategories();
      sync();

      f.querySelector('[data-delete]')?.addEventListener('click', async () => {
        const ok = await confirmTxDelete(tx);
        if (ok) close();
      });
    },
    onSubmit: async (f) => {
      const kind = f.kind.value;
      const amount = parseAmount(f.amount.value);
      if (Number.isNaN(amount) || amount <= 0) throw new Error('Укажите сумму больше нуля. Пример: 150 000 или 12,50');
      let to_amount = null;
      if (kind === 'transfer' && curOf2(f.account_id) !== curOf2(f.to_account_id)) {
        to_amount = parseAmount(f.to_amount.value);
        if (Number.isNaN(to_amount) || to_amount <= 0) throw new Error('Укажите сумму зачисления больше нуля');
      }
      if (!f.date.value) throw new Error('Укажите дату');
      const saved = await store.saveTransaction({
        id: tx?.id,
        kind,
        account_id: f.account_id.value,
        to_account_id: kind === 'transfer' ? f.to_account_id.value : null,
        amount,
        to_amount,
        category_id: kind === 'income' || kind === 'expense' ? f.category_id.value : null,
        date: new Date(f.date.value).toISOString(),
        payee: f.payee.value,
        note: f.note.value,
      });
      try { localStorage.setItem(LAST_ACC, f.account_id.value); } catch { /* ignore */ }
      toast(tx ? 'Операция сохранена' : KIND_SAVED[kind], 'success');
      // Предупреждение о бюджете этой категории (и её родителя)
      if (kind === 'expense' && saved.category_id) {
        for (const b of budgetsForCategory(saved.category_id, new Date(saved.date))) {
          if (b.level === 'ok') continue;
          const name = store.categoryLabel(b.budget.category_id);
          toast(b.level === 'over'
            ? `⚠ Бюджет «${name}» превышен: ${formatMoney(b.spent, b.currency)} из ${formatMoney(b.limit, b.currency)}`
            : `⚠ Бюджет «${name}»: потрачено ${b.pct}%, осталось ${formatMoney(b.left, b.currency)}`, b.level === 'over' ? 'error' : 'info', { timeout: 6000 });
        }
      }
      return saved;
    },
  });
}

const curOf2 = (sel) => sel.selectedOptions[0]?.dataset.cur || 'UZS';

/** Подтверждение и удаление (с отменой). Возвращает true, если удалено. */
export async function confirmTxDelete(tx) {
  const isTransfer = tx.kind === 'transfer';
  const ok = await confirmDialog({
    title: 'Удалить операцию?',
    text: isTransfer
      ? 'Будет удалён перевод целиком: и списание, и зачисление. Балансы обоих счетов пересчитаются.'
      : `Операция на ${formatMoney(tx.amount, tx.currency)} будет удалена, баланс счёта пересчитается.`,
    confirmText: 'Удалить',
    danger: true,
  });
  if (!ok) return false;
  try {
    const ids = await store.deleteTransaction(tx.id);
    toast('Операция удалена', 'success', {
      timeout: 6000,
      action: { label: 'Отменить', onClick: () => store.restoreTransactions(ids).then(() => toast('Восстановлено', 'success')).catch((e) => toast(e.message, 'error')) },
    });
    return true;
  } catch (e) {
    toast(e.message, 'error');
    return false;
  }
}
