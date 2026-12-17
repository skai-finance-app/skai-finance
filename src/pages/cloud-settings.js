// Настройки → «Облако и синхронизация»

import { store } from '../core/store.js';
import { esc, formatDateTime } from '../core/util.js';
import { icon } from '../ui/icons.js';
import { toast, confirmDialog } from '../ui/ui.js';
import {
  cloudStatus, getConfig, setProject, forgetProject, signIn, signUp, signOut,
  linkDevice, syncNow, remoteCount, pendingCount, lastSyncStats,
} from '../core/cloud.js';

export function cloudSubtitle() {
  const s = cloudStatus();
  if (!s.configured) return 'Не подключено · данные только на этом устройстве';
  if (!s.signedIn) return 'Нужно войти';
  if (!s.linked) return 'Вход выполнен · устройство не подключено';
  return s.lastError ? 'Ошибка синхронизации' : `Синхронизировано ${s.lastSyncAt ? formatDateTime(s.lastSyncAt) : '—'}`;
}

const dirty = (form) => form.addEventListener('input', () => form.setAttribute('data-dirty', ''));
const busy = async (btn, fn) => {
  btn.disabled = true;
  try { await fn(); } catch (e) { toast(e.message, 'error', { timeout: 7000 }); } finally { btn.disabled = false; }
};

export function renderCloud(el) {
  const s = cloudStatus();
  if (!s.configured) return renderSetup(el);
  if (!s.signedIn) return renderLogin(el, s);
  if (!s.linked) return renderLink(el, s);
  return renderLinked(el, s);
}

function securityNote() {
  return `<p class="muted small mt">${icon('shield', 14)} В приложение вставляется только <b>публичный</b> ключ: доступ к данным дают вход по email и правила RLS в базе. Секретный ключ (service_role / sb_secret_…) приложение не примет. Пароль на устройстве не хранится.</p>`;
}

function renderSetup(el) {
  el.innerHTML = `
    <section class="panel">
      <div class="info-line">${icon('cloud', 18)}<span>Сейчас данные хранятся <b>только на этом устройстве</b>. Облако нужно, чтобы ПК и телефон видели одно и то же, и для будущего автоматического приёма банковских уведомлений. Используется ваш собственный проект Supabase на бесплатном тарифе.</span></div>
      <form class="mt" data-form novalidate>
        <label class="field"><span>Project URL</span><input name="url" inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://abcdefghijklmnopqrst.supabase.co"></label>
        <label class="field"><span>Публичный ключ (Publishable key или anon public)</span><input name="key" autocomplete="off" spellcheck="false" placeholder="sb_publishable_… или eyJhbGciOi…"></label>
        <p class="form-error" data-error hidden></p>
        <button type="submit" class="btn btn-primary">${icon('check', 16)} Сохранить</button>
      </form>
      ${securityNote()}
    </section>
    <section class="panel">
      <div class="panel-head"><h2>Как получить адрес и ключ</h2></div>
      <ol class="steps">
        <li>Зайдите на supabase.com → Start your project → войдите через GitHub или email.</li>
        <li>New project: имя <b>skai-finance</b>, задайте пароль базы (сохраните его у себя), регион — ближайший (например, Frankfurt), тариф <b>Free</b>.</li>
        <li>SQL Editor → New query → вставьте содержимое файла <code>supabase/migrations/0001_init.sql</code> → Run.</li>
        <li>Project Settings → API Keys: скопируйте <b>Publishable key</b> (или anon public). Project URL — в Project Settings → Data API.</li>
        <li>Вставьте их сюда и нажмите «Сохранить».</li>
      </ol>
    </section>`;
  const f = el.querySelector('[data-form]');
  dirty(f);
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    const err = f.querySelector('[data-error]');
    try {
      setProject(f.url.value, f.key.value);
      f.removeAttribute('data-dirty');
      toast('Проект сохранён — теперь войдите', 'success');
    } catch (ex) {
      err.textContent = ex.message; err.hidden = false;
    }
  });
}

