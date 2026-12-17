// Раздел «Цели»: цели накоплений (список и карточка цели).
// Вкладка «Бюджеты» — в budgets.js.

import { store } from '../core/store.js';
import { formatMoney, parseAmount, toInputValue, CURRENCIES, CURRENCY_CODES } from '../core/money.js';
import { esc, formatDate } from '../core/util.js';
import { icon } from '../ui/icons.js';
import { openModal, toast, confirmDialog } from '../ui/ui.js';
import { navigate } from '../core/router.js';
import { emptyState } from './common.js';
import {
  liveGoals, getGoal, goalEntries, goalPlan, saveGoal, deleteGoal, restoreGoal, setGoalArchived,
  saveGoalEntry, deleteGoalEntry, GOAL_ICONS, incomeStats, ymd, parseYmd,
} from '../core/planning.js';

export const title = 'Цели';

/** Переключатель «Цели | Бюджеты» вверху раздела */
export function planTabs(active) {
  return `<div class="seg seg-lg plan-tabs" role="tablist">
    <a role="tab" href="#/goals" class="${active === 'goals' ? 'active' : ''}">Цели накоплений</a>
    <a role="tab" href="#/budgets" class="${active === 'budgets' ? 'active' : ''}">Бюджеты</a>
  </div>`;
}

const fmtDays = (n) => {
  const a = Math.abs(n) % 100, b = a % 10;
  const w = a > 10 && a < 20 ? 'дней' : b === 1 ? 'день' : b >= 2 && b <= 4 ? 'дня' : 'дней';
  return `${n} ${w}`;
};

/** Блок с реальным доходом: без фиксированной зарплаты, только факт */
export function incomeNote(cur, { compact = false } = {}) {
  const inc = incomeStats(cur);
  if (!inc.avg) {
    return `<div class="info-line">${icon('info', 18)}<span>Доход у вас нестабильный, поэтому фиксированная сумма нигде не закладывается. ${inc.thisMonthAll ? `В этом месяце получено <b>${formatMoney(inc.thisMonthAll, cur)}</b>.` : 'Доходов в учёте пока нет.'} Средний доход появится, когда в учёте будет хотя бы один полный прошедший месяц.</span></div>`;
  }
  return `<div class="info-line">${icon('info', 18)}<span>Доход нестабильный — ориентируемся на факт. В этом месяце получено <b>${formatMoney(inc.thisMonthAll, cur)}</b>.
    Средний заработок за ${inc.months === 1 ? 'прошлый месяц' : `${inc.months} прошлых мес.`}: <b>≈ ${formatMoney(inc.avg, cur)}</b>${inc.months > 1 ? ` (от ${formatMoney(inc.min, cur)} до ${formatMoney(inc.max, cur)})` : ''}${compact ? '' : ' — это приблизительный ориентир, а не гарантированная сумма'}.</span></div>`;
}

export function render(view, params) {
  if (params?.id) return renderGoal(view, params.id);
  const goals = liveGoals();
  const active = goals.filter((g) => !g.archived);
  const archived = goals.filter((g) => g.archived);
  const cur = store.state.settings.displayCurrency;

  view.innerHTML = `
    ${planTabs('goals')}
    ${incomeNote(cur)}
    <section class="panel">
      <div class="panel-head">
        <h2>Цели накоплений${active.length ? ` <span class="tag">${active.length}</span>` : ''}</h2>
        <button type="button" class="btn btn-primary btn-sm" data-new>${icon('plus', 16)} Новая цель</button>
      </div>
      ${active.length ? `<div class="goal-grid">${active.map(goalCard).join('')}</div>`
        : emptyState({ iconName: 'target', title: 'Целей пока нет', text: 'Создайте цель — например, «Новый ноутбук для монтажа». Укажите сумму и срок, и приложение посчитает, сколько откладывать в день, неделю и месяц.' })}
    </section>
    ${archived.length ? `<details class="panel"><summary class="section-title">Архив целей (${archived.length})</summary><div class="goal-grid mt">${archived.map(goalCard).join('')}</div></details>` : ''}
    <p class="muted small">Пополнение цели — это отметка «отложено»: деньги остаются на ваших счетах, балансы и расходы не меняются. Чтобы реально переложить деньги на вклад, сделайте перевод между счетами в «Операциях».</p>`;

  view.querySelector('[data-new]').addEventListener('click', () => openGoalForm());
  view.querySelectorAll('[data-deposit]').forEach((b) => b.addEventListener('click', (e) => {
    e.preventDefault(); e.stopPropagation();
    openEntryForm(getGoal(b.dataset.deposit), null, 1);
  }));
  view.querySelectorAll('[data-goal]').forEach((card) => {
    const go = () => navigate('/goals/' + card.dataset.goal);
    card.addEventListener('click', go);
    card.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target === card) go(); });
  });
}

