// Раздел «Монтаж»: ролики и заработок с сайта учёта монтажа (только чтение),
// ожидаемые выплаты и их сопоставление с реальными поступлениями на счёт.

import { store } from '../core/store.js';
import { formatMoney, parseAmount, CURRENCIES, convert } from '../core/money.js';
import { esc, formatDate, formatDateTime, toLocalInput } from '../core/util.js';
import { icon } from '../ui/icons.js';
import { openModal, toast, confirmDialog } from '../ui/ui.js';
import { emptyState } from './common.js';
import { MONTHS, shiftMonth } from '../core/analytics.js';
import { refreshRatesIfStale } from '../core/rates.js';
import {
  SITE_URL, fmtRub, syncMontazh, isSyncing, setMontazhEnabled, montazhSummary, montazhMonth, fmtRange,
  payoutSuggestions, dismissSuggestion, matchPayout, recordPayout, unmatchPayout, matchableIncomes,
} from '../core/montazh.js';

export const title = 'Монтаж';

const plural = (n, one, few, many) => { const a = n % 100, b = n % 10; return a > 10 && a < 20 ? many : b === 1 ? one : b >= 2 && b <= 4 ? few : many; };
const videos = (n) => `${n} ${plural(n, 'ролик', 'ролика', 'роликов')}`;
const STATE = {
  accruing: { label: 'Идёт период', cls: 'tag-info', hint: 'заработано, ещё не выплата' },
  expected: { label: 'Ожидается выплата', cls: 'tag-warn', hint: 'не на счёте — в баланс не входит' },
  received: { label: 'Получено', cls: 'tag-ok', hint: 'поступление на счёт сопоставлено' },
  empty: { label: 'Без роликов', cls: '', hint: '' },
};

/** Рубли + пересчёт в сумы по текущему курсу */
function rubUzs(minorRub, s, { approx = true } = {}) {
  const uzs = s.toUzs(minorRub);
  return `<b>${fmtRub(minorRub)}</b>${Number.isFinite(uzs) ? `<small>${approx ? '≈ ' : ''}${formatMoney(Math.round(uzs / 100) * 100, 'UZS')}</small>` : '<small>нет курса ₽</small>'}`;
}

function rateLine() {
  const r = store.state.rates;
  if (!r?.values?.RUB) return `${icon('alert', 16)} Курс рубля ещё не загружен — пересчёт в сумы недоступен`;
  const v = formatMoney(Math.round(r.values.RUB * 100), 'UZS');
  return `1 ₽ = ${v} · ${r.manual ? 'курс задан вручную' : `${esc(r.source || 'ЦБ РУз')}, курс на ${esc(r.date || formatDate(r.fetchedAt))}`}`;
}

function syncLine() {
  const s = store.state.montazhSync || {};
  if (isSyncing()) return `<span class="muted">${icon('refresh', 15)} Обновляю данные с сайта…</span>`;
  const ok = s.lastOkAt ? `Обновлено ${esc(formatDateTime(s.lastOkAt))}` : 'Ещё не загружалось';
  const err = s.lastError ? `<span class="neg">${icon('alert', 15)} Последняя попытка не удалась: ${esc(s.lastError)}.${s.lastOkAt ? ' Показаны сохранённые данные.' : ''}</span>` : '';
  return `<span class="muted">${ok}${s.enabled === false ? ' · автообновление выключено' : ' · автообновление каждые 10 мин, пока приложение открыто'}</span>${err ? `<br>${err}` : ''}`;
}

