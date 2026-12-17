// Настройки: главный список разделов + отдельная страница для каждого.
// Новый раздел = новая запись в SECTIONS с функцией render.

import { store } from '../core/store.js';
import { CURRENCIES, CURRENCY_CODES, formatMoney } from '../core/money.js';
import { refreshRates } from '../core/rates.js';
import { THEMES, ACCENTS } from '../core/theme.js';
import { esc, formatDateTime, downloadFile } from '../core/util.js';
import { icon } from '../ui/icons.js';
import { openModal, confirmDialog, toast } from '../ui/ui.js';
import { APP_VERSION } from '../version.js';
import { renderCategories } from './categories.js';
import { renderCloud, cloudSubtitle } from './cloud-settings.js';
import { cloudStatus } from '../core/cloud.js';
import { renderBank, bankSubtitle } from './bank-settings.js';

export const title = 'Настройки';

const SECTIONS = {
  appearance: {
    title: 'Оформление', icon: 'palette', group: 'Приложение',
    sub: () => `${THEMES[store.state.settings.theme] || 'Светлая'} · ${ACCENTS[store.state.settings.accent]?.label || 'Изумрудный'}`,
    render: renderAppearance,
  },
  currency: {
    title: 'Валюта и курсы', icon: 'cash', group: 'Приложение',
    sub: () => `Основная: ${store.state.settings.displayCurrency}${store.state.rates?.manual ? ' · курсы вручную' : ''}`,
    render: renderCurrency,
  },
  categories: {
    title: 'Категории', icon: 'list', group: 'Учёт',
    sub: () => `Расходов: ${store.liveCategories('expense').length} · доходов: ${store.liveCategories('income').length}`,
    render: renderCategories,
  },
  cloud: {
    title: 'Облако и синхронизация', icon: 'cloud', group: 'Данные',
    sub: cloudSubtitle,
    render: renderCloud,
  },
  bank: {
    title: 'Банковские уведомления', icon: 'bank', group: 'Данные',
    sub: bankSubtitle,
    render: renderBank,
  },
  data: {
    title: 'Данные и резервные копии', icon: 'shield', group: 'Данные',
    sub: () => 'Экспорт, восстановление, очистка',
    render: renderData,
  },
  about: {
    title: 'О приложении', icon: 'info', group: 'Данные',
    sub: () => `Версия ${APP_VERSION}`,
    render: renderAbout,
  },
};

export function render(view, params) {
  const key = params.section;
  if (key) {
    const s = SECTIONS[key];
    if (!s) {
      view.innerHTML = `<a class="back-link" href="#/settings">${icon('back', 18)} Настройки</a>
        <section class="panel"><h2>Раздел не найден</h2></section>`;
      return;
    }
    const body = document.createElement('div');
    body.className = 'stack';
    view.innerHTML = `<a class="back-link" href="#/settings">${icon('back', 18)} Настройки</a><h2 class="section-title">${esc(s.title)}</h2>`;
    view.appendChild(body);
    s.render(body);
    return;
  }

  const groups = {};
  for (const [k, s] of Object.entries(SECTIONS)) (groups[s.group] ||= []).push([k, s]);
  view.innerHTML = Object.entries(groups).map(([g, items]) => `
    <h3 class="group-title">${esc(g)}</h3>
    <section class="panel panel-flush">
      <div class="menu-list">
        ${items.map(([k, s]) => `
          <a class="menu-item" href="#/settings/${k}">
            <span class="menu-ic">${icon(s.icon)}</span>
            <span class="menu-main"><b>${esc(s.title)}</b><small>${esc(s.sub())}</small></span>
            ${icon('chevron', 18)}
          </a>`).join('')}
      </div>
    </section>`).join('');
}

// ---------- Оформление ----------
function renderAppearance(el) {
  const s = store.state.settings;
  el.innerHTML = `
    <section class="panel">
      <div class="panel-head"><h2>Тема</h2></div>
      <div class="theme-grid" role="radiogroup" aria-label="Тема">
        ${Object.entries(THEMES).map(([k, label]) => `
          <label class="theme-opt">
            <input type="radio" name="theme" value="${k}" ${k === (s.theme || 'light') ? 'checked' : ''}>
            <span class="theme-prev p-${k}"><i></i><i></i></span>
            <span>${esc(label)}</span>
          </label>`).join('')}
      </div>
    </section>
    <section class="panel">
      <div class="panel-head"><h2>Акцентный цвет</h2></div>
      <div class="accent-row" role="radiogroup" aria-label="Акцентный цвет">
        ${Object.entries(ACCENTS).map(([k, a]) => `
          <label class="color-dot" style="--c:${k === 'graphite' && document.documentElement.dataset.theme === 'dark' ? '#e7e7ea' : a.color}">
            <input type="radio" name="accent" value="${k}" ${k === (s.accent || 'green') ? 'checked' : ''}><i></i>${esc(a.label)}
          </label>`).join('')}
      </div>
    </section>`;
  el.querySelectorAll('input[name=theme]').forEach((r) => r.addEventListener('change', () => store.setSetting('theme', r.value)));
  el.querySelectorAll('input[name=accent]').forEach((r) => r.addEventListener('change', () => store.setSetting('accent', r.value)));
}

