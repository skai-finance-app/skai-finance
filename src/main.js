// Точка входа: каркас интерфейса, маршруты, запуск

import { store } from './core/store.js';
import { route, startRouter, getCurrent } from './core/router.js';
import { refreshRatesIfStale } from './core/rates.js';
import { applyTheme } from './core/theme.js';
import { icon } from './ui/icons.js';
import { toast } from './ui/ui.js';
import { esc } from './core/util.js';
import * as dashboard from './pages/dashboard.js';
import * as accounts from './pages/accounts.js';
import * as account from './pages/account.js';
import * as settings from './pages/settings.js';
import * as transactions from './pages/transactions.js';
import * as analytics from './pages/analytics.js';
import * as goals from './pages/goals.js';
import * as budgets from './pages/budgets.js';
import * as subscriptions from './pages/subscriptions.js';
import * as montazh from './pages/montazh.js';
import { startMontazhAutoSync } from './core/montazh.js';
import { initCloudTracking, startCloudSync } from './core/cloud.js';
import { makeUpcoming } from './pages/upcoming.js';

const NAV_MAIN = [
  { path: '/', label: 'Главная', icon: 'home' },
  { path: '/transactions', label: 'Операции', icon: 'list' },
  { path: '/analytics', label: 'Аналитика', icon: 'chart' },
  { path: '/goals', label: 'Цели', icon: 'target', also: ['/budgets'] },
  { path: '/ai', label: 'AI', full: 'AI-помощник', icon: 'sparkles' },
];
const NAV_EXTRA = [
  { path: '/montazh', label: 'Монтаж', icon: 'film' },
  { path: '/accounts', label: 'Счета', icon: 'wallet' },
  { path: '/subscriptions', label: 'Подписки', icon: 'repeat' },
  { path: '/import', label: 'Импорт', icon: 'upload' },
  { path: '/settings', label: 'Настройки', icon: 'settings' },
];

route('/', dashboard);
route('/accounts', accounts);
route('/accounts/:id', account);
route('/settings', settings);
route('/settings/:section', settings);
route('/transactions', transactions);
route('/analytics', analytics);
route('/goals', goals);
route('/goals/:id', goals);
route('/budgets', budgets);
route('/subscriptions', subscriptions);
route('/subscriptions/:id', subscriptions);
route('/montazh', montazh);
for (const k of ['ai', 'import']) route('/' + k, makeUpcoming(k));

const navLink = (n, cls) => `<a class="${cls}" href="#${n.path}" data-path="${n.path}">${icon(n.icon)}<span>${esc(cls === 'side-link' ? n.full || n.label : n.label)}</span></a>`;

function renderShell() {
  document.getElementById('app').innerHTML = `
    <div class="backdrop" data-close-drawer></div>
    <aside class="sidebar" aria-label="Навигация">
      <div class="brand"><span class="brand-mark">${icon('chart', 20)}</span><span>SKAI FINANCE<small>личный финансовый центр</small></span></div>
      <div class="side-title">Основное</div>
      <nav class="side-nav">${NAV_MAIN.map((n) => navLink(n, 'side-link')).join('')}</nav>
      <div class="side-sep"></div>
      <div class="side-title">Ещё</div>
      <nav class="side-nav">${NAV_EXTRA.map((n) => navLink(n, 'side-link')).join('')}</nav>
      <div class="side-foot">${icon('shield', 16)}<span>Данные на этом устройстве</span></div>
    </aside>
    <div class="main-col">
      <header class="topbar">
        <button type="button" class="icon-btn only-mobile" data-open-drawer aria-label="Меню">${icon('menu')}</button>
        <h1 id="page-title">SKAI FINANCE</h1>
      </header>
      <main id="view" tabindex="-1"></main>
    </div>
    <nav class="bottom-nav" aria-label="Основные разделы">${NAV_MAIN.map((n) => navLink(n, 'tab')).join('')}</nav>`;

  const app = document.getElementById('app');
  app.querySelector('[data-open-drawer]').addEventListener('click', () => app.classList.add('drawer-open'));
  app.querySelector('[data-close-drawer]').addEventListener('click', () => app.classList.remove('drawer-open'));
  app.querySelectorAll('.side-link').forEach((a) => a.addEventListener('click', () => app.classList.remove('drawer-open')));
}

let pendingRender = false;

function renderRoute(match, { keepScroll = false } = {}) {
  const view = document.getElementById('view');
  const page = match.route?.loader;
  document.querySelectorAll('[data-path]').forEach((a) => {
    const p = a.dataset.path;
    const also = [...NAV_MAIN, ...NAV_EXTRA].find((n) => n.path === p)?.also || [];
    const active = p === '/' ? match.path === '/' : [p, ...also].some((x) => match.path === x || match.path.startsWith(x + '/'));
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  if (!page) {
    document.getElementById('page-title').textContent = 'Не найдено';
    view.innerHTML = '<section class="panel"><h2>Страница не найдена</h2><p class="muted">Такого раздела нет.</p><a class="btn btn-primary mt" href="#/">На главную</a></section>';
    return;
  }
  const y = window.scrollY;
  try {
    page.render(view, match.params);
  } catch (e) {
    console.error(e);
    view.innerHTML = `<section class="panel"><h2>Ошибка отображения</h2><p class="muted">${esc(e.message)}</p></section>`;
  }
  const t = page.title || 'SKAI FINANCE';
  document.getElementById('page-title').textContent = t;
  document.title = `${t} · SKAI FINANCE`;
  if (keepScroll) window.scrollTo(0, y); else window.scrollTo(0, 0);
}

// Перерисовка при изменении данных. Если пользователь заполняет форму на
// странице — не стираем ввод, а перерисуем после её отправки.
store.subscribe(() => {
  applyTheme(store.state.settings);
  const view = document.getElementById('view');
  if (!view || !store.state.ready || !getCurrent()) return;
  if (view.querySelector('form[data-dirty]')) { pendingRender = true; return; }
  pendingRender = false;
  renderRoute(getCurrent(), { keepScroll: true });
});
window.addEventListener('hashchange', () => { pendingRender = false; });
void pendingRender;

function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  let reloading = false;
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    // При первой установке перезагрузка не нужна — только при обновлении
    if (reloading || !hadController) return;
    reloading = true;
    location.reload();
  });
  const offer = (worker) => toast('Доступна новая версия', 'info', {
    timeout: 0,
    action: { label: 'Обновить', onClick: () => worker.postMessage({ type: 'SKIP_WAITING' }) },
  });
  navigator.serviceWorker.register('sw.js').then((reg) => {
    if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing;
      nw?.addEventListener('statechange', () => {
        if (nw.state === 'installed' && navigator.serviceWorker.controller) offer(nw);
      });
    });
  }).catch((e) => console.warn('SW:', e));
}

async function boot() {
  renderShell();
  try {
    initCloudTracking(); // до init: изменения сразу попадают в очередь облака
    await store.init();
  } catch (e) {
    document.getElementById('view').innerHTML = `<section class="panel"><h2>Не удалось открыть хранилище</h2><p class="muted">${esc(e.message)}</p></section>`;
    return;
  }
  startRouter((m) => renderRoute(m));
  registerSW();
  refreshRatesIfStale();
  window.addEventListener('online', () => refreshRatesIfStale());
  startMontazhAutoSync(); // только чтение сайта учёта монтажа
  startCloudSync();
}

boot();
