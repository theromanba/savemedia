'use strict';
const dns = require('dns').promises;
const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');

class AppError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

// Platforms whose pages are not direct authorized downloads. We never scrape
// or bypass their restrictions; users must supply a direct file URL they own
// or have permission to download.
const BLOCKED_PLATFORM_HOSTS = [
  'youtube.com','youtu.be','instagram.com','tiktok.com','facebook.com','fb.watch',
  'x.com','twitter.com','vimeo.com','dailymotion.com','twitch.tv','reddit.com',
  'soundcloud.com','spotify.com','netflix.com','primevideo.com','hotstar.com'
];

function isPrivateIPv4(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some(n => Number.isNaN(n) || n < 0 || n > 255)) return true;
  const [a,b] = p;
  return a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) || (a === 192 && b === 88) || (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19 || b === 51)) ||
    (a === 203 && b === 0) || a >= 224;
}
function isPrivateIP(ip) {
  if (net.isIPv4(ip)) return isPrivateIPv4(ip);
  if (net.isIPv6(ip)) {
    const s = ip.toLowerCase();
    if (s === '::1' || s === '::') return true;
    if (s.startsWith('::ffff:')) { const v4 = s.slice(7); return net.isIPv4(v4) ? isPrivateIPv4(v4) : true; }
    const first = parseInt(s.split(':')[0] || '0', 16);
    return (first & 0xffc0) === 0xfe80 || (first & 0xfe00) === 0xfc00 || (first & 0xff00) === 0xff00 || s.startsWith('2001:db8');
  }
  return true;
}

function validateUrlSyntax(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2048)
    throw new AppError(400, 'INVALID_URL', 'Please enter a valid media URL.');
  let url;
  try { url = new URL(raw.trim()); } catch { throw new AppError(400, 'INVALID_URL', 'Please enter a valid media URL.'); }
  if (!['http:','https:'].includes(url.protocol))
    throw new AppError(400, 'INVALID_URL', 'Please enter a valid media URL.');
  if (url.username || url.password)
    throw new AppError(400, 'INVALID_URL', 'URLs with embedded credentials are not accepted.');
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal'))
    throw new AppError(400, 'SSRF_BLOCKED', 'This source is not currently supported.');
  if (BLOCKED_PLATFORM_HOSTS.some(h => host === h || host.endsWith('.' + h)))
    throw new AppError(422, 'UNSUPPORTED_SOURCE',
      'This source is not currently supported. SaveMedia only processes direct media file URLs that you own or have permission to download — it does not bypass platform restrictions.');
  return url;
}

async function resolvePublic(url, allowPrivate) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addresses;
  if (net.isIP(host)) addresses = [{ address: host, family: net.isIP(host) }];
  else {
    try { addresses = await dns.lookup(host, { all: true, verbatim: true }); }
    catch { throw new AppError(422, 'SOURCE_UNREACHABLE', 'We could not reach that source. Please check the URL and try again.'); }
  }
  if (!addresses.length) throw new AppError(422, 'SOURCE_UNREACHABLE', 'We could not reach that source. Please check the URL and try again.');
  // Every resolved address must be public; connecting to the validated IP
  // (with Host/SNI set to the hostname) prevents DNS-rebinding TOCTOU.
  if (!allowPrivate && addresses.some(a => isPrivateIP(a.address)))
    throw new AppError(400, 'SSRF_BLOCKED', 'This source is not currently supported.');
  return addresses[0];
}

