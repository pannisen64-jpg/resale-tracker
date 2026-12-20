'use strict';

/* ======================================================================
   Helpers
   ====================================================================== */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const numFmt = new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 2 });
const pctFmt = new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 0 });
const kr = (n) => (n == null ? '–' : `${numFmt.format(n)} kr`);
const signedKr = (n) => (n == null ? '–' : `${n > 0 ? '+' : ''}${numFmt.format(n)} kr`);
const pct = (n) => (n == null ? '–' : `${pctFmt.format(n)} %`);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function todayISO() {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 10);
}

function daysBetween(from, to) {
  if (!from || !to) return null;
  return Math.round((Date.parse(to) - Date.parse(from)) / 86400000);
}

// Same rules as the server: "1 234,50 kr", "150:-", "99.5" all work.
function parseNum(value) {
  let s = String(value ?? '').trim()
    .replace(/\s*(kr|sek|:-)\s*$/i, '')
    .replace(/[\s\u00a0\u202f]/g, '');
  if (!s) return null;
  if (s.includes(',') && s.includes('.')) {
    s = s.lastIndexOf(',') > s.lastIndexOf('.')
      ? s.replace(/\./g, '').replace(/,/g, '.')
      : s.replace(/,/g, '');
  } else {
    s = s.replace(/,/g, '.');
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

// Tiny DOM builder. Text is always inserted as text, never as HTML.
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    el.append(child instanceof Node ? child : String(child));
  }
  return el;
}

// Everything runs on this device: requests go to the local database (store.js).
async function api(path, body) {
  await storeReady;
  return Store.handle(body === undefined ? 'GET' : 'POST', path, body);
}

