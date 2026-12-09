'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const { AppError, safeDownload } = require('./security');

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';

function runCapture(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { shell: false });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('timeout')); }, timeoutMs);
    child.stdout.on('data', d => { out += d; if (out.length > 2_000_000) child.kill('SIGKILL'); });
    child.stderr.on('data', d => { err += d; if (err.length > 200_000) err = err.slice(-200_000); });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => { clearTimeout(timer); code === 0 ? resolve(out) : reject(new Error(err.slice(-500) || `exit ${code}`)); });
  });
}

async function probe(filePath) {
  let raw;
  try {
    raw = await runCapture(FFPROBE, ['-v','error','-show_streams','-show_format','-of','json', filePath], 30_000);
  } catch { throw new AppError(422, 'UNSUPPORTED_MEDIA', 'That file does not appear to be a supported media file.'); }
  const data = JSON.parse(raw);
  const streams = data.streams || [];
  const video = streams.find(s => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  const audio = streams.find(s => s.codec_type === 'audio');
  if (!video && !audio) throw new AppError(422, 'UNSUPPORTED_MEDIA', 'That file does not contain a supported audio or video stream.');
  return {
    durationSeconds: Number(data.format?.duration || video?.duration || audio?.duration || 0) || null,
    width: video?.width || null, height: video?.height || null,
    hasVideo: Boolean(video), hasAudio: Boolean(audio),
    videoCodec: video?.codec_name || null, audioCodec: audio?.codec_name || null
  };
}

/** Only genuinely producible options: never upscale, MP3 only with an audio stream. */
function availableFormats(meta) {
  const formats = [];
  if (meta.hasVideo && meta.height) {
    if (meta.height >= 360) formats.push({ id:'mp4-360', type:'video', format:'mp4', quality:'360p', label:'360p MP4', estimatedSizeBytes:null });
    if (meta.height >= 720) formats.push({ id:'mp4-720', type:'video', format:'mp4', quality:'720p', label:'720p MP4', estimatedSizeBytes:null });
  }
  if (meta.hasAudio) {
    for (const kbps of [128, 192]) formats.push({
      id:`mp3-${kbps}`, type:'audio', format:'mp3', quality:`${kbps} kbps`, label:`MP3 ${kbps} kbps`,
      estimatedSizeBytes: meta.durationSeconds ? Math.round(meta.durationSeconds * kbps * 1000 / 8) : null
    });
  }
  return formats;
}

async function makeThumbnail(sourcePath, destPath) {
  try {
    await runCapture(FFMPEG, ['-y','-ss','1','-i',sourcePath,'-frames:v','1','-vf','scale=480:-2','-q:v','4',destPath], 30_000);
    const st = await fs.promises.stat(destPath).catch(() => null);
    return Boolean(st && st.size > 0);
  } catch { return false; }
}

/** Convert with argument-array spawn (never a shell string). onProgress(0..100). */
function convert(sourcePath, destPath, format, meta, { timeoutMs, onProgress }) {
  return new Promise((resolve, reject) => {
    let args;
    if (format.format === 'mp4') {
      const h = format.quality === '720p' ? 720 : 360;
      args = ['-y','-i',sourcePath,'-map','0:v:0', ...(meta.hasAudio ? ['-map','0:a:0'] : []),
        '-vf',`scale=-2:${h}:flags=lanczos`, '-c:v','libx264','-preset','veryfast','-crf','23','-pix_fmt','yuv420p',
        ...(meta.hasAudio ? ['-c:a','aac','-b:a','128k'] : ['-an']),
        '-movflags','+faststart','-progress','pipe:1','-nostats', destPath];
    } else {
      const kbps = format.quality.startsWith('192') ? '192k' : '128k';
      args = ['-y','-i',sourcePath,'-vn','-map','0:a:0','-c:a','libmp3lame','-b:a',kbps,'-progress','pipe:1','-nostats', destPath];
    }
    const child = spawn(FFMPEG, args, { shell: false });
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', d => {
      const m = String(d).match(/out_time_ms=(\d+)/g);
      if (m && meta.durationSeconds && onProgress) {
        const last = Number(m[m.length - 1].split('=')[1]) / 1e6;
        onProgress(Math.max(0, Math.min(99, Math.round(last / meta.durationSeconds * 100))));
      }
    });
    child.stderr.on('data', d => { err += d; if (err.length > 200_000) err = err.slice(-200_000); });
    child.on('error', () => { clearTimeout(timer); reject(new AppError(500,'PROCESSING_ERROR','Something went wrong while preparing your file. Please try again.')); });
    child.on('close', async code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new AppError(500,'PROCESSING_ERROR','Something went wrong while preparing your file. Please try again.'));
      try {
        const out = await probe(destPath); // validate output before offering it
        if (format.format === 'mp4' && !out.hasVideo) throw new Error('no video in output');
        if (format.format === 'mp3' && !out.hasAudio) throw new Error('no audio in output');
        const st = await fs.promises.stat(destPath);
        if (!st.size) throw new Error('empty output');
        resolve({ sizeBytes: st.size, outputMeta: out });
      } catch { reject(new AppError(500,'PROCESSING_ERROR','Something went wrong while preparing your file. Please try again.')); }
    });
  });
}

/**
 * Source-adapter interface. New authorized integrations (official APIs etc.)
 * implement the same shape and register in ADAPTERS without touching routes.
 */
const DirectMediaAdapter = {
  name: 'direct-media-url',
  canHandle(url) { return ['http:','https:'].includes(url.protocol); },
  async fetchToTemp(url, destPath, opts) { return safeDownload(url.toString(), destPath, opts); }
};
const ADAPTERS = [DirectMediaAdapter];

module.exports = { probe, availableFormats, makeThumbnail, convert, ADAPTERS };
