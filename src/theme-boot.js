// Применяет тему до отрисовки страницы, чтобы не было «вспышки» другой темы.
// Обычный (не модульный) скрипт: настройки дублируются в localStorage.
(function () {
  try {
    var t = localStorage.getItem('skai-theme') || 'light';
    var a = localStorage.getItem('skai-accent') || 'green';
    if (t === 'system') t = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    var d = document.documentElement;
    d.setAttribute('data-theme', t);
    d.setAttribute('data-accent', a);
  } catch (e) { /* без темы — светлая по умолчанию */ }
})();
