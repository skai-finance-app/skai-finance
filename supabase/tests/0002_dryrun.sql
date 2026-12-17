-- =====================================================================
-- ПРОБНЫЙ ЗАПУСК миграции 0002 (dry-run). Файл собран автоматически из
-- migrations/0002_bank_observation.sql + tests/0002_checks.sql.
-- Выполняет миграцию и 19 проверок, затем ОТМЕНЯЕТ ВСЁ. Ваша база не меняется.
-- Ожидаемый результат — сообщение об ошибке с текстом «DRY-RUN OK: пройдено 19 из 19».
-- =====================================================================

-- =====================================================================
-- SKAI FINANCE — миграция 0002: приём банковских событий (режим наблюдения)
--
-- Что делает:
--   * bank_events больше не хранит текст уведомлений — только поля операции,
--     которые телефон уже извлёк (сумма, валюта, банк, тип, 4 цифры карты, получатель).
--   * Телефон отправляет события функцией bank_ingest по своему токену.
--     Секретный ключ Supabase (service_role) больше нигде не нужен.
--   * Дубли: повторная доставка и «одна операция пришла из push и из SMS»
--     склеиваются в одну группу.
--   * Отключение телефона необратимо (триггер devices_keep_revoked).
--   * Все события получают статус «observed» (наблюдение). Финансовые
--     операции SKAI эта миграция не создаёт и не трогает.
--
-- Что НЕ трогает: sync_records, push_records, синхронизацию, ваши счета и операции.
-- Безопасность для данных: если в bank_events уже есть строки, миграция
-- останавливается и ничего не меняет (сейчас таблица пустая).
-- =====================================================================

begin;

-- 0. Защита: работаем только с пустой таблицей событий
do $$
begin
  if exists (select 1 from public.bank_events) then
    raise exception 'bank_events не пустая — миграция 0002 остановлена, ничего не изменено';
  end if;
end $$;

-- 1. Убираем из bank_events всё, что предназначалось для текста уведомлений
alter table public.bank_events
  drop column if exists body,
  drop column if exists title,
  drop column if exists sender,
  drop column if exists source,
  drop column if exists kind,
  drop column if exists dedup_key,
  drop column if exists parsed;

-- 2. Новые поля: только данные операции, каждое с жёсткой проверкой
alter table public.bank_events
  add column channel text not null check (channel in ('push', 'sms')),
  add column bank text not null check (bank in ('uzum', 'payme', 'kapitalbank')),
  add column op_kind text not null check (op_kind in (
    'purchase', 'transfer_out', 'transfer_in', 'income', 'refund', 'cashback', 'fee', 'declined', 'unparsed')),
  add column amount bigint check (amount is null or (amount > 0 and amount < 1000000000000000)),
  add column currency text check (currency is null or currency in ('UZS', 'USD', 'RUB')),
  add column card_last4 text check (card_last4 is null or card_last4 ~ '^[0-9]{4}$'),
  add column counterparty text check (counterparty is null or length(counterparty) <= 80),
  add column parser_version text not null default '' check (length(parser_version) <= 20),
  add column group_id uuid,
  add column is_primary boolean not null default true,
  add column tx_id text check (tx_id is null or length(tx_id) <= 100),
  add column updated_at timestamptz not null default now(),
  add constraint bank_events_parsed_complete check (op_kind = 'unparsed' or (amount is not null and currency is not null)),
  add constraint bank_events_event_id_format check (event_id ~ '^[A-Za-z0-9-]{8,64}$');

-- 3. Статусы: наблюдение по умолчанию
alter table public.bank_events drop constraint if exists bank_events_status_check;
alter table public.bank_events alter column status set default 'observed';
alter table public.bank_events add constraint bank_events_status_check check (status in ('observed', 'confirmed', 'ignored'));

create index if not exists bank_events_user_time on public.bank_events (user_id, occurred_at);
create index if not exists bank_events_device_received on public.bank_events (device_id, received_at);

-- 4. Состояние телефона (для предупреждения «телефон молчит»)
alter table public.devices
  add column if not exists app_version text check (app_version is null or length(app_version) <= 20),
  add column if not exists notif_access boolean,
  add column if not exists queue_size integer check (queue_size is null or queue_size >= 0);

-- 5. Направление денег по типу события (для склейки дублей)
create or replace function public.bank_direction(p_kind text) returns text
language sql immutable set search_path = public as $$
  select case
    when p_kind in ('purchase', 'transfer_out', 'fee') then 'out'
    when p_kind in ('transfer_in', 'income', 'refund', 'cashback') then 'in'
    else null end