let toastTimer;
function toast(message, kind = '') {
  const el = $('#toast');
  el.textContent = message;
  el.className = `show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = ''; }, 3200);
}

const itemLabel = (it) => [it.brand, it.item_type].filter(Boolean).join(' · ') || 'Item';
const detailLine = (it) => [it.size && `Size ${it.size}`, it.condition].filter(Boolean).join(' · ');
const stat = (label, value, cls) => h('div', { class: 'stat' }, h('b', { class: cls }, value), h('span', {}, label));
const emptyState = (text) => h('li', { class: 'empty' }, text);

const krRange = (a, b) => `${numFmt.format(Math.round(a))}–${numFmt.format(Math.round(b))} kr`;

/* Your rules from the Settings page (loaded at start, refreshed after saving). */
let RULES = { min_margin_pct: 50, max_buy_divisor: 1.5, low_value_kr: 100, stuck_days: 30, usd_to_sek: 10.5 };
let CHECKLIST = [];

async function loadRules() {
  try {
    const data = await api('/api/settings');
    RULES = data.settings;
    CHECKLIST = data.checklist;
    renderChecklist();
  } catch { /* keep the defaults */ }
}

const isStuck = (it) => it.days_in_stock != null && it.days_in_stock > RULES.stuck_days;

function daysBadge(it) {
  if (it.days_in_stock == null) return h('span', { class: 'badge' }, '–');
  return isStuck(it)
    ? h('span', { class: 'badge warn' }, `⚠ ${plural(it.days_in_stock, 'day')}`)
    : h('span', { class: 'badge' }, plural(it.days_in_stock, 'day'));
}

const stuckFlag = (it) => isStuck(it) && h('div', { class: 'flag warn' }, `In stock more than ${plural(RULES.stuck_days, 'day')}`);

function refRange(r) {
  if (r.currency !== 'USD') return krRange(r.low, r.high);
  const rate = RULES.usd_to_sek;
  return `$${numFmt.format(r.low)}–${numFmt.format(r.high)} ≈ ${krRange(r.low * rate, r.high * rate)}`;
}

function checklistLine(it) {
  if (!it.checklist || !CHECKLIST.length) return null;
  let ticks;
  try { ticks = JSON.parse(it.checklist); } catch { return null; }
  const missing = CHECKLIST.filter((c) => !ticks[c.key]).map((c) => c.label);
  const done = `Checklist ${CHECKLIST.length - missing.length}/${CHECKLIST.length}`;
  return missing.length
    ? h('div', { class: 'flag warn' }, `⚠ ${done} – not done: ${missing.join(', ')}`)
    : h('div', { class: 'meta' }, `${done} ✓`);
}

function linkEl(it) {
  if (!it.link || !/^https?:\/\//i.test(it.link)) return null;
  return h('a', { class: 'link', href: it.link, target: '_blank', rel: 'noopener noreferrer' }, 'Open link ↗');
}

/* ======================================================================
   Dialog (bottom sheet)
   ====================================================================== */

const dialog = $('#dialog');
dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });

/**
 * fields: [{ name, label, type, inputmode, value, placeholder, min, max, autofocus }]
 * preview(values, element): optional live preview under the fields
 * onSubmit(values): async; throw to show an error and keep the sheet open
 */
function openDialog({ title, subtitle, fields = [], body, preview, previewClass = 'preview', previewAfter, confirm, confirmClass = 'btn-primary', onSubmit }) {
  const inputs = fields.map((f) => h('input', {
    name: f.name,
    type: f.type || 'text',
    inputmode: f.inputmode,
    value: f.value ?? '',
    placeholder: f.placeholder,
    min: f.min,
    max: f.max ?? (f.type === 'date' ? todayISO() : null),
    maxlength: f.type === 'date' ? null : 500,
    autocomplete: 'off',
  }));
  const values = () => Object.fromEntries(inputs.map((i) => [i.name, i.value.trim()]));
  const previewEl = preview ? h('div', { class: previewClass }) : null;
  const errorEl = h('p', { class: 'form-error', role: 'alert' });
  const submitBtn = confirm ? h('button', { type: 'submit', class: `btn ${confirmClass}` }, confirm) : null;

  const form = h('form', { class: 'sheet', novalidate: true },
    h('h2', {}, title),
    subtitle && h('p', { class: 'muted' }, subtitle),
    body,
    fields.map((f, i) => [h('label', {}, f.label, inputs[i]), f.name === previewAfter && previewEl]),
    !previewAfter && previewEl,
    errorEl,
    h('div', { class: 'sheet-actions' },
      h('button', { type: 'button', class: 'btn btn-ghost', onclick: () => dialog.close() }, 'Back'),
      submitBtn));

  if (preview) {
    const update = () => preview(values(), previewEl);
    form.addEventListener('input', update);
    update();
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!submitBtn || submitBtn.disabled) return;
    submitBtn.disabled = true;
    errorEl.textContent = '';
    try {
      await onSubmit(values());
      dialog.close();
    } catch (err) {
      errorEl.textContent = err.message;
    } finally {
      submitBtn.disabled = false;
    }
  });

  dialog.replaceChildren(form);
  dialog.showModal();
  const focusIdx = fields.findIndex((f) => f.autofocus);
  if (focusIdx >= 0) { inputs[focusIdx].focus(); inputs[focusIdx].select(); }
}

/* ======================================================================
   Add item → BOUGHT / SKIP
   ====================================================================== */

const addForm = $('#add-form');
const ADD_FIELDS = ['link', 'brand', 'item_type', 'size', 'condition', 'asking_price'];

function readAddForm() {
  const data = new FormData(addForm);
  const v = Object.fromEntries(ADD_FIELDS.map((k) => [k, String(data.get(k) || '').trim()]));
  if ($('#electronics').checked) {
    v.checklist = Object.fromEntries(CHECKLIST.map((c) => [c.key, $(`#chk-${c.key}`).checked]));
  }
  return v;
}

/* ---- Electronics checklist ---- */

let electronicsTouched = false;   // once you tick/untick it yourself, the app stops guessing

function renderChecklist() {
  $('#checklist-items').replaceChildren(...CHECKLIST.map((c) =>
    h('label', { class: 'check-row' }, h('input', { type: 'checkbox', id: `chk-${c.key}` }), c.label)));
}
const syncChecklist = () => { $('#checklist').hidden = !$('#electronics').checked; };
$('#electronics').addEventListener('change', () => { electronicsTouched = true; syncChecklist(); });
function autoElectronics(on) {
  if (electronicsTouched) return;
  $('#electronics').checked = on;
  syncChecklist();
}

/* ---- Buy check: verdict while you type ---- */

let lastCheck = null;
let checkTimer = null;
let checkSeq = 0;

addForm.addEventListener('input', (e) => {
  if (['brand', 'item_type', 'asking_price'].includes(e.target.name)) {
    clearTimeout(checkTimer);
    checkTimer = setTimeout(runCheck, 250);
  }
});