export function render(view) {
  refreshRatesIfStale();
  const s = montazhSummary();
  const sync = store.state.montazhSync || {};
  const now = new Date();

  const head = `
    <section class="panel mz-source">
      <div class="mz-source-top">
        <span class="mz-ic">${icon('film', 22)}</span>
        <div class="grow"><b>Сайт учёта монтажа</b>
          <small class="muted">Только чтение: SKAI ничего не меняет на сайте и в его базе. ${s.hasData ? `Цена ролика: ${fmtRub((sync.price || 750) * 100)}${sync.priceFromSite ? ' (с сайта)' : ''}.` : ''}</small></div>
        <button type="button" class="btn btn-sm btn-primary" data-sync ${isSyncing() ? 'disabled' : ''}>${icon('refresh', 16)} Обновить</button>
      </div>
      <p class="small mz-sync">${syncLine()}</p>
      <div class="row-gap small">
        <label class="check"><input type="checkbox" data-auto ${sync.enabled === false ? '' : 'checked'}> Автообновление</label>
        <a href="${SITE_URL}" target="_blank" rel="noopener noreferrer">${icon('link', 15)} Открыть сайт</a>
      </div>
    </section>`;

  if (!s.hasData) {
    view.innerHTML = head + emptyState({ iconName: 'film', title: 'Данных с сайта пока нет', text: sync.lastError ? 'Загрузка не удалась — проверьте интернет и нажмите «Обновить».' : 'Нажмите «Обновить», чтобы загрузить ролики и периоды с сайта.' });
    bindHead(view);
    return;
  }

  const cur = s.current;
  const sugg = payoutSuggestions(now);
  const months = [];
  for (let i = 0; i < 6; i++) { const k = shiftMonth(now.getFullYear(), now.getMonth(), -i); months.push(montazhMonth(k.y, k.m)); }
  const monthsWithData = months.filter((m, i) => i === 0 || m.count);

  view.innerHTML = `
    ${head}
    <section class="stats3 mz-stats">
      <div class="stat"><span>Текущий период${cur ? ` · ${fmtRange(cur)}` : ''}</span>${cur ? rubUzs(cur.earned, s) : '<b>—</b>'}<small>${cur ? `${videos(cur.count)} · заработано, это ещё не деньги` : 'на сайте нет текущего периода'}</small></div>
      <div class="stat"><span>Ожидается выплата</span>${rubUzs(s.expectedRub, s)}<small>${s.expected.length ? `${s.expected.length} ${plural(s.expected.length, 'период', 'периода', 'периодов')} · в баланс счетов не входит` : 'нет закрытых периодов без выплаты'}</small></div>
      <div class="stat stat-wide"><span>Получено на счёт</span><b>${formatMoney(s.receivedUzs, 'UZS')}</b><small>${s.received.length ? `${s.received.length} ${plural(s.received.length, 'период', 'периода', 'периодов')} · реальные операции` : 'выплаты ещё не сопоставлены'}</small></div>
    </section>
    <p class="muted small mz-rate">${rateLine()} · суммы в сумах приблизительные: банк при зачислении считает по своему курсу.</p>

    ${sugg.length ? `<section class="panel review-panel">
      <div class="panel-head"><h2>${icon('alert', 18)} Похоже на выплату за монтаж</h2><span class="tag tag-warn">${sugg.length}</span></div>
      <p class="muted small">Поступления на счёт, сумма которых близка к ожидаемой выплате. Привязываются только после вашего подтверждения.</p>
      <div class="cand-list">${sugg.map((g) => `
        <div class="cand-row">
          <div class="grow"><b>${formatMoney(g.tx.amount, g.tx.currency)} · ${esc(store.getAccount(g.tx.account_id)?.name || 'счёт')} · ${esc(formatDate(g.tx.date))}</b>
            <small class="muted">Период ${g.periods.map(fmtRange).join(' + ')}: ожидалось ${fmtRub(g.expectedRub)}, поступило ≈ ${fmtRub(g.gotRub)} (${g.diffPct > 0 ? '+' : ''}${g.diffPct}%)</small></div>
          <div class="row-gap">
            <button type="button" class="btn btn-sm btn-primary" data-accept="${esc(g.key)}">${icon('check', 15)} Да, это выплата</button>
            <button type="button" class="btn btn-sm" data-reject="${esc(g.key)}">Нет</button>
          </div>
        </div>`).join('')}</div>
    </section>` : ''}

    <section class="panel panel-flush">
      <div class="panel-head"><h2>Периоды выплат</h2><span class="muted small">каждые 2 недели</span></div>
      <div class="mz-list">${s.periods.map((p) => periodRow(p, s)).join('')}</div>
    </section>

    <section class="panel">
      <div class="panel-head"><h2>По месяцам</h2><span class="muted small">по дате ролика</span></div>
      <div class="table-wrap"><table class="data-table">
        <thead><tr><th>Месяц</th><th class="num">Роликов</th><th class="num">Заработано, ₽</th><th class="num">≈ сум</th></tr></thead>
        <tbody>${monthsWithData.map((m) => { const u = s.toUzs(m.earned); return `<tr><td>${MONTHS[m.m]} ${m.y}${m.y === now.getFullYear() && m.m === now.getMonth() ? ' <span class="tag">сейчас</span>' : ''}</td><td class="num">${m.count}</td><td class="num">${fmtRub(m.earned)}</td><td class="num">${Number.isFinite(u) ? formatMoney(Math.round(u / 100) * 100, 'UZS') : '—'}</td></tr>`; }).join('')}</tbody>
      </table></div>
      <p class="muted small mt">«Заработано» — ролики × цена. Это начисление, а не деньги на счёте: в балансы и доходы попадает только реальное поступление.</p>
    </section>`;

  bindHead(view);
  const sByKey = new Map(sugg.map((g) => [g.key, g]));
  view.querySelectorAll('[data-accept]').forEach((b) => b.addEventListener('click', async () => {
    const g = sByKey.get(b.dataset.accept);
    try { await matchPayout({ period_ids: g.periods.map((p) => p.id), transaction_id: g.tx.id }); toast('Выплата сопоставлена', 'success'); } catch (e) { toast(e.message, 'error'); }
  }));
  view.querySelectorAll('[data-reject]').forEach((b) => b.addEventListener('click', async () => {
    try { await dismissSuggestion(b.dataset.reject); toast('Подсказка скрыта'); } catch (e) { toast(e.message, 'error'); }
  }));
  view.querySelectorAll('[data-pay]').forEach((b) => b.addEventListener('click', () => openPayoutForm(s.periods.find((p) => p.id === b.dataset.pay), s)));
  view.querySelectorAll('[data-unmatch]').forEach((b) => b.addEventListener('click', async () => {
    const ok = await confirmDialog({ title: 'Отменить сопоставление?', text: 'Период снова станет «Ожидается выплата». Операция-доход на счёте останется — при необходимости удалите её в «Операциях».', confirmText: 'Отменить сопоставление' });
    if (!ok) return;
    try { await unmatchPayout(b.dataset.unmatch); toast('Сопоставление отменено', 'success'); } catch (e) { toast(e.message, 'error'); }
  }));
}

