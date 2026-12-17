// Темы оформления и акцентные цвета

export const THEMES = {
  light: 'Светлая',
  dark: 'Тёмная',
  system: 'Как в системе',
};

export const ACCENTS = {
  green: { label: 'Изумрудный', color: '#0f9f6e' },
  graphite: { label: 'Графит', color: '#27272a' },
  teal: { label: 'Бирюзовый', color: '#0d9488' },
  orange: { label: 'Оранжевый', color: '#ea580c' },
  violet: { label: 'Фиолетовый', color: '#7c3aed' },
  rose: { label: 'Малиновый', color: '#e11d48' },
};

const mq = matchMedia('(prefers-color-scheme: dark)');
let lastSettings = null;

export function applyTheme(settings) {
  lastSettings = settings;
  const pref = THEMES[settings.theme] ? settings.theme : 'light';
  const accent = ACCENTS[settings.accent] ? settings.accent : 'green';
  const resolved = pref === 'system' ? (mq.matches ? 'dark' : 'light') : pref;
  const d = document.documentElement;
  d.setAttribute('data-theme', resolved);
  d.setAttribute('data-accent', accent);
  const meta = document.querySelector('meta[name=theme-color]');
  if (meta) meta.content = resolved === 'dark' ? '#111113' : '#ffffff';
  try {
    localStorage.setItem('skai-theme', pref);
    localStorage.setItem('skai-accent', accent);
  } catch { /* приватный режим */ }
}

mq.addEventListener?.('change', () => { if (lastSettings?.theme === 'system') applyTheme(lastSettings); });