async function runCheck() {
  checkTimer = null;
  const v = readAddForm();
  const seq = ++checkSeq;
  if (!v.brand && !v.item_type) {
    lastCheck = null;
    renderVerdict(null);
    autoElectronics(false);
    return;
  }
  try {
    const q = new URLSearchParams({ brand: v.brand, item_type: v.item_type, asking_price: v.asking_price });
    const check = await api(`/api/check?${q}`);
    if (seq !== checkSeq) return;          // a newer check is on its way
    lastCheck = check;
    renderVerdict(check, v);
    autoElectronics(check.electronics);
  } catch { /* the check only helps; it never blocks adding */ }
}

function renderVerdict(c, v) {
  const box = $('#verdict');
  if (!c || !c.has_type) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  const what = itemLabel(v);
  const rule = `Max buy = expected ÷ ${numFmt.format(c.max_buy_divisor)} (your ${pct(c.min_margin_pct)} margin).`;
  const lines = [];
  let head;
  let tone;

  if (c.verdict === 'buy') {
    tone = 'good';
    head = `✓ Buy under ${kr(c.max_buy)}`;
    if (c.asking != null) lines.push(`Asking ${kr(c.asking)} is within your max.`);
  } else if (c.verdict === 'skip' && c.low_value) {
    tone = 'bad';
    head = '✕ Skip';
  } else if (c.verdict === 'skip') {
    tone = 'bad';
    head = `✕ Skip at ${kr(c.asking)}`;
    lines.push(`Buy under ${kr(c.max_buy)}. Asking is ${kr(c.asking - c.max_buy)} over your max.`);
  } else {
    tone = 'none';
    head = 'No verdict yet';
    lines.push(c.has_brand
      ? `You haven’t sold ${what} before, and there’s no reference price for it.`
      : 'Enter a brand to compare with your own sales.');
  }

  if (c.basis === 'own') {
    const price = c.own.count > 1
      ? `median ${kr(Math.round(c.own.median))} (${krRange(c.own.low, c.own.high)})`
      : `sold for ${kr(c.own.median)}`;
    lines.push(`Based on your ${plural(c.own.count, 'sale')} of ${what}: ${price}. ${rule}`);
  } else if (c.basis === 'reference') {
    lines.push(`No sales of your own yet, so this uses reference prices: expected ≈ ${kr(Math.round(c.expected))}. ${rule}`);
  }

  box.className = `verdict ${tone}`;
  box.replaceChildren(...[
    h('div', { class: 'verdict-head' }, head),
    c.low_value && h('div', { class: 'flag warn' },
      `⚠ Low value, probably skip – expected ≈ ${kr(Math.round(c.expected))}, under your ${kr(c.low_value_kr)} limit.`),
    lines.map((line) => h('p', {}, line)),
    c.references.length > 0 && h('div', { class: 'refs' },
      h('div', { class: 'refs-title' }, 'Other sources'),
      c.references.map((r) => h('div', { class: 'meta' },
        `${r.source}${r.note ? ` (${r.note})` : ''}: `, refRange(r)))),
  ].flat().filter(Boolean));
  box.hidden = false;
}

function checkAddForm(v) {
  if (!v.link && !v.brand) return ['brand', 'Enter a link or a brand.'];
  if (!v.item_type) return ['item_type', 'Enter an item type.'];
  if (!v.asking_price) return ['asking_price', 'Enter the asking price.'];
  if (parseNum(v.asking_price) == null) return ['asking_price', 'Asking price must be a number.'];
  return null;
}

addForm.addEventListener('submit', (e) => e.preventDefault());
addForm.addEventListener('input', (e) => e.target.classList.remove('invalid'));

addForm.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-decision]');
  if (!btn) return;
  if (checkTimer) { clearTimeout(checkTimer); await runCheck(); }
  const v = readAddForm();
  const problem = checkAddForm(v);
  $$('.invalid', addForm).forEach((el) => el.classList.remove('invalid'));
  $('#add-error').textContent = problem ? problem[1] : '';
  if (problem) {
    const field = addForm.elements[problem[0]];
    field.classList.add('invalid');
    field.focus();
    return;
  }
  if (btn.dataset.decision === 'bought') openBought(v);
  else openSkip(v);
});

function afterAdd(message) {
  addForm.reset();
  electronicsTouched = false;
  syncChecklist();
  lastCheck = null;
  renderVerdict(null);
  toast(message);
  loadSuggestions();
}

