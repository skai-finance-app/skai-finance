// Раздел «Аналитика»: итоги месяца, сравнение, прогноз, категории,
// переводы людям, динамика по месяцам. Всё — из реальных операций.

import { store } from '../core/store.js';
import { formatMoney } from '../core/money.js';
import { esc } from '../core/util.js';
import { icon } from '../ui/icons.js';
import { navigate } from '../core/router.js';
import { emptyState } from './common.js';
import { subscriptionsSummary } from '../core/planning.js';
import {
  MONTHS, monthAggregate, monthlySeries, forecastCurrentMonth, samePeriodPrev, deltaPct,
  shiftMonth, daysInMonth, monthStart,
} from '../core/analytics.js';

export const title = 'Аналитика';

const now0 = new Date();
let sel = { y: now0.getFullYear(), m: now0.getMonth() };
let range = 6;
let showTable = false;

const isCurrent = (s) => { const n = new Date(); return s.y === n.getFullYear() && s.m === n.getMonth(); };

/** Дельта текстом и стрелкой (не только цветом). goodWhenUp — для доходов. */
function deltaHtml(cur, prev, goodWhenUp, label) {
  const d = deltaPct(cur, prev);
  if (d === null) return `<small class="muted">${esc(label)}: не было</small>`;
  if (d === 0) return `<small class="muted">= ${esc(label)}</small>`;
  const up = d > 0;
  const good = up === goodWhenUp;
  return `<small class="delta ${good ? 'delta-good' : 'delta-bad'}">${up ? '▲' : '▼'} ${Math.abs(d)}% ${esc(label)}</small>`;
}

