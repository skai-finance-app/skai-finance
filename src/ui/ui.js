// Модальные окна, подтверждения, уведомления

import { esc } from '../core/util.js';
import { icon } from './icons.js';

let toastHost = null;

export function toast(message, type = 'info', { action, timeout = 3500 } = {}) {
  if (!toastHost) {
    toastHost = document.createElement('div');
    toastHost.className = 'toast-host';
    toastHost.setAttribute('role', 'status');
    toastHost.setAttribute('aria-live', 'polite');
    document.body.appendChild(toastHost);
  }
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.innerHTML = `<span>${esc(message)}</span>`;
  if (action) {
    const b = document.createElement('button');
    b.className = 'btn btn-sm';
    b.textContent = action.label;
    b.onclick = () => { action.onClick(); el.remove(); };
    el.appendChild(b);
  }
  toastHost.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  if (timeout) setTimeout(() => { el.classList.remove('show'); setTimeout(() => el.remove(), 250); }, timeout);
}

/**
 * Модальное окно. body — HTML-строка. Если передан onSubmit, тело оборачивается
 * в <form>; onSubmit(form) может вернуть false/бросить ошибку — окно не закроется.
 */
export function openModal({ title, body, submitText = 'Сохранить', onSubmit, onMount, wide = false, footer = true }) {
  const prevFocus = document.activeElement;
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop';
  wrap.innerHTML = `
    <div class="modal ${wide ? 'modal-wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <form class="modal-inner" novalidate>
        <header class="modal-head">
          <h2>${esc(title)}</h2>
          <button type="button" class="icon-btn" data-close aria-label="Закрыть">${icon('x')}</button>
        </header>
        <div class="modal-body">${body}</div>
        ${footer ? `<footer class="modal-foot">
          <button type="button" class="btn btn-ghost" data-close>Отмена</button>
          ${onSubmit ? `<button type="submit" class="btn btn-primary">${esc(submitText)}</button>` : ''}
        </footer>` : ''}
        <p class="form-error" data-error hidden></p>
      </form>
    </div>`;
  document.body.appendChild(wrap);
  document.body.classList.add('no-scroll');
  const form = wrap.querySelector('form');
  const errEl = wrap.querySelector('[data-error]');

  const close = () => {
    wrap.classList.remove('show');
    document.removeEventListener('keydown', onKey);
    setTimeout(() => {
      wrap.remove();
      if (!document.querySelector('.modal-backdrop')) document.body.classList.remove('no-scroll');
      prevFocus?.focus?.();
    }, 180);
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) close(); });
  wrap.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', close));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!onSubmit) return close();
    const btn = form.querySelector('button[type=submit]');
    errEl.hidden = true;
    btn.disabled = true;
    try {
      const res = await onSubmit(form);
      if (res !== false) close();
    } catch (err) {
      errEl.textContent = err.message || String(err);
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });

  requestAnimationFrame(() => wrap.classList.add('show'));
  onMount?.(form, close);
  const first = form.querySelector('input:not([type=hidden]),select,textarea');
  if (first && matchMedia('(pointer:fine)').matches) first.focus();
  return close;
}

/** Подтверждение действия. Возвращает Promise<boolean>. */
export function confirmDialog({ title = 'Подтвердите действие', text, confirmText = 'Подтвердить', danger = false, requireText }) {
  return new Promise((resolve) => {
    let ok = false;
    const body = `<p class="confirm-text">${esc(text)}</p>
      ${requireText ? `<label class="field"><span>Введите «${esc(requireText)}» для подтверждения</span><input name="confirm" autocomplete="off"></label>` : ''}`;
    const close = openModal({
      title, body, submitText: confirmText,
      onSubmit: (form) => {
        if (requireText && form.confirm.value.trim() !== requireText) throw new Error('Текст подтверждения не совпадает');
        ok = true;
      },
      onMount: (form) => {
        if (danger) form.querySelector('button[type=submit]').classList.add('btn-danger');
        const obs = new MutationObserver(() => {
          if (!document.body.contains(form)) { obs.disconnect(); resolve(ok); }
        });
        obs.observe(document.body, { childList: true });
      },
    });
    void close;
  });
}
