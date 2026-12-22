/**
 * Usage applet — credit consumption: 7 days by hour (GET /api/usage/hourly?days=7,
 * one bar per UTC hour, labelled in local time) or 30 days by UTC day
 * (GET /api/usage/daily?days=30, spec-usage-month). The choice is kept in
 * localStorage under caco:usage:view. A priced bar's height scales to credits and splits into
 * per-model segments when the hour ran more than one model; an all-unpriced hour
 * (credits === null but nonzero tokens) is marked distinctly so it never reads
 * as zero spend, and an hour that priced only some turns carries a partial mark.
 * View-only. See docs/spec-usage-metrics.md.
 */

const VIEW_KEY = 'caco:usage:view';
const VIEWS = {
  '7d': { days: 7, url: 'api/usage/hourly?days=7', caption: 'Credits per hour · past 7 days', label: b => fmtHourLabel(b.hour) },
  '30d': { days: 30, url: 'api/usage/daily?days=30', caption: 'Credits per UTC day · past 30 days', label: b => `${b.day} (UTC day)` },
};

/** The saved view, or '7d' for anything unknown. */
function readView() {
  try {
    const v = localStorage.getItem(VIEW_KEY);
    return v && Object.prototype.hasOwnProperty.call(VIEWS, v) ? v : '7d';
  } catch {
    return '7d';
  }
}

let currentView = '7d';
/** Bumped per load: a response for an older load (e.g. the other view) is ignored. */
let loadSeq = 0;

function el(id) { return document.getElementById(id); }

function show(which) {
  el('usage-loading').style.display = which === 'loading' ? 'block' : 'none';
  el('usage-error').style.display = which === 'error' ? 'block' : 'none';
  el('usage-empty').style.display = which === 'empty' ? 'block' : 'none';
  el('usage-chart-wrap').style.display = which === 'chart' ? 'block' : 'none';
}

/** Same rule as the session overview (spec-usage-month): whole at 100+, one
 *  decimal from 1, two below 1. */
function fmtCredits(n) {
  if (n === null || n === undefined) return '—';
  if (n === 0) return '0';
  if (n >= 100) return Math.round(n).toLocaleString('en-US');
  if (n >= 1) return n.toFixed(1);
  return n.toFixed(2);
}

function fmtHourLabel(iso) {
  const d = new Date(iso);
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric' });
}

/** Stable per-model colour: hash the id onto the theme's chart hue ramp so the
 *  same model keeps its colour across refreshes without a hard-coded palette. */
function modelHue(model) {
  let h = 0;
  for (let i = 0; i < model.length; i++) h = (h * 31 + model.charCodeAt(i)) % 360;
  return h;
}

/** Priced credits per model for an hour, largest first. Unpriced model keys
 *  (credits === null) are excluded from the segments — their spend is unknown,
 *  and the partial mark is what reports them. */
function modelSegments(bucket) {
  const perModel = bucket.perModelCredits;
  if (!perModel) return [];
  return Object.entries(perModel)
    .filter(([, credits]) => typeof credits === 'number' && credits > 0)
    .sort((a, b) => b[1] - a[1]);
}