export function render(view) {
  const cur = store.state.settings.displayCurrency;
  const hasTx = store.liveTransactions().some((t) => t.kind !== 'transfer');
  const current = isCurrent(sel);
  const a = monthAggregate(sel.y, sel.m, cur);
  // Для текущего месяца сравниваем с тем же числом дней прошлого месяца
  const prev = current ? samePeriodPrev(sel.y, sel.m, new Date().getDate(), cur) : (() => { const p = shiftMonth(sel.y, sel.m, -1); return monthAggregate(p.y, p.m, cur); })();
  const prevLabel = current ? 'к тем же дням прошлого месяца' : 'к прошлому месяцу';
  const fc = current ? forecastCurrentMonth(cur) : null;
  const canNext = !current;

  view.innerHTML = `
    <section class="panel month-nav">
      <button type="button" class="icon-btn" data-month="-1" aria-label="Предыдущий месяц">${icon('back')}</button>
      <div class="month-title"><b>${MONTHS[sel.m]} ${sel.y}</b>${current ? '<small class="muted">текущий месяц</small>' : ''}</div>
      <button type="button" class="icon-btn" data-month="1" aria-label="Следующий месяц" ${canNext ? '' : 'disabled'}>${icon('chevron')}</button>
    </section>

    ${!hasTx ? `<section class="panel">${emptyState({ iconName: 'chart', title: 'Пока нечего анализировать', text: 'Аналитика строится только из ваших операций. Добавьте доходы и расходы — здесь появятся итоги, категории, динамика и прогноз.', actionHtml: '<a class="btn btn-primary" href="#/transactions">К операциям</a>' })}</section>` : `

    <section class="stats3">
      <div class="stat"><span>Доходы</span><b class="pos">+${formatMoney(a.income, cur)}</b>${deltaHtml(a.income, prev.income, true, prevLabel)}
        ${a.p2pIn ? `<small class="muted">в т.ч. переводы от людей ${formatMoney(a.p2pIn, cur)}</small>` : ''}</div>
      <div class="stat"><span>Расходы на покупки</span><b>−${formatMoney(a.expense, cur)}</b>${deltaHtml(a.expense, prev.expense, false, prevLabel)}</div>
      <div class="stat"><span>Переводы людям</span><b>−${formatMoney(a.p2p, cur)}</b>${deltaHtml(a.p2p, prev.p2p, false, prevLabel)}</div>
      <div class="stat stat-wide"><span>Осталось из доходов</span><b class="${a.net < 0 ? 'neg' : ''}">${formatMoney(a.net, cur, { sign: true })}</b>
        <small class="muted">доходы − расходы − переводы людям</small></div>
    </section>

    ${fc ? renderForecast(fc, cur) : ''}

    <div class="grid-cols">
      <section class="panel">
        <div class="panel-head"><h2>Расходы по категориям</h2><span class="muted small">${a.expense ? formatMoney(a.expense, cur) : ''}</span></div>
        ${renderCategories(a, prev, cur)}
      </section>
      <section class="panel">
        <div class="panel-head"><h2>Переводы людям</h2><span class="muted small">${a.p2p ? formatMoney(a.p2p, cur) : ''}</span></div>
        ${renderPeople(a, cur)}
      </section>
    </div>

    <section class="panel">
      <div class="panel-head">
        <h2>Динамика по месяцам</h2>
        <div class="row-gap">
          <div class="seg" role="group" aria-label="Период графика">
            ${[6, 12].map((n) => `<button type="button" data-range="${n}" class="${n === range ? 'active' : ''}">${n} мес.</button>`).join('')}
          </div>
          <button type="button" class="btn btn-sm" data-table aria-pressed="${showTable}">${showTable ? 'График' : 'Таблица'}</button>
        </div>
      </div>
      <div class="legend">
        <span><i class="sw sw-income"></i>Доходы</span><span><i class="sw sw-expense"></i>Расходы на покупки</span><span><i class="sw sw-p2p"></i>Переводы людям</span>
      </div>
      <div class="chart-wrap" data-chart></div>
    </section>
    <p class="muted small">Суммы в других валютах пересчитаны в ${esc(cur)} по текущему курсу. Переводы между своими счетами не входят ни в доходы, ни в расходы.${a.noRate ? ` Без курса пропущено операций: ${a.noRate}.` : ''}</p>`}`;

  view.querySelectorAll('[data-month]').forEach((b) => b.addEventListener('click', () => {
    const n = shiftMonth(sel.y, sel.m, Number(b.dataset.month));
    const today = new Date();
    if (n.y > today.getFullYear() || (n.y === today.getFullYear() && n.m > today.getMonth())) return;
    sel = n;
    render(view);
  }));
  if (!hasTx) return;

  view.querySelectorAll('[data-range]').forEach((b) => b.addEventListener('click', () => { range = Number(b.dataset.range); render(view); }));
  view.querySelector('[data-table]').addEventListener('click', () => { showTable = !showTable; render(view); });
  view.querySelectorAll('[data-cat]').forEach((b) => b.addEventListener('click', () => openFiltered({ category: b.dataset.cat || 'none', kind: 'expense' })));
  view.querySelectorAll('[data-person]').forEach((b) => b.addEventListener('click', () => openFiltered({ kind: 'p2p', q: b.dataset.person })));

  const chartEl = view.querySelector('[data-chart]');
  const series = monthlySeries(sel.y, sel.m, range, cur);
  const draw = () => { if (document.body.contains(chartEl)) (showTable ? renderTable : renderChart)(chartEl, series, cur); };
  draw();
  clearTimeout(window.__skaiChartResize);
  window.onresize = () => { clearTimeout(window.__skaiChartResize); window.__skaiChartResize = setTimeout(draw, 150); };
}

/** Переход в «Операции» с фильтром на выбранный месяц */
function openFiltered(extra) {
  const pad = (n) => String(n).padStart(2, '0');
  const last = daysInMonth(sel.y, sel.m);
  const f = { q: '', period: 'custom', from: `${sel.y}-${pad(sel.m + 1)}-01`, to: `${sel.y}-${pad(sel.m + 1)}-${pad(last)}`, kind: 'all', account: 'all', category: 'all', ...extra };
  try { sessionStorage.setItem('skai-tx-filters', JSON.stringify(f)); } catch { /* ignore */ }
  sessionStorage.setItem('skai-tx-filters-fresh', '1');
  navigate('/transactions');
}

