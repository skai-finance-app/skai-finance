// Состояние приложения. Любая запись сначала сохраняется в IndexedDB и только
// после успешного сохранения попадает в память и интерфейс — чтобы на экране
// никогда не было данных, которые потеряются после перезагрузки.
//
// Удаление «мягкое» (deleted_at): это нужно для будущей синхронизации между
// устройствами, чтобы удаление тоже передавалось на сервер.

import { db, STORES } from './db.js';
import { uid, nowIso } from './util.js';
import { CURRENCY_CODES, convert } from './money.js';
import { DEFAULT_CATEGORIES } from './categories.js';

// income — доход; expense — расход (покупки, услуги); p2p — перевод другому
// человеку (деньги ушли, но это не покупка); transfer — между своими счетами.
export const TX_KINDS = ['income', 'expense', 'p2p', 'transfer'];
const MAX_AMOUNT = 1e15; // 10 трлн в минимальных единицах — защита от опечаток

/** Влияние записи на баланс её счёта */
export function signedAmount(t) {
  return t.kind === 'income' || (t.kind === 'transfer' && t.direction === 'in') ? t.amount : -t.amount;
}
/** Новые сверху; при равной дате — по времени создания; у перевода списание перед зачислением */
export function compareTx(a, b) {
  return b.date.localeCompare(a.date) || b.created_at.localeCompare(a.created_at)
    || (a.direction === 'out' ? -1 : b.direction === 'out' ? 1 : 0) || a.id.localeCompare(b.id);
}
function checkAmount(v, label) {
  if (!Number.isInteger(v) || v <= 0) throw new Error(`${label}: укажите положительное число`);
  if (v > MAX_AMOUNT) throw new Error(`${label}: слишком большая сумма`);
}
function cleanText(s, max) {
  return String(s ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}

export const ACCOUNT_TYPES = {
  card: { label: 'Карта', icon: 'card' },
  deposit: { label: 'Вклад', icon: 'piggy' },
  cash: { label: 'Наличные', icon: 'cash' },
  savings: { label: 'Накопительный счёт', icon: 'bank' },
  other: { label: 'Другое', icon: 'wallet' },
};

export const ACCOUNT_COLORS = ['#0f9f6e', '#0d9488', '#0284c7', '#7c3aed', '#e11d48', '#ea580c', '#d97706', '#52525b'];

const DEFAULT_SETTINGS = { displayCurrency: 'UZS', onboarded: false, theme: 'light', accent: 'green' };

const listeners = new Set();

export const store = {
  state: {
    ready: false,
    accounts: [],
    transactions: [],
    categories: [],
    goals: [],
    goal_entries: [],
    budgets: [],
    subscriptions: [],
    montazh_items: [],
    montazh_periods: [],
    montazh_matches: [],
    montazhSync: null,
    subsDismissed: [],
    settings: { ...DEFAULT_SETTINGS },
    rates: null,
  },

  subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  notify(topic) {
    for (const fn of listeners) {
      try { fn(topic); } catch (e) { console.error(e); }
    }
  },

  async init() {
    const [lists, settings, rates, subsDismissed, montazhSync] = await Promise.all([
      Promise.all(STORES.map((s) => db.getAll(s))),
      db.getMeta('settings'), db.getMeta('rates'), db.getMeta('subsDismissed'), db.getMeta('montazhSync'),
    ]);
    STORES.forEach((s, i) => { this.state[s] = lists[i]; });
    Object.assign(this.state, {
      settings: { ...DEFAULT_SETTINGS, ...(settings || {}) },
      rates: rates || null,
      subsDismissed: Array.isArray(subsDismissed) ? subsDismissed : [],
      montazhSync: montazhSync || null,
    });
    await this.ensureDefaultCategories();
    await this.migrateP2P();
    this.state.ready = true;
    this.notify('init');
  },

  // ---------- Счета ----------
  activeAccounts() {
    return this.state.accounts
      .filter((a) => !a.deleted_at && !a.archived)
      .sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0) || a.created_at.localeCompare(b.created_at));
  },
  archivedAccounts() {
    return this.state.accounts.filter((a) => !a.deleted_at && a.archived);
  },
  getAccount(id) {
    return this.state.accounts.find((a) => a.id === id && !a.deleted_at) || null;
  },
  accountTransactions(id) {
    return this.liveTransactions().filter((t) => t.account_id === id).sort(compareTx);
  },

  /**
   * Баланс счёта в его валюте = начальный остаток + движение по его записям.
   * Каждая запись влияет ровно на один счёт (у перевода — две записи на двух
   * счетах), поэтому двойной учёт невозможен по построению.
   */
  balance(accountId) {
    const acc = this.getAccount(accountId);
    if (!acc) return 0;
    let sum = acc.opening_balance || 0;
    for (const t of this.state.transactions) {
      if (!t.deleted_at && t.account_id === accountId) sum += signedAmount(t);
    }
    return sum;
  },

  // ---------- Операции ----------
  liveTransactions() {
    return this.state.transactions.filter((t) => !t.deleted_at);
  },
  getTransaction(id) {
    return this.state.transactions.find((t) => t.id === id && !t.deleted_at) || null;
  },
  /** Вторая половина перевода */
  transferPair(t) {
    if (!t || t.kind !== 'transfer') return null;
    return this.state.transactions.find((x) => x.transfer_id === t.transfer_id && x.id !== t.id && !x.deleted_at) || null;
  },
  /** Перевод как целое: { out, in } независимо от того, какую половину передали */
  transferLegs(t) {
    const pair = this.transferPair(t);
    const legs = [t, pair].filter(Boolean);
    return { out: legs.find((x) => x.direction === 'out') || null, in: legs.find((x) => x.direction === 'in') || null };
  },

  /**
   * Создание/изменение операции.
   * input: { id?, kind, account_id, to_account_id?, amount, to_amount?, category_id?, date, payee?, note? }
   * Для перевода создаётся (или обновляется) пара записей out/in с общим transfer_id.
   * Все изменения пишутся одной транзакцией IndexedDB.
   */
  async saveTransaction(input) {
    const kind = input.kind;
    if (!TX_KINDS.includes(kind)) throw new Error('Неизвестный тип операции');
    checkAmount(input.amount, 'Сумма');
    const date = new Date(input.date);
    if (!input.date || Number.isNaN(date.getTime())) throw new Error('Укажите корректную дату');
    if (date.getFullYear() < 2000 || date.getFullYear() > 2100) throw new Error('Дата вне допустимого диапазона');

    const existing = input.id ? this.getTransaction(input.id) : null;
    if (input.id && !existing) throw new Error('Операция не найдена — возможно, она уже удалена');
    const oldRows = existing ? [existing, this.transferPair(existing)].filter(Boolean) : [];
    const oldOut = oldRows.find((r) => r.kind === 'transfer' && r.direction === 'out');
    const oldIn = oldRows.find((r) => r.kind === 'transfer' && r.direction === 'in');

    const ts = nowIso();
    const base = {
      date: date.toISOString(),
      payee: cleanText(input.payee, 80),
      note: cleanText(input.note, 300),
      status: 'confirmed',
      source: existing?.source || input.source || 'manual',
      // связь с подпиской (платёж по подписке) сохраняется при редактировании
      subscription_id: existing?.subscription_id ?? input.subscription_id ?? null,
      created_at: existing?.created_at || ts,
      updated_at: ts,
      deleted_at: null,
    };
    const from = this._usableAccount(input.account_id, 'Выберите счёт');
    let newRows;

    if (kind === 'transfer') {
      const to = this._usableAccount(input.to_account_id, 'Выберите счёт зачисления');
      if (to.id === from.id) throw new Error('Счёт списания и счёт зачисления должны быть разными');
      let toAmount = input.amount;
      if (from.currency !== to.currency) {
        checkAmount(input.to_amount, 'Сумма зачисления');
        toAmount = input.to_amount;
      }
      const transfer_id = oldOut?.transfer_id || oldIn?.transfer_id || uid();
      const outId = oldOut?.id || (existing && existing.kind !== 'transfer' ? existing.id : uid());
      newRows = [
        { ...base, id: outId, kind, direction: 'out', transfer_id, account_id: from.id, amount: input.amount, currency: from.currency, category_id: null, import_hash: oldOut?.import_hash ?? null },
        { ...base, id: oldIn?.id || uid(), kind, direction: 'in', transfer_id, account_id: to.id, amount: toAmount, currency: to.currency, category_id: null, import_hash: oldIn?.import_hash ?? null },
      ];
    } else {
      // у перевода человеку категории нет — он учитывается отдельной группой
      let category_id = kind === 'p2p' ? null : input.category_id || null;
      if (category_id) {
        const c = this.getCategory(category_id);
        if (!c) throw new Error('Категория не найдена');
        if (c.kind !== kind) throw new Error(kind === 'income' ? 'Выберите категорию дохода' : 'Выберите категорию расхода');
      }
      // при превращении перевода в доход/расход сохраняем id той половины, которую редактировали
      const id = existing?.id || uid();
      newRows = [{ ...base, id, kind, direction: null, transfer_id: null, account_id: from.id, amount: input.amount, currency: from.currency, category_id, import_hash: existing?.import_hash ?? input.import_hash ?? null }];
    }

    const removed = oldRows
      .filter((r) => !newRows.some((n) => n.id === r.id))
      .map((r) => ({ ...r, deleted_at: ts, updated_at: ts }));
    await db.putMany('transactions', [...newRows, ...removed]);
    for (const r of [...newRows, ...removed]) this._upsert('transactions', r);
    this.notify('transactions');
    return newRows[0];
  },

  /** Удаляет операцию; у перевода — обе половины. Возвращает id для отмены. */
  async deleteTransaction(id) {
    const t = this.getTransaction(id);
    if (!t) throw new Error('Операция не найдена — возможно, она уже удалена');
    const ts = nowIso();
    const rows = [t, this.transferPair(t)].filter(Boolean).map((r) => ({ ...r, deleted_at: ts, updated_at: ts }));
    await db.putMany('transactions', rows);
    for (const r of rows) this._upsert('transactions', r);
    this.notify('transactions');
    return rows.map((r) => r.id);
  },

  /** Отмена удаления (кнопка «Отменить» в уведомлении) */
  async restoreTransactions(ids) {
    const rows = this.state.transactions.filter((t) => ids.includes(t.id) && t.deleted_at);
    for (const r of rows) if (!this.getAccount(r.account_id)) throw new Error('Счёт этой операции уже удалён — восстановить нельзя');
    const ts = nowIso();
    const restored = rows.map((r) => ({ ...r, deleted_at: null, updated_at: ts }));
    await db.putMany('transactions', restored);
    for (const r of restored) this._upsert('transactions', r);
    this.notify('transactions');
  },

  /** Проверка целостности переводов: у каждой половины должна быть ровно одна пара */
  transferProblems() {
    const groups = new Map();
    for (const t of this.liveTransactions()) {
      if (t.kind !== 'transfer') continue;
      if (!groups.has(t.transfer_id)) groups.set(t.transfer_id, []);
      groups.get(t.transfer_id).push(t);
    }
    const problems = [];
    for (const [id, legs] of groups) {
      const dirs = legs.map((l) => l.direction).sort().join(',');
      if (dirs !== 'in,out') problems.push({ transfer_id: id, legs });
    }
    return problems;
  },

  _usableAccount(id, message) {
    const a = id ? this.getAccount(id) : null;
    if (!a) throw new Error(message);
    return a;
  },

  // ---------- Категории ----------
  liveCategories(kind) {
    return this.state.categories.filter((c) => !c.deleted_at && (!kind || c.kind === kind));
  },
  getCategory(id) {
    return this.state.categories.find((c) => c.id === id && !c.deleted_at) || null;
  },
  childCategories(id) {
    return this.liveCategories().filter((c) => c.parent_id === id);
  },
  /** Дерево: [{...parent, children: [...]}] по алфавиту, «Прочие» в конце */
  categoryTree(kind) {
    const all = this.liveCategories(kind);
    const sortFn = (a, b) => (a.sort ?? 0) - (b.sort ?? 0) || a.name.localeCompare(b.name, 'ru');
    return all.filter((c) => !c.parent_id || !all.some((p) => p.id === c.parent_id))
      .sort(sortFn)
      .map((p) => ({ ...p, children: all.filter((c) => c.parent_id === p.id).sort(sortFn) }));
  },
  categoryLabel(id) {
    const c = this.getCategory(id);
    if (!c) return '';
    const p = c.parent_id ? this.getCategory(c.parent_id) : null;
    return p ? `${p.name} › ${c.name}` : c.name;
  },
  categoryUsage(id) {
    return this.liveTransactions().filter((t) => t.category_id === id).length;
  },

  /**
   * Миграция v0.5: раньше перевод человеку был расходом с категорией
   * «Переводы людям» (is_p2p). Теперь это отдельный тип p2p. Переводим такие
   * расходы в p2p (сумма, счёт, дата, получатель сохраняются) и убираем ставшую
   * лишней категорию расходов. Идемпотентно: повторный запуск ничего не меняет.
   */
  async migrateP2P() {
    const p2pCats = new Set(this.state.categories.filter((c) => !c.deleted_at && c.kind === 'expense' && c.is_p2p).map((c) => c.id));
    if (!p2pCats.size) return;
    const ts = nowIso();
    const txRows = this.state.transactions
      .filter((t) => !t.deleted_at && t.kind === 'expense' && p2pCats.has(t.category_id))
      .map((t) => ({ ...t, kind: 'p2p', category_id: null, updated_at: ts }));
    // категорию удаляем, только если на неё не ссылаются подкатегории
    const catRows = this.state.categories
      .filter((c) => p2pCats.has(c.id) && !this.state.categories.some((x) => !x.deleted_at && x.parent_id === c.id))
      .map((c) => ({ ...c, deleted_at: ts, updated_at: ts }));
    if (txRows.length) await db.putMany('transactions', txRows);
    if (catRows.length) await db.putMany('categories', catRows);
    for (const r of txRows) this._upsert('transactions', r);
    for (const r of catRows) this._upsert('categories', r);
  },

  async ensureDefaultCategories() {
    const seeded = await db.getMeta('categoriesSeeded');
    if (seeded || this.state.categories.length) return;
    const ts = nowIso();
    const ids = {};
    const rows = DEFAULT_CATEGORIES.map((d, i) => {
      ids[d.key] = uid();
      return { id: ids[d.key], kind: d.kind, name: d.name, icon: d.icon, color: d.color, is_p2p: !!d.p2p, parent_key: d.parent, sort: d.key.startsWith('other') ? 1000 : d.p2p ? 900 : i, created_at: ts, updated_at: ts, deleted_at: null };
    }).map(({ parent_key, ...r }) => ({ ...r, parent_id: parent_key ? ids[parent_key] : null }));
    await db.putMany('categories', rows);
    await db.setMeta('categoriesSeeded', true);
    this.state.categories = rows;
  },

  async saveCategory(input) {
    const name = String(input.name || '').trim();
    if (!name) throw new Error('Укажите название категории');
    if (name.length > 40) throw new Error('Название слишком длинное (до 40 символов)');
    if (!['income', 'expense'].includes(input.kind)) throw new Error('Неизвестный тип категории');
    const existing = input.id ? this.getCategory(input.id) : null;
    if (input.id && !existing) throw new Error('Категория не найдена');
    const parent_id = input.parent_id || null;
    if (parent_id) {
      const p = this.getCategory(parent_id);
      if (!p) throw new Error('Родительская категория не найдена');
      if (p.parent_id) throw new Error('Подкатегория может быть только у основной категории');
      if (p.kind !== input.kind) throw new Error('Родительская категория другого типа');
      if (existing && p.id === existing.id) throw new Error('Категория не может быть подкатегорией самой себя');
      if (existing && this.childCategories(existing.id).length) throw new Error('У категории есть подкатегории — её нельзя сделать подкатегорией');
    }
    if (existing && existing.kind !== input.kind) {
      if (this.categoryUsage(existing.id)) throw new Error('Нельзя сменить тип: категория используется в операциях');
      if (this.childCategories(existing.id).length) throw new Error('Нельзя сменить тип: у категории есть подкатегории');
    }
    const dup = this.liveCategories(input.kind).find((c) => c.id !== existing?.id && (c.parent_id || null) === parent_id && c.name.toLowerCase() === name.toLowerCase());
    if (dup) throw new Error('Такая категория уже есть');
    const ts = nowIso();
    const row = {
      id: existing?.id || uid(),
      kind: input.kind,
      name,
      parent_id,
      icon: cleanText(input.icon, 4) || (input.kind === 'income' ? '💰' : '🏷️'),
      color: /^#[0-9a-f]{6}$/i.test(input.color || '') ? input.color : existing?.color || '#52525b',
      is_p2p: input.is_p2p ?? existing?.is_p2p ?? false,
      sort: existing?.sort ?? 500,
      created_at: existing?.created_at || ts,
      updated_at: ts,
      deleted_at: null,
    };
    await db.put('categories', row);
    this._upsert('categories', row);
    this.notify('categories');
    return row;
  },

  async deleteCategory(id) {
    const c = this.getCategory(id);
    if (!c) throw new Error('Категория не найдена');
    const used = this.categoryUsage(id);
    if (used) throw new Error(`Категория используется в операциях (${used}). Сначала перенесите их в другую категорию.`);
    if (this.childCategories(id).length) throw new Error('Сначала удалите или перенесите подкатегории');
    if (this.state.budgets.some((b) => !b.deleted_at && b.category_id === id)) throw new Error('На эту категорию установлен бюджет. Сначала удалите бюджет.');
    if (this.state.subscriptions.some((s) => !s.deleted_at && s.category_id === id)) throw new Error('Категория указана в подписке. Сначала смените категорию подписки.');
    const ts = nowIso();
    const row = { ...c, deleted_at: ts, updated_at: ts };
    await db.put('categories', row);
    this._upsert('categories', row);
    this.notify('categories');
  },

  /** Общий баланс в выбранной валюте. missing — валюты, для которых нет курса. */
  totals(currency = this.state.settings.displayCurrency) {
    const rates = this.state.rates?.values;
    let total = 0;
    const missing = new Set();
    for (const a of this.activeAccounts()) {
      if (a.include_in_total === false) continue;
      const v = convert(this.balance(a.id), a.currency, currency, rates);
      if (Number.isNaN(v)) missing.add(a.currency);
      else total += v;
    }
    return { total, currency, missing: [...missing] };
  },

  async saveAccount(input) {
    const name = String(input.name || '').trim();
    if (!name) throw new Error('Укажите название счёта');
    if (name.length > 60) throw new Error('Название слишком длинное (до 60 символов)');
    if (!CURRENCY_CODES.includes(input.currency)) throw new Error('Неизвестная валюта');
    if (!ACCOUNT_TYPES[input.type]) throw new Error('Неизвестный тип счёта');
    if (!Number.isFinite(input.opening_balance)) throw new Error('Некорректная сумма');

    const existing = input.id ? this.state.accounts.find((a) => a.id === input.id) : null;
    if (existing && existing.currency !== input.currency && this.accountTransactions(existing.id).length) {
      throw new Error('Нельзя сменить валюту счёта, по которому уже есть операции');
    }
    const ts = nowIso();
    const row = {
      id: existing?.id || uid(),
      name,
      type: input.type,
      bank: String(input.bank || '').trim().slice(0, 60),
      currency: input.currency,
      opening_balance: Math.round(input.opening_balance),
      color: ACCOUNT_COLORS.includes(input.color) ? input.color : ACCOUNT_COLORS[0],
      include_in_total: input.include_in_total !== false,
      archived: existing?.archived ?? false,
      sort: existing?.sort ?? this.state.accounts.length,
      created_at: existing?.created_at || ts,
      updated_at: ts,
      deleted_at: null,
    };
    await db.put('accounts', row);
    this._upsert('accounts', row);
    this.notify('accounts');
    return row;
  },

  /**
   * Сверка: пользователь вводит фактический баланс, мы меняем начальный остаток
   * так, чтобы расчётный баланс совпал. Операции не создаются — значит,
   * сверка не искажает доходы и расходы.
   */
  async reconcileBalance(id, actual) {
    const acc = this.getAccount(id);
    if (!acc) throw new Error('Счёт не найден');
    if (!Number.isInteger(actual) || Math.abs(actual) > MAX_AMOUNT) throw new Error('Некорректная сумма');
    const movement = this.balance(id) - (acc.opening_balance || 0);
    const row = { ...acc, opening_balance: actual - movement, updated_at: nowIso() };
    await db.put('accounts', row);
    this._upsert('accounts', row);
    this.notify('accounts');
    return row;
  },

  async setAccountArchived(id, archived) {
    const acc = this.getAccount(id);
    if (!acc) throw new Error('Счёт не найден');
    const row = { ...acc, archived: !!archived, updated_at: nowIso() };
    await db.put('accounts', row);
    this._upsert('accounts', row);
    this.notify('accounts');
  },

  async deleteAccount(id) {
    const acc = this.getAccount(id);
    if (!acc) throw new Error('Счёт не найден');
    if (this.accountTransactions(id).length) {
      throw new Error('По счёту есть операции. Удалите их или отправьте счёт в архив.');
    }
    const ts = nowIso();
    const row = { ...acc, deleted_at: ts, updated_at: ts };
    await db.put('accounts', row);
    this._upsert('accounts', row);
    this.notify('accounts');
  },

  // ---------- Настройки и курсы ----------
  async setSetting(key, value) {
    const settings = { ...this.state.settings, [key]: value };
    await db.setMeta('settings', settings);
    this.state.settings = settings;
    this.notify('settings');
  },

  async setRates(rates) {
    await db.setMeta('rates', rates);
    this.state.rates = rates;
    this.notify('rates');
  },

  // ---------- Резервные копии ----------
  exportData() {
    return {
      app: 'skai-finance',
      format: 1,
      exported_at: nowIso(),
      data: {
        ...Object.fromEntries(STORES.map((s) => [s, this.state[s]])),
        meta: { settings: this.state.settings, rates: this.state.rates, subsDismissed: this.state.subsDismissed, montazhSync: this.state.montazhSync },
      },
    };
  },

  async importData(json) {
    if (!json || json.app !== 'skai-finance' || json.format !== 1 || typeof json.data !== 'object') {
      throw new Error('Это не резервная копия SKAI FINANCE');
    }
    const data = {};
    for (const s of STORES) {
      const rows = json.data[s] ?? [];
      if (!Array.isArray(rows) || rows.some((r) => !r || typeof r.id !== 'string')) {
        throw new Error(`Повреждён раздел «${s}» в файле`);
      }
      data[s] = rows;
    }
    const meta = json.data.meta || {};
    data.meta = {};
    if (meta.settings) data.meta.settings = { ...DEFAULT_SETTINGS, ...meta.settings };
    if (meta.rates) data.meta.rates = meta.rates;
    if (meta.montazhSync && typeof meta.montazhSync === 'object') data.meta.montazhSync = meta.montazhSync;
    if (Array.isArray(meta.subsDismissed)) data.meta.subsDismissed = meta.subsDismissed.filter((k) => typeof k === 'string');
    // копия без категорий (например, пустая) не должна заново создавать стандартный набор поверх
    if ((data.categories || []).length) data.meta.categoriesSeeded = true;
    await db.replaceAll(data);
    await this.init();
  },

  async clearAll() {
    await db.replaceAll({});
    await this.init();
  },

  _upsert(storeName, row) {
    const list = this.state[storeName];
    const i = list.findIndex((x) => x.id === row.id);
    if (i >= 0) list[i] = row;
    else list.push(row);
  },
};