function openBought(v) {
  const maxBuy = lastCheck?.max_buy;
  const notDone = v.checklist ? CHECKLIST.filter((c) => !v.checklist[c.key]).map((c) => c.label) : [];
  openDialog({
    title: 'Bought',
    subtitle: `${itemLabel(v)} · asking ${kr(parseNum(v.asking_price))}`,
    body: notDone.length > 0 && h('p', { class: 'flag warn sheet-flag' }, `⚠ Checklist not done: ${notDone.join(', ')}`),
    previewClass: 'sheet-note',
    previewAfter: 'buy_price',
    preview: maxBuy == null ? null : (f, el) => {
      const buy = parseNum(f.buy_price);
      const over = buy != null && buy > maxBuy;
      el.replaceChildren(h('p', { class: `flag ${over ? 'warn' : 'ok'}` }, over
        ? `⚠ ${kr(buy - maxBuy)} over your max buy (${kr(maxBuy)})`
        : `✓ Within your max buy (${kr(maxBuy)})`));
    },
    fields: [
      { name: 'buy_price', label: 'Buy price (kr)', inputmode: 'decimal', value: v.asking_price, autofocus: true },
      { name: 'date', label: 'Date bought', type: 'date', value: todayISO() },
      { name: 'reason', label: 'Reason', placeholder: 'Why buy it? (no names)' },
    ],
    confirm: 'Save – add to stock',
    confirmClass: 'btn-buy',
    async onSubmit(f) {
      const { item } = await api('/api/items', { ...v, decision: 'bought', ...f });
      afterAdd(`Bought for ${kr(item.buy_price)} – added to stock`);
    },
  });
}

function openSkip(v) {
  openDialog({
    title: 'Skip',
    subtitle: `${itemLabel(v)} · asking ${kr(parseNum(v.asking_price))}`,
    fields: [
      { name: 'date', label: 'Date', type: 'date', value: todayISO() },
      { name: 'reason', label: 'Reason', placeholder: 'Why skip it? (no names)' },
    ],
    confirm: 'Save – skipped',
    confirmClass: 'btn-primary',
    async onSubmit(f) {
      await api('/api/items', { ...v, decision: 'skipped', ...f });
      afterAdd('Skipped – logged');
    },
  });
}

async function loadSuggestions() {
  try {
    const s = await api('/api/suggestions');
    for (const [key, id] of [['brand', 'dl-brand'], ['item_type', 'dl-type'], ['size', 'dl-size']]) {
      $(`#${id}`).replaceChildren(...s[key].map((value) => h('option', { value })));
    }
  } catch { /* autocomplete is optional */ }
}

/* ======================================================================
   In stock → SOLD / Cancelled
   ====================================================================== */

async function loadStock() {
  const list = $('#stock-list');
  try {
    const { items } = await api('/api/items?status=in_stock');
    const stuck = items.filter(isStuck).length;
    $('#stock-summary').textContent = items.length
      ? [plural(items.length, 'item'), stuck && `${stuck} over ${plural(RULES.stuck_days, 'day')}`, 'longest in stock first']
        .filter(Boolean).join(' · ')
      : '';
    list.replaceChildren(...(items.length
      ? items.map(stockCard)
      : [emptyState('Nothing in stock. Items you mark BOUGHT show up here.')]));
  } catch (err) {
    list.replaceChildren(emptyState(err.message));
  }
}

function stockCard(it) {
  return h('li', { class: 'card' },
    h('div', { class: 'card-head' },
      h('div', {},
        h('div', { class: 'card-title' }, itemLabel(it)),
        detailLine(it) && h('div', { class: 'meta' }, detailLine(it))),
      daysBadge(it)),
    stuckFlag(it),
    h('div', { class: 'meta' },
      `Bought ${it.decision_date || '?'} for `, h('b', {}, kr(it.buy_price)),
      it.asking_price != null ? ` · asked ${kr(it.asking_price)}` : ''),
    checklistLine(it),
    it.decision_reason && h('div', { class: 'reason' }, it.decision_reason),
    linkEl(it),
    h('div', { class: 'card-actions' },
      h('button', { type: 'button', class: 'btn btn-buy', onclick: () => openSold(it) }, 'SOLD'),
      h('button', { type: 'button', class: 'btn btn-ghost', onclick: () => openCancel(it) }, 'Cancelled')));
}