function renderChart(payload, view = VIEWS[currentView]) {
  const buckets = (payload && payload.buckets) || [];
  const chart = el('usage-chart');
  chart.innerHTML = '';

  const priced = buckets.filter(b => typeof b.credits === 'number');
  const totalCredits = priced.reduce((s, b) => s + b.credits, 0);
  const maxCredits = priced.reduce((m, b) => Math.max(m, b.credits), 0);
  const anyActivity = buckets.some(b => b.pricedRequests > 0 || b.unpricedRequests > 0);
  const totalNanoAiu = buckets.reduce(
    (s, b) => (typeof b.sdkNanoAiu === 'number' ? s + b.sdkNanoAiu : s), 0);
  const anyNanoAiu = buckets.some(b => typeof b.sdkNanoAiu === 'number');
  const anyPartial = buckets.some(b => (b.partialRequests || 0) > 0);

  // nano-AIU is CAPI's own billing unit, NOT credits — labelled separately so the
  // two are never read as the same quantity.
  el('usage-summary').textContent = anyNanoAiu
    ? `${fmtCredits(totalCredits)} cr · ${totalNanoAiu.toLocaleString()} nano-AIU over ${view.days}d`
    : `${fmtCredits(totalCredits)} cr over ${view.days}d`;

  if (!anyActivity) {
    show('empty');
    return;
  }
  show('chart');

  const seenModels = new Map();

  for (const b of buckets) {
    const col = document.createElement('div');
    col.className = 'usage-bar-col';

    const bar = document.createElement('div');
    const unpriced = (b.credits === null || b.credits === undefined) && b.unpricedRequests > 0;
    const partial = (b.partialRequests || 0) > 0;
    bar.className = 'usage-bar'
      + (unpriced ? ' usage-bar-unpriced' : '')
      + (partial ? ' usage-bar-partial' : '');
    const ratio = maxCredits > 0 && typeof b.credits === 'number' ? b.credits / maxCredits : 0;
    bar.style.height = unpriced ? '100%' : `${Math.round(ratio * 100)}%`;

    // Split the bar by model when the hour ran more than one.
    const segments = modelSegments(b);
    if (!unpriced && segments.length > 1 && typeof b.credits === 'number' && b.credits > 0) {
      for (const [model, credits] of segments) {
        const seg = document.createElement('div');
        seg.className = 'usage-bar-seg';
        seg.style.height = `${(credits / b.credits) * 100}%`;
        seg.style.background = `hsl(${modelHue(model)} 55% 55%)`;
        seg.title = `${model}: ${fmtCredits(credits)} cr`;
        bar.appendChild(seg);
        seenModels.set(model, modelHue(model));
      }
    } else if (segments.length === 1) {
      seenModels.set(segments[0][0], modelHue(segments[0][0]));
    }

    const parts = [view.label(b)];
    if (typeof b.credits === 'number') parts.push(`${fmtCredits(b.credits)} cr`);
    if (unpriced) parts.push('unpriced');
    if (partial) parts.push(`${b.partialRequests} partial request${b.partialRequests !== 1 ? 's' : ''}`);
    for (const [model, credits] of segments) parts.push(`${model} ${fmtCredits(credits)} cr`);
    if (typeof b.sdkNanoAiu === 'number') parts.push(`${b.sdkNanoAiu.toLocaleString()} nano-AIU`);
    if (b.subAgentTurns) parts.push(`${b.subAgentTurns} sub-agent turn${b.subAgentTurns !== 1 ? 's' : ''}`);
    parts.push(`in ${b.inputTokens} · cache ${b.cachedTokens} · out ${b.outputTokens}`);
    col.title = parts.join(' · ');

    col.appendChild(bar);
    chart.appendChild(col);
  }

  renderLegend(seenModels, anyPartial);

  // Bars flex-shrink to fit, but if the container is ever too narrow to fit
  // even the gaps, keep the most-recent hours (right edge) in view.
  chart.scrollLeft = chart.scrollWidth;
}