function goalCard(g) {
  const p = goalPlan(g);
  return `
    <div class="goal-card" data-goal="${esc(g.id)}" role="link" tabindex="0" aria-label="${esc(g.name)}">
      <div class="goal-top">
        <span class="goal-ic">${esc(g.icon)}</span>
        <div class="grow"><b>${esc(g.name)}</b>
          <small class="muted">${g.deadline ? `до ${esc(formatDate(parseYmd(g.deadline)))}` : 'без срока'}${g.archived ? ' · в архиве' : ''}</small></div>
        <span class="goal-pct">${p.pct}%</span>
      </div>
      <div class="progress goal-progress ${p.done ? 'done' : ''}"><i style="width:${p.pct}%"></i></div>
      <div class="goal-sums"><b>${formatMoney(p.saved, g.currency)}</b><span class="muted">из ${formatMoney(g.target, g.currency)}</span></div>
      ${planLine(p, g)}
      ${!g.archived && !p.done ? `<button type="button" class="btn btn-sm" data-deposit="${esc(g.id)}">${icon('plus', 16)} Пополнить</button>` : ''}
    </div>`;
}

function planLine(p, g) {
  if (p.done) return `<p class="goal-plan ok">${icon('check', 16)} Цель достигнута</p>`;
  if (p.overdue) return `<p class="goal-plan bad">${icon('alert', 16)} Срок прошёл. Осталось собрать ${formatMoney(p.remaining, g.currency)} — измените срок или сумму</p>`;
  if (p.perDay != null) {
    return `<div class="goal-plan3" aria-label="Сколько откладывать">
      <span><small>в день</small><b>${formatMoney(p.perDay, g.currency)}</b></span>
      <span><small>в неделю</small><b>${formatMoney(p.perWeek, g.currency)}</b></span>
      <span><small>в месяц</small><b>${formatMoney(p.perMonth, g.currency)}</b></span></div>`;
  }
  return `<p class="goal-plan muted">Осталось ${formatMoney(p.remaining, g.currency)}. Укажите срок, чтобы получить план.</p>`;
}