function requestOnce(url, target, timeoutMs) {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const lib = isHttps ? https : http;
    const hostHeader = url.port ? `${url.hostname}:${url.port}` : url.hostname;
    const req = lib.request({
      host: target.address, family: target.family,
      port: url.port ? Number(url.port) : (isHttps ? 443 : 80),
      path: url.pathname + url.search, method: 'GET',
      headers: { Host: hostHeader, 'User-Agent': 'SaveMedia/1.0 (+authorized-media-downloader)', Accept: 'video/*,audio/*,application/octet-stream', 'Accept-Encoding': 'identity' },
      ...(isHttps ? { servername: net.isIP(url.hostname) ? undefined : url.hostname, rejectUnauthorized: true } : {}),
      timeout: timeoutMs
    }, resolve);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

const ALLOWED_CONTENT_TYPES = /^(video\/|audio\/|application\/octet-stream|binary\/octet-stream)/i;

/** Download a direct media URL to destPath with SSRF, redirect, size and type checks. */
async function safeDownload(rawUrl, destPath, { maxBytes, timeoutMs, allowPrivate = false }) {
  let url = validateUrlSyntax(rawUrl);
  for (let hop = 0; hop <= 5; hop++) {
    const target = await resolvePublic(url, allowPrivate);
    let res;
    try { res = await requestOnce(url, target, timeoutMs); }
    catch { throw new AppError(422, 'SOURCE_UNREACHABLE', 'Connection interrupted. Please try again.'); }
    if ([301,302,303,307,308].includes(res.statusCode)) {
      const loc = res.headers.location; res.resume();
      if (!loc || hop === 5) throw new AppError(422, 'SOURCE_UNREACHABLE', 'Connection interrupted. Please try again.');
      url = validateUrlSyntax(new URL(loc, url).toString()); // re-validate every redirect
      continue;
    }
    if (res.statusCode === 401 || res.statusCode === 403) { res.resume(); throw new AppError(403, 'AUTHORIZATION_REQUIRED', 'We cannot download this content without the required authorization.'); }
    if (res.statusCode === 404 || res.statusCode === 410) { res.resume(); throw new AppError(404, 'MEDIA_NOT_FOUND', 'That media file was not found. Please check the URL.'); }
    if (res.statusCode !== 200) { res.resume(); throw new AppError(422, 'SOURCE_UNREACHABLE', 'Connection interrupted. Please try again.'); }
    const contentType = String(res.headers['content-type'] || '').split(';')[0].trim();
    if (contentType && !ALLOWED_CONTENT_TYPES.test(contentType)) {
      res.resume();
      throw new AppError(422, 'UNSUPPORTED_SOURCE',
        'This source is not currently supported. Please paste a direct media file URL (for example .mp4, .webm, .mp3) that you own or have permission to download.');
    }
    const declared = Number(res.headers['content-length'] || 0);
    if (declared > maxBytes) { res.resume(); throw new AppError(413, 'FILE_TOO_LARGE', 'This file is larger than the current size limit.'); }
    const result = await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(destPath, { flags: 'wx' });
      let bytes = 0; let settled = false;
      const timer = setTimeout(() => fail(new AppError(408, 'TIMEOUT', 'Processing timed out. Please try again.')), timeoutMs);
      function fail(e) { if (settled) return; settled = true; clearTimeout(timer); res.destroy(); out.destroy(); fs.unlink(destPath, () => reject(e)); }
      res.on('data', chunk => { bytes += chunk.length; if (bytes > maxBytes) fail(new AppError(413, 'FILE_TOO_LARGE', 'This file is larger than the current size limit.')); });
      res.on('error', () => fail(new AppError(422, 'SOURCE_UNREACHABLE', 'Connection interrupted. Please try again.')));
      out.on('error', () => fail(new AppError(500, 'PROCESSING_ERROR', 'Something went wrong while preparing your file. Please try again.')));
      out.on('finish', () => { if (settled) return; settled = true; clearTimeout(timer); resolve({ bytes, contentType, finalUrl: url.toString() }); });
      res.pipe(out);
    });
    if (result.bytes === 0) { await fs.promises.unlink(destPath).catch(() => {}); throw new AppError(422, 'MEDIA_NOT_FOUND', 'That media file was empty.'); }
    return result;
  }
  throw new AppError(422, 'SOURCE_UNREACHABLE', 'Connection interrupted. Please try again.');
}

function safeFilename(title, ext) {
  const base = String(title || 'savemedia').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').slice(0, 80) || 'savemedia';
  return `${base}.${ext}`;
}

module.exports = { AppError, validateUrlSyntax, isPrivateIP, safeDownload, safeFilename, BLOCKED_PLATFORM_HOSTS };