function openSold(it) {
  openDialog({
    title: 'Sold',
    subtitle: `${itemLabel(it)} · bought for ${kr(it.buy_price)} on ${it.decision_date || '?'}`,
    fields: [
      { name: 'sale_price', label: 'Sale price (kr)', inputmode: 'decimal', autofocus: true },
      { name: 'date', label: 'Date sold', type: 'date', value: todayISO(), min: it.decision_date },
    ],
    preview(f, el) {
      const sale = parseNum(f.sale_price);
      if (sale == null) { el.replaceChildren(); return; }
      const profit = sale - it.buy_price;
      const margin = it.buy_price > 0 ? (profit / it.buy_price) * 100 : null;
      const days = daysBetween(it.decision_date, f.date);
      el.replaceChildren(
        stat('Profit', signedKr(profit), profit >= 0 ? 'pos' : 'neg'),
        stat('Margin on buy', pct(margin)),
        stat('Days to sell', days ?? '–'));
    },
    confirm: 'Save – sold',
    confirmClass: 'btn-buy',
    async onSubmit(f) {
      const { item } = await api(`/api/items/${it.id}/sell`, f);
      const days = item.days_to_sell == null ? '' : ` · ${plural(item.days_to_sell, 'day')}`;
      toast(`Sold: ${signedKr(item.profit)} (${pct(item.margin_pct)})${days}`);
      loadStock();
    },
  });
}

function openCancel(it) {
  openDialog({
    title: 'Mark as cancelled',
    subtitle: `${itemLabel(it)} · bought for ${kr(it.buy_price)}. Removes it from stock; no profit is logged.`,
    fields: [
      { name: 'date', label: 'Date', type: 'date', value: todayISO(), min: it.decision_date },
      { name: 'reason', label: 'Reason', placeholder: 'What happened? (no names)' },
    ],
    confirm: 'Mark cancelled',
    confirmClass: 'btn-danger',
    async onSubmit(f) {
      await api(`/api/items/${it.id}/cancel`, f);
      toast('Marked as cancelled');
      loadStock();
    },
  });
}

/* ======================================================================
   Stats
   ====================================================================== */

const BARS_SHOWN = 8;
const barsExpanded = { brand: false, category: false };

async function loadStats() {
  try {
    renderStats(await api('/api/stats'));
  } catch (err) {
    toast(err.message, 'error');
  }
}

function renderStats(s) {
  const set = (id, text) => { $(id).textContent = text; };
  const sold = s.sold_count;

  set('#st-profit', sold ? signedKr(Math.round(s.total_profit)) : '–');
  set('#st-profit-sub', sold ? `from ${plural(sold, 'sale')}` : 'No sales yet');

  set('#st-margin', pct(s.avg_margin_pct));
  set('#st-margin-sub', s.margin_count ? `on buy price · ${plural(s.margin_count, 'sale')}` : 'on buy price');

  set('#st-days', s.avg_days_to_sell == null ? '–' : plural(Math.round(s.avg_days_to_sell), 'day'));
  set('#st-days-sub', s.days_count ? `bought → sold · ${plural(s.days_count, 'sale')}` : 'needs bought and sold dates');

  set('#st-cash', kr(Math.round(s.cash_tied_up)));
  set('#st-cash-sub', `${plural(s.stock_count, 'item')} in stock`);

  set('#st-cancel', pct(s.cancellation_rate_pct));
  set('#st-cancel-sub', `${s.cancelled_count} of ${plural(s.bought_count, 'purchase')}`);

  set('#st-ratio', `${s.skipped_count} : ${s.bought_count}`);
  set('#st-ratio-sub', s.bought_share_pct == null
    ? 'skipped : bought'
    : `skipped : bought · ${pct(s.bought_share_pct)} bought`);

  renderBars($('#st-brand'), s.by_brand, 'brand', '(no brand)');
  renderBars($('#st-category'), s.by_category, 'category', '(no type)');
  renderStuck(s.stuck);
}

