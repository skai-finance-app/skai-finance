// Service Worker SKAI FINANCE.
// Стратегия: «сначала сеть» для своих файлов (всегда свежая версия при наличии
// интернета), кэш — запасной вариант для офлайна. Чужие домены (курсы, Supabase)
// не кэшируются.

const CACHE_VERSION = 'skai-v0.9.0';
const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'assets/icon.svg',
  'assets/icon-192.png',
  'assets/icon-512.png',
  'src/styles.css',
  'src/main.js',
  'src/version.js',
  'src/theme-boot.js',
  'src/core/theme.js',
  'src/core/util.js',
  'src/core/db.js',
  'src/core/money.js',
  'src/core/rates.js',
  'src/core/store.js',
  'src/core/router.js',
  'src/ui/icons.js',
  'src/ui/ui.js',
  'src/pages/common.js',
  'src/pages/account-form.js',
  'src/pages/dashboard.js',
  'src/pages/accounts.js',
  'src/pages/account.js',
  'src/pages/settings.js',
  'src/pages/upcoming.js',
  'src/pages/transactions.js',
  'src/pages/tx-form.js',
  'src/pages/categories.js',
  'src/core/categories.js',
  'src/core/analytics.js',
  'src/pages/analytics.js',
  'src/core/planning.js',
  'src/pages/goals.js',
  'src/pages/budgets.js',
  'src/pages/subscriptions.js',
  'src/core/montazh.js',
  'src/pages/montazh.js',
  'src/core/cloud.js',
  'src/pages/cloud-settings.js',
  'src/core/bank.js',
  'src/pages/bank-settings.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE_VERSION).then((c) => c.addAll(SHELL)));
});

self.addEventListener('message', (e) => {
  if (e.data?.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE_VERSION) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // На GitHub Pages у одного владельца общий домен: чужие сайты на нём (например, /montazh/)
  // не обслуживаем и не кэшируем — только файлы внутри своей папки.
  if (!url.href.startsWith(self.registration.scope)) return;
  e.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (res.ok) {
        const c = await caches.open(CACHE_VERSION);
        c.put(req, res.clone());
      }
      return res;
    } catch {
      const cached = await caches.match(req, { ignoreSearch: true });
      if (cached) return cached;
      if (req.mode === 'navigate') return caches.match('index.html');
      throw new Error('offline');
    }
  })());
});
