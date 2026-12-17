// Курсы валют. Основной источник — Центральный банк Узбекистана (cbu.uz),
// запасной — open.er-api.com. Курсы хранятся как «сколько сумов за 1 единицу».

import { store } from './store.js';

const STALE_MS = 6 * 60 * 60 * 1000; // обновляем не чаще раза в 6 часов

async function fetchJson(url, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

async function fromCbu() {
  const list = await fetchJson('https://cbu.uz/ru/arkhiv-kursov-valyut/json/');
  const pick = (code) => {
    const row = list.find((x) => x.Ccy === code);
    if (!row) throw new Error(`ЦБ: нет курса ${code}`);
    const v = parseFloat(String(row.Rate).replace(',', '.')) / (parseFloat(row.Nominal) || 1);
    if (!(v > 0)) throw new Error(`ЦБ: некорректный курс ${code}`);
    return { v, date: row.Date };
  };
  const usd = pick('USD');
  const rub = pick('RUB');
  return { values: { UZS: 1, USD: usd.v, RUB: rub.v }, date: usd.date, source: 'ЦБ Республики Узбекистан' };
}

async function fromErApi() {
  const j = await fetchJson('https://open.er-api.com/v6/latest/USD');
  if (j.result !== 'success' || !j.rates?.UZS || !j.rates?.RUB) throw new Error('er-api: нет данных');
  return {
    values: { UZS: 1, USD: j.rates.UZS, RUB: j.rates.UZS / j.rates.RUB },
    date: new Date(j.time_last_update_unix * 1000).toLocaleDateString('ru-RU'),
    source: 'open.er-api.com',
  };
}

/** Загружает свежие курсы. Бросает ошибку, если все источники недоступны. */
export async function refreshRates() {
  const errors = [];
  for (const src of [fromCbu, fromErApi]) {
    try {
      const r = await src();
      await store.setRates({ ...r, fetchedAt: new Date().toISOString(), manual: false });
      return store.state.rates;
    } catch (e) {
      errors.push(e.message || String(e));
    }
  }
  throw new Error('Не удалось получить курсы: ' + errors.join('; '));
}

export async function refreshRatesIfStale() {
  const r = store.state.rates;
  if (r?.manual) return; // пользователь задал курсы вручную — не перезаписываем
  if (r?.fetchedAt && Date.now() - new Date(r.fetchedAt).getTime() < STALE_MS) return;
  try {
    await refreshRates();
  } catch (e) {
    console.warn(e);
  }
}