function renderLegend(seenModels, anyPartial) {
  const legend = el('usage-legend');
  legend.innerHTML = '';
  for (const [model, hue] of [...seenModels.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const item = document.createElement('span');
    item.className = 'usage-legend-item';
    const swatch = document.createElement('span');
    swatch.className = 'usage-legend-swatch';
    swatch.style.background = `hsl(${hue} 55% 55%)`;
    item.appendChild(swatch);
    item.appendChild(document.createTextNode(model));
    legend.appendChild(item);
  }
  if (anyPartial) {
    const note = document.createElement('span');
    note.className = 'usage-legend-note';
    note.textContent = 'hatched = some turns unpriced (credits under-report)';
    legend.appendChild(note);
  }
  legend.style.display = legend.childElementCount > 0 ? 'flex' : 'none';
}

function setView(view) {
  currentView = Object.prototype.hasOwnProperty.call(VIEWS, view) ? view : '7d';
  try { localStorage.setItem(VIEW_KEY, currentView); } catch { /* storage unavailable */ }
  for (const btn of document.querySelectorAll('.usage-view')) {
    btn.classList.toggle('active', btn.dataset.view === currentView);
    btn.setAttribute('aria-pressed', btn.dataset.view === currentView ? 'true' : 'false');
  }
  el('usage-chart-caption').textContent = VIEWS[currentView].caption;
}

async function loadUsage() {
  const view = VIEWS[currentView];
  const seq = ++loadSeq;
  show('loading');
  try {
    const res = await fetch(view.url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    if (seq !== loadSeq) return;
    renderChart(payload, view);
  } catch (err) {
    if (seq !== loadSeq) return;
    show('error');
    el('usage-error').textContent = `Failed to load usage: ${err.message}`;
  }
}

const HINT_LABELS = {
  idle: 'idle >5 min',
  tools: 'tool set changed',
  first: 'first turn',
  resume: 'resumed',
  recreate: 'recreated',
  'mcp-reload': 'MCP reload',
  'model-switch': 'model switch',
  compaction: 'compaction',
  unknown: 'no known cause',
};

function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtTime(iso) {
  return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** One session row: title, credits, then models, turns, cache-write credits
 *  and the hints those writes coincided with. Hints overlap, so they are
 *  listed, never summed. */
function attrRow(rank, s) {
  const name = s.title || s.sessionId.slice(0, 8);
  const hints = Object.entries(s.hints || {})
    .filter(([, c]) => c > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([h, c]) => `${HINT_LABELS[h] || h} ${fmtCredits(c)}`);
  const sub = [
    s.models && s.models.length ? s.models.join(', ') : null,
    `${s.turns} call${s.turns === 1 ? '' : 's'}${s.subAgentTurns ? ` (${s.subAgentTurns} sub-agent)` : ''}`,
    s.writeCredits > 0 ? `cache writes ${fmtCredits(s.writeCredits)} cr` : null,
    hints.length ? `coincided with: ${hints.join(', ')}` : null,
  ].filter(Boolean).join(' · ');
  return `<div class="usage-attr-row">
    <span class="usage-attr-rank">${rank}</span>
    <span class="usage-attr-name"><a href="?session=${encodeURIComponent(s.sessionId)}" target="_top" title="caco-session:${esc(s.sessionId)}">${esc(name)}</a></span>
    <span class="usage-attr-cr">${fmtCredits(s.credits)} cr</span>
    <span class="usage-attr-sub">${esc(sub)}</span>
  </div>`;
}

function attrFoot(a) {
  const parts = [];
  if (a.others && a.others.sessions > 0) parts.push(`${a.others.sessions} other session${a.others.sessions === 1 ? '' : 's'} ${fmtCredits(a.others.credits)} cr`);
  if (a.unattributedCredits > 0) parts.push(`unattributed ${fmtCredits(a.unattributedCredits)} cr`);
  if (a.estimatedCredits > 0) parts.push(`estimated ${fmtCredits(a.estimatedCredits)} cr`);
  if (a.sdkAiuCredits > 0) parts.push(`from SDK billing ${fmtCredits(a.sdkAiuCredits)} cr`);
  return parts.length ? `<div class="usage-attr-foot">${esc(parts.join(' · '))}</div>` : '';
}

function renderAttribution(p) {
  const hourEl = el('usage-attr-hour');
  const tripEl = el('usage-attr-trip');
  const limit = p.limits && p.limits.perHour;
  const total = p.hour.totalCredits;
  const pct = limit > 0 ? Math.min(100, (total / limit) * 100) : 0;
  const level = pct >= 100 ? 'over' : pct >= 70 ? 'warn' : '';
  const status = p.latched ? ` · breaker tripped ${fmtTime(p.trippedAt)}` : '';
  hourEl.innerHTML = `
    <div class="usage-attr-head">
      <span class="usage-attr-title">Last hour</span>
      <span class="usage-attr-total ${p.latched ? 'over' : ''}">${fmtCredits(total)}${limit > 0 ? ` / ${fmtCredits(limit)}` : ''} cr${esc(status)}</span>
    </div>
    ${limit > 0 ? `<div class="usage-attr-meter"><div class="${level}" style="width:${pct.toFixed(1)}%"></div></div>` : ''}
    ${p.hour.top.length ? p.hour.top.map((s, i) => attrRow(i + 1, s)).join('') : '<div class="usage-attr-foot">No spend in the last hour.</div>'}
    ${attrFoot(p.hour)}`;

  const t = p.lastTrip;
  if (t) {
    const crossing = t.crossing && t.crossing.sessionId
      ? ` · crossed by ${esc((t.top.find(s => s.sessionId === t.crossing.sessionId) || {}).title || t.crossing.sessionId.slice(0, 8))} (${fmtCredits(t.crossing.credits)} cr)`
      : '';
    tripEl.innerHTML = `
      <div class="usage-attr-head">
        <span class="usage-attr-title">Last trip</span>
        <span class="usage-attr-total">${esc(fmtTime(t.at))} · ${esc(t.window)} window · ${fmtCredits(t.totalCredits)} cr${crossing}</span>
      </div>
      ${t.top.map((s, i) => attrRow(i + 1, s)).join('')}
      ${attrFoot(t)}`;
    tripEl.style.display = 'block';
  } else {
    tripEl.style.display = 'none';
  }
  el('usage-attr').style.display = 'grid';
}

async function loadAttribution() {
  try {
    const res = await fetch('api/usage/attribution/breaker');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    renderAttribution(await res.json());
  } catch {
    el('usage-attr').style.display = 'none';
  }
}

function init() {
  el('usage-refresh').addEventListener('click', () => { loadUsage(); loadAttribution(); });
  for (const btn of document.querySelectorAll('.usage-view')) {
    btn.addEventListener('click', () => { setView(btn.dataset.view); loadUsage(); });
  }
  setView(readView());
  loadUsage();
  loadAttribution();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