// ---------- Валюта и курсы ----------
function renderCurrency(el) {
  const s = store.state.settings;
  const r = store.state.rates;
  el.innerHTML = `
    <section class="panel">
      <div class="panel-head"><h2>Основная валюта</h2></div>
      <p class="muted small">В этой валюте показываются общий баланс и пересчитанные суммы.</p>
      <div class="seg seg-lg mt" role="group" aria-label="Основная валюта">
        ${CURRENCY_CODES.map((c) => `<button type="button" class="${c === s.displayCurrency ? 'active' : ''}" data-cur="${c}">${c} · ${CURRENCIES[c].name}</button>`).join('')}
      </div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>Курсы валют</h2>
        <div class="row-gap">
          <button type="button" class="btn btn-sm" data-action="manual-rates">${icon('edit', 16)} Вручную</button>
          <button type="button" class="btn btn-primary btn-sm" data-action="refresh-rates">${icon('refresh', 16)} Обновить</button>
        </div>
      </div>
      ${r ? `
        <div class="kv">
          <div><span>1 USD</span><b>${formatMoney(Math.round(r.values.USD * 100), 'UZS')}</b></div>
          <div><span>1 RUB</span><b>${formatMoney(Math.round(r.values.RUB * 100), 'UZS')}</b></div>
          <div><span>Источник</span><b>${esc(r.manual ? 'Задан вручную' : r.source)}</b></div>
          <div><span>Дата курса</span><b>${esc(r.date || '—')}</b></div>
          <div><span>Обновлено</span><b>${esc(formatDateTime(r.fetchedAt))}</b></div>
        </div>
        <p class="muted small mt">${r.manual ? 'Автообновление выключено, пока курсы заданы вручную. Нажмите «Обновить», чтобы вернуть курсы ЦБ.' : 'Курсы обновляются автоматически раз в 6 часов при открытии приложения.'}</p>`
      : '<p class="muted">Курсы ещё не загружены. Нажмите «Обновить» (нужен интернет) или задайте вручную.</p>'}
    </section>`;

  el.querySelectorAll('[data-cur]').forEach((b) => b.addEventListener('click', async () => {
    await store.setSetting('displayCurrency', b.dataset.cur);
    toast(`Основная валюта: ${b.dataset.cur}`, 'success');
  }));
  el.querySelector('[data-action=refresh-rates]').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const nr = await refreshRates();
      toast(`Курсы обновлены (${nr.source})`, 'success');
    } catch (err) {
      toast(err.message, 'error', { timeout: 6000 });
      btn.disabled = false;
    }
  });
  el.querySelector('[data-action=manual-rates]').addEventListener('click', () => {
    const cur = store.state.rates?.values || {};
    openModal({
      title: 'Курсы вручную',
      body: `<p class="muted small">Сколько сумов стоит 1 единица валюты.</p>
        <label class="field"><span>1 USD = … сум</span><input name="usd" inputmode="decimal" value="${cur.USD ? esc(String(+cur.USD.toFixed(2))) : ''}" required></label>
        <label class="field"><span>1 RUB = … сум</span><input name="rub" inputmode="decimal" value="${cur.RUB ? esc(String(+cur.RUB.toFixed(2))) : ''}" required></label>`,
      onSubmit: async (f) => {
        const usd = parseFloat(f.usd.value.replace(/\s/g, '').replace(',', '.'));
        const rub = parseFloat(f.rub.value.replace(/\s/g, '').replace(',', '.'));
        if (!(usd > 0) || !(rub > 0)) throw new Error('Укажите положительные числа');
        await store.setRates({ values: { UZS: 1, USD: usd, RUB: rub }, source: 'вручную', date: new Date().toLocaleDateString('ru-RU'), fetchedAt: new Date().toISOString(), manual: true });
        toast('Курсы сохранены', 'success');
      },
    });
  });
}

