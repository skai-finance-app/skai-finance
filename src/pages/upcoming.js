// Честные заглушки разделов, которые ещё не реализованы. Без кнопок-пустышек.

import { esc } from '../core/util.js';
import { icon } from '../ui/icons.js';

const SECTIONS = {
  transactions: {
    title: 'Операции', icon: 'list', stage: 3,
    text: 'Доходы, расходы и переводы между своими счетами с правильной бухгалтерской логикой, категории и подкатегории, поиск, фильтры, редактирование и удаление.',
  },
  analytics: {
    title: 'Аналитика', icon: 'chart', stage: 4,
    text: 'Динамика по месяцам, сравнение периодов, расходы по категориям, прогноз баланса.',
  },
  goals: {
    title: 'Цели', icon: 'target', stage: 5,
    text: 'Цели накоплений и бюджеты: сколько можно потратить, сколько отложить и сколько ещё заработать.',
  },
  ai: {
    title: 'AI-помощник', icon: 'sparkles', stage: 8,
    text: 'Чат о ваших финансах и автоматический анализ на Claude API. Ключ API будет храниться только на сервере, ответы — только по вашим реальным данным.',
  },
  subscriptions: {
    title: 'Подписки', icon: 'repeat', stage: 5,
    text: 'Регулярные платежи и подписки с напоминаниями и учётом в прогнозе.',
  },
  import: {
    title: 'Импорт', icon: 'upload', stage: 7,
    text: 'Загрузка Excel/CSV-выписок (Payme «Мониторинг», банки), распознавание текста SMS-уведомлений, защита от дублей. У банков Узбекистана сейчас нет открытого API для физлиц — подробности в docs/INTEGRATIONS.md.',
  },
};

export function makeUpcoming(key) {
  const s = SECTIONS[key];
  return {
    title: s.title,
    render(view) {
      view.innerHTML = `
        <section class="panel upcoming">
          <div class="empty-ic">${icon(s.icon, 28)}</div>
          <span class="tag">Этап ${s.stage}</span>
          <h2>${esc(s.title)} — в разработке</h2>
          <p class="muted">${esc(s.text)}</p>
        </section>`;
    },
  };
}