function renderGoal(view, id) {
  const g = getGoal(id);
  if (!g) {
    view.innerHTML = emptyState({ iconName: 'target', title: 'Цель не найдена', text: 'Возможно, она была удалена.', actionHtml: '<a class="btn btn-primary" href="#/goals">К целям</a>' });
    return;
  }
  const p = goalPlan(g);
  const entries = goalEntries(g.id);
  const c = g.currency;
  view.innerHTML = `
    <a class="back-link" href="#/goals">${icon('back', 18)} Все цели</a>
    <section class="panel">
      <div class="goal-top">
        <span class="goal-ic lg">${esc(g.icon)}</span>
        <div class="grow"><h2>${esc(g.name)}${g.archived ? ' <span class="tag">в архиве</span>' : ''}</h2>
          <small class="muted">${g.deadline ? `Срок: ${esc(formatDate(parseYmd(g.deadline)))}${p.daysLeft >= 1 ? ` · осталось ${fmtDays(p.daysLeft)}` : ''}` : 'Без срока'}</small></div>
        <span class="goal-pct lg">${p.pct}%</span>
      </div>
      <div class="progress goal-progress mt ${p.done ? 'done' : ''}"><i style="width:${p.pct}%"></i></div>
      <div class="goal-sums"><b>${formatMoney(p.saved, c)}</b><span class="muted">из ${formatMoney(g.target, c)} · осталось ${formatMoney(p.remaining, c)}</span></div>
      ${planLine(p, g)}
      ${g.note ? `<p class="muted small">${esc(g.note)}</p>` : ''}
      <div class="row-gap wrap mt">
        ${!g.archived ? `<button type="button" class="btn btn-primary btn-sm" data-act="deposit">${icon('plus', 16)} Пополнить</button>` : ''}
        ${!g.archived && p.saved > 0 ? `<button type="button" class="btn btn-sm" data-act="withdraw">Снять с цели</button>` : ''}
        <button type="button" class="btn btn-sm" data-act="edit">${icon('edit', 16)} Изменить</button>
        <button type="button" class="btn btn-sm" data-act="archive">${icon('archive', 16)} ${g.archived ? 'Вернуть из архива' : 'В архив'}</button>
        <button type="button" class="btn btn-sm btn-danger-ghost" data-act="delete">${icon('trash', 16)} Удалить</button>
      </div>
    </section>

    ${!p.done ? `<section class="panel">
      <div class="panel-head"><h2>План накопления</h2></div>
      ${p.perDay != null ? `<div class="kv">
        <div><span>В день</span><b>${formatMoney(p.perDay, c)}</b></div>
        <div><span>В неделю</span><b>${formatMoney(p.perWeek, c)}</b></div>
        <div><span>В месяц</span><b>${formatMoney(p.perMonth, c)}</b></div>
        <div><span>Осталось дней</span><b>${p.daysLeft}</b></div>
      </div>` : `<p class="muted">${p.overdue ? 'Срок уже прошёл — поменяйте срок, чтобы пересчитать план.' : 'У цели нет срока. Укажите срок в «Изменить», чтобы увидеть, сколько откладывать.'}</p>`}
      <div class="stack mt">
        ${p.pacePerMonth ? `<p class="small">Ваш фактический темп: <b>≈ ${formatMoney(p.pacePerMonth, c)} в месяц</b> (по пополнениям за последние ${fmtDays(p.paceDays)}).
          ${p.eta ? ` При таком темпе цель будет собрана примерно <b>${esc(formatDate(p.eta))}</b>${p.onTrack === true ? ' — успеваете к сроку.' : p.onTrack === false ? ' — <span class="neg">позже срока</span>.' : '.'}` : ''}</p>`
          : `<p class="small muted">${p.entriesCount ? 'Для расчёта темпа нужно хотя бы 7 дней истории пополнений.' : 'Пополнений ещё не было — темп появится после первых пополнений.'}</p>`}
        ${p.shareOfIncome != null ? `<p class="small">Нужная сумма в месяц — это <b>≈ ${p.shareOfIncome}%</b> от вашего среднего заработка за ${p.incomeMonths === 1 ? 'прошлый месяц' : `${p.incomeMonths} прошл. мес.`} (≈ ${formatMoney(p.incomeAvg, c)}). Доход нестабильный, поэтому это приблизительная оценка.</p>` : ''}
        <p class="small muted">Позже AI-помощник (этап 8) сможет предложить и скорректировать план по вашим реальным доходам.</p>
      </div>
    </section>` : ''}

    <section class="panel panel-flush">
      <div class="panel-head"><h2>История${entries.length ? ` <span class="tag">${entries.length}</span>` : ''}</h2></div>
      ${entries.length ? `<div class="tx-list">${entries.map((e) => `
        <button type="button" class="tx-row" data-entry="${esc(e.id)}">
          <span class="tx-ic" style="--c:${e.amount > 0 ? '#0f9f6e' : '#ea580c'}">${icon(e.amount > 0 ? 'plus' : 'back', 18)}</span>
          <span class="tx-main"><b>${e.amount > 0 ? 'Пополнение' : 'Снятие'}</b><small>${esc(formatDate(parseYmd(e.date)))}${e.note ? ' · ' + esc(e.note) : ''}</small></span>
          <span class="tx-sum"><b class="tx-amt ${e.amount > 0 ? 'pos' : ''}">${formatMoney(e.amount, c, { sign: true })}</b></span>
        </button>`).join('')}</div>` : emptyState({ iconName: 'piggy', title: 'Пока пусто', text: 'Нажмите «Пополнить», когда отложите деньги на эту цель.' })}
    </section>`;

  const act = (name, fn) => view.querySelector(`[data-act=${name}]`)?.addEventListener('click', fn);
  act('deposit', () => openEntryForm(g, null, 1));
  act('withdraw', () => openEntryForm(g, null, -1));
  act('edit', () => openGoalForm(g));
  act('archive', async () => {
    try { await setGoalArchived(g.id, !g.archived); toast(g.archived ? 'Цель возвращена из архива' : 'Цель в архиве', 'success'); } catch (e) { toast(e.message, 'error'); }
  });
  act('delete', async () => {
    const ok = await confirmDialog({ title: 'Удалить цель?', text: `Цель «${g.name}» и вся история пополнений (${entries.length}) будут удалены. Балансы счетов не изменятся.`, confirmText: 'Удалить', danger: true });
    if (!ok) return;
    try {
      const undo = await deleteGoal(g.id);
      navigate('/goals');
      toast('Цель удалена', 'success', { timeout: 6000, action: { label: 'Отменить', onClick: () => restoreGoal(undo).then(() => toast('Восстановлено', 'success')).catch((e) => toast(e.message, 'error')) } });
    } catch (e) { toast(e.message, 'error'); }
  });
  view.querySelectorAll('[data-entry]').forEach((b) => b.addEventListener('click', () => {
    const e = entries.find((x) => x.id === b.dataset.entry);
    if (e) openEntryForm(g, e, e.amount > 0 ? 1 : -1);
  }));
}

