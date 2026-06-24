require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const express = require('express');
const path = require('path');
const fs = require('fs/promises');
const { spawn } = require('child_process');
const { networkInterfaces } = require('os');

// =============================================================================
// Configuration
// =============================================================================

const PORT = process.env.PORT || 5185;
const MOUNT_PATH = process.env.MOUNT_PATH || '/mnt/sandisk';
const YTDLP = process.env.YTDLP || 'yt-dlp';
const FFMPEG = process.env.FFMPEG || 'ffmpeg';

const AUDIO_EXTENSIONS = new Set(['.mp3', '.wma', '.wav', '.ape', '.flac']);

// =============================================================================
// Logging
// =============================================================================

function timestamp() {
  return new Date().toISOString();
}

function log(level, ...args) {
  console.log(`[${timestamp()}] [${level.toUpperCase()}]`, ...args);
}

// =============================================================================
// Device helpers
// =============================================================================

async function getDeviceInfo() {
  try {
    const { exec } = require('child_process');
    const { promisify } = require('util');
    const execAsync = promisify(exec);

    const { stdout } = await execAsync(`df -B1 --output=source,size,used,avail ${MOUNT_PATH} 2>/dev/null`);
    const lines = stdout.trim().split('\n');
    if (lines.length < 2) return { mounted: false };

    const parts = lines[1].trim().split(/\s+/);
    const source = parts[0];

    // If df reports the root filesystem as the source, device isn't mounted
    if (source === '/dev/mapper/ubuntu--vg-ubuntu--lv' || source === 'overlay') {
      return { mounted: false };
    }

    return {
      mounted: true,
      totalBytes: parseInt(parts[1], 10),
      usedBytes: parseInt(parts[2], 10),
      freeBytes: parseInt(parts[3], 10),
    };
  } catch {
    return { mounted: false };
  }
}

// =============================================================================
// Download queue
// =============================================================================

const jobs = new Map();       // jobId -> job object
const subscribers = new Map(); // jobId -> Set<res>
const queue = [];
let activeJob = null;

function generateJobId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function broadcast(jobId, eventType, payload) {
  const subs = subscribers.get(jobId);
  if (!subs || subs.size === 0) return;
  const data = JSON.stringify(payload);
  for (const res of subs) {
    res.write(`event: ${eventType}\ndata: ${data}\n\n`);
  }
}

function enqueue(job) {
  jobs.set(job.jobId, job);
  queue.push(job);
  if (!activeJob) processNext();
}

function processNext() {
  if (queue.length === 0) {
    activeJob = null;
    return;
  }
  activeJob = queue.shift();
  runDownload(activeJob).finally(() => processNext());
}

function runDownload(job) {
  return new Promise((resolve) => {
    job.status = 'downloading';

    const args = [
      '--no-update',
      '--newline',
      '--progress',
      '--progress-template', 'download:%(progress.status)s %(progress._percent_str)s %(progress._speed_str)s %(progress.eta)s',
      '-x', '--audio-format', 'mp3', '--audio-quality', '0',
      '--ffmpeg-location', FFMPEG,
      '--output', path.join(MOUNT_PATH, '%(title)s.%(ext)s'),
      '--restrict-filenames',
      '--no-playlist',
      '--print', 'after_move:filepath',
      job.url,
    ];

    log('info', `Starting download: ${job.url}`);
    const child = spawn(YTDLP, args, { env: { ...process.env, HOME: process.env.HOME || '/root' } });

    let stdoutBuf = '';
    let stderrBuf = '';
    let lastStderr = '';

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString();
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop();

      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith(MOUNT_PATH)) {
          job.filename = path.basename(trimmed);
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString();
      const lines = stderrBuf.split('\n');
      stderrBuf = lines.pop();

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        if (trimmed.startsWith('download:')) {
          const parts = trimmed.slice(9).trim().split(/\s+/);
          const [status, percentStr, speed, etaStr] = parts;
          const percent = parseFloat(percentStr);

          if (status === 'finished' || status === 'postprocessing') {
            job.status = 'postprocessing';
            broadcast(job.jobId, 'postprocessing', { status: 'postprocessing' });
          } else if (!isNaN(percent)) {
            job.status = 'downloading';
            job.percent = percent;
            job.speed = speed || '';
            job.eta = parseInt(etaStr, 10) || 0;
            broadcast(job.jobId, 'progress', { percent, speed: speed || '', eta: job.eta });
          }
        } else {
          lastStderr = trimmed;
        }
      }
    });

    child.on('close', (code) => {
      if (code === 0) {
        job.status = 'done';
        job.percent = 100;
        log('info', `Download complete: ${job.filename || job.url}`);
        broadcast(job.jobId, 'done', { filename: job.filename || null });
      } else {
        job.status = 'error';
        job.error = lastStderr || 'yt-dlp exited with code ' + code;
        log('warn', `Download failed (${code}): ${job.error}`);
        broadcast(job.jobId, 'error', { message: job.error });
      }

      // Close all SSE connections for this job
      const subs = subscribers.get(job.jobId);
      if (subs) {
        for (const res of subs) res.end();
        subscribers.delete(job.jobId);
      }

      resolve();
    });

    child.on('error', (err) => {
      job.status = 'error';
      job.error = err.message;
      log('error', 'Failed to spawn yt-dlp:', err.message);
      broadcast(job.jobId, 'error', { message: err.message });

      const subs = subscribers.get(job.jobId);
      if (subs) {
        for (const res of subs) res.end();
        subscribers.delete(job.jobId);
      }

      resolve();
    });
  });
}

