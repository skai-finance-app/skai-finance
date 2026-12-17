// Hash-роутер: работает на GitHub Pages и любом статическом хостинге без настройки.

const routes = [];
let current = null;
let onChange = null;

export function route(pattern, loader) {
  // '/accounts/:id' → RegExp
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ pattern, re, keys, loader });
}

export function currentPath() {
  const h = location.hash.replace(/^#/, '');
  return h.startsWith('/') ? h.split('?')[0] : '/';
}

export function navigate(path) {
  if (location.hash === '#' + path) onChange?.(resolve());
  else location.hash = path;
}

function resolve() {
  const path = currentPath();
  for (const r of routes) {
    const m = path.match(r.re);
    if (m) {
      const params = {};
      r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
      return { path, route: r, params };
    }
  }
  return { path, route: null, params: {} };
}

export function startRouter(handler) {
  onChange = handler;
  window.addEventListener('hashchange', () => { current = resolve(); handler(current); });
  current = resolve();
  handler(current);
}

export const getCurrent = () => current;