function renderForecast(fc, cur) {
  if (!fc.hasAny) return '';
  const total = store.totals(cur);
  const pct = fc.projected ? Math.min(100, Math.round((fc.spent / fc.projected) * 100)) : 0;
  return `
    <section class="panel">
      <div class="panel-head"><h2>Прогноз до конца месяца</h2><span class="muted small">осталось дней: ${fc.remaining}</span></div>
      <div class="kv">
        <div><span>Потрачено на покупки</span><b>${formatMoney(fc.spent, cur)}</b></div>
        <div><span>В среднем в день</span><b>${formatMoney(fc.daily, cur)}</b></div>
        <div><span>Прогноз расходов за месяц</span><b>${formatMoney(fc.projected, cur)}</b></div>
        <div><span>Ещё потратите (прогноз)</span><b>${formatMoney(fc.projectedRest, cur)}</b></div>
        <div><span>Останется из доходов месяца</span><b class="${fc.leftAfterForecast < 0 ? 'neg' : ''}">${formatMoney(fc.leftAfterForecast, cur, { sign: true })}</b></div>
        <div><span>Останется на счетах к концу месяца</span><b class="${total.total - fc.projectedRest < 0 ? 'neg' : ''}">${formatMoney(total.total - fc.projectedRest, cur)}</b></div>
      </div>
      <div class="progress mt" role="img" aria-label="Потрачено ${pct}% от прогноза"><i style="width:${pct}%"></i></div>
      <p class="muted small mt">Рассчитано ${esc(fc.method)}. Переводы людям (${formatMoney(fc.p2p, cur)} в этом месяце) в прогноз не входят — они нерегулярные.
      ${fc.lowConfidence ? ' <b>Данных пока мало — прогноз приблизительный.</b>' : ''}
      ${(() => { const s = subscriptionsSummary(cur, new Date(), fc.remaining); return s.upcoming ? ` По графику подписок до конца месяца ещё ≈ ${formatMoney(s.upcoming, cur)} — для ориентира: прогноз выше считается по средним тратам, отдельно подписки к нему не прибавляются.` : ''; })()} Будущие выплаты за монтаж добавятся после интеграции с сайтом учёта роликов.</p>
    </section>`;
}

function renderCategories(a, prev, cur) {
  const groups = [...a.byCat.values()].sort((x, y) => y.sum - x.sum);
  if (!groups.length) return '<p class="muted">В этом месяце расходов на покупки нет.</p>';
  const max = groups[0].sum || 1;
  return `<div class="bars">${groups.map((g) => {
    const share = a.expense ? Math.round((g.sum / a.expense) * 100) : 0;
    const p = prev.byCat.get(g.id || 'none')?.sum || 0;
    const d = deltaPct(g.sum, p);
    const children = [...g.children.values()].sort((x, y) => y.sum - x.sum);
    return `
      <button type="button" class="bar-row" data-cat="${esc(g.id || '')}" title="Показать операции">
        <span class="bar-label"><span>${esc(g.icon)} ${esc(g.name)}</span><span class="num">${formatMoney(g.sum, cur)} · ${share}%</span></span>
        <span class="bar-track"><i style="width:${Math.max(2, (g.sum / max) * 100)}%"></i></span>
        <span class="bar-meta">${g.count} опер.${d === null ? ' · в прошлом периоде не было' : d ? ` · ${d > 0 ? '▲' : '▼'} ${Math.abs(d)}%` : ''}${children.length ? ' · ' + children.map((c) => `${esc(c.name)} ${formatMoney(c.sum, cur)}`).join(', ') : ''}</span>
      </button>`;
  }).join('')}</div>`;
}

function renderPeople(a, cur) {
  const people = [...a.byPerson.values()].sort((x, y) => y.sum - x.sum);
  if (!people.length) return '<p class="muted">В этом месяце переводов людям нет.</p>';
  return `<div class="people">${people.map((p) => `
    <button type="button" class="person-row" data-person="${esc(p.name === 'Без имени' ? '' : p.name)}">
      <span class="tx-ic tx-ic-p2p">${icon('user', 16)}</span>
      <span class="grow">${esc(p.name)}<small class="muted"> · ${p.count} перев.</small></span>
      <b class="num">${formatMoney(p.sum, cur)}</b>
    </button>`).join('')}</div>`;
}

// ---------- График: сгруппированные столбцы ----------
function shortNum(v) {
  const a = Math.abs(v) / 100;
  if (a >= 1e9) return (v / 1e11).toLocaleString('ru-RU', { maximumFractionDigits: 1 }) + ' млрд';
  if (a >= 1e6) return (v / 1e8).toLocaleString('ru-RU', { maximumFractionDigits: 1 }) + ' млн';
  if (a >= 1e3) return Math.round(v / 1e5).toLocaleString('ru-RU') + ' тыс';
  return Math.round(v / 100).toLocaleString('ru-RU');
}
/** Ровный шаг делений: 1, 2, 2.5 или 5 × 10ⁿ, четыре деления над нулём */
function niceStep(max) {
  const raw = max > 0 ? max / 4 : 100;
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  for (const k of [1, 2, 2.5, 5, 10]) if (k * p >= raw) return k * p;
  return 10 * p;
}

