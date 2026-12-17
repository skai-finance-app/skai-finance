// Деньги храним целыми числами в минимальных единицах (×100), чтобы не было
// ошибок округления float. 1 000 000 сум = 100000000.

export const CURRENCIES = {
  UZS: { code: 'UZS', name: 'Узбекский сум', symbol: 'сум', decimals: 0 },
  USD: { code: 'USD', name: 'Доллар США', symbol: '$', decimals: 2 },
  RUB: { code: 'RUB', name: 'Российский рубль', symbol: '₽', decimals: 2 },
};
export const CURRENCY_CODES = Object.keys(CURRENCIES);

/** Разбор ввода пользователя: «1 000 000», «1000000,50», «-250.5» → минимальные единицы */
export function parseAmount(input) {
  if (typeof input === 'number') return Number.isFinite(input) ? Math.round(input * 100) : NaN;
  const s = String(input ?? '').replace(/[\s ]/g, '').replace(',', '.');
  if (s === '' || s === '-') return NaN;
  if (!/^-?\d+(\.\d{0,2})?$/.test(s)) return NaN;
  return Math.round(parseFloat(s) * 100);
}

/** Минимальные единицы → строка для поля ввода */
export function toInputValue(minor) {
  if (!Number.isFinite(minor)) return '';
  const v = minor / 100;
  return Number.isInteger(v) ? String(v) : v.toFixed(2);
}

export function formatMoney(minor, currency = 'UZS', { sign = false, compact = false } = {}) {
  const cur = CURRENCIES[currency] || CURRENCIES.UZS;
  if (!Number.isFinite(minor)) return '—';
  const value = minor / 100;
  const hasFraction = Math.abs(minor % 100) > 0;
  const decimals = cur.decimals === 0 && !hasFraction ? 0 : cur.decimals === 0 ? 2 : cur.decimals;
  const abs = Math.abs(value);
  const num = compact && abs >= 1e6
    ? new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(abs / 1e6) + ' млн'
    : new Intl.NumberFormat('ru-RU', { minimumFractionDigits: decimals, maximumFractionDigits: decimals }).format(abs);
  const s = value < 0 ? '−' : sign && value > 0 ? '+' : '';
  return currency === 'USD' ? `${s}$${num}` : `${s}${num} ${cur.symbol}`;
}

/**
 * Конвертация через курсы к суму: rates = { UZS: 1, USD: 12650.5, RUB: 140.2 }
 * Возвращает NaN, если курса нет.
 */
export function convert(minor, from, to, rates) {
  if (from === to) return minor;
  const a = rates?.[from];
  const b = rates?.[to];
  if (!a || !b) return NaN;
  return Math.round((minor * a) / b);
}