// =============================================================================
// Express
// =============================================================================

const app = express();
app.use(express.json());

const clientPath = path.join(__dirname, '..', 'client');
app.use(express.static(clientPath, {
  etag: false,
  lastModified: false,
  setHeaders: (res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  },
}));

// GET /api/device
app.get('/api/device', async (req, res) => {
  const info = await getDeviceInfo();
  res.json(info);
});

// GET /api/files
app.get('/api/files', async (req, res) => {
  const device = await getDeviceInfo();
  if (!device.mounted) {
    return res.status(503).json({ error: 'device_not_mounted' });
  }

  try {
    const entries = await fs.readdir(MOUNT_PATH, { withFileTypes: true });
    const files = [];

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (entry.name.startsWith('._')) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!AUDIO_EXTENSIONS.has(ext)) continue;

      try {
        const stat = await fs.stat(path.join(MOUNT_PATH, entry.name));
        files.push({ name: entry.name, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch {
        // skip unreadable files
      }
    }

    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    res.json(files);
  } catch (err) {
    log('error', 'Failed to read device:', err.message);
    res.status(500).json({ error: 'read_failed' });
  }
});

// DELETE /api/files/:filename
app.delete('/api/files/:filename', async (req, res) => {
  const { filename } = req.params;

  if (filename.includes('/') || filename.includes('..') || filename.includes('\0')) {
    return res.status(400).json({ error: 'invalid_filename' });
  }

  const ext = path.extname(filename).toLowerCase();
  if (!AUDIO_EXTENSIONS.has(ext)) {
    return res.status(400).json({ error: 'not_an_audio_file' });
  }

  const device = await getDeviceInfo();
  if (!device.mounted) {
    return res.status(503).json({ error: 'device_not_mounted' });
  }

  const fullPath = path.join(MOUNT_PATH, filename);

  try {
    await fs.access(fullPath);
  } catch {
    return res.status(404).json({ error: 'not_found' });
  }

  try {
    await fs.unlink(fullPath);
    log('info', `Deleted: ${filename}`);
    res.json({ ok: true });
  } catch (err) {
    log('error', 'Failed to delete:', err.message);
    res.status(500).json({ error: 'delete_failed' });
  }
});

// POST /api/download
app.post('/api/download', async (req, res) => {
  const { url } = req.body || {};
  if (!url || typeof url !== 'string' || !url.trim()) {
    return res.status(400).json({ error: 'url_required' });
  }

  const device = await getDeviceInfo();
  if (!device.mounted) {
    return res.status(503).json({ error: 'device_not_mounted', message: 'Plug in the x20 and try again.' });
  }

  const jobId = generateJobId();
  const job = {
    jobId,
    url: url.trim(),
    status: 'queued',
    percent: 0,
    speed: '',
    eta: 0,
    filename: null,
    error: null,
    createdAt: Date.now(),
  };

  enqueue(job);
  log('info', `Queued job ${jobId}: ${url.trim()}`);
  res.status(202).json({ jobId, status: 'queued' });
});

// GET /api/download/:jobId
app.get('/api/download/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'not_found' });
  res.json(job);
});

// GET /api/download/:jobId/progress  (SSE)
app.get('/api/download/:jobId/progress', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'not_found' });

  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();

  // If job is already done, send final event immediately
  if (job.status === 'done') {
    res.write(`event: done\ndata: ${JSON.stringify({ filename: job.filename })}\n\n`);
    return res.end();
  }
  if (job.status === 'error') {
    res.write(`event: error\ndata: ${JSON.stringify({ message: job.error })}\n\n`);
    return res.end();
  }

  // Send current state immediately so the client has something to show
  if (job.status === 'downloading') {
    res.write(`event: progress\ndata: ${JSON.stringify({ percent: job.percent, speed: job.speed, eta: job.eta })}\n\n`);
  }

  if (!subscribers.has(job.jobId)) subscribers.set(job.jobId, new Set());
  subscribers.get(job.jobId).add(res);

  req.on('close', () => {
    const subs = subscribers.get(job.jobId);
    if (subs) subs.delete(res);
  });
});

// GET /api/jobs
app.get('/api/jobs', (req, res) => {
  const result = [];
  for (const job of jobs.values()) {
    result.push({
      jobId: job.jobId,
      url: job.url,
      status: job.status,
      percent: job.percent,
      speed: job.speed,
      eta: job.eta,
      filename: job.filename,
      error: job.error,
      createdAt: job.createdAt,
    });
  }
  result.sort((a, b) => b.createdAt - a.createdAt);
  res.json(result);
});

// =============================================================================
// Start
// =============================================================================

app.listen(PORT, '0.0.0.0', () => {
  log('info', `swim listening on port ${PORT}`);
  log('info', `Device mount: ${MOUNT_PATH}`);
  log('info', `yt-dlp: ${YTDLP}`);

  const nets = networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        log('info', `Access: http://${net.address}:${PORT}`);
      }
    }
  }
});
