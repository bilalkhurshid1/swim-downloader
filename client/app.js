// =============================================================================
// State
// =============================================================================

let deviceMounted = false;
let devicePollInterval = null;
let firstPoll = true;

// =============================================================================
// Utilities
// =============================================================================

function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return (bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
}

function formatEta(seconds) {
  if (!seconds || seconds <= 0) return '';
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${s}s`;
}

// =============================================================================
// Device status
// =============================================================================

async function pollDevice() {
  try {
    const res = await fetch('/api/device');
    const data = await res.json();
    const wasConnected = deviceMounted;
    deviceMounted = data.mounted;

    const statusEl = document.getElementById('device-status');
    const textEl = statusEl.querySelector('.status-text');

    if (data.mounted) {
      statusEl.className = 'status connected';
      const free = formatBytes(data.freeBytes);
      const total = formatBytes(data.totalBytes);
      textEl.textContent = `x20 connected · ${free} free of ${total}`;
    } else {
      statusEl.className = 'status disconnected';
      textEl.textContent = 'x20 not connected';
    }

    if (data.mounted !== wasConnected || firstPoll) {
      firstPoll = false;
      loadFiles();
    }
  } catch {
    // network error — keep previous state
  }
}

// =============================================================================
// File list
// =============================================================================

async function loadFiles() {
  const list = document.getElementById('files-list');
  const emptyMsg = document.getElementById('files-empty');
  const disconnectedMsg = document.getElementById('files-disconnected');

  if (!deviceMounted) {
    list.innerHTML = '';
    emptyMsg.style.display = 'none';
    disconnectedMsg.style.display = 'block';
    return;
  }

  try {
    const res = await fetch('/api/files');
    if (res.status === 503) {
      list.innerHTML = '';
      emptyMsg.style.display = 'none';
      disconnectedMsg.style.display = 'block';
      return;
    }

    const files = await res.json();
    disconnectedMsg.style.display = 'none';

    if (files.length === 0) {
      list.innerHTML = '';
      emptyMsg.style.display = 'block';
      return;
    }

    emptyMsg.style.display = 'none';
    list.innerHTML = '';

    for (const file of files) {
      const row = document.createElement('div');
      row.className = 'file-row';
      row.dataset.filename = file.name;

      const nameEl = document.createElement('span');
      nameEl.className = 'file-name';
      nameEl.textContent = file.name;
      nameEl.title = file.name;

      const sizeEl = document.createElement('span');
      sizeEl.className = 'file-size';
      sizeEl.textContent = formatBytes(file.size);

      const deleteBtn = document.createElement('button');
      deleteBtn.className = 'btn danger';
      deleteBtn.textContent = 'Delete';
      deleteBtn.addEventListener('click', () => deleteFile(file.name, row));

      row.appendChild(nameEl);
      row.appendChild(sizeEl);
      row.appendChild(deleteBtn);
      list.appendChild(row);
    }
  } catch {
    // keep existing list on network error
  }
}

async function deleteFile(filename, rowEl) {
  if (!confirm(`Delete "${filename}"?`)) return;

  try {
    const res = await fetch(`/api/files/${encodeURIComponent(filename)}`, { method: 'DELETE' });
    if (res.ok) {
      rowEl.remove();
      const list = document.getElementById('files-list');
      if (list.children.length === 0) {
        document.getElementById('files-empty').style.display = 'block';
      }
    } else {
      const data = await res.json().catch(() => ({}));
      alert('Delete failed: ' + (data.error || res.status));
    }
  } catch {
    alert('Network error — could not delete file.');
  }
}

// =============================================================================
// Download
// =============================================================================

function createJobCard(jobId, url) {
  const card = document.createElement('div');
  card.className = 'job-card';
  card.id = `job-${jobId}`;

  const urlEl = document.createElement('div');
  urlEl.className = 'job-url';
  urlEl.textContent = url;
  urlEl.title = url;

  const statusRow = document.createElement('div');
  statusRow.className = 'job-status-row';

  const statusText = document.createElement('span');
  statusText.className = 'job-status-text';
  statusText.textContent = 'Queued…';

  const speedText = document.createElement('span');
  speedText.className = 'job-speed';

  statusRow.appendChild(statusText);
  statusRow.appendChild(speedText);

  const track = document.createElement('div');
  track.className = 'progress-track';

  const fill = document.createElement('div');
  fill.className = 'progress-fill';

  track.appendChild(fill);
  card.appendChild(urlEl);
  card.appendChild(statusRow);
  card.appendChild(track);

  return { card, statusText, speedText, fill };
}

function updateJobCard(card, { statusText, speedText, fill }, eventType, payload) {
  if (eventType === 'progress') {
    const pct = isNaN(payload.percent) ? 0 : payload.percent;
    statusText.textContent = `Downloading… ${pct.toFixed(1)}%`;
    speedText.textContent = [payload.speed, formatEta(payload.eta)].filter(Boolean).join(' · ');
    fill.style.width = pct + '%';
  } else if (eventType === 'postprocessing') {
    statusText.textContent = 'Converting to MP3…';
    speedText.textContent = '';
    fill.style.width = '100%';
    card.classList.add('postprocessing');
  } else if (eventType === 'done') {
    statusText.textContent = payload.filename ? `Done · ${payload.filename}` : 'Done';
    speedText.textContent = '';
    fill.style.width = '100%';
    card.classList.remove('postprocessing');
    card.classList.add('done');
    setTimeout(() => card.remove(), 5000);
  } else if (eventType === 'error') {
    statusText.textContent = 'Error: ' + (payload.message || 'unknown');
    speedText.textContent = '';
    fill.style.width = '0%';
    card.classList.remove('postprocessing');
    card.classList.add('error');
  }
}

function subscribeToJob(jobId, card, els) {
  const source = new EventSource(`/api/download/${jobId}/progress`);

  source.addEventListener('progress', (e) => {
    updateJobCard(card, els, 'progress', JSON.parse(e.data));
  });
  source.addEventListener('postprocessing', (e) => {
    updateJobCard(card, els, 'postprocessing', JSON.parse(e.data));
  });
  source.addEventListener('done', (e) => {
    updateJobCard(card, els, 'done', JSON.parse(e.data));
    source.close();
    loadFiles();
  });
  source.addEventListener('error', (e) => {
    if (e.data) {
      updateJobCard(card, els, 'error', JSON.parse(e.data));
    } else {
      els.statusText.textContent = 'Connection lost — check server logs.';
    }
    source.close();
  });
}

async function restoreActiveJobs() {
  try {
    const res = await fetch('/api/jobs');
    if (!res.ok) return;
    const jobList = await res.json();
    for (const job of jobList) {
      if (job.status === 'done' || job.status === 'error') continue;
      const els = createJobCard(job.jobId, job.url);
      if (job.status === 'downloading') {
        updateJobCard(els.card, els, 'progress', { percent: job.percent, speed: job.speed, eta: job.eta });
      } else if (job.status === 'postprocessing') {
        updateJobCard(els.card, els, 'postprocessing', {});
      }
      document.getElementById('queue-panel').prepend(els.card);
      subscribeToJob(job.jobId, els.card, els);
    }
  } catch {
    // ignore — server may have restarted
  }
}

async function startDownload() {
  const input = document.getElementById('url-input');
  const btn = document.getElementById('download-btn');
  const url = input.value.trim();

  if (!url) return;

  btn.disabled = true;
  btn.textContent = 'Starting…';

  try {
    const res = await fetch('/api/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });

    const data = await res.json();

    if (!res.ok) {
      const msg = data.message || data.error || `Error ${res.status}`;
      alert(msg);
      return;
    }

    const { jobId } = data;
    input.value = '';

    const els = createJobCard(jobId, url);
    document.getElementById('queue-panel').prepend(els.card);
    subscribeToJob(jobId, els.card, els);

  } catch {
    alert('Network error — could not reach the server.');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Download';
  }
}

// =============================================================================
// Init
// =============================================================================

document.addEventListener('DOMContentLoaded', () => {
  const btn = document.getElementById('download-btn');
  const input = document.getElementById('url-input');

  btn.addEventListener('click', startDownload);

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') startDownload();
  });

  restoreActiveJobs();
  pollDevice();
  devicePollInterval = setInterval(pollDevice, 5000);
});
