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