function renderLogin(el, s) {
  el.innerHTML = `
    <section class="panel">
      <div class="panel-head"><h2>Вход в облако</h2><span class="muted small">${esc(s.url.replace('https://', ''))}</span></div>
      <p class="muted small">Аккаунт этого проекта Supabase (не банк). На ПК и телефоне входите под одним и тем же email.</p>
      <form class="mt" data-form novalidate>
        <label class="field"><span>Email</span><input name="email" type="email" autocomplete="username" value="${esc(s.email || '')}"></label>
        <label class="field"><span>Пароль</span><input name="password" type="password" autocomplete="current-password" minlength="8"></label>
        <p class="form-error" data-error hidden></p>
        <div class="row-gap wrap">
          <button type="submit" class="btn btn-primary" data-mode="in">Войти</button>
          <button type="button" class="btn" data-mode="up">Создать аккаунт</button>
        </div>
      </form>
      <p class="muted small mt">После «Создать аккаунт» Supabase пришлёт письмо — нажмите ссылку в нём, затем «Войти».</p>
    </section>
    <section class="panel"><button type="button" class="btn btn-ghost" data-forget>${icon('x', 16)} Сменить проект</button></section>`;
  const f = el.querySelector('[data-form]');
  dirty(f);
  const err = f.querySelector('[data-error]');
  const go = (fn, btn) => busy(btn, async () => {
    err.hidden = true;
    try {
      const r = await fn(f.email.value, f.password.value);
      f.removeAttribute('data-dirty');
      if (r.needConfirm) toast('Аккаунт создан. Подтвердите email по ссылке из письма и нажмите «Войти».', 'success', { timeout: 9000 });
      else { toast('Вход выполнен', 'success'); store.notify('cloud'); }
    } catch (e) { err.textContent = e.message; err.hidden = false; }
  });
  f.addEventListener('submit', (e) => { e.preventDefault(); go(signIn, f.querySelector('[data-mode=in]')); });
  f.querySelector('[data-mode=up]').addEventListener('click', (e) => go(signUp, e.currentTarget));
  el.querySelector('[data-forget]').addEventListener('click', () => forgetProject());
}

function renderLink(el, s) {
  const local = { acc: store.state.accounts.filter((a) => !a.deleted_at).length, tx: store.liveTransactions().length };
  el.innerHTML = `
    <section class="panel">
      <div class="panel-head"><h2>Подключить это устройство</h2><span class="muted small">${esc(s.email || '')}</span></div>
      <p class="muted" data-remote>Проверяю, что уже есть в облаке…</p>
      <div data-choices hidden></div>
    </section>
    <section class="panel"><button type="button" class="btn btn-ghost" data-out>Выйти</button></section>`;
  el.querySelector('[data-out]').addEventListener('click', () => signOut());
  remoteCount().then((n) => {
    const box = el.querySelector('[data-choices]');
    el.querySelector('[data-remote]').innerHTML = n
      ? `В облаке уже есть данные: <b>${n}</b> записей. На этом устройстве: счетов — ${local.acc}, операций — ${local.tx}.`
      : `Облако пустое. На этом устройстве: счетов — ${local.acc}, операций — ${local.tx}.`;
    box.hidden = false;
    box.innerHTML = n
      ? `<div class="choice-list">
          <button type="button" class="choice" data-link="replace"><b>${icon('download', 16)} Взять данные из облака</b><small>Рекомендуется для второго устройства (телефона). Данные этого устройства будут заменены облачными. Настройки темы и курсы останутся.</small></button>
          <button type="button" class="choice" data-link="merge"><b>${icon('repeat', 16)} Объединить</b><small>Записи обоих мест сохранятся; при совпадении остаётся более новая версия. Может дать дубли, если на устройстве свои стандартные категории.</small></button>
        </div>`
      : `<div class="choice-list">
          <button type="button" class="choice" data-link="upload"><b>${icon('upload', 16)} Отправить данные этого устройства в облако</b><small>Это устройство станет первым. Ничего на нём не изменится.</small></button>
        </div>`;
    box.querySelectorAll('[data-link]').forEach((b) => b.addEventListener('click', async () => {
      const mode = b.dataset.link;
      if (mode === 'replace') {
        const ok = await confirmDialog({ title: 'Заменить данные этого устройства?', text: `Счета, операции, цели и остальное на этом устройстве будут заменены данными из облака (${n} записей). Если здесь есть что-то важное — сначала скачайте резервную копию.`, confirmText: 'Заменить', danger: true });
        if (!ok) return;
      }
      busy(b, async () => {
        await linkDevice(mode);
        toast(mode === 'replace' ? 'Данные загружены из облака' : 'Устройство подключено, данные отправлены', 'success');
      });
    }));
  }).catch((e) => { el.querySelector('[data-remote]').innerHTML = `<span class="neg">${icon('alert', 15)} ${esc(e.message)}</span>`; });
}

