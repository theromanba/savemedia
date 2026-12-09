# SaveMedia

A complete, working online media downloader + converter for **authorized** media:
paste a direct media file URL you own or have permission to download, fetch its
real formats, choose MP4 360p/720p or MP3 128/192 kbps, confirm in the popup,
and download the actual converted file.

- Zero npm dependencies — Node.js ≥18 built-ins + FFmpeg/ffprobe on the host.
- Only genuinely available formats are shown (no upscaling, no MP3 without an
  audio stream, no fake buttons).
- Platform pages (YouTube, Instagram, TikTok, …) are rejected with a clear
  message. SaveMedia never bypasses DRM, logins, paywalls, or platform
  restrictions, and never scrapes protected content.

## Run locally

Requirements: Node.js ≥18, `ffmpeg` and `ffprobe` on PATH.

```bash
npm start          # http://localhost:4173
npm test           # full end-to-end test suite (generates its own fixtures)
```

Configuration is via environment variables — see `.env.example`.

## How it works

1. `POST /api/analyze {url}` — validates the URL, SSRF-checks and downloads the
   direct media file to temporary storage, probes real streams with ffprobe,
   returns metadata + genuinely available formats.
2. `POST /api/download/prepare {mediaId, format, quality}` — queues an FFmpeg
   conversion job (concurrency-limited), returns a job ID.
3. `GET /api/download/status/:jobId` — progress, then a one-time secure
   download URL when done.
4. `GET /api/download/file/:token` — streams the file once, then deletes it.

Full details: [docs/API.md](docs/API.md) ·
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) ·
[docs/SECURITY.md](docs/SECURITY.md)

## Project layout

| Path | Purpose |
|---|---|
| `server.js` | HTTP server, routes, job queue, rate limiting, cleanup, SEO endpoints |
| `src/security.js` | URL validation, SSRF/DNS-rebinding-safe fetching, platform blocklist |
| `src/media.js` | ffprobe metadata, format detection, FFmpeg conversion, source adapters |
| `public/` | Frontend (home, about, contact, privacy, terms, CSS, JS) |
| `test/run-tests.js` | End-to-end tests with generated authorized fixtures |
| `Dockerfile` | Production container (Node + FFmpeg, non-root, healthcheck) |

## Adding a new authorized source

Implement an adapter with `canHandle(url)` + `fetchToTemp(url, destPath, opts)`
(only via official APIs / documented download endpoints / explicit user
authorization) and register it in `ADAPTERS` in `src/media.js`. Routes,
conversion, and delivery stay unchanged.

## Before public launch

- Replace `support@example.com` in `public/contact.html` with a real address.
- Set `PUBLIC_BASE_URL` to your domain (canonical/sitemap/robots).
- Put it behind HTTPS (reverse proxy or host TLS).
- Review ad-network publisher policies before enabling the disabled ad slot
  (`data-ad-slot="home-below-hero"` in `public/index.html`).
