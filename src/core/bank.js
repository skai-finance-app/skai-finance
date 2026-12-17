// Банковские уведомления — облачная часть на стороне SKAI (режим наблюдения).
// Здесь НЕТ создания финансовых операций: события только показываются.
// Протокол и правила — docs/BANK-INGEST.md.

import { cloudApi, getConfig } from './cloud.js';

export const BANKS = { uzum: 'Uzum Bank', payme: 'Payme', kapitalbank: 'Kapitalbank' };
export const CHANNELS = { push: 'push', sms: 'SMS' };
export const OP_KINDS = {
  purchase: { label: 'Покупка', dir: -1 },
  transfer_out: { label: 'Перевод (списание)', dir: -1 },
  transfer_in: { label: 'Перевод (поступление)', dir: 1 },
  income: { label: 'Поступление', dir: 1 },
  refund: { label: 'Возврат', dir: 1 },
  cashback: { label: 'Кэшбэк', dir: 1 },
  fee: { label: 'Комиссия', dir: -1 },
  declined: { label: 'Отказ', dir: 0 },
  unparsed: { label: 'Не распознано', dir: 0 },
};

const b64url = (s) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Создаёт телефон и возвращает код подключения. Токен нигде в SKAI не сохраняется. */
export async function connectPhone(name) {
  const nm = String(name || '').trim();
  if (!nm) throw new Error('Укажите название телефона');
  const token = await cloudApi('/rest/v1/rpc/create_device', { method: 'POST', body: { p_name: nm } });
  if (!/^[0-9a-f]{64}$/.test(String(token))) throw new Error('Облако вернуло неожиданный ответ');
  const c = getConfig();
  return 'SKAI1.' + b64url(JSON.stringify({ u: c.url, k: c.key, t: token }));
}

export function listPhones() {
  return cloudApi('/rest/v1/devices?select=id,name,created_at,last_seen_at,app_version,notif_access,queue_size&revoked_at=is.null&order=created_at.asc');
}

export function disconnectPhone(id) {
  return cloudApi(`/rest/v1/devices?id=eq.${encodeURIComponent(id)}`, {
    method: 'PATCH', body: { revoked_at: new Date().toISOString() }, headers: { Prefer: 'return=minimal' },
  });
}

/** Последние события, сгруппированные: одна операция из нескольких источников = одна строка */
export async function observedOperations(limit = 200) {
  const rows = await cloudApi('/rest/v1/bank_events?select=id,channel,bank,op_kind,amount,currency,card_last4,counterparty,occurred_at,received_at,status,group_id,is_primary'
    + `&order=occurred_at.desc&limit=${limit}`);
  const groups = new Map();
  for (const r of rows) {
    const key = r.group_id || r.id;
    if (!groups.has(key)) groups.set(key, { primary: null, sources: [] });
    const g = groups.get(key);
    g.sources.push(r);
    if (r.is_primary) g.primary = r;
  }
  return [...groups.values()]
    .map((g) => ({ ...(g.primary || g.sources[g.sources.length - 1]), sources: g.sources }))
    .sort((a, b) => b.occurred_at.localeCompare(a.occurred_at));
}

/** Тревога, если телефон давно не выходил на связь или потерял доступ к уведомлениям */
export function phoneHealth(p, now = Date.now()) {
  if (!p.last_seen_at) return { level: 'warn', text: 'Ещё не выходил на связь' };
  const hours = (now - new Date(p.last_seen_at).getTime()) / 36e5;
  if (p.notif_access === false) return { level: 'bad', text: 'Нет доступа к уведомлениям' };
  if (hours > 24) return { level: 'bad', text: `Молчит ${Math.floor(hours / 24)} сут.` };
  if (p.queue_size > 0) return { level: 'warn', text: `В очереди: ${p.queue_size}` };
  return { level: 'ok', text: 'На связи' };
}