// Ranked horizontal bars of profit, one row per brand/category, from a shared zero line.
// Every number is printed in the row; the tooltip repeats it on hover/focus.
function renderBars(listEl, rows, key, emptyName) {
  if (!rows.length) {
    listEl.replaceChildren(h('li', { class: 'empty small' }, 'No sales yet.'));
    return;
  }
  const maxPos = Math.max(0, ...rows.map((r) => r.profit));
  const maxNeg = Math.max(0, ...rows.map((r) => -r.profit));
  const span = maxPos + maxNeg || 1;
  const zero = (maxNeg / span) * 100;
  // Folded view: the top rows plus every loss (losses sort last but matter most).
  const expanded = barsExpanded[key];
  const foldable = rows.filter((r, i) => i >= BARS_SHOWN && r.profit >= 0);
  const toggle = () => { barsExpanded[key] = !expanded; renderBars(listEl, rows, key, emptyName); };
  const shown = expanded ? rows : rows.filter((r) => !foldable.includes(r));

  const items = shown.map((r) => {
    const name = r.name || emptyName;
    const width = (Math.abs(r.profit) / span) * 100;
    const loss = r.profit < 0;
    const detail = [
      plural(r.sold, 'sale'),
      r.avg_margin_pct != null && `avg margin ${pct(r.avg_margin_pct)}`,
      r.avg_days != null && `avg ${plural(Math.round(r.avg_days), 'day')} to sell`,
    ].filter(Boolean).join(' · ');
    const row = h('li', { class: 'bar-row', tabindex: 0, 'aria-label': `${name}: ${signedKr(r.profit)} profit, ${detail}` },
      h('div', { class: 'bar-head' },
        h('span', { class: 'bar-name' }, name),
        h('span', { class: 'bar-value' }, signedKr(r.profit))),
      h('div', { class: 'bar-track' },
        h('div', { class: 'bar-zero', style: `left:${zero}%` }),
        r.profit !== 0 && h('div', {
          class: `bar ${loss ? 'loss' : 'gain'}`,
          style: loss ? `right:${100 - zero}%;width:${width}%` : `left:${zero}%;width:${width}%`,
        })),
      h('div', { class: 'bar-sub' }, detail));
    row.tip = { value: `${signedKr(r.profit)} profit`, label: `${name} · ${detail}` };
    return row;
  });

  if (foldable.length) {
    const button = h('li', {}, h('button', { type: 'button', class: 'btn btn-small btn-ghost show-more', onclick: toggle },
      expanded ? 'Show fewer' : `Show ${foldable.length} more`));
    if (expanded) items.push(button);
    else items.splice(BARS_SHOWN, 0, button);   // where the folded rows sit
  }
  listEl.replaceChildren(...items);
}

const barTip = $('#bar-tip');
function showBarTip(row) {
  barTip.replaceChildren(h('b', {}, row.tip.value), h('span', {}, row.tip.label));
  barTip.hidden = false;
  // Above the row (never over its own name and value); below it if there's no room.
  const box = row.getBoundingClientRect();
  const left = Math.min(Math.max(8, box.left), window.innerWidth - barTip.offsetWidth - 8);
  const above = box.top - barTip.offsetHeight - 6;
  barTip.style.left = `${left}px`;
  barTip.style.top = `${above > 60 ? above : box.bottom + 6}px`;
}
const hideBarTip = () => { barTip.hidden = true; };
for (const list of $$('.bars')) {
  list.addEventListener('pointerover', (e) => { const row = e.target.closest('.bar-row'); if (row) showBarTip(row); });
  list.addEventListener('pointerleave', hideBarTip);
  list.addEventListener('focusin', (e) => { const row = e.target.closest('.bar-row'); if (row) showBarTip(row); });
  list.addEventListener('focusout', hideBarTip);
}
window.addEventListener('scroll', hideBarTip, { passive: true });

function renderStuck(items) {
  $('#st-stuck').replaceChildren(...(items.length
    ? items.map((it) => h('li', { class: 'stuck-row' },
      h('div', {},
        h('div', { class: 'stuck-name' }, itemLabel(it)),
        h('div', { class: 'meta' }, `Bought ${it.decision_date} for `, h('b', {}, kr(it.buy_price)))),
      daysBadge(it)))
    : [h('li', { class: 'empty small' }, 'Nothing in stock.')]));
}

/* ======================================================================
   History + CSV
   ====================================================================== */

const STATUS_LABEL = { in_stock: 'In stock', sold: 'Sold', skipped: 'Skipped', cancelled: 'Cancelled' };
let historyFilter = '';

$('#history-filter').addEventListener('click', (e) => {
  const chip = e.target.closest('.chip');
  if (!chip) return;
  historyFilter = chip.dataset.status;
  loadHistory();
});

async function loadHistory() {
  const list = $('#history-list');
  try {
    const { items, counts } = await api(`/api/items${historyFilter ? `?status=${historyFilter}` : ''}`);
    for (const chip of $$('#history-filter .chip')) {
      chip.classList.toggle('active', chip.dataset.status === historyFilter);
      $('.n', chip).textContent = counts[chip.dataset.status || 'all'];
    }
    list.replaceChildren(...(items.length
      ? items.map(historyCard)
      : [emptyState(historyFilter ? 'Nothing here yet.' : 'Nothing logged yet. Add an item to get started.')]));
  } catch (err) {
    list.replaceChildren(emptyState(err.message));
  }
}

