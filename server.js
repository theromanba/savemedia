'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AppError, validateUrlSyntax, safeFilename } = require('./src/security');
const { probe, availableFormats, makeThumbnail, convert, ADAPTERS } = require('./src/media');

const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_SOURCE_BYTES = Number(process.env.MAX_SOURCE_MB || 200) * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = Number(process.env.DOWNLOAD_TIMEOUT_MS || 120_000);
const PROCESS_TIMEOUT_MS = Number(process.env.PROCESS_TIMEOUT_MS || 300_000);
const MEDIA_TTL_MS = Number(process.env.MEDIA_TTL_MINUTES || 30) * 60_000;
const TOKEN_TTL_MS = Number(process.env.DOWNLOAD_TOKEN_TTL_MINUTES || 15) * 60_000;
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT_JOBS || 2);
const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE_SOURCES_FOR_TESTS === '1'; // tests only, never production
const CORS_ORIGINS = (process.env.CORS_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
const TMP_DIR = process.env.TMP_DIR || path.join(__dirname, 'tmp');
fs.mkdirSync(TMP_DIR, { recursive: true });

const mediaStore = new Map(); // mediaId -> record
const jobStore = new Map();   // jobId -> record
const tokenStore = new Map(); // token -> jobId
let runningJobs = 0;
const jobQueue = [];

const id = () => crypto.randomBytes(24).toString('base64url');
const tmpFile = ext => path.join(TMP_DIR, `${crypto.randomBytes(16).toString('hex')}.${ext}`);

// ---------- rate limiting (in-memory; use a shared store when scaling out) ----------
const rateBuckets = new Map();
function rateLimit(req, key, limit, windowMs) {
  const ip = req.socket.remoteAddress || 'unknown';
  const k = `${key}:${ip}`, now = Date.now();
  const arr = (rateBuckets.get(k) || []).filter(t => now - t < windowMs);
  if (arr.length >= limit) throw new AppError(429, 'RATE_LIMITED', 'Too many requests. Please wait a moment and try again.');
  arr.push(now); rateBuckets.set(k, arr);
}

// ---------- helpers ----------
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 16_384) { reject(new AppError(413,'TOO_LARGE','Request too large.')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch { reject(new AppError(400,'INVALID_JSON','Please enter a valid media URL.')); } });
    req.on('error', reject);
  });
}
function titleFromUrl(url) {
  try {
    const name = decodeURIComponent(path.posix.basename(new URL(url).pathname)).replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[-_]+/g, ' ').trim();
    return name ? name.slice(0, 120) : 'Untitled media';
  } catch { return 'Untitled media'; }
}
async function deleteQuiet(p) { if (p) await fs.promises.unlink(p).catch(() => {}); }

async function cleanupExpired() {
  const now = Date.now();
  for (const [mid, m] of mediaStore) if (m.expiresAt < now) { mediaStore.delete(mid); await deleteQuiet(m.sourcePath); await deleteQuiet(m.thumbnailPath); }
  for (const [jid, j] of jobStore) if (j.expiresAt < now && j.status !== 'processing') {
    jobStore.delete(jid); if (j.token) tokenStore.delete(j.token); await deleteQuiet(j.outputPath);
  }
}
setInterval(cleanupExpired, 60_000).unref();

// ---------- job queue ----------
function pumpQueue() {
  while (runningJobs < MAX_CONCURRENT && jobQueue.length) {
    const job = jobQueue.shift();
    if (job.status !== 'queued') continue;
    runningJobs++;
    runJob(job).finally(() => { runningJobs--; pumpQueue(); });
  }
}
async function runJob(job) {
  job.status = 'processing'; job.progress = 1;
  try {
    const media = mediaStore.get(job.mediaId);
    if (!media || media.expiresAt < Date.now()) throw new AppError(410, 'EXPIRED', 'This download has expired. Please analyze the URL again.');
    const result = await convert(media.sourcePath, job.outputPath, job.format, media.meta,
      { timeoutMs: PROCESS_TIMEOUT_MS, onProgress: p => { job.progress = p; } });
    job.sizeBytes = result.sizeBytes;
    job.token = id(); tokenStore.set(job.token, job.id);
    job.status = 'done'; job.progress = 100;
    job.expiresAt = Date.now() + TOKEN_TTL_MS;
  } catch (e) {
    job.status = 'failed'; job.error = e instanceof AppError ? e.message : 'Something went wrong while preparing your file. Please try again.';
    await deleteQuiet(job.outputPath);
  }
}

