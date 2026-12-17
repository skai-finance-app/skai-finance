// Настройки → «Банковские уведомления» (режим наблюдения).
// Только подключение телефона и просмотр полученных событий. Операции SKAI не создаются.

import { esc, formatDateTime } from '../core/util.js';
import { formatMoney } from '../core/money.js';
import { icon } from '../ui/icons.js';
import { toast, confirmDialog } from '../ui/ui.js';
import { cloudStatus } from '../core/cloud.js';
import { BANKS, CHANNELS, OP_KINDS, connectPhone, listPhones, disconnectPhone, observedOperations, phoneHealth } from '../core/bank.js';

export function bankSubtitle() {
  return cloudStatus().linked ? 'Режим наблюдения · операции не создаются' : 'Нужно облако';
}

export function renderBank(el) {
  if (!cloudStatus().linked) {
    el.innerHTML = `<section class="panel"><div class="info-line">${icon('cloud', 18)}<span>Банковские уведомления работают через облако SKAI. Сначала подключите это устройство в разделе «Облако и синхронизация».</span></div></section>`;
    return;
  }
  el.innerHTML = `
    <section class="panel">
      <div class="info-line">${icon('shield', 18)}<span><b>Режим наблюдения.</b> Телефон присылает только данные операций (банк, сумма, валюта, тип, 4 цифры карты, получатель). Текст уведомлений и SMS с кодами не покидают телефон. Полученные события показаны ниже, но <b>в счета, операции и аналитику не попадают</b>.</span></div>
    </section>
    <section class="panel">
      <div class="panel-head"><h2>Телефоны</h2><button type="button" class="btn btn-ghost btn-sm" data-reload>${icon('refresh', 15)} Обновить</button></div>
      <div data-phones><p class="muted">Загрузка…</p></div>
      <form class="mt" data-connect novalidate>
        <label class="field"><span>Подключить телефон</span><input name="name" maxlength="60" value="Poco F3" autocomplete="off"></label>
        <button type="submit" class="btn btn-primary">${icon('link', 16)} Получить код подключения</button>
      </form>
      <div data-code hidden></div>
    </section>
    <section class="panel">
      <div class="panel-head"><h2>Полученные события</h2><span class="tag tag-info">наблюдение</span></div>
      <div data-events><p class="muted">Загрузка…</p></div>
    </section>`;

  const loadPhones = async () => {
    const box = el.querySelector('[data-phones]');
    try {
      const phones = await listPhones();
      box.innerHTML = phones.length ? `<div class="bank-list">${phones.map((p) => {
        const h = phoneHealth(p);
        return `<div class="bank-row">
          <div><b>${esc(p.name)}</b><small class="muted">Подключён ${esc(formatDateTime(p.created_at))}${p.app_version ? ` · компаньон ${esc(p.app_version)}` : ''}</small></div>
          <div class="bank-row-right"><span class="tag ${h.level === 'ok' ? 'tag-ok' : 'tag-warn'}">${esc(h.text)}</span>
          <small class="muted">${p.last_seen_at ? `связь ${esc(formatDateTime(p.last_seen_at))}` : ''}</small>
          <button type="button" class="btn btn-ghost btn-sm" data-off="${esc(p.id)}">Отключить</button></div>
        </div>`;
      }).join('')}</div>` : '<p class="muted">Телефон ещё не подключён.</p>';
      box.querySelectorAll('[data-off]').forEach((b) => b.addEventListener('click', async () => {
        const ok = await confirmDialog({ title: 'Отключить телефон?', text: 'Его код подключения перестанет действовать: телефон больше не сможет присылать события. Уже полученные события останутся. Подключить заново можно в любой момент.', confirmText: 'Отключить', danger: true });
        if (!ok) return;
        try { await disconnectPhone(b.dataset.off); toast('Телефон отключён', 'success'); loadPhones(); } catch (e) { toast(e.message, 'error'); }
      }));
    } catch (e) {
      box.innerHTML = `<p class="neg">${icon('alert', 15)} ${esc(e.message)}</p>`;
    }
  };

  const loadEvents = async () => {
    const box = el.querySelector('[data-events]');
    try {
      const ops = await observedOperations();
      if (!ops.length) { box.innerHTML = '<p class="muted">Событий пока нет. Они появятся после подключения компаньона на телефоне.</p>'; return; }
      box.innerHTML = `<div class="bank-list">${ops.map((o) => {
        const k = OP_KINDS[o.op_kind] || OP_KINDS.unparsed;
        const amount = o.amount != null ? formatMoney(o.amount * (k.dir || 1), o.currency, { sign: k.dir !== 0 }) : '—';
        const srcs = [...new Set(o.sources.map((s) => `${BANKS[s.bank] || s.bank} · ${CHANNELS[s.channel] || s.channel}`))];
        return `<div class="bank-row">
          <div><b>${esc(o.counterparty || k.label)}</b>
            <small class="muted">${esc(formatDateTime(o.occurred_at))}${o.counterparty ? ` · ${esc(k.label)}` : ''}${o.card_last4 ? ` · ··${esc(o.card_last4)}` : ''}</small>
            <small class="muted">${esc(srcs.join(' + '))}${o.sources.length > 1 ? ` <span class="tag tag-info">склеено: ${o.sources.length}</span>` : ''}</small></div>
          <div class="bank-row-right"><b class="${k.dir > 0 ? 'pos' : ''}">${esc(amount)}</b></div>
        </div>`;
      }).join('')}</div>`;
    } catch (e) {
      box.innerHTML = `<p class="neg">${icon('alert', 15)} ${esc(e.message)}</p>`;
    }
  };

  const f = el.querySelector('[data-connect]');
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = f.querySelector('button'); btn.disabled = true;
    try {
      const code = await connectPhone(f.name.value);
      const box = el.querySelector('[data-code]');
      box.hidden = false;
      box.innerHTML = `
        <div class="info-line mt">${icon('alert', 18)}<span><b>Код показывается один раз.</b> Вставьте его в компаньон SKAI на телефоне. Не пересылайте его в мессенджеры и не публикуйте: по нему можно присылать события в ваш SKAI. Если код попал не туда — отключите телефон выше.</span></div>
        <textarea class="code-box mt" readonly rows="4">${esc(code)}</textarea>
        <button type="button" class="btn mt" data-copy>${icon('check', 16)} Скопировать код</button>`;
      box.querySelector('[data-copy]').addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(code); toast('Код скопирован', 'success'); }
        catch { box.querySelector('textarea').select(); toast('Выделите и скопируйте код вручную', 'error'); }
      });
      loadPhones();
    } catch (ex) {
      toast(ex.message, 'error', { timeout: 7000 });
    } finally {
      btn.disabled = false;
    }
  });
  el.querySelector('[data-reload]').addEventListener('click', () => { loadPhones(); loadEvents(); });
  loadPhones();
  loadEvents();
}