export function openGoalForm(goal = null) {
  const g = goal || { name: '', target: null, currency: store.state.settings.displayCurrency, deadline: '', icon: GOAL_ICONS[0], note: '' };
  const hasEntries = goal ? goalEntries(goal.id).length > 0 : false;
  openModal({
    title: goal ? 'Изменить цель' : 'Новая цель',
    submitText: goal ? 'Сохранить' : 'Создать',
    body: `
      <label class="field"><span>Название</span><input name="name" maxlength="60" autocomplete="off" value="${esc(g.name)}" placeholder="Например, ноутбук для монтажа"></label>
      <div class="grid-2">
        <label class="field"><span>Сумма цели</span><input name="target" inputmode="decimal" autocomplete="off" placeholder="0" value="${g.target ? esc(toInputValue(g.target)) : ''}"></label>
        <label class="field"><span>Валюта</span><select name="currency" ${hasEntries ? 'disabled' : ''}>${CURRENCY_CODES.map((k) => `<option value="${k}" ${k === g.currency ? 'selected' : ''}>${k} · ${esc(CURRENCIES[k].name)}</option>`).join('')}</select></label>
      </div>
      ${hasEntries ? '<p class="hint mb">Валюту нельзя сменить: у цели уже есть пополнения.</p>' : ''}
      <label class="field"><span>Срок</span><input type="date" name="deadline" value="${esc(g.deadline || '')}" min="${goal ? '' : ymd()}"></label>
      <label class="check mb"><input type="checkbox" name="nodeadline" ${goal && !goal.deadline ? 'checked' : ''}> Без срока</label>
      <div class="field"><span>Значок</span><div class="emoji-row">${GOAL_ICONS.map((i) => `<label><input type="radio" name="icon" value="${i}" ${i === g.icon ? 'checked' : ''}><span>${i}</span></label>`).join('')}</div></div>
      <label class="field"><span>Заметка</span><input name="note" maxlength="300" autocomplete="off" value="${esc(g.note || '')}" placeholder="Необязательно"></label>`,
    onMount: (f) => {
      const sync = () => { f.deadline.disabled = f.nodeadline.checked; };
      f.nodeadline.addEventListener('change', sync);
      sync();
    },
    onSubmit: async (f) => {
      const target = parseAmount(f.target.value);
      if (Number.isNaN(target) || target <= 0) throw new Error('Укажите сумму цели больше нуля');
      if (!f.nodeadline.checked && !f.deadline.value) throw new Error('Укажите срок или отметьте «Без срока»');
      const row = await saveGoal({
        id: goal?.id, name: f.name.value, target,
        currency: hasEntries ? goal.currency : f.currency.value,
        deadline: f.nodeadline.checked ? null : f.deadline.value,
        icon: f.icon.value, note: f.note.value,
      });
      toast(goal ? 'Цель сохранена' : 'Цель создана', 'success');
      if (!goal) navigate('/goals/' + row.id);
    },
  });
}