function bindHead(view) {
  view.querySelector('[data-sync]')?.addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    try {
      const st = await syncMontazh();
      const parts = [];
      if (st.newItems) parts.push(`новых роликов: ${st.newItems}`);
      if (st.changedItems) parts.push(`изменено: ${st.changedItems}`);
      if (st.goneItems) parts.push(`удалено на сайте: ${st.goneItems}`);
      if (st.closedPeriods) parts.push(`закрыто периодов: ${st.closedPeriods}`);
      toast(parts.length ? 'Обновлено — ' + parts.join(', ') : 'Данные актуальны, изменений нет', 'success');
    } catch (err) { toast(err.message, 'error'); }
  });
  view.querySelector('[data-auto]')?.addEventListener('change', (e) => setMontazhEnabled(e.target.checked));
}

function periodRow(p, s) {
  const st = STATE[p.state];
  const t = p.match ? store.getTransaction(p.match.transaction_id) : null;
  const clients = Object.entries(p.clients).map(([c, n]) => `${esc(c)}: ${n}`).join(' · ');
  return `
    <details class="mz-period ${p.gone_at ? 'is-gone' : ''}">
      <summary>
        <span class="tx-main"><b>${fmtRange(p)} ${new Date(p.end).getFullYear()}</b>
          <small><span class="tag ${st.cls}">${st.label}</span> ${videos(p.count)}${p.gone_at ? ' · удалён на сайте, сохранён в SKAI' : ''}</small></span>
        <span class="tx-sum mz-sum">${rubUzs(p.earned, s)}</span>
      </summary>
      <div class="mz-body">
        ${p.state === 'received' && t ? `<p class="info-line ok-line">${icon('check', 18)}<span>Получено ${formatMoney(t.amount, t.currency)} на «${esc(store.getAccount(t.account_id)?.name || 'счёт')}» ${esc(formatDate(t.date))}${p.match.period_ids.length > 1 ? ` — одной выплатой за ${p.match.period_ids.length} периода` : ''}. Ожидалось ${fmtRub(p.match.expected_rub)}.</span></p>` : ''}
        ${p.state === 'expected' ? `<p class="info-line">${icon('info', 18)}<span>Период закончился ${esc(formatDate(p.end))} — выплата ожидается — это ещё не деньги на счёте.</span></p>` : ''}
        ${p.state === 'accruing' ? `<p class="muted small">Период идёт до ${esc(formatDate(p.end))}, сумма растёт с каждым роликом.</p>` : ''}
        ${clients ? `<p class="muted small">${clients}</p>` : ''}
        <div class="row-gap mb">
          ${p.state === 'expected' ? `<button type="button" class="btn btn-sm btn-primary" data-pay="${esc(p.id)}">${icon('check', 15)} Отметить получение</button>` : ''}
          ${p.state === 'received' ? `<button type="button" class="btn btn-sm" data-unmatch="${esc(p.match.id)}">Отменить сопоставление</button>` : ''}
        </div>
        ${p.items.length ? `<ol class="mz-items">${p.items.map((i) => `<li><span class="grow">${esc(i.title || 'Без названия')}</span><small class="muted">${esc(i.client)} · ${esc(formatDate(i.ts))}</small></li>`).join('')}</ol>` : '<p class="muted small">Роликов в периоде нет.</p>'}
      </div>
    </details>`;
}