const KEYS = [['income', 'Доходы'], ['expense', 'Расходы на покупки'], ['p2p', 'Переводы людям']];

function renderChart(el, series, cur) {
  const W = Math.max(300, el.clientWidth);
  const H = 240, padL = 56, padR = 8, padT = 10, padB = 28;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const step = niceStep(Math.max(...series.flatMap((s) => [s.income, s.expense, s.p2p])));
  const max = step * 4;
  const ticks = [0, 1, 2, 3, 4].map((k) => k * step);
  const gw = plotW / series.length;
  const bw = Math.max(3, Math.min(16, (gw - 10) / 3 - 2));
  const y = (v) => padT + plotH - (v / max) * plotH;
  const bar = (x, v, cls) => {
    if (v <= 0) return '';
    const top = y(v), h = padT + plotH - top, r = Math.min(4, bw / 2, h);
    return `<path class="${cls}" d="M${x},${padT + plotH} V${top + r} Q${x},${top} ${x + r},${top} H${x + bw - r} Q${x + bw},${top} ${x + bw},${top + r} V${padT + plotH} Z"/>`;
  };
  const svg = `
    <svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Доходы, расходы и переводы людям по месяцам">
      ${ticks.map((t) => `<line class="grid" x1="${padL}" x2="${W - padR}" y1="${y(t)}" y2="${y(t)}"/><text class="tick" x="${padL - 6}" y="${y(t) + 4}" text-anchor="end">${t ? shortNum(t) : '0'}</text>`).join('')}
      <line class="axis" x1="${padL}" x2="${W - padR}" y1="${padT + plotH}" y2="${padT + plotH}"/>
      ${series.map((s, i) => {
        const gx = padL + i * gw;
        const x0 = gx + (gw - (bw * 3 + 4)) / 2;
        return `<g>
          ${bar(x0, s.income, 'b-income')}${bar(x0 + bw + 2, s.expense, 'b-expense')}${bar(x0 + 2 * (bw + 2), s.p2p, 'b-p2p')}
          <text class="tick" x="${gx + gw / 2}" y="${H - 8}" text-anchor="middle">${esc(s.label)}</text>
          <rect class="hit" data-i="${i}" x="${gx}" y="${padT}" width="${gw}" height="${plotH}"/>
        </g>`;
      }).join('')}
    </svg>
    <div class="chart-tip" hidden></div>`;
  el.innerHTML = svg;
  const tip = el.querySelector('.chart-tip');
  const show = (rect) => {
    const s = series[Number(rect.dataset.i)];
    el.querySelectorAll('.hit').forEach((h) => h.classList.toggle('on', h === rect));
    tip.innerHTML = `<b>${esc(s.full)}</b>${KEYS.map(([k, l]) => `<div><i class="sw sw-${k}"></i>${l}<span class="num">${formatMoney(s[k], cur)}</span></div>`).join('')}<div class="tip-net">Итого движение<span class="num">${formatMoney(s.net, cur, { sign: true })}</span></div>`;
    tip.hidden = false;
    const gx = Number(rect.getAttribute('x')) + Number(rect.getAttribute('width')) / 2;
    const tw = tip.offsetWidth;
    tip.style.left = Math.min(Math.max(0, gx - tw / 2), W - tw) + 'px';
  };
  el.querySelectorAll('.hit').forEach((r) => {
    r.addEventListener('mouseenter', () => show(r));
    r.addEventListener('click', () => show(r));
  });
  el.querySelector('svg').addEventListener('mouseleave', () => { tip.hidden = true; el.querySelectorAll('.hit').forEach((h) => h.classList.remove('on')); });
}

function renderTable(el, series, cur) {
  el.innerHTML = `
    <div class="table-wrap"><table class="data-table">
      <thead><tr><th>Месяц</th><th>Доходы</th><th>Расходы</th><th>Людям</th><th>Итого</th></tr></thead>
      <tbody>${series.slice().reverse().map((s) => `<tr><td>${esc(s.full)}</td><td class="num">${formatMoney(s.income, cur)}</td><td class="num">${formatMoney(s.expense, cur)}</td><td class="num">${formatMoney(s.p2p, cur)}</td><td class="num ${s.net < 0 ? 'neg' : ''}">${formatMoney(s.net, cur, { sign: true })}</td></tr>`).join('')}</tbody>
    </table></div>`;
}

void monthStart;