$$;

-- 6. Выдача токена телефону (замена версии из 0001): не больше 5 активных телефонов
create or replace function public.create_device(p_name text)
returns text
language plpgsql security definer set search_path = public, extensions as $$
declare
  uid uuid := auth.uid();
  tok text := encode(extensions.gen_random_bytes(32), 'hex');
  nm text := left(btrim(coalesce(p_name, '')), 60);
begin
  if uid is null then raise exception 'not authenticated' using errcode = '28000'; end if;
  if nm = '' then raise exception 'Укажите название телефона'; end if;
  if (select count(*) from public.devices where user_id = uid and revoked_at is null) >= 5 then
    raise exception 'Подключено уже 5 телефонов — отключите ненужный';
  end if;
  insert into public.devices (user_id, name, token_hash)
  values (uid, nm, encode(extensions.digest(tok, 'sha256'), 'hex'));
  return tok;
end $$;

-- 7. Приём одного события (внутренняя, вызывается только из bank_ingest)
create or replace function public.bank_ingest_one(p_user uuid, p_device uuid, e jsonb)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_id text := e->>'event_id';
  v_channel text := e->>'channel';
  v_bank text := e->>'bank';
  v_kind text := e->>'op_kind';
  v_occ timestamptz;
  v_amount bigint;
  v_cur text := e->>'currency';
  v_card text := nullif(e->>'card_last4', '');
  v_cp text;
  v_ver text := left(coalesce(e->>'parser_version', ''), 20);
  v_new uuid := gen_random_uuid();
  v_group uuid;
begin
  if v_id is null or v_id !~ '^[A-Za-z0-9-]{8,64}$' then
    return jsonb_build_object('event_id', v_id, 'status', 'rejected', 'reason', 'event_id');
  end if;
  begin
    v_occ := (e->>'occurred_at')::timestamptz;
    if v_occ is null or v_occ < now() - interval '30 days' or v_occ > now() + interval '5 minutes' then
      return jsonb_build_object('event_id', v_id, 'status', 'rejected', 'reason', 'occurred_at');
    end if;
    if e ? 'amount' and jsonb_typeof(e->'amount') = 'number' then
      if (e->>'amount')::numeric <> trunc((e->>'amount')::numeric) then
        return jsonb_build_object('event_id', v_id, 'status', 'rejected', 'reason', 'amount');
      end if;
      v_amount := (e->>'amount')::bigint;
    elsif e ? 'amount' and jsonb_typeof(e->'amount') <> 'null' then
      return jsonb_build_object('event_id', v_id, 'status', 'rejected', 'reason', 'amount');
    end if;
  exception when others then
    return jsonb_build_object('event_id', v_id, 'status', 'rejected', 'reason', 'format');
  end;

  -- Получатель: без управляющих символов, длинные цепочки цифр (номера карт, телефонов) скрываются
  v_cp := nullif(btrim(regexp_replace(left(coalesce(e->>'counterparty', ''), 200), '[[:cntrl:]]', ' ', 'g')), '');
  if v_cp is not null then
    v_cp := regexp_replace(v_cp, '([0-9][ -]?){5,}', '•••', 'g');
    -- страховка: слова о кодах/паролях в имени получателя не сохраняются
    -- (регистр перечислен явно, чтобы не зависеть от языковых настроек базы;
    --  «Kodirov» и подобные фамилии не задеваются — нужна граница слова)
    if v_cp ~ ('(^|[^a-zA-Zа-яА-ЯёЁ])([кК][оО][дД]|[kK][oO][dD][iI]?|[pP][aA][rR][oO][lL]|[пП][аА][рР][оО][лЛ][ьЬ]'
               || '|[oO][tT][pP]|[cC][oO][dD][eE]|[pP][iI][nN]|[cC][vV][vV])([^a-zA-Zа-яА-ЯёЁ]|$)') then
      v_cp := null;
    end if;
    v_cp := left(v_cp, 80);
  end if;

  -- Повторная доставка того же события тем же телефоном
  if exists (select 1 from public.bank_events where device_id = p_device and event_id = v_id) then
    return jsonb_build_object('event_id', v_id, 'status', 'duplicate_delivery');
  end if;

  -- Та же операция из другого источника (push/SMS, Payme/банк): одна сумма, направление,
  -- совместимая карта, разница во времени до 10 минут. Одинаковые покупки из одного
  -- источника (две чашки кофе подряд) НЕ склеиваются.
  if v_kind <> 'unparsed' and public.bank_direction(v_kind) is not null then
    select b.id into v_group
    from public.bank_events b
    where b.user_id = p_user and b.is_primary
      and b.amount = v_amount and b.currency = v_cur
      and public.bank_direction(b.op_kind) = public.bank_direction(v_kind)
      and abs(extract(epoch from b.occurred_at - v_occ)) <= 600
      and (b.card_last4 is null or v_card is null or b.card_last4 = v_card)
      and not exists (
        select 1 from public.bank_events m
        where m.group_id = b.id and m.bank = v_bank and m.channel = v_channel)
    order by abs(extract(epoch from b.occurred_at - v_occ))
    limit 1;
  end if;

  begin
    insert into public.bank_events (id, user_id, device_id, event_id, channel, bank, op_kind, amount, currency,
                                    card_last4, counterparty, parser_version, occurred_at, status, group_id, is_primary)
    values (v_new, p_user, p_device, v_id, v_channel, v_bank, v_kind, v_amount, v_cur,
            v_card, v_cp, v_ver, v_occ, 'observed', coalesce(v_group, v_new), v_group is null);
  exception when check_violation or not_null_violation or invalid_text_representation then
    return jsonb_build_object('event_id', v_id, 'status', 'rejected', 'reason', 'fields');
  end;

  return jsonb_build_object('event_id', v_id,
    'status', case when v_group is null then 'accepted' else 'merged' end);
