// Управление категориями и подкатегориями (раздел настроек)

import { store } from '../core/store.js';
import { esc } from '../core/util.js';
import { icon } from '../ui/icons.js';
import { openModal, confirmDialog, toast } from '../ui/ui.js';

const COLORS = ['#0f9f6e', '#0d9488', '#0284c7', '#7c3aed', '#e11d48', '#ea580c', '#d97706', '#52525b'];
let currentKind = 'expense';

export function renderCategories(el) {
  const tree = store.categoryTree(currentKind);
  const row = (c, isChild) => {
    const used = store.categoryUsage(c.id);
    return `
      <div class="cat-row ${isChild ? 'child' : ''}">
        <span class="tx-ic" style="--c:${esc(c.color)}">${esc(c.icon)}</span>
        <span class="menu-main"><b>${esc(c.name)}</b><small>${used ? `операций: ${used}` : 'не используется'}${c.is_p2p ? ' · переводы от людей, не заработок' : ''}</small></span>
        ${isChild ? '' : `<button type="button" class="icon-btn" data-sub="${esc(c.id)}" title="Добавить подкатегорию" aria-label="Добавить подкатегорию в «${esc(c.name)}»">${icon('plus', 18)}</button>`}
        <button type="button" class="icon-btn" data-edit="${esc(c.id)}" title="Изменить" aria-label="Изменить «${esc(c.name)}»">${icon('edit', 18)}</button>
        <button type="button" class="icon-btn" data-del="${esc(c.id)}" title="Удалить" aria-label="Удалить «${esc(c.name)}»">${icon('trash', 18)}</button>
      </div>`;
  };
  el.innerHTML = `
    <section class="panel">
      <div class="panel-head">
        <div class="seg" role="tablist" aria-label="Тип категорий">
          <button type="button" data-kind="expense" class="${currentKind === 'expense' ? 'active' : ''}">Расходы</button>
          <button type="button" data-kind="income" class="${currentKind === 'income' ? 'active' : ''}">Доходы</button>
        </div>
        <button type="button" class="btn btn-primary btn-sm" data-add>${icon('plus', 16)} Категория</button>
      </div>
      <p class="muted small">Переводы между своими счетами и переводы людям — отдельные типы операций без категорий. Они не смешиваются с расходами на покупки.</p>
    </section>
    <section class="panel panel-flush">
      ${tree.length ? tree.map((p) => row(p, false) + p.children.map((c) => row(c, true)).join('')).join('')
        : '<p class="muted" style="padding:18px">Категорий нет. Нажмите «+ Категория».</p>'}
    </section>`;

  el.querySelectorAll('[data-kind]').forEach((b) => b.addEventListener('click', () => { currentKind = b.dataset.kind; renderCategories(el); }));
  el.querySelector('[data-add]').addEventListener('click', () => openCategoryForm(null, { kind: currentKind }));
  el.querySelectorAll('[data-sub]').forEach((b) => b.addEventListener('click', () => openCategoryForm(null, { kind: currentKind, parent_id: b.dataset.sub })));
  el.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => openCategoryForm(store.getCategory(b.dataset.edit))));
  el.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
    const c = store.getCategory(b.dataset.del);
    if (!c) return;
    const used = store.categoryUsage(c.id);
    if (used) { toast(`«${c.name}» используется в операциях (${used}). Сначала перенесите их в другую категорию.`, 'error', { timeout: 6000 }); return; }
    if (store.childCategories(c.id).length) { toast('Сначала удалите подкатегории', 'error'); return; }
    const ok = await confirmDialog({ title: 'Удалить категорию?', text: `Категория «${c.name}» будет удалена.`, confirmText: 'Удалить', danger: true });
    if (!ok) return;
    try { await store.deleteCategory(c.id); toast('Категория удалена', 'success'); } catch (e) { toast(e.message, 'error'); }
  }));
}

function openCategoryForm(cat, preset = {}) {
  const c = cat || { name: '', kind: preset.kind || 'expense', parent_id: preset.parent_id || null, icon: '', color: COLORS[0] };
  const parents = store.categoryTree(c.kind).filter((p) => p.id !== cat?.id);
  const hasChildren = cat ? store.childCategories(cat.id).length > 0 : false;
  openModal({
    title: cat ? 'Изменить категорию' : c.parent_id ? 'Новая подкатегория' : 'Новая категория',
    body: `
      <div class="grid-2">
        <label class="field"><span>Название *</span><input name="name" maxlength="40" required value="${esc(c.name)}" autocomplete="off"></label>
        <label class="field"><span>Значок (эмодзи)</span><input name="icon" maxlength="4" value="${esc(c.icon)}" placeholder="${c.kind === 'income' ? '💰' : '🏷️'}" autocomplete="off"></label>
      </div>
      <label class="field"><span>Родительская категория</span>
        <select name="parent_id" ${hasChildren ? 'disabled' : ''}>
          <option value="">— основная категория —</option>
          ${parents.map((p) => `<option value="${esc(p.id)}" ${p.id === c.parent_id ? 'selected' : ''}>${esc(p.icon)} ${esc(p.name)}</option>`).join('')}
        </select>
        ${hasChildren ? '<small class="hint">У категории есть подкатегории, поэтому она остаётся основной</small>' : ''}</label>
      <div class="field"><span>Цвет</span>
        <div class="color-row">${COLORS.map((col) => `<label class="color-dot" style="--c:${col}"><input type="radio" name="color" value="${col}" ${col === c.color ? 'checked' : ''}><i></i></label>`).join('')}</div></div>
      ${c.kind === 'income' ? `<label class="check"><input type="checkbox" name="is_p2p" ${c.is_p2p ? 'checked' : ''}> Это переводы от людей (не заработок)</label>` : ''}`,
    submitText: cat ? 'Сохранить' : 'Создать',
    onSubmit: async (f) => {
      await store.saveCategory({
        id: cat?.id,
        kind: c.kind,
        name: f.name.value,
        icon: f.icon.value,
        parent_id: hasChildren ? null : f.parent_id.value || null,
        color: f.color.value || c.color,
        is_p2p: c.kind === 'income' ? !!f.is_p2p?.checked : false,
      });
      toast(cat ? 'Категория сохранена' : 'Категория создана', 'success');
    },
  });
}
