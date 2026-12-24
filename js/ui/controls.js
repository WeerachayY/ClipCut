// Small controls shared by the editor's panels and dialogs.
import { h, icon } from './dom.js';

export const pct = (v) => `${Math.round(v * 100)}%`;
export const secs = (v) => `${(+v).toFixed(1)} วิ`;
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** A titled group. */
export const section = (title, ...kids) => h('section.sec', title ? h('h3', title) : null, kids);

const openFolds = new Set();
/** A group that starts folded away; remembers being opened while the app is open. */
export function fold(id, title, ...kids) {
  return h('details.fold', { open: openFolds.has(id), ontoggle: (e) => { if (e.currentTarget.open) openFolds.add(id); else openFolds.delete(id); } },
    h('summary', title, icon('chevDown', 15)), h('div.fold-body', kids));
}

/** Two or more buttons of which one is on. options: [[value, label]] */
export const segmented = (value, options, set, label) => h('div.segs', { role: 'group', 'aria-label': label || null },
  options.map(([v, l]) => h('button', { type: 'button', 'aria-pressed': String(v === value), onclick: () => { if (v !== value) set(v); } }, l)));

/** Slider with its value on the right. `set(v, {live})` while dragging, `done()` when let go. Double-click = `reset`. */
export function slider({ label, min, max, step, value, fmt, set, done, reset = null }) {
  const out = h('span.val', fmt(value));
  const apply = (v) => { out.textContent = fmt(v); set(v, { live: true }); };
  const input = h('input', { type: 'range', min, max, step, value, 'aria-label': label, oninput: (e) => apply(+e.target.value), onchange: () => done?.() });
  if (reset != null) input.addEventListener('dblclick', () => { input.value = reset; apply(reset); done?.(); });
  return h('label.field', h('span.lab', h('span', label), out), input);
}

export const choice = ({ label, value, options, set, disabled = false }) => h('label.field', h('span.lab', h('span', label)),
  h('select', { disabled, onchange: (e) => set(e.target.value) }, options.map(([v, l]) => h('option', { value: v, selected: String(value) === String(v) }, l))));

export const tick = (label, checked, set, { disabled = false } = {}) => h('label.tick',
  h('input', { type: 'checkbox', checked: !!checked, disabled, onchange: (e) => set(e.target.checked) }), h('span', label));

/** '#rrggbb' and 0..1 from any colour the text presets use ('#abc', '#aabbcc', 'rgba(r,g,b,a)'). */
function splitColor(c) {
  const m = String(c || '').match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?/i);
  if (m) return { hex: `#${[m[1], m[2], m[3]].map((x) => (+x).toString(16).padStart(2, '0')).join('')}`, a: m[4] != null ? +m[4] : 1 };
  let hex = String(c || '#000000');
  if (/^#[0-9a-f]{3}$/i.test(hex)) hex = `#${[...hex.slice(1)].map((x) => x + x).join('')}`;
  return { hex: /^#[0-9a-f]{6}$/i.test(hex) ? hex : '#000000', a: 1 };
}
const joinColor = (hex, a) => {
  if (a >= 0.999) return hex;
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${+a.toFixed(2)})`;
};

/** Colour, with an opacity slider when `alpha`. */
export function colour({ label, value, set, done, alpha = false }) {
  let cur = splitColor(value);
  const apply = (patch) => { cur = { ...cur, ...patch }; set(joinColor(cur.hex, cur.a), { live: true }); };
  return h('label.field.colour', h('span.lab', h('span', label)), h('span.colour-ctl',
    h('input.swatch', { type: 'color', value: cur.hex, 'aria-label': label, oninput: (e) => apply({ hex: e.target.value }), onchange: () => done?.() }),
    alpha ? h('input', { type: 'range', min: 0, max: 1, step: 0.01, value: cur.a, 'aria-label': `${label} ความทึบ`, oninput: (e) => apply({ a: +e.target.value }), onchange: () => done?.() }) : null));
}

/**
 * A button that opens a small menu. items() -> [{label, icon?, on?:boolean, kbd?, run?} | {head} | null (line)]
 */
export function menuButton(face, items, { tip = '', cls = 'tool', up = false } = {}) {
  let open = null;
  const btn = h(`button.${cls}`, { type: 'button', 'aria-haspopup': 'menu', 'aria-label': tip || null, 'data-tip': tip || null, onclick: () => (open ? close() : show()) }, face);
  const wrap = h('span.menu-wrap', btn);
  function close() {
    if (!open) return;
    open.remove();
    open = null;
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', esc, true);
  }
  const outside = (e) => { if (!wrap.contains(e.target)) close(); };
  const esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); btn.focus(); } };
  function show() {
    open = h(`div.menu${up ? '.up' : ''}`, { role: 'menu' }, items().map((it) => {
      if (!it) return h('hr');
      if (it.head) return h('div.menu-head', it.head);
      return h('button.menu-item', { type: 'button', role: it.on == null ? 'menuitem' : 'menuitemcheckbox', 'aria-checked': it.on == null ? null : String(it.on), onclick: () => { close(); it.run(); } },
        h('span.menu-mark', it.on ? icon('check', 15) : it.icon ? icon(it.icon, 15) : null), h('span.grow', it.label), it.kbd ? h('kbd', it.kbd) : null);
    }));
    wrap.append(open);
    // keep it on screen
    const r = open.getBoundingClientRect();
    if (r.right > innerWidth - 8) open.classList.add('left');
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', esc, true);
    open.querySelector('button')?.focus({ preventScroll: true });
  }
  return wrap;
}