end $$;

-- 8. Точка приёма для телефона: пачка до 50 событий по токену устройства
create or replace function public.bank_ingest(p_token text, p_events jsonb)
returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  dev public.devices%rowtype;
  e jsonb;
  res jsonb := '[]'::jsonb;
begin
  if p_token is null or p_token !~ '^[0-9a-f]{64}$' then
    raise exception 'unauthorized' using errcode = '28000';
  end if;
  select * into dev from public.devices
   where token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex') and revoked_at is null;
  if not found then raise exception 'unauthorized' using errcode = '28000'; end if;

  if p_events is null or jsonb_typeof(p_events) <> 'array' or jsonb_array_length(p_events) > 50 then
    return jsonb_build_object('error', 'bad_batch');
  end if;
  if (select count(*) from public.bank_events
       where device_id = dev.id and received_at > now() - interval '1 hour') + jsonb_array_length(p_events) > 300 then
    return jsonb_build_object('error', 'rate_limited');   -- телефон повторит позже
  end if;

  -- события одного пользователя обрабатываются по очереди (склейка дублей без гонок)
  perform pg_advisory_xact_lock(hashtext(dev.user_id::text));
  for e in select * from jsonb_array_elements(p_events) loop
    if jsonb_typeof(e) <> 'object' then
      res := res || jsonb_build_array(jsonb_build_object('status', 'rejected', 'reason', 'format'));
    else
      res := res || jsonb_build_array(public.bank_ingest_one(dev.user_id, dev.id, e));
    end if;
  end loop;

  update public.devices set last_seen_at = now() where id = dev.id;
  -- хранение: события старше 180 дней удаляются
  delete from public.bank_events where user_id = dev.user_id and received_at < now() - interval '180 days';
  return jsonb_build_object('results', res);
end $$;

-- 9. «Я жив»: телефон раз в день сообщает версию, доступ к уведомлениям и размер очереди
create or replace function public.bank_device_ping(p_token text, p_status jsonb default '{}'::jsonb)
returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  dev public.devices%rowtype;
begin
  if p_token is null or p_token !~ '^[0-9a-f]{64}$' then
    raise exception 'unauthorized' using errcode = '28000';
  end if;
  select * into dev from public.devices
   where token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex') and revoked_at is null;
  if not found then raise exception 'unauthorized' using errcode = '28000'; end if;
  update public.devices set
    last_seen_at = now(),
    app_version = left(coalesce(p_status->>'app_version', app_version), 20),
    notif_access = case when jsonb_typeof(p_status->'notif_access') = 'boolean'
                        then (p_status->>'notif_access')::boolean else notif_access end,
    queue_size = case when jsonb_typeof(p_status->'queue_size') = 'number'
                      then greatest(0, least(100000, (p_status->>'queue_size')::numeric::integer)) else queue_size end
  where id = dev.id;
  return jsonb_build_object('ok', true, 'device', dev.name);
