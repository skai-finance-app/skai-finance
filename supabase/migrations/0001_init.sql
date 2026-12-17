-- =====================================================================
-- SKAI FINANCE — облачная схема (этап 2b).
-- Применяется ОДИН раз в SQL Editor НОВОГО проекта Supabase (не video-counter).
-- Скрипт можно запускать повторно: он ничего не удаляет из данных.
-- (Прежний черновик типизированной схемы — supabase/reference/typed-schema-draft.sql, не применять.)
--
-- Модель: local-first. Основные данные живут на устройстве (IndexedDB),
-- облако хранит копию каждой записи как документ (jsonb) и раздаёт изменения
-- другим устройствам. Конфликт «одна запись изменена на двух устройствах»
-- решается по времени изменения: побеждает более позднее (last-writer-wins).
--
-- Безопасность:
--  * RLS: каждый пользователь видит и меняет только свои строки (auth.uid()).
--  * Клиент использует только публичный ключ (anon / publishable).
--    service_role / secret ключ нужен только Edge Function приёма уведомлений
--    и хранится в секретах Supabase, не в коде.
--  * Анонимный доступ закрыт полностью.
-- =====================================================================

-- В Supabase pgcrypto уже установлен в схеме extensions; функции ниже ищут его там.
create extension if not exists pgcrypto with schema extensions;

-- ---------- Записи SKAI ----------
create sequence if not exists public.sync_rev_seq;

create table if not exists public.sync_records (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  store text not null,                       -- раздел: accounts, transactions, ...
  id text not null,                          -- id записи на устройстве
  data jsonb,                                -- сама запись; null, если запись убрана из раздела
  deleted boolean not null default false,    -- «надгробие»: запись убрана (восстановление копии, очистка)
  changed_at timestamptz not null,           -- когда изменена на устройстве (для конфликтов)
  device_id text not null default '',
  rev bigint not null default nextval('public.sync_rev_seq'), -- курсор «что нового»
  server_updated_at timestamptz not null default now(),
  primary key (user_id, store, id),
  constraint sync_store_known check (store in (
    'accounts','transactions','categories','goals','goal_entries','budgets','subscriptions',
    'montazh_items','montazh_periods','montazh_matches','_meta')),
  constraint sync_id_len check (length(id) between 1 and 100),
  constraint sync_data_size check (data is null or pg_column_size(data) < 65536),
  constraint sync_data_or_deleted check (deleted or data is not null)
);
create index if not exists sync_records_user_rev on public.sync_records (user_id, rev);

-- Каждое изменение строки получает новый rev — устройства забирают всё, что новее их курсора
create or replace function public.sync_touch() returns trigger
language plpgsql set search_path = public as $$
begin
  new.rev := nextval('public.sync_rev_seq');
  new.server_updated_at := now();
  return new;
end $$;
drop trigger if exists sync_touch on public.sync_records;
create trigger sync_touch before update on public.sync_records
  for each row execute function public.sync_touch();

alter table public.sync_records enable row level security;
drop policy if exists sync_select on public.sync_records;
drop policy if exists sync_insert on public.sync_records;
drop policy if exists sync_update on public.sync_records;
create policy sync_select on public.sync_records for select to authenticated using (user_id = (select auth.uid()));
create policy sync_insert on public.sync_records for insert to authenticated with check (user_id = (select auth.uid()));
create policy sync_update on public.sync_records for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
-- Политики DELETE нет: строки не стираются, удаление передаётся «надгробием».

-- Отправка пачки изменений (до 500 записей). Запись в облаке меняется, только если
-- изменение новее уже сохранённого (last-writer-wins). Время из будущего обрезается
-- до now() + 1 минута, чтобы устройство со сбитыми часами не «выигрывало» всегда.
-- SECURITY INVOKER — работает от имени пользователя, RLS действует.
create or replace function public.push_records(p_records jsonb, p_device text default '')
returns integer
language plpgsql security invoker set search_path = public as $$
declare
  r jsonb;
  n integer := 0;
  uid uuid := auth.uid();
  is_del boolean;