/** Отметить получение: выбрать существующий доход или записать новый на счёт */
function openPayoutForm(period, s) {
  if (!period) return;
  const others = s.expected.filter((p) => p.id !== period.id);
  const incomes = matchableIncomes();
  const accounts = store.activeAccounts();
  const lastAcc = accounts.find((a) => a.currency === 'UZS') || accounts[0];
  const defUzs = s.toUzs(period.earned);
  openModal({
    title: `Выплата за ${fmtRange(period)}`,
    submitText: 'Сохранить',
    body: `
      <p class="muted small mb">Ожидается ${fmtRub(period.earned)} за ${videos(period.count)}. Деньги появятся в балансе только как реальная операция-доход.</p>
      ${others.length ? `<div class="field"><span>Эта выплата также за периоды</span>${others.map((p) => `<label class="check"><input type="checkbox" name="extra" value="${esc(p.id)}"> ${fmtRange(p)} — ${fmtRub(p.earned)}</label>`).join('')}</div>` : ''}
      <div class="seg seg-lg mb" role="tablist">
        <button type="button" class="${incomes.length ? 'active' : ''}" data-mode="link" ${incomes.length ? '' : 'disabled'}>Уже есть в операциях</button>
        <button type="button" class="${incomes.length ? '' : 'active'}" data-mode="new">Записать поступление</button>
      </div>
      <div data-part="link" ${incomes.length ? '' : 'hidden'}>
        <label class="field"><span>Операция-доход</span><select name="tx">${incomes.map((t) => `<option value="${esc(t.id)}">${esc(formatDate(t.date))} · ${formatMoney(t.amount, t.currency)} · ${esc(store.getAccount(t.account_id)?.name || '')}${t.payee ? ' · ' + esc(t.payee) : ''}</option>`).join('')}</select></label>
      </div>
      <div data-part="new" ${incomes.length ? 'hidden' : ''}>
        ${accounts.length ? `
        <label class="field"><span>Счёт зачисления</span><select name="account">${accounts.map((a) => `<option value="${esc(a.id)}" data-cur="${a.currency}" ${a.id === lastAcc?.id ? 'selected' : ''}>${esc(a.name)} · ${a.currency}</option>`).join('')}</select></label>
        <label class="field"><span>Сколько пришло фактически</span><div class="amount-input"><input name="amount" inputmode="decimal" autocomplete="off" placeholder="${Number.isFinite(defUzs) && lastAcc?.currency === 'UZS' ? esc(String(Math.round(defUzs / 100))) : '0'}"><b data-sym>${esc(CURRENCIES[lastAcc?.currency || 'UZS'].symbol)}</b></div></label>
        <p class="hint mb">Укажите сумму из банка — по курсу банка она может отличаться от расчётной.</p>
        <label class="field"><span>Дата поступления</span><input type="datetime-local" name="date" value="${esc(toLocalInput(new Date().toISOString()))}"></label>` : '<p class="form-error">Сначала добавьте счёт.</p>'}
      </div>`,
    onMount: (f) => {
      let mode = incomes.length ? 'link' : 'new';
      f.dataset.mode = mode;
      f.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => {
        mode = b.dataset.mode; f.dataset.mode = mode;
        f.querySelectorAll('[data-mode]').forEach((x) => x.classList.toggle('active', x === b));
        f.querySelectorAll('[data-part]').forEach((x) => { x.hidden = x.dataset.part !== mode; });
      }));
      f.account?.addEventListener('change', () => { f.querySelector('[data-sym]').textContent = CURRENCIES[f.account.selectedOptions[0].dataset.cur].symbol; });
    },
    onSubmit: async (f) => {
      const ids = [period.id, ...[...f.querySelectorAll('[name=extra]:checked')].map((x) => x.value)];
      if (f.dataset.mode === 'link') {
        if (!f.tx?.value) throw new Error('Выберите операцию');
        await matchPayout({ period_ids: ids, transaction_id: f.tx.value });
      } else {
        if (!f.account) throw new Error('Сначала добавьте счёт');
        const amount = parseAmount(f.amount.value);
        if (Number.isNaN(amount) || amount <= 0) throw new Error('Укажите сумму, которая пришла на счёт');
        if (!f.date.value) throw new Error('Укажите дату поступления');
        await recordPayout({ period_ids: ids, account_id: f.account.value, amount, date: new Date(f.date.value).toISOString() });
      }
      toast('Выплата отмечена как полученная', 'success');
    },
  });
  void convert;
}
