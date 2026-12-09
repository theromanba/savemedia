'use strict';
const $ = id => document.getElementById(id);
// Set this to the backend origin when the frontend is hosted separately
// (e.g. Cloudflare Pages frontend + Render backend). Empty = same origin.
const API_BASE = window.SAVEMEDIA_API_BASE || '';
let currentMedia = null;
let pollTimer = null;
let readyDownloadUrl = null;

function fmtDuration(s) {
  if (!s) return null;
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60;
  return h ? `${h}:${String(m).padStart(2,'0')}:${String(sec).padStart(2,'0')}` : `${m}:${String(sec).padStart(2,'0')}`;
}
function fmtSize(bytes) {
  if (!bytes) return null;
  const units = ['B','KB','MB','GB']; let i = 0;
  while (bytes >= 1024 && i < units.length - 1) { bytes /= 1024; i++; }
  return `${bytes.toFixed(i ? 1 : 0)} ${units[i]}`;
}
function showError(msg) { const e = $('error'); e.textContent = msg; e.hidden = !msg; }

async function api(path, options) {
  let res;
  try { res = await fetch(API_BASE + path, options); }
  catch { throw new Error('Connection interrupted. Please try again.'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) throw new Error(data.error || 'Something went wrong. Please try again.');
  return data;
}

$('fetch-form').addEventListener('submit', async ev => {
  ev.preventDefault();
  const url = $('url-input').value.trim();
  showError(''); $('result').hidden = true;
  if (!url) return showError('Please enter a valid media URL.');
  $('loading').hidden = false; $('fetch-btn').disabled = true;
  try {
    currentMedia = await api('/api/analyze', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url })
    });
    renderResult(currentMedia);
  } catch (e) { showError(e.message); }
  finally { $('loading').hidden = true; $('fetch-btn').disabled = false; }
});

$('sample-btn').addEventListener('click', async () => {
  showError(''); $('result').hidden = true;
  $('loading').hidden = false; $('sample-btn').disabled = true;
  try {
    currentMedia = await api('/api/analyze/sample', { method: 'POST' });
    renderResult(currentMedia);
  } catch (e) { showError(e.message); }
  finally { $('loading').hidden = true; $('sample-btn').disabled = false; }
});

function renderResult(media) {
  $('media-title').textContent = media.title;
  const bits = [media.source, fmtDuration(media.durationSeconds),
    media.width && media.height ? `${media.width}×${media.height}` : null,
    fmtSize(media.sizeBytes)].filter(Boolean);
  $('media-meta').textContent = bits.join('  ·  ');
  $('limitations').textContent = (media.limitations || []).join(' ');
  const thumb = $('thumb');
  if (media.thumbnailUrl) { thumb.src = API_BASE + media.thumbnailUrl; thumb.hidden = false; } else thumb.hidden = true;

  const groups = $('format-groups'); groups.innerHTML = '';
  for (const [type, heading] of [['video','VIDEO'], ['audio','AUDIO']]) {
    const options = media.formats.filter(f => f.type === type);
    if (!options.length) continue;
    const section = document.createElement('div'); section.className = 'format-group';
    const h = document.createElement('h3'); h.textContent = heading; section.appendChild(h);
    options.forEach((f, i) => {
      const label = document.createElement('label'); label.className = 'format-option';
      const radio = document.createElement('input');
      radio.type = 'radio'; radio.name = 'format'; radio.value = f.id;
      if (type === 'video' && i === options.length - 1) radio.checked = true;
      if (!media.formats.some(x => x.type === 'video') && type === 'audio' && i === 0) radio.checked = true;
      const name = document.createElement('span'); name.textContent = f.label;
      label.append(radio, name);
      if (f.estimatedSizeBytes) {
        const size = document.createElement('span'); size.className = 'size';
        size.textContent = '≈ ' + fmtSize(f.estimatedSizeBytes); label.appendChild(size);
      }
      section.appendChild(label);
    });
    groups.appendChild(section);
  }
  $('result').hidden = false;
  $('result').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function selectedFormat() {
  const checked = document.querySelector('input[name="format"]:checked');
  return checked && currentMedia ? currentMedia.formats.find(f => f.id === checked.value) : null;
}

$('download-btn').addEventListener('click', async () => {
  const format = selectedFormat();
  if (!format) return showError('Please select a format first.');
  readyDownloadUrl = null;
  $('modal-title').textContent = 'Preparing your file…';
  $('modal-format').textContent = format.format.toUpperCase();
  $('modal-quality').textContent = format.quality;
  $('modal-size-row').hidden = !format.estimatedSizeBytes;
  if (format.estimatedSizeBytes) $('modal-size').textContent = '≈ ' + fmtSize(format.estimatedSizeBytes);
  $('modal-error').hidden = true;
  $('modal-status').textContent = 'Converting on the server…';
  $('progress-bar').style.width = '2%';
  $('modal-download').disabled = true;
  $('modal-backdrop').hidden = false;
  $('modal-cancel').focus();
  try {
    const { jobId } = await api('/api/download/prepare', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaId: currentMedia.mediaId, format: format.format, quality: format.quality })
    });
    pollJob(jobId);
  } catch (e) { modalFail(e.message); }
});

function pollJob(jobId) {
  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    try {
      const job = await api(`/api/download/status/${jobId}`);
      $('progress-bar').style.width = Math.max(2, job.progress || 0) + '%';
      if (job.status === 'done') {
        clearInterval(pollTimer);
        readyDownloadUrl = API_BASE + job.downloadUrl;
        $('modal-title').textContent = 'Your file is ready';
        $('modal-status').textContent = 'Conversion complete.';
        if (job.sizeBytes) { $('modal-size-row').hidden = false; $('modal-size').textContent = fmtSize(job.sizeBytes); }
        $('modal-download').disabled = false;
        $('modal-download').focus();
      } else if (job.status === 'failed') {
        clearInterval(pollTimer);
        modalFail(job.error || 'Something went wrong while preparing your file. Please try again.');
      } else {
        $('modal-status').textContent = job.status === 'queued' ? 'Waiting in queue…' : `Converting… ${job.progress || 0}%`;
      }
    } catch (e) { clearInterval(pollTimer); modalFail(e.message); }
  }, 800);
}

function modalFail(msg) {
  $('modal-title').textContent = 'Something went wrong';
  $('modal-status').textContent = '';
  const e = $('modal-error'); e.textContent = msg; e.hidden = false;
  $('modal-download').disabled = true;
}

function closeModal() { clearInterval(pollTimer); $('modal-backdrop').hidden = true; }
$('modal-cancel').addEventListener('click', closeModal);
$('modal-backdrop').addEventListener('click', ev => { if (ev.target === ev.currentTarget) closeModal(); });
document.addEventListener('keydown', ev => { if (ev.key === 'Escape' && !$('modal-backdrop').hidden) closeModal(); });

$('modal-download').addEventListener('click', () => {
  if (!readyDownloadUrl) return;
  const a = document.createElement('a');
  a.href = readyDownloadUrl; a.download = '';
  document.body.appendChild(a); a.click(); a.remove();
  $('modal-status').textContent = 'Download started. The link expires after one use.';
  $('modal-download').disabled = true;
  setTimeout(closeModal, 1200);
});