end $$;

-- 9a. Отключение телефона необратимо: снять или переписать revoked_at нельзя никому
-- (ни владельцу аккаунта, ни через SQL). Чтобы вернуть телефон — подключить заново (новый токен).
create or replace function public.devices_keep_revoked() returns trigger
language plpgsql set search_path = public as $$
begin
  if old.revoked_at is not null and new.revoked_at is distinct from old.revoked_at then
    raise exception 'Телефон уже отключён — отключение нельзя отменить. Подключите телефон заново.'
      using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists devices_keep_revoked on public.devices;
create trigger devices_keep_revoked before update of revoked_at on public.devices
  for each row execute function public.devices_keep_revoked();

-- 10. Права
-- Внутренние функции — никому, кроме владельца
revoke all on function public.devices_keep_revoked() from public, anon, authenticated;
revoke all on function public.bank_ingest_one(uuid, uuid, jsonb) from public, anon, authenticated;
revoke all on function public.bank_direction(text) from public, anon, authenticated;
-- Телефон (публичный ключ, без входа) может только отправлять события и «пинг» — по своему токену
revoke all on function public.bank_ingest(text, jsonb) from public;
revoke all on function public.bank_device_ping(text, jsonb) from public;
grant execute on function public.bank_ingest(text, jsonb) to anon, authenticated;
grant execute on function public.bank_device_ping(text, jsonb) to anon, authenticated;
revoke all on function public.create_device(text) from public, anon;
grant execute on function public.create_device(text) to authenticated;
-- Пользователь может менять у телефона только название и «отключить» (не токен)
revoke update on public.devices from authenticated;
grant update (name, revoked_at) on public.devices to authenticated;
-- У событий пользователь может менять только статус и привязку к операции
revoke update on public.bank_events from authenticated;
grant update (status, tx_id, updated_at) on public.bank_events to authenticated;

-- ---------- Проверки (в той же транзакции) ----------
-- Проверки миграции 0002. Выполняются ВНУТРИ той же транзакции, что и миграция,
-- и в конце всегда вызывают ошибку — поэтому Postgres отменяет ВСЁ:
-- и миграцию, и тестовых пользователей, и тестовые события. База остаётся как была.
-- Итог читается в тексте ошибки: «DRY-RUN OK …» (всё хорошо) или «DRY-RUN FAIL …».
do $$
declare
  ua uuid := gen_random_uuid();
  ub uuid := gen_random_uuid();
  tok_a text; tok_b text;
  r jsonb; n int; cnt int;
  sync_before bigint; sync_after bigint;
  ok int := 0;
  t0 timestamptz := now() - interval '1 hour';
  failed boolean;