function renderLinked(el, s) {
  const st = lastSyncStats();
  el.innerHTML = `
    <section class="panel">
      <div class="panel-head"><h2>Синхронизация</h2><span class="tag ${s.lastError ? 'tag-warn' : 'tag-ok'}">${s.lastError ? 'ошибка' : 'включена'}</span></div>
      <div class="kv">
        <div><span>Аккаунт</span><b>${esc(s.email || '—')}</b></div>
        <div><span>Проект</span><b>${esc(s.url.replace('https://', '').replace('.supabase.co', ''))}</b></div>
        <div><span>Последняя синхронизация</span><b>${s.syncing ? 'идёт…' : esc(s.lastSyncAt ? formatDateTime(s.lastSyncAt) : '—')}</b></div>
        <div><span>Ждут отправки</span><b data-pending>…</b></div>
      </div>
      ${s.lastError ? `<p class="info-line mt">${icon('alert', 18)}<span>${esc(s.lastError)}. Изменения сохранены на устройстве и отправятся, когда связь восстановится.</span></p>` : ''}
      ${st ? `<p class="muted small mt">Последний обмен: отправлено ${st.pushed}, получено ${st.applied}.</p>` : ''}
      <div class="row-gap wrap mt">
        <button type="button" class="btn btn-primary" data-sync ${s.syncing ? 'disabled' : ''}>${icon('refresh', 16)} Синхронизировать сейчас</button>
        <button type="button" class="btn btn-ghost" data-out>Выйти из облака</button>
      </div>
      <p class="muted small mt">Синхронизация идёт автоматически: при запуске, после каждого изменения и раз в минуту, пока приложение открыто. Если одну запись изменили на двух устройствах, остаётся более позднее изменение. Тема, акцент, основная валюта и курсы — у каждого устройства свои.</p>
      ${securityNote()}
    </section>`;
  pendingCount().then((n) => { const p = el.querySelector('[data-pending]'); if (p) p.textContent = String(n); });
  el.querySelector('[data-sync]').addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const r = await syncNow();
    toast(r.pushed || r.applied ? `Готово: отправлено ${r.pushed}, получено ${r.applied}` : 'Всё уже синхронизировано', 'success');
  }));
  el.querySelector('[data-out]').addEventListener('click', async () => {
    const n = await pendingCount();
    const ok = await confirmDialog({
      title: 'Выйти из облака?',
      text: `${n ? `Не отправлено изменений: ${n} — они останутся только на этом устройстве. ` : ''}Данные на устройстве сохранятся, синхронизация остановится. Данные в облаке не удаляются.`,
      confirmText: 'Выйти',
    });
    if (!ok) return;
    await signOut();
    toast('Вы вышли из облака', 'success');
  });
  void getConfig;
}