// ---------- API ----------
async function createMediaRecord(res, sourcePath, { title, sourceHost, sizeBytes }) {
  const meta = await probe(sourcePath);
  const formats = availableFormats(meta);
  if (!formats.length) {
    await deleteQuiet(sourcePath);
    throw new AppError(422, 'NO_FORMATS',
      meta.hasVideo && !meta.hasAudio
        ? 'This video is below 360p and has no audio stream, so no supported format is available.'
        : 'No supported format is available for this media.');
  }
  const mediaId = id();
  let thumbnailPath = null;
  if (meta.hasVideo) { const t = tmpFile('jpg'); if (await makeThumbnail(sourcePath, t)) thumbnailPath = t; else await deleteQuiet(t); }
  const record = { id: mediaId, sourcePath, thumbnailPath, meta, formats, title, sourceHost, sizeBytes, expiresAt: Date.now() + MEDIA_TTL_MS };
  mediaStore.set(mediaId, record);
  sendJson(res, 200, {
    success: true, mediaId, title, source: sourceHost,
    durationSeconds: meta.durationSeconds, width: meta.width, height: meta.height,
    hasVideo: meta.hasVideo, hasAudio: meta.hasAudio, sizeBytes,
    thumbnailUrl: thumbnailPath ? `/api/media/${mediaId}/thumbnail` : null,
    formats,
    limitations: [
      ...(meta.hasVideo && meta.height < 720 ? ['720p is not offered because the source is below 720p (we do not upscale).'] : []),
      ...(!meta.hasAudio ? ['MP3 is not offered because this media has no audio stream.'] : [])
    ]
  });
}

async function handleAnalyze(req, res) {
  rateLimit(req, 'analyze', 10, 10 * 60_000);
  const { url: rawUrl } = await readJson(req);
  const url = validateUrlSyntax(rawUrl);
  const adapter = ADAPTERS.find(a => a.canHandle(url));
  if (!adapter) throw new AppError(422, 'UNSUPPORTED_SOURCE', 'This source is not currently supported.');
  const sourcePath = tmpFile('src');
  try {
    const fetched = await adapter.fetchToTemp(url, sourcePath,
      { maxBytes: MAX_SOURCE_BYTES, timeoutMs: DOWNLOAD_TIMEOUT_MS, allowPrivate: ALLOW_PRIVATE });
    await createMediaRecord(res, sourcePath, {
      title: titleFromUrl(fetched.finalUrl), sourceHost: new URL(fetched.finalUrl).hostname, sizeBytes: fetched.bytes
    });
  } catch (e) { await deleteQuiet(sourcePath); throw e; }
}

// Built-in sample so anyone can try the full pipeline without a URL handy.
async function handleAnalyzeSample(req, res) {
  rateLimit(req, 'analyze', 10, 10 * 60_000);
  const samplePath = path.join(__dirname, 'public', 'sample.mp4');
  const sourcePath = tmpFile('src');
  try {
    await fs.promises.copyFile(samplePath, sourcePath);
    const { size } = await fs.promises.stat(sourcePath);
    await createMediaRecord(res, sourcePath, { title: 'SaveMedia sample video', sourceHost: 'built-in sample', sizeBytes: size });
  } catch (e) { await deleteQuiet(sourcePath); throw e; }
}

async function handlePrepare(req, res) {
  rateLimit(req, 'prepare', 20, 10 * 60_000);
  const body = await readJson(req);
  const media = mediaStore.get(String(body.mediaId || ''));
  if (!media || media.expiresAt < Date.now())
    throw new AppError(410, 'EXPIRED', 'This download has expired. Please analyze the URL again.');
  const format = media.formats.find(f => f.format === body.format && f.quality === body.quality);
  if (!format) throw new AppError(422, 'QUALITY_UNAVAILABLE', 'The selected quality is not available for this media.');
  const job = {
    id: id(), mediaId: media.id, format, status: 'queued', progress: 0,
    outputPath: tmpFile(format.format), token: null, sizeBytes: null, error: null,
    filename: safeFilename(media.title, format.format), expiresAt: Date.now() + MEDIA_TTL_MS
  };
  jobStore.set(job.id, job); jobQueue.push(job); pumpQueue();
  sendJson(res, 202, { success: true, jobId: job.id, status: job.status });
}

function handleStatus(req, res, jobId) {
  const job = jobStore.get(jobId);
  if (!job) throw new AppError(404, 'JOB_NOT_FOUND', 'This download has expired. Please analyze the URL again.');
  sendJson(res, 200, {
    success: true, jobId: job.id, status: job.status, progress: job.progress,
    format: job.format.format, quality: job.format.quality, sizeBytes: job.sizeBytes,
    downloadUrl: job.status === 'done' && job.token ? `/api/download/file/${job.token}` : null,
    error: job.error
  });
}