// ---------- Данные ----------
function renderData(el) {
  const counts = {
    accounts: store.state.accounts.filter((a) => !a.deleted_at).length,
    transactions: store.state.transactions.filter((t) => !t.deleted_at).length,
  };
  el.innerHTML = `
    <section class="panel">
      ${cloudStatus().linked ? `<div class="info-line">${icon('cloud', 18)}<span>Данные хранятся на этом устройстве и синхронизируются с облаком (${esc(cloudStatus().email || '')}). <b>Восстановление копии и удаление всех данных затронут и облако, и другие устройства.</b></span></div>` : `<div class="info-line">${icon('shield', 18)}<span>Сейчас данные хранятся <b>только на этом устройстве</b> (в браузере). Подключите облако в разделе «Облако и синхронизация» или регулярно делайте резервную копию.</span></div>`}
      <div class="kv mt">
        <div><span>Счетов</span><b>${counts.accounts}</b></div>
        <div><span>Операций</span><b>${counts.transactions}</b></div>
        <div><span>Защита от очистки браузером</span><b data-persist>проверяю…</b></div>
      </div>
    </section>
    <section class="panel">
      <div class="panel-head"><h2>Резервная копия</h2></div>
      <div class="row-gap wrap">
        <button type="button" class="btn" data-action="export">${icon('download', 16)} Скачать копию</button>
        <label class="btn">${icon('upload', 16)} Восстановить из копии<input type="file" accept="application/json,.json" data-action="import" hidden></label>
      </div>
    </section>
    <section class="panel">
      <div class="panel-head"><h2>Опасная зона</h2></div>
      <button type="button" class="btn btn-danger-ghost" data-action="clear">${icon('trash', 16)} Удалить все данные</button>
    </section>`;

  const pEl = el.querySelector('[data-persist]');
  if (navigator.storage?.persisted) {
    navigator.storage.persisted().then(async (p) => {
      if (!p && navigator.storage.persist) p = await navigator.storage.persist();
      pEl.textContent = p ? 'включена' : 'не выдана браузером';
    }).catch(() => { pEl.textContent = 'недоступно'; });
  } else pEl.textContent = 'недоступно';

  el.querySelector('[data-action=export]').addEventListener('click', () => {
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    downloadFile(`skai-finance-backup-${stamp}.json`, JSON.stringify(store.exportData(), null, 2));
    toast('Резервная копия скачана', 'success');
  });

  el.querySelector('[data-action=import]').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    let json;
    try { json = JSON.parse(await file.text()); } catch { toast('Файл не читается как JSON', 'error'); return; }
    if (json?.app !== 'skai-finance') { toast('Это не резервная копия SKAI FINANCE', 'error'); return; }
    const n = (json.data?.accounts || []).filter((a) => !a.deleted_at).length;
    const m = (json.data?.transactions || []).filter((a) => !a.deleted_at).length;
    const ok = await confirmDialog({
      title: 'Восстановить данные?',
      text: `В копии от ${formatDateTime(json.exported_at)}: счетов — ${n}, операций — ${m}. Текущие данные на устройстве будут заменены${cloudStatus().linked ? ', а затем облако и другие устройства приведены к этой копии' : ''}.`,
      confirmText: 'Восстановить', danger: true,
    });
    if (!ok) return;
    try { await store.importData(json); toast('Данные восстановлены', 'success'); }
    catch (err) { toast(err.message, 'error'); }
  });

  el.querySelector('[data-action=clear]').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Удалить все данные?',
      text: cloudStatus().linked ? 'Облако подключено: все счета, операции и настройки будут удалены на ЭТОМ устройстве, В ОБЛАКЕ и на других устройствах. Сначала скачайте резервную копию.' : 'Все счета, операции и настройки на этом устройстве будут удалены без возможности восстановления. Сначала скачайте резервную копию.',
      confirmText: 'Удалить всё', danger: true, requireText: 'УДАЛИТЬ',
    });
    if (!ok) return;
    try { await store.clearAll(); toast('Все данные удалены', 'success'); location.hash = '/'; }
    catch (err) { toast(err.message, 'error'); }
  });
}

// ---------- О приложении ----------
function renderAbout(el) {
  el.innerHTML = `
    <section class="panel">
      <div class="kv">
        <div><span>Версия</span><b>${esc(APP_VERSION)}</b></div>
        <div><span>Хранение</span><b>${cloudStatus().linked ? 'Устройство + облако' : 'На устройстве'}</b></div>
        <div><span>Синхронизация</span><b>${esc(cloudSubtitle())}</b></div>
      </div>
      <p class="muted small mt">SKAI FINANCE — личный финансовый центр. Готово: счета, балансы, валюты, операции (доходы, расходы, переводы), категории, поиск и фильтры, резервные копии. Следующий этап — аналитика.</p>
    </section>`;
}
