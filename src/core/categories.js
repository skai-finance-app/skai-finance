// Стандартный набор категорий — создаётся один раз, дальше пользователь
// меняет его как хочет. Переводы людям — отдельный тип операции (p2p), без
// категории. is_p2p у дохода «Переводы от людей» — чтобы показывать его
// в аналитике отдельно от заработка.

export const DEFAULT_CATEGORIES = [
  // Расходы
  { key: 'food', kind: 'expense', name: 'Продукты', icon: '🛒', color: '#0f9f6e' },
  { key: 'cafe', kind: 'expense', name: 'Кафе и рестораны', icon: '🍽️', color: '#ea580c' },
  { key: 'delivery', kind: 'expense', name: 'Доставка еды', icon: '🛵', color: '#ea580c', parent: 'cafe' },
  { key: 'transport', kind: 'expense', name: 'Транспорт', icon: '🚕', color: '#d97706' },
  { key: 'taxi', kind: 'expense', name: 'Такси', icon: '🚕', color: '#d97706', parent: 'transport' },
  { key: 'public', kind: 'expense', name: 'Общественный транспорт', icon: '🚌', color: '#d97706', parent: 'transport' },
  { key: 'fuel', kind: 'expense', name: 'Топливо', icon: '⛽', color: '#d97706', parent: 'transport' },
  { key: 'home', kind: 'expense', name: 'Дом и коммунальные', icon: '🏠', color: '#0d9488' },
  { key: 'rent', kind: 'expense', name: 'Аренда', icon: '🔑', color: '#0d9488', parent: 'home' },
  { key: 'utilities', kind: 'expense', name: 'Коммунальные услуги', icon: '💡', color: '#0d9488', parent: 'home' },
  { key: 'internet', kind: 'expense', name: 'Интернет и связь', icon: '📶', color: '#0284c7' },
  { key: 'subs', kind: 'expense', name: 'Подписки и сервисы', icon: '🔁', color: '#7c3aed' },
  { key: 'tech', kind: 'expense', name: 'Техника и софт', icon: '💻', color: '#52525b' },
  { key: 'health', kind: 'expense', name: 'Здоровье', icon: '💊', color: '#e11d48' },
  { key: 'clothes', kind: 'expense', name: 'Одежда и обувь', icon: '👕', color: '#7c3aed' },
  { key: 'beauty', kind: 'expense', name: 'Красота и уход', icon: '💇', color: '#e11d48' },
  { key: 'fun', kind: 'expense', name: 'Развлечения', icon: '🎮', color: '#7c3aed' },
  { key: 'edu', kind: 'expense', name: 'Образование', icon: '📚', color: '#0284c7' },
  { key: 'gifts_out', kind: 'expense', name: 'Подарки', icon: '🎁', color: '#e11d48' },
  { key: 'fees', kind: 'expense', name: 'Комиссии банка', icon: '🏦', color: '#52525b' },
  { key: 'other_out', kind: 'expense', name: 'Прочие расходы', icon: '📦', color: '#52525b' },
  // Доходы
  { key: 'montage', kind: 'income', name: 'Монтаж роликов', icon: '🎬', color: '#0f9f6e' },
  { key: 'side', kind: 'income', name: 'Подработка', icon: '💼', color: '#0d9488' },
  { key: 'interest', kind: 'income', name: 'Проценты по вкладу', icon: '📈', color: '#0f9f6e' },
  { key: 'cashback', kind: 'income', name: 'Кэшбэк', icon: '💸', color: '#0d9488' },
  { key: 'refund', kind: 'income', name: 'Возвраты', icon: '↩️', color: '#0284c7' },
  { key: 'gifts_in', kind: 'income', name: 'Подарки', icon: '🎁', color: '#e11d48' },
  { key: 'p2p_in', kind: 'income', name: 'Переводы от людей', icon: '👤', color: '#52525b', p2p: true },
  { key: 'other_in', kind: 'income', name: 'Прочие доходы', icon: '📦', color: '#52525b' },
];
