// Edge Function «bank-ingest» — ЗАГОТОВКА для этапа 7. Сейчас НЕ развёрнута и не используется.
//
// Принимает уведомления от компаньона на телефоне (формат Message487 schema_version 1:
// event_id, message_type, occurred_at, source, title, sender, text) и пишет их в bank_events.
//
// Безопасность:
//  * авторизация — токен устройства (Authorization: Bearer <token>), в базе хранится только SHA-256;
//    отозванный токен (revoked_at) не принимается;
//  * сообщения с кодами подтверждения / паролями отбрасываются ДО записи и не сохраняются;
//  * SUPABASE_SERVICE_ROLE_KEY доступен только здесь, из секретов Supabase (переменные окружения
//    функции), и никогда не попадает в приложение;
//  * функция развёртывается с отключённой проверкой JWT (verify_jwt = false), т. к. телефон
//    предъявляет не JWT пользователя, а токен устройства — его проверяет сам код ниже.

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

// Коды, пароли, OTP — на русском, узбекском (латиница/кириллица) и английском
const SECRET_RE = /(код|kod|код подтверждения|tasdiqlash|parol|пароль|otp|one[- ]?time|verification code|cvv|cvc|pin)/i;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function sha256hex(s: string) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function rest(path: string, init: RequestInit = {}) {
  return fetch(`${SUPABASE_URL}/rest/v1${path}`, {
    ...init,
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json(405, { error: 'method not allowed' });
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!/^[0-9a-f]{64}$/.test(token)) return json(401, { error: 'unauthorized' });

  const devRes = await rest(`/devices?select=id,user_id,revoked_at&token_hash=eq.${await sha256hex(token)}&limit=1`);
  const dev = (await devRes.json())[0];
  if (!dev || dev.revoked_at) return json(401, { error: 'unauthorized' });

  let ev: Record<string, unknown>;
  try { ev = await req.json(); } catch { return json(400, { error: 'bad json' }); }
  const eventId = String(ev.event_id || '');
  const kind = ev.message_type === 'sms' ? 'sms' : ev.message_type === 'notification' ? 'notification' : null;
  if (ev.message_type === 'test') return json(200, { status: 'accepted', event_id: eventId });
  const body = String(ev.text || '').slice(0, 2000);
  if (!eventId || !kind || !body) return json(400, { error: 'bad event' });

  // Коды подтверждения не сохраняем вовсе — отвечаем «принято», чтобы телефон не повторял отправку
  if (SECRET_RE.test(body) || SECRET_RE.test(String(ev.title || ''))) {
    return json(200, { status: 'accepted', event_id: eventId });
  }

  await rest('/bank_events?on_conflict=device_id,event_id', {
    method: 'POST',
    headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
    body: JSON.stringify({
      user_id: dev.user_id, device_id: dev.id, event_id: eventId.slice(0, 100), kind,
      source: String(ev.source || '').slice(0, 200), sender: String(ev.sender || '').slice(0, 100),
      title: String(ev.title || '').slice(0, 300), body,
      occurred_at: ev.occurred_at || new Date().toISOString(),
    }),
  });
  await rest(`/devices?id=eq.${dev.id}`, { method: 'PATCH', body: JSON.stringify({ last_seen_at: new Date().toISOString() }) });
  return json(200, { status: 'accepted', event_id: eventId });
});