async function handleFile(req, res, token) {
  const jobId = tokenStore.get(token);
  const job = jobId && jobStore.get(jobId);
  if (!job || job.status !== 'done' || job.expiresAt < Date.now()) {
    if (job) { tokenStore.delete(token); }
    throw new AppError(410, 'EXPIRED', 'This download has expired. Please analyze the URL again.');
  }
  const stat = await fs.promises.stat(job.outputPath).catch(() => null);
  if (!stat) throw new AppError(410, 'EXPIRED', 'This download has expired. Please analyze the URL again.');
  // One-time token: invalidate before streaming so it cannot be reused.
  tokenStore.delete(token); job.token = null;
  res.writeHead(200, {
    'Content-Type': job.format.format === 'mp4' ? 'video/mp4' : 'audio/mpeg',
    'Content-Length': stat.size,
    'Content-Disposition': `attachment; filename="${job.filename}"`,
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'
  });
  const stream = fs.createReadStream(job.outputPath);
  stream.pipe(res);
  stream.on('close', async () => { await deleteQuiet(job.outputPath); jobStore.delete(job.id); }); // cleanup after download
  res.on('close', () => stream.destroy());
}

// ---------- static / SEO ----------
const PUBLIC_DIR = path.join(__dirname, 'public');
const STATIC = {
  '/': ['index.html','text/html; charset=utf-8'],
  '/about': ['about.html','text/html; charset=utf-8'],
  '/contact': ['contact.html','text/html; charset=utf-8'],
  '/privacy': ['privacy.html','text/html; charset=utf-8'],
  '/terms': ['terms.html','text/html; charset=utf-8'],
  '/styles.css': ['styles.css','text/css; charset=utf-8'],
  '/app.js': ['app.js','text/javascript; charset=utf-8']
};
function baseUrl(req) { return PUBLIC_BASE_URL || `http://${req.headers.host || 'localhost'}`; }

const server = http.createServer(async (req, res) => {
  try {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'");
    const reqOrigin = req.headers.origin;
    if (reqOrigin && CORS_ORIGINS.includes(reqOrigin)) {
      res.setHeader('Access-Control-Allow-Origin', reqOrigin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    const { pathname } = new URL(req.url, 'http://internal');

    if (req.method === 'POST' && pathname === '/api/analyze') return await handleAnalyze(req, res);
    if (req.method === 'POST' && pathname === '/api/analyze/sample') return await handleAnalyzeSample(req, res);
    if (req.method === 'POST' && pathname === '/api/download/prepare') return await handlePrepare(req, res);
    let m;
    if (req.method === 'GET' && (m = pathname.match(/^\/api\/download\/status\/([\w-]+)$/))) return handleStatus(req, res, m[1]);
    if (req.method === 'GET' && (m = pathname.match(/^\/api\/download\/file\/([\w-]+)$/))) return await handleFile(req, res, m[1]);
    if (req.method === 'GET' && (m = pathname.match(/^\/api\/media\/([\w-]+)\/thumbnail$/))) {
      const media = mediaStore.get(m[1]);
      if (!media?.thumbnailPath || media.expiresAt < Date.now()) throw new AppError(404,'NOT_FOUND','Not found.');
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=300' });
      return fs.createReadStream(media.thumbnailPath).pipe(res);
    }
    if (req.method === 'GET' && pathname === '/healthz') return sendJson(res, 200, { ok: true });
    if (req.method === 'GET' && pathname === '/robots.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end(`User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${baseUrl(req)}/sitemap.xml\n`);
    }
    if (req.method === 'GET' && pathname === '/sitemap.xml') {
      const urls = ['/','/about','/contact','/privacy','/terms'].map(p => `  <url><loc>${baseUrl(req)}${p}</loc></url>`).join('\n');
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      return res.end(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`);
    }
    if (req.method === 'GET' && STATIC[pathname]) {
      const [file, type] = STATIC[pathname];
      const data = await fs.promises.readFile(path.join(PUBLIC_DIR, file));
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': file.endsWith('.html') ? 'no-cache' : 'public, max-age=3600' });
      return res.end(data);
    }
    throw new AppError(404, 'NOT_FOUND', 'Page not found.');
  } catch (e) {
    if (res.headersSent) return res.destroy();
    const status = e instanceof AppError ? e.status : 500;
    sendJson(res, status, { success: false, error: e instanceof AppError ? e.message : 'Something went wrong. Please try again.', code: e instanceof AppError ? e.code : 'INTERNAL' });
    if (!(e instanceof AppError)) console.error(e);
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, () => console.log(`SaveMedia listening on http://${HOST}:${PORT}`));
}
module.exports = { server };