function historyCard(it) {
  const lines = [];
  if (it.status === 'skipped') {
    lines.push(h('div', { class: 'meta' }, `Skipped ${it.decision_date || '?'} · asking ${kr(it.asking_price)}`));
  } else {
    lines.push(h('div', { class: 'meta' }, `Bought ${it.decision_date || '?'} for `, h('b', {}, kr(it.buy_price))));
  }
  if (it.status === 'sold') {
    lines.push(h('div', { class: 'meta' }, `Sold ${it.sold_date || '?'} for `, h('b', {}, kr(it.sale_price))));
  }
  if (it.status === 'cancelled') {
    lines.push(h('div', { class: 'meta' }, `Cancelled ${it.cancelled_date || '?'}`));
  }
  if (it.status === 'in_stock' && it.days_in_stock != null) {
    lines.push(h('div', { class: 'meta' }, `In stock ${plural(it.days_in_stock, 'day')}`));
  }

  return h('li', { class: 'card' },
    h('div', { class: 'card-head' },
      h('div', {},
        h('div', { class: 'card-title' }, itemLabel(it)),
        detailLine(it) && h('div', { class: 'meta' }, detailLine(it))),
      h('span', { class: `badge ${it.status}` }, STATUS_LABEL[it.status])),
    lines,
    it.status === 'sold' && h('div', { class: 'result' },
      stat('Profit', signedKr(it.profit), it.profit >= 0 ? 'pos' : 'neg'),
      stat('Margin on buy', pct(it.margin_pct)),
      stat('Days to sell', it.days_to_sell ?? '–')),
    it.decision_reason && h('div', { class: 'reason' }, it.decision_reason),
    it.cancel_reason && h('div', { class: 'reason' }, `Cancelled: ${it.cancel_reason}`),
    checklistLine(it),
    linkEl(it));
}

// Read the file as UTF-8, falling back to the older Windows/Excel encoding so å, ä, ö survive.
async function readCsvFile(file) {
  const buf = await file.arrayBuffer();
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('windows-1252').decode(buf);
  }
}

$('#import-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;

  let text, check;
  try {
    text = await readCsvFile(file);
    check = await api('/api/import', { csv: text, dry_run: true });
  } catch (err) {
    toast(err.message, 'error');
    return;
  }

  const statusParts = Object.entries(check.by_status)
    .filter(([, n]) => n)
    .map(([s, n]) => `${n} ${STATUS_LABEL[s].toLowerCase()}`);
  const body = h('ul', { class: 'summary' },
    h('li', {}, h('b', {}, `${check.ready} rows ready`), statusParts.length ? ` (${statusParts.join(', ')})` : ''),
    check.duplicates > 0 && h('li', {}, `${check.duplicates} already in the app – will be skipped`),
    check.error_count > 0 && h('li', { class: 'neg' }, `${plural(check.error_count, 'row')} with problems – will be skipped:`,
      h('ul', {}, check.errors.map((msg) => h('li', { class: 'small' }, msg)))),
    h('li', { class: 'small' }, `Columns used: ${check.columns.map((c) => c.header).join(', ')}`),
    check.ignored_columns.length > 0 && h('li', { class: 'small' },
      `Ignored, not stored: ${check.ignored_columns.join(', ')}`));

  openDialog({
    title: 'Import CSV',
    subtitle: file.name,
    body,
    confirm: check.ready ? `Import ${plural(check.ready, 'row')}` : null,
    confirmClass: 'btn-primary',
    async onSubmit() {
      const result = await api('/api/import', { csv: text });
      toast(`Imported ${plural(result.imported, 'row')}`);
      loadHistory();
    },
  });
});

/* ======================================================================
   Settings: rules + reference prices
   ====================================================================== */

const rulesForm = $('#rules-form');
const RULE_FIELDS = ['min_margin_pct', 'max_buy_divisor', 'low_value_kr', 'stuck_days', 'usd_to_sek'];
const plainNum = (n, digits) => new Intl.NumberFormat('sv-SE', { maximumFractionDigits: digits, useGrouping: false }).format(n);

function fillRules() {
  for (const key of RULE_FIELDS) {
    rulesForm.elements[key].value = plainNum(RULES[key], key === 'max_buy_divisor' ? 3 : 2);
  }
}