begin
  if uid is null then raise exception 'not authenticated'; end if;
  if jsonb_typeof(p_records) <> 'array' or jsonb_array_length(p_records) > 500 then
    raise exception 'bad batch';
  end if;
  for r in select * from jsonb_array_elements(p_records) loop
    is_del := coalesce((r->>'deleted')::boolean, false);
    insert into public.sync_records as s (user_id, store, id, data, deleted, changed_at, device_id)
    values (
      uid, r->>'store', r->>'id',
      case when is_del then null else r->'data' end,
      is_del,
      least((r->>'changed_at')::timestamptz, now() + interval '1 minute'),
      left(coalesce(p_device, ''), 64)
    )
    on conflict (user_id, store, id) do update
      set data = excluded.data, deleted = excluded.deleted,
          changed_at = excluded.changed_at, device_id = excluded.device_id
      where excluded.changed_at > s.changed_at;
    if found then n := n + 1; end if;
  end loop;
  return n;
end $$;

-- ---------- Подготовка к приёму банковских уведомлений (этап 7, пока не используется) ----------
-- Устройство-отправитель (телефон с компаньоном). Токен показывается один раз,
-- в базе хранится только его SHA-256. Токен можно отозвать (revoked_at).
create table if not exists public.devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null check (length(name) between 1 and 60),
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz,
  revoked_at timestamptz
);
alter table public.devices enable row level security;
drop policy if exists devices_select on public.devices;
drop policy if exists devices_update on public.devices;
create policy devices_select on public.devices for select to authenticated using (user_id = (select auth.uid()));
create policy devices_update on public.devices for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- Создаёт устройство и возвращает токен (единственный раз в открытом виде)
create or replace function public.create_device(p_name text)
returns text
language plpgsql security definer set search_path = public, extensions as $$
declare
  uid uuid := auth.uid();
  tok text := encode(extensions.gen_random_bytes(32), 'hex');
begin
  if uid is null then raise exception 'not authenticated'; end if;
  insert into public.devices (user_id, name, token_hash)
  values (uid, left(trim(p_name), 60), encode(extensions.digest(tok, 'sha256'), 'hex'));
  return tok;
end $$;

-- Сырые уведомления. Вставляет ТОЛЬКО Edge Function bank-ingest (service role):
-- политики INSERT для пользователей нет. Сообщения с кодами подтверждения
-- функция отбрасывает до записи.
create table if not exists public.bank_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  device_id uuid not null references public.devices(id) on delete cascade,
  event_id text not null,                 -- id события у компаньона (защита от повторной доставки)
  kind text not null check (kind in ('notification','sms')),
  source text not null default '',        -- пакет приложения или «android» для SMS
  sender text not null default '',
  title text not null default '',
  body text not null check (length(body) <= 2000),
  occurred_at timestamptz not null,
  received_at timestamptz not null default now(),
  status text not null default 'new' check (status in ('new','imported','ignored','duplicate')),
  dedup_key text,
  parsed jsonb,
  unique (device_id, event_id)
);
create index if not exists bank_events_user_status on public.bank_events (user_id, status, received_at);
alter table public.bank_events enable row level security;
drop policy if exists bank_events_select on public.bank_events;
drop policy if exists bank_events_update on public.bank_events;
drop policy if exists bank_events_delete on public.bank_events;
create policy bank_events_select on public.bank_events for select to authenticated using (user_id = (select auth.uid()));
create policy bank_events_update on public.bank_events for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy bank_events_delete on public.bank_events for delete to authenticated using (user_id = (select auth.uid()));

-- ---------- Права ----------
-- Supabase по умолчанию выдаёт anon и authenticated все права на новые таблицы.
-- Забираем всё и выдаём только нужное (RLS при этом действует поверх прав).
revoke all on public.sync_records, public.devices, public.bank_events from anon, authenticated;
revoke all on sequence public.sync_rev_seq from anon, authenticated;
revoke all on function public.sync_touch() from public, anon, authenticated;
revoke all on function public.push_records(jsonb, text) from public, anon;
revoke all on function public.create_device(text) from public, anon;
grant select, insert, update on public.sync_records to authenticated;
grant select, update on public.devices to authenticated;
grant select, update, delete on public.bank_events to authenticated;
grant execute on function public.push_records(jsonb, text) to authenticated;
grant execute on function public.create_device(text) to authenticated;
grant usage on sequence public.sync_rev_seq to authenticated;
