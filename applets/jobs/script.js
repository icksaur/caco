console.log('[Jobs Applet] Script loaded');

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    console.log('[Jobs Applet] DOMContentLoaded fired');
    loadJobs();
  });
} else {
  console.log('[Jobs Applet] DOM already ready, loading immediately');
  loadJobs();
}

async function loadJobs() {
  const loading = document.getElementById('loading');
  const error = document.getElementById('error');
  const empty = document.getElementById('empty');

  loading.style.display = 'block';
  error.style.display = 'none';
  empty.style.display = 'none';

  const wakes = await loadWakes();
  loading.style.display = 'none';
  renderWakes(wakes);
  if (wakes.length === 0) empty.style.display = 'block';
}

const WAKE_RESULT_LABELS = { ok: 'ok', error: 'failed', running: 'running', cancelled: 'stopped' };
const WAKE_PAUSE_LABELS = {
  failures: 'paused: 5 failed wakes in a row',
  expired: 'paused: expired, no human message in the session for too long',
  imported: 'paused: copied from another machine',
};

async function loadWakes() {
  try {
    const res = await fetch('api/wakes');
    if (!res.ok) return [];
    const data = await res.json();
    return data.wakes || [];
  } catch (err) {
    console.error('[Jobs Applet] Failed to load wakes:', err);
    return [];
  }
}

function renderWakes(wakes) {
  const section = document.getElementById('wakes-section');
  const list = document.getElementById('wakes-list');
  list.innerHTML = '';
  section.style.display = wakes.length > 0 ? 'block' : 'none';
  wakes.forEach(w => list.appendChild(createWakeCard(w)));
}

function createWakeCard(w) {
  const card = document.createElement('div');
  card.className = `job-card wake-card${w.pausedReason || w.archived ? ' wake-paused' : ''}`;

  const header = document.createElement('div');
  header.className = 'job-header';
  const title = document.createElement('div');
  title.className = 'job-title';
  const link = document.createElement('a');
  link.className = 'wake-session';
  link.href = '?session=' + encodeURIComponent(w.sessionId);
  link.textContent = w.sessionName || w.sessionId.slice(0, 8);
  title.appendChild(link);
  const cadence = document.createElement('span');
  cadence.className = 'status-badge status-enabled';
  cadence.textContent = `every ${w.everyHours >= 24 && w.everyHours % 24 === 0 ? `${w.everyHours / 24}d` : `${w.everyHours}h`}`;
  title.appendChild(cadence);
  header.appendChild(title);

  const stop = document.createElement('button');
  stop.className = 'wake-stop';
  stop.textContent = 'Stop';
  stop.title = 'Remove this wake. The session can re-arm it with caco_wake.';
  stop.addEventListener('click', () => { void stopWake(w, stop); });
  header.appendChild(stop);
  card.appendChild(header);

  if (w.note) {
    const note = document.createElement('div');
    note.className = 'wake-note';
    note.textContent = w.note;
    card.appendChild(note);
  }

  const status = document.createElement('div');
  status.className = `wake-status${w.pausedReason ? ' paused' : w.archived ? ' archived' : ''}`;
  status.textContent = w.pausedReason
    ? (WAKE_PAUSE_LABELS[w.pausedReason] || `paused (${w.pausedReason})`)
    : w.archived
      ? `In auto-archive: would wake ${formatDateTime(w.nextWakeAt)} if moved out`
      : w.lastResult === 'error'
        ? `Last wake failed. Still scheduled: retrying ${formatDateTime(w.nextWakeAt)}${w.failures && w.maxFailures ? ` (pauses after ${w.maxFailures} failures in a row, ${w.failures} so far)` : ''}`
        : `Next wake ${formatDateTime(w.nextWakeAt)}`;
  card.appendChild(status);

  const details = document.createElement('div');
  details.className = 'job-details';
  details.appendChild(createDetailItem('Last Wake', w.lastWakeAt ? formatDateTime(w.lastWakeAt) : 'never', 'time'));
  if (w.lastResult) {
    const label = WAKE_RESULT_LABELS[w.lastResult] || w.lastResult;
    details.appendChild(createDetailItem('Last Result', label, w.lastResult === 'error' ? 'error' : ''));
  }
  if (w.lastError) details.appendChild(createDetailItem('Last Error', w.lastError, 'error'));
  card.appendChild(details);
  return card;
}

async function stopWake(w, button) {
  if (!confirm(`Stop waking "${w.sessionName || w.sessionId.slice(0, 8)}"?`)) return;
  button.disabled = true;
  try {
    const res = await fetch('api/wakes/' + encodeURIComponent(w.sessionId), { method: 'DELETE' });
    if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    console.error('[Jobs Applet] Failed to stop wake:', err);
    button.disabled = false;
    button.textContent = 'Stop failed, retry';
    return;
  }
  loadJobs();
}

function createDetailItem(label, value, className = '') {
  const item = document.createElement('div');
  item.className = 'detail-item';

  const labelEl = document.createElement('div');
  labelEl.className = 'detail-label';
  labelEl.textContent = label;

  const valueEl = document.createElement('div');
  valueEl.className = `detail-value ${className}`;
  valueEl.textContent = value;

  item.appendChild(labelEl);
  item.appendChild(valueEl);

  return item;
}

function formatDateTime(isoString) {
  try {
    const date = new Date(isoString);
    const now = new Date();
    const diffMs = date - now;
    const diffMins = Math.round(diffMs / 60000);
    
    const formatted = date.toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });

    if (Math.abs(diffMins) < 60) {
      if (diffMins > 0) {
        return `${formatted} (in ${diffMins}m)`;
      } else if (diffMins < 0) {
        return `${formatted} (${Math.abs(diffMins)}m ago)`;
      } else {
        return `${formatted} (now)`;
      }
    } else if (Math.abs(diffMins) < 1440) { // < 24 hours
      const diffHours = Math.round(diffMins / 60);
      if (diffHours > 0) {
        return `${formatted} (in ${diffHours}h)`;
      } else {
        return `${formatted} (${Math.abs(diffHours)}h ago)`;
      }
    }

    return formatted;
  } catch (err) {
    return isoString;
  }
}

function refreshJobs() {
  console.log('[Jobs Applet] Refresh button clicked');
  loadJobs();
}

window.refreshJobs = refreshJobs;