/** sign: 1 — пополнение, −1 — снятие */
export function openEntryForm(goal, entry = null, sign = 1) {
  if (!goal) return;
  const p = goalPlan(goal);
  openModal({
    title: entry ? 'Изменить запись' : sign > 0 ? `Пополнить: ${goal.name}` : `Снять с цели: ${goal.name}`,
    submitText: entry ? 'Сохранить' : sign > 0 ? 'Пополнить' : 'Снять',
    body: `
      <p class="muted small mb">Накоплено ${formatMoney(p.saved, goal.currency)} из ${formatMoney(goal.target, goal.currency)}.${sign > 0 && !entry && p.perDay != null ? ` По плану — ${formatMoney(p.perWeek, goal.currency)} в неделю.` : ''}</p>
      <label class="field"><span>Сумма</span><div class="amount-input"><input name="amount" inputmode="decimal" autocomplete="off" placeholder="0" value="${entry ? esc(toInputValue(Math.abs(entry.amount))) : ''}"><b>${esc(CURRENCIES[goal.currency].symbol)}</b></div></label>
      <label class="field"><span>Дата</span><input type="date" name="date" value="${esc(entry?.date || ymd())}" max="${ymd()}"></label>
      <label class="field"><span>Комментарий</span><input name="note" maxlength="200" autocomplete="off" value="${esc(entry?.note || '')}" placeholder="Необязательно"></label>
      ${entry ? '<button type="button" class="btn btn-danger-ghost btn-sm" data-delete>Удалить запись</button>' : ''}`,
    onMount: (f, close) => {
      f.querySelector('[data-delete]')?.addEventListener('click', async () => {
        const ok = await confirmDialog({ title: 'Удалить запись?', text: `${entry.amount > 0 ? 'Пополнение' : 'Снятие'} на ${formatMoney(Math.abs(entry.amount), goal.currency)} будет удалено.`, confirmText: 'Удалить', danger: true });
        if (!ok) return;
        try { await deleteGoalEntry(entry.id); toast('Запись удалена', 'success'); close(); } catch (e) { toast(e.message, 'error'); }
      });
    },
    onSubmit: async (f) => {
      const v = parseAmount(f.amount.value);
      if (Number.isNaN(v) || v <= 0) throw new Error('Укажите сумму больше нуля');
      await saveGoalEntry({ id: entry?.id, goal_id: goal.id, amount: v * sign, date: f.date.value, note: f.note.value });
      const after = goalPlan(getGoal(goal.id));
      toast(after.done ? `Цель «${goal.name}» достигнута!` : sign > 0 ? 'Цель пополнена' : 'Сумма снята с цели', 'success');
    },
  });
}