async function loadSettingsView() {
  await loadRules();
  fillRules();
  loadReferences();
}

// Margin and divisor are one rule written two ways: keep them in step.
rulesForm.elements.min_margin_pct.addEventListener('input', (e) => {
  const margin = parseNum(e.target.value);
  if (margin != null) rulesForm.elements.max_buy_divisor.value = plainNum(1 + margin / 100, 3);
});
rulesForm.elements.max_buy_divisor.addEventListener('input', (e) => {
  const divisor = parseNum(e.target.value);
  if (divisor != null && divisor >= 1) rulesForm.elements.min_margin_pct.value = plainNum((divisor - 1) * 100, 1);
});

rulesForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = Object.fromEntries(RULE_FIELDS.map((key) => [key, rulesForm.elements[key].value.trim()]));
  $('#rules-error').textContent = '';
  try {
    RULES = (await api('/api/settings', body)).settings;
    fillRules();
    loadReferences();
    toast('Rules saved');
  } catch (err) {
    $('#rules-error').textContent = err.message;
  }
});

async function loadReferences() {
  const list = $('#ref-list');
  try {
    const { references } = await api('/api/references');
    list.replaceChildren(...(references.length
      ? references.map(referenceRow)
      : [h('li', { class: 'empty small' }, 'No reference prices yet.')]));
  } catch (err) {
    list.replaceChildren(h('li', { class: 'empty small' }, err.message));
  }
}

function referenceRow(r) {
  const name = [r.brand, r.item_type].filter(Boolean).join(' · ');
  return h('li', { class: 'ref-row' },
    h('div', {},
      h('div', { class: 'ref-name' }, name),
      h('div', { class: 'meta' }, `${r.source} · `, refRange(r), r.note ? ` · ${r.note}` : '')),
    h('button', {
      type: 'button',
      class: 'btn btn-small btn-ghost',
      'aria-label': `Delete ${r.source} price for ${name}`,
      onclick: () => deleteReference(r, name),
    }, 'Delete'));
}

async function deleteReference(r, name) {
  if (!confirm(`Delete the ${r.source} reference price for ${name}?`)) return;
  try {
    await api(`/api/references/${r.id}/delete`, {});
    toast('Reference price deleted');
    loadReferences();
  } catch (err) {
    toast(err.message, 'error');
  }
}

$('#ref-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  $('#ref-error').textContent = '';
  try {
    await api('/api/references', Object.fromEntries(new FormData(form)));
    form.reset();
    $('#ref-add').open = false;
    toast('Reference price added');
    loadReferences();
  } catch (err) {
    $('#ref-error').textContent = err.message;
  }
});

/* ======================================================================
   Tabs
   ====================================================================== */

const TITLES = { add: 'Add item', stock: 'In stock', stats: 'Stats', history: 'History', settings: 'Settings' };

function route() {
  const hash = location.hash.slice(1);
  const tab = hash in TITLES ? hash : 'add';
  for (const view of $$('.view')) view.hidden = view.id !== `view-${tab}`;
  for (const link of $$('.tabbar a')) link.classList.toggle('active', link.dataset.tab === tab);
  $('#page-title').textContent = TITLES[tab];
  if (tab === 'add') loadSuggestions();
  if (tab === 'stock') loadStock();
  if (tab === 'stats') loadStats();
  if (tab === 'history') loadHistory();
  if (tab === 'settings') loadSettingsView();
  hideBarTip();
}

/* ======================================================================
   CSV export (share sheet on phones, so you can save it to Files, Drive, mail…)
   ====================================================================== */

$('#export-btn').addEventListener('click', async () => {
  try {
    await storeReady;
    const name = `vinted-export-${Store.today()}.csv`;
    const file = new File([Store.exportCsv()], name, { type: 'text/csv' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: name });
        return;
      } catch (err) {
        if (err.name === 'AbortError') return;      // you closed the share sheet
      }
    }
    const url = URL.createObjectURL(file);
    const a = h('a', { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  } catch (err) {
    toast(err.message, 'error');
  }
});

/* ======================================================================
   Start
   ====================================================================== */

const storeReady = Store.openInBrowser();
storeReady.catch((err) => {
  console.error(err);
  toast('Could not open the database on this device.', 'error');
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => { /* offline mode unavailable */ });
}

window.addEventListener('hashchange', route);
loadRules().finally(route);