begin
  select count(*) into sync_before from public.sync_records;

  -- тестовые пользователи (исчезнут вместе с откатом)
  insert into auth.users (id, aud, role, email) values
    (ua, 'authenticated', 'authenticated', 'dryrun-a-' || ua || '@skai.invalid'),
    (ub, 'authenticated', 'authenticated', 'dryrun-b-' || ub || '@skai.invalid');

  -- 1. Пользователь A и B создают телефоны (как залогиненные)
  perform set_config('request.jwt.claims', json_build_object('sub', ua, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  tok_a := public.create_device('Poco F3 (тест)');
  execute 'reset role';
  perform set_config('request.jwt.claims', json_build_object('sub', ub, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  tok_b := public.create_device('Телефон B (тест)');
  execute 'reset role';
  if tok_a !~ '^[0-9a-f]{64}$' then raise exception 'DRY-RUN FAIL 1: токен устройства'; end if;
  if exists (select 1 from public.devices where token_hash = tok_a) then raise exception 'DRY-RUN FAIL 1: токен хранится открыто'; end if;
  ok := ok + 1;

  -- Дальше — как телефон: только публичный ключ (роль anon)
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  execute 'set local role anon';

  -- 2. Неверный токен — отказ
  failed := false;
  begin perform public.bank_ingest(repeat('a', 64), '[]'::jsonb); exception when others then failed := true; end;
  if not failed then raise exception 'DRY-RUN FAIL 2: принят неверный токен'; end if;
  ok := ok + 1;

  -- 3. Push Payme + SMS Kapitalbank об одной покупке → одна группа
  r := public.bank_ingest(tok_a, jsonb_build_array(
    jsonb_build_object('event_id', 'dryrun-0001', 'channel', 'push', 'bank', 'payme', 'op_kind', 'purchase',
      'amount', 5000000, 'currency', 'UZS', 'card_last4', '1234', 'counterparty', 'KORZINKA', 'occurred_at', t0),
    jsonb_build_object('event_id', 'dryrun-0002', 'channel', 'sms', 'bank', 'kapitalbank', 'op_kind', 'purchase',
      'amount', 5000000, 'currency', 'UZS', 'card_last4', '1234', 'counterparty', 'KORZINKA SUPERMARKET', 'occurred_at', t0 + interval '90 seconds')));
  if r->'results'->0->>'status' <> 'accepted' or r->'results'->1->>'status' <> 'merged' then
    raise exception 'DRY-RUN FAIL 3: склейка push+SMS: %', r;
  end if;
  ok := ok + 1;

  -- 4. Повторная доставка того же события — не дублируется
  r := public.bank_ingest(tok_a, jsonb_build_array(
    jsonb_build_object('event_id', 'dryrun-0001', 'channel', 'push', 'bank', 'payme', 'op_kind', 'purchase',
      'amount', 5000000, 'currency', 'UZS', 'card_last4', '1234', 'occurred_at', t0)));
  if r->'results'->0->>'status' <> 'duplicate_delivery' then raise exception 'DRY-RUN FAIL 4: %', r; end if;
  ok := ok + 1;

  -- 5. Две одинаковые покупки из одного источника — две отдельные (не склеиваются)
  r := public.bank_ingest(tok_a, jsonb_build_array(
    jsonb_build_object('event_id', 'dryrun-0003', 'channel', 'push', 'bank', 'uzum', 'op_kind', 'purchase',
      'amount', 2500000, 'currency', 'UZS', 'card_last4', '5678', 'counterparty', 'Coffee', 'occurred_at', t0 + interval '20 minutes'),
    jsonb_build_object('event_id', 'dryrun-0004', 'channel', 'push', 'bank', 'uzum', 'op_kind', 'purchase',
      'amount', 2500000, 'currency', 'UZS', 'card_last4', '5678', 'counterparty', 'Coffee', 'occurred_at', t0 + interval '21 minutes')));
  if r->'results'->0->>'status' <> 'accepted' or r->'results'->1->>'status' <> 'accepted' then
    raise exception 'DRY-RUN FAIL 5: %', r;
  end if;
  ok := ok + 1;

  -- 6. Списание и зачисление на ту же сумму — разные направления, не склеиваются
  r := public.bank_ingest(tok_a, jsonb_build_array(
    jsonb_build_object('event_id', 'dryrun-0005', 'channel', 'sms', 'bank', 'kapitalbank', 'op_kind', 'transfer_out',
      'amount', 10000000, 'currency', 'UZS', 'card_last4', '1234', 'occurred_at', t0 + interval '30 minutes'),
    jsonb_build_object('event_id', 'dryrun-0006', 'channel', 'push', 'bank', 'uzum', 'op_kind', 'transfer_in',
      'amount', 10000000, 'currency', 'UZS', 'card_last4', '5678', 'occurred_at', t0 + interval '30 minutes')));
  if r->'results'->1->>'status' <> 'accepted' then raise exception 'DRY-RUN FAIL 6: %', r; end if;
  ok := ok + 1;

  -- 7. Некорректные события отклоняются и не сохраняются
  r := public.bank_ingest(tok_a, jsonb_build_array(
    jsonb_build_object('event_id', 'dryrun-0101', 'channel', 'push', 'bank', 'payme', 'op_kind', 'purchase', 'amount', 12.5, 'currency', 'UZS', 'occurred_at', t0),
    jsonb_build_object('event_id', 'dryrun-0102', 'channel', 'push', 'bank', 'payme', 'op_kind', 'purchase', 'amount', 100, 'currency', 'EUR', 'occurred_at', t0),
    jsonb_build_object('event_id', 'dryrun-0103', 'channel', 'sms', 'bank', 'payme', 'op_kind', 'otp', 'amount', 100, 'currency', 'UZS', 'occurred_at', t0),
    jsonb_build_object('event_id', 'dryrun-0104', 'channel', 'push', 'bank', 'payme', 'op_kind', 'purchase', 'amount', 100, 'currency', 'UZS', 'occurred_at', now() - interval '60 days'),
    jsonb_build_object('event_id', 'dryrun-0105', 'channel', 'push', 'bank', 'sber', 'op_kind', 'purchase', 'amount', 100, 'currency', 'UZS', 'occurred_at', t0),
    jsonb_build_object('event_id', 'dryrun-0106', 'channel', 'push', 'bank', 'payme', 'op_kind', 'purchase', 'currency', 'UZS', 'occurred_at', t0),
    jsonb_build_object('event_id', 'bad id!', 'channel', 'push', 'bank', 'payme', 'op_kind', 'purchase', 'amount', 100, 'currency', 'UZS', 'occurred_at', t0)));
  select count(*) into n from jsonb_array_elements(r->'results') x where x->>'status' = 'rejected';
  if n <> 7 then raise exception 'DRY-RUN FAIL 7: отклонено % из 7: %', n, r; end if;
  ok := ok + 1;

  -- 8. Номер карты и слова о кодах в имени получателя не сохраняются
  r := public.bank_ingest(tok_a, jsonb_build_array(
    jsonb_build_object('event_id', 'dryrun-0201', 'channel', 'push', 'bank', 'uzum', 'op_kind', 'transfer_out',
      'amount', 300000, 'currency', 'UZS', 'counterparty', 'Ivan 8600 1234 5678 9012', 'occurred_at', t0 + interval '40 minutes'),
    jsonb_build_object('event_id', 'dryrun-0202', 'channel', 'push', 'bank', 'uzum', 'op_kind', 'unparsed',
      'counterparty', 'Ваш код 4821', 'occurred_at', t0 + interval '41 minutes')));
  execute 'reset role';
  if exists (select 1 from public.bank_events where counterparty ~ '[0-9]{4} ?[0-9]{4}') then
    raise exception 'DRY-RUN FAIL 8: номер карты сохранён';
  end if;
  if (select counterparty from public.bank_events where event_id = 'dryrun-0202') is not null then
    raise exception 'DRY-RUN FAIL 8: сохранено слово «код»';
  end if;
  ok := ok + 1;

  -- 9. Текста уведомлений в таблице нет вообще
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'bank_events'
               and column_name in ('body', 'title', 'sender', 'source', 'parsed')) then
    raise exception 'DRY-RUN FAIL 9: остались колонки для текста';
  end if;
  ok := ok + 1;

  -- 10. Режим наблюдения: все события observed, финансовых операций не добавлено
  if exists (select 1 from public.bank_events where user_id = ua and status <> 'observed') then
    raise exception 'DRY-RUN FAIL 10: статус не observed';
  end if;
  select count(*) into sync_after from public.sync_records;
  if sync_after <> sync_before then raise exception 'DRY-RUN FAIL 10: изменились данные синхронизации'; end if;
  ok := ok + 1;

  -- 11. Изоляция: B не видит события A, A видит свои; без входа — нет доступа
  perform set_config('request.jwt.claims', json_build_object('sub', ub, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  select count(*) into cnt from public.bank_events;
  execute 'reset role';
  if cnt <> 0 then raise exception 'DRY-RUN FAIL 11: пользователь B видит % чужих событий', cnt; end if;
  perform set_config('request.jwt.claims', json_build_object('sub', ua, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  select count(*) into cnt from public.bank_events;
  execute 'reset role';
  if cnt <> 8 then raise exception 'DRY-RUN FAIL 11: A видит % своих событий вместо 8', cnt; end if;
  failed := false;
  execute 'set local role anon';
  begin perform count(*) from public.bank_events; exception when insufficient_privilege then failed := true; end;
  execute 'reset role';
  if not failed then raise exception 'DRY-RUN FAIL 11: без входа таблица доступна'; end if;
  ok := ok + 1;

  -- 12. Внутренние функции недоступны снаружи
  failed := false;
  execute 'set local role anon';
  begin perform public.bank_ingest_one(ua, gen_random_uuid(), '{}'::jsonb); exception when insufficient_privilege then failed := true; end;
  execute 'reset role';
  if not failed then raise exception 'DRY-RUN FAIL 12: bank_ingest_one доступна без входа'; end if;
  ok := ok + 1;

  -- 13. Пользователь не может подменить токен телефона, но может его отключить
  perform set_config('request.jwt.claims', json_build_object('sub', ua, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  failed := false;
  begin update public.devices set token_hash = 'x' where user_id = ua; exception when insufficient_privilege then failed := true; end;
  if not failed then execute 'reset role'; raise exception 'DRY-RUN FAIL 13: токен можно изменить'; end if;
  update public.devices set revoked_at = now() where user_id = ua;
  execute 'reset role';
  failed := false;
  execute 'set local role anon';
  begin perform public.bank_ingest(tok_a, '[]'::jsonb); exception when others then failed := true; end;
  execute 'reset role';
  if not failed then raise exception 'DRY-RUN FAIL 13: отключённый телефон принят'; end if;
  ok := ok + 1;

  -- 14. «Пинг» телефона B записывает состояние
  execute 'set local role anon';
  r := public.bank_device_ping(tok_b, '{"app_version":"0.1.0","notif_access":true,"queue_size":3}'::jsonb);
  execute 'reset role';
  if not exists (select 1 from public.devices where user_id = ub and notif_access and queue_size = 3 and app_version = '0.1.0' and last_seen_at is not null) then
    raise exception 'DRY-RUN FAIL 14: пинг не сохранился';
  end if;
  ok := ok + 1;

  -- 15. Не больше 5 активных телефонов
  perform set_config('request.jwt.claims', json_build_object('sub', ub, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  for n in 1..4 loop perform public.create_device('extra ' || n); end loop;
  failed := false;
  begin perform public.create_device('шестой'); exception when others then failed := true; end;
  execute 'reset role';
  if not failed then raise exception 'DRY-RUN FAIL 15: создан шестой телефон'; end if;
  ok := ok + 1;

  -- 16. Снять отключение нельзя: телефон A отключён в проверке 13, пользователь A пытается вернуть его
  perform set_config('request.jwt.claims', json_build_object('sub', ua, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  failed := false;
  begin update public.devices set revoked_at = null where user_id = ua; exception when check_violation then failed := true; end;
  execute 'reset role';
  if not failed then raise exception 'DRY-RUN FAIL 16: пользователь снял отключение телефона'; end if;
  if exists (select 1 from public.devices where user_id = ua and revoked_at is null) then
    raise exception 'DRY-RUN FAIL 16: телефон A снова активен';
  end if;
  failed := false;
  execute 'set local role anon';
  begin perform public.bank_ingest(tok_a, '[]'::jsonb); exception when others then failed := true; end;
  execute 'reset role';
  if not failed then raise exception 'DRY-RUN FAIL 16: старый токен снова принимается'; end if;
  ok := ok + 1;

  -- 17. Переписать время отключения тоже нельзя
  perform set_config('request.jwt.claims', json_build_object('sub', ua, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  failed := false;
  begin update public.devices set revoked_at = now() - interval '1 day' where user_id = ua; exception when check_violation then failed := true; end;
  execute 'reset role';
  if not failed then raise exception 'DRY-RUN FAIL 17: время отключения изменено'; end if;
  ok := ok + 1;

  -- 18. Даже администратор базы (SQL Editor, роль postgres) не может снять отключение
  failed := false;
  begin update public.devices set revoked_at = null where user_id = ua; exception when check_violation then failed := true; end;
  if not failed then raise exception 'DRY-RUN FAIL 18: отключение снято от имени администратора'; end if;
  ok := ok + 1;

  -- 19. Обычные изменения не затронуты: переименование активного и отключённого телефона,
  --     отключение активного телефона
  perform set_config('request.jwt.claims', json_build_object('sub', ub, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  update public.devices set name = 'Телефон B (новое имя)' where user_id = ub and name = 'Телефон B (тест)';
  update public.devices set revoked_at = now() where user_id = ub and name = 'extra 1';
  execute 'reset role';
  perform set_config('request.jwt.claims', json_build_object('sub', ua, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  update public.devices set name = 'Старый Poco (отключён)' where user_id = ua;
  execute 'reset role';
  if not exists (select 1 from public.devices where user_id = ub and name = 'Телефон B (новое имя)' and revoked_at is null)
     or not exists (select 1 from public.devices where user_id = ub and name = 'extra 1' and revoked_at is not null)
     or not exists (select 1 from public.devices where user_id = ua and name = 'Старый Poco (отключён)' and revoked_at is not null) then
    raise exception 'DRY-RUN FAIL 19: обычные изменения телефона не сработали';
  end if;
  ok := ok + 1;

  raise exception 'DRY-RUN OK: пройдено % из 19 проверок. Все изменения отменены — база не изменилась.', ok;
end $$;
