/**
 * YouTube audio endpoint, a Vercel Function (zero-config `api/` folder) that is
 * also mounted by the self-hosted server (server/index.ts).
 *
 *   GET  /api/youtube                  → {"ok":true,"youtube":boolean}   (health)
 *   POST /api/youtube {"id":"<11 chars>"}
 *        → 200 audio stream (AAC/M4A ~128 kbit/s, ~4 MB per song; Opus/WebM as fallback) with headers
 *          X-Title (URI-encoded), X-Duration (s), X-Audio-Size (bytes, if known)
 *        → 4xx/5xx {"error":"…"}
 *
 * The browser decodes the audio, runs the analysis and (on request) encodes the
 * MP3 download itself, so this function only needs yt-dlp: no ffmpeg, little CPU.
 *
 * Bot checks: YouTube challenges many datacenter IPs ("Sign in to confirm you're
 * not a bot"). Converter sites get around this with pools of proxies; here
 * YTDLP_PROXY takes a comma-separated list and a blocked attempt is retried
 * through the next proxy (up to 3 attempts). YTDLP_COOKIES also helps.
 *
 * yt-dlp resolution: YTDLP_PATH if set; on Vercel (or YTDLP_AUTO_DOWNLOAD=1)
 * the official release binary is downloaded to /tmp on cold start and verified
 * against the release's SHA2-256SUMS (or YTDLP_SHA256 if pinned); else `yt-dlp` on PATH.
 *
 * Security: strict id validation (the URL is built here), argv-only spawn with
 * --no-config, same-origin enforcement, body/size/time/concurrency caps,
 * per-IP rate limiting, and fixed error messages (raw tool output is only logged).
 *
 * Only `node:` built-ins are imported, so the file deploys as-is on Vercel.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, rename, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// keep in sync with src/lib/ytid.ts and src/dsp/analyze.ts
const ID_RE = /^[A-Za-z0-9_-]{11}$/
const MIN_SECONDS = 3
const MAX_SECONDS = 20 * 60

const env = process.env
const int = (v: string | undefined, def: number, min: number, max: number) => {
  const n = Number.parseInt(v ?? '', 10)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def
}
const cfg = {
  maxBytes: 40 * 1024 * 1024,
  maxConcurrent: int(env.MAX_CONCURRENT, 4, 1, 64),
  rateLimitMax: int(env.RATE_LIMIT_MAX, 15, 1, 100_000),
  rateLimitWindowMs: 10 * 60_000,
  jobTimeoutMs: int(env.JOB_TIMEOUT_MS, 120_000, 10_000, 800_000),
  trustProxy: env.TRUST_PROXY === '1' || !!env.VERCEL,
  proxies: (env.YTDLP_PROXY ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter((p) => /^(https?|socks5h?|socks4a?):\/\/\S+$/i.test(p)),
  directFirst: env.YTDLP_DIRECT_FIRST === '1',
}

let proxyCursor = 0
/** Network routes to try, in order: proxies rotate between requests so load spreads over the pool. */
function routes(): (string | undefined)[] {
  const n = cfg.proxies.length
  if (!n) return [undefined]
  const start = proxyCursor++ % n
  const rotated = [...cfg.proxies.slice(start), ...cfg.proxies.slice(0, start)].slice(0, cfg.directFirst ? 2 : 3)
  return cfg.directFirst ? [undefined, ...rotated] : rotated
}

/** Failures another IP may not have: bot checks, HTTP 403/429, network errors. */
function retryable(stderr: string): boolean {
  const s = stderr.toLowerCase()
  return /not a bot|sign in to confirm|http error 403|http error 429|too many requests|timed out|connection (reset|refused)|unable to download|proxy/.test(s)
}

class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  if (res.headersSent) return void res.destroy()
  const data = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(data) })
  res.end(data)
}

// ---------------- yt-dlp binary ----------------

let ytdlpPromise: Promise<string> | null = null

async function fetchBytes(url: string, limit: number): Promise<Buffer> {
  const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(60_000) })
  if (!r.ok || !r.body) throw new Error(`download failed (${r.status}) for ${url}`)
  const chunks: Uint8Array[] = []
  let n = 0
  for await (const c of r.body as unknown as AsyncIterable<Uint8Array>) {
    n += c.length
    if (n > limit) throw new Error('download too large')
    chunks.push(c)
  }
  return Buffer.concat(chunks)
}

async function downloadYtdlp(): Promise<string> {
  if (process.platform !== 'linux') throw new Error('auto-download only supports Linux; set YTDLP_PATH')
  const asset = process.arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux'
  const version = env.YTDLP_VERSION || 'latest'
  if (version !== 'latest' && !/^\d{4}\.\d{2}\.\d{2}(\.\d+)?$/.test(version)) throw new Error('invalid YTDLP_VERSION')
  const base =
    version === 'latest'
      ? 'https://github.com/yt-dlp/yt-dlp/releases/latest/download'
      : `https://github.com/yt-dlp/yt-dlp/releases/download/${version}`
  const dest = join(tmpdir(), `keysong-${asset}-${version}`)
  try {
    await access(dest, constants.X_OK)
    return dest // warm instance
  } catch {
    /* not downloaded yet */
  }
  const [bin, sums] = await Promise.all([fetchBytes(`${base}/${asset}`, 200 * 1024 * 1024), fetchBytes(`${base}/SHA2-256SUMS`, 1024 * 1024)])
  const listed = sums
    .toString('utf8')
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .find((p) => p[1] === asset)?.[0]
  const expected = (env.YTDLP_SHA256 || listed || '').toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('no checksum for yt-dlp release')
  const actual = createHash('sha256').update(bin).digest('hex')
  if (actual !== expected) throw new Error('yt-dlp checksum mismatch')
  const part = `${dest}.${process.pid}.${Date.now()}.part`
  await writeFile(part, bin, { mode: 0o755 })
  await rename(part, dest)
  console.log(`[yt-dlp] installed ${asset} (${version}) to ${dest}`)
  return dest
}

function resolveYtdlp(): Promise<string> {
  if (env.YTDLP_PATH) return Promise.resolve(env.YTDLP_PATH)
  if (!env.VERCEL && env.YTDLP_AUTO_DOWNLOAD !== '1') return Promise.resolve('yt-dlp')
  ytdlpPromise ??= downloadYtdlp().catch((e) => {
    ytdlpPromise = null
    throw e
  })
  return ytdlpPromise
}

let cookiesPath: Promise<string | undefined> | null = null
/** YTDLP_COOKIES (file path) or YTDLP_COOKIES_BASE64 (file content, e.g. for Vercel env vars). */
function resolveCookies(): Promise<string | undefined> {
  cookiesPath ??= (async () => {
    if (env.YTDLP_COOKIES) return env.YTDLP_COOKIES
    if (!env.YTDLP_COOKIES_BASE64) return undefined
    const p = join(tmpdir(), 'keysong-cookies.txt')
    await writeFile(p, Buffer.from(env.YTDLP_COOKIES_BASE64, 'base64'), { mode: 0o600 })
    return p
  })()
  return cookiesPath
}

let healthCache: { at: number; ok: boolean } | null = null
async function youtubeAvailable(): Promise<boolean> {
  // On Vercel the binary is fetched lazily; don't trigger a download for a health check.
  if (env.VERCEL || env.YTDLP_AUTO_DOWNLOAD === '1') return true
  if (healthCache && Date.now() - healthCache.at < 60_000) return healthCache.ok
  const ok = await new Promise<boolean>((resolve) => {
    const p = spawn(env.YTDLP_PATH || 'yt-dlp', ['--version'], { stdio: 'ignore', shell: false })
    p.on('error', () => resolve(false))
    p.on('close', (c) => resolve(c === 0))
  })
  healthCache = { at: Date.now(), ok }
  return ok
}

// ---------------- request guards ----------------

const hits = new Map<string, { count: number; reset: number }>()
function rateLimited(ip: string): boolean {
  const now = Date.now()
  if (hits.size > 10_000) for (const [k, h] of hits) if (h.reset <= now) hits.delete(k)
  const h = hits.get(ip)
  if (!h || h.reset <= now) {
    hits.set(ip, { count: 1, reset: now + cfg.rateLimitWindowMs })
    return false
  }
  return ++h.count > cfg.rateLimitMax
}

function clientIp(req: IncomingMessage): string {
  if (cfg.trustProxy) {
    const xff = req.headers['x-forwarded-for']
    const first = (Array.isArray(xff) ? xff[0] : xff)?.split(',')[0]?.trim()
    if (first) return first
  }
  return req.socket?.remoteAddress ?? 'unknown'
}

function sameOrigin(req: IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site']
  if (site && site !== 'same-origin') return false
  const origin = req.headers.origin
  if (!origin) return true // non-browser client; still rate limited
  const host = (cfg.trustProxy && (req.headers['x-forwarded-host'] as string | undefined)) || req.headers.host
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

async function readId(req: IncomingMessage): Promise<string> {
  if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) throw new HttpError(415, 'Expected application/json.')
  let body = ''
  if (!req.readableEnded) {
    for await (const chunk of req as AsyncIterable<Buffer>) {
      body += chunk.toString('utf8')
      if (body.length > 1024) throw new HttpError(413, 'Request too large.')
    }
  }
  let id: unknown
  // Vercel's request helpers may already have parsed the body
  const parsed = (req as IncomingMessage & { body?: unknown }).body
  if (!body && parsed && typeof parsed === 'object') {
    id = (parsed as { id?: unknown }).id
  } else {
    try {
      id = (JSON.parse(body) as { id?: unknown }).id
    } catch {
      throw new HttpError(400, 'Invalid JSON.')
    }
  }
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new HttpError(400, 'Invalid YouTube video id.')
  return id
}

function mapYtdlpError(stderr: string): HttpError {
  const s = stderr.toLowerCase()
  if (s.includes('not a bot') || s.includes('sign in to confirm you')) {
    return new HttpError(503, 'YouTube is blocking this server right now (bot check). Try again later, or upload the audio file instead.')
  }
  if (s.includes('age') && s.includes('confirm')) return new HttpError(403, 'This video is age-restricted and cannot be analysed.')
  if (s.includes('members') && s.includes('only')) return new HttpError(403, 'This video is for channel members only.')
  if (s.includes('private video')) return new HttpError(404, 'This video is private.')
  if (s.includes('not available in your country') || s.includes('geo')) return new HttpError(403, 'This video is not available in the server’s region.')
  if (s.includes('unavailable') || s.includes('removed') || s.includes('does not exist')) return new HttpError(404, 'Video unavailable.')
  if (s.includes('max-filesize') || s.includes('larger than max')) return new HttpError(413, 'The audio file is too large.')
  return new HttpError(502, 'Could not fetch audio from YouTube. Try again later, or upload the audio file.')
}

// ---------------- streaming ----------------

const INFO_TAG = 'KEYSONG_INFO '
let running = 0

function kill(p: ChildProcess) {
  if (p.exitCode === null && !p.killed) p.kill('SIGKILL')
}

/** Resolves 'retry' (without responding) if the attempt failed in a way another route might not. */
async function streamAudio(id: string, res: ServerResponse, proxy: string | undefined, canRetry: boolean): Promise<'done' | 'retry'> {
  const [bin, cookies] = await Promise.all([resolveYtdlp(), resolveCookies()])
  const args = [
    '--no-config', '--no-playlist', '--no-warnings', '--no-progress', '--no-cache-dir', '--no-part',
    '--socket-timeout', '20',
    '--js-runtimes', `node:${process.execPath}`,
    '--match-filters', `duration<=${MAX_SECONDS} & duration>=${MIN_SECONDS} & !is_live`,
    '--max-filesize', String(cfg.maxBytes),
    '--print', `before_dl:${INFO_TAG}%(.{title,duration,filesize,filesize_approx,ext})j`,
    // AAC/M4A: decodes in every browser (incl. Safari on iPhone/iPad) and is good enough for an MP3 download
    '-f', '140/ba[ext=m4a][abr<=160]/251/ba[abr<=160]/ba',
    '-o', '-',
  ]
  if (cookies) args.push('--cookies', cookies)
  if (proxy) args.push('--proxy', proxy)
  args.push(`https://www.youtube.com/watch?v=${id}`)

  const yt = spawn(bin, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    env: { PATH: env.PATH ?? '/usr/bin:/bin', HOME: tmpdir(), TMPDIR: tmpdir(), LANG: 'C.UTF-8' },
  })
  running++
  const t0 = Date.now()
  let stderr = ''
  let lineBuf = ''
  let info: { title: string; duration: number; size: number; ext: string } | null = null
  const pending: Buffer[] = []
  let sent = 0
  let finished = false

  const finish = () => {
    if (finished) return
    finished = true
    running--
    clearTimeout(timer)
    kill(yt)
  }
  const timer = setTimeout(() => {
    console.warn(`[yt] ${id} timed out`)
    finish()
    sendJson(res, 504, { error: 'Timed out while fetching the video.' })
  }, cfg.jobTimeoutMs)
  // client went away → stop downloading
  res.on('close', () => !res.writableFinished && finish())

  const startResponse = () => {
    if (res.headersSent || !info) return
    res.writeHead(200, {
      'Content-Type': info.ext === 'webm' ? 'audio/webm' : info.ext === 'm4a' || info.ext === 'mp4' ? 'audio/mp4' : 'application/octet-stream',
      'X-Title': encodeURIComponent(info.title),
      'X-Duration': String(info.duration),
      ...(info.size > 0 ? { 'X-Audio-Size': String(info.size) } : {}),
    })
    for (const b of pending) res.write(b)
    pending.length = 0
  }

  yt.stderr!.setEncoding('utf8').on('data', (d: string) => {
    if (stderr.length < 64_000) stderr += d
    if (info) return
    lineBuf += d
    let nl: number
    while ((nl = lineBuf.indexOf('\n')) >= 0) {
      const line = lineBuf.slice(0, nl)
      lineBuf = lineBuf.slice(nl + 1)
      if (!line.startsWith(INFO_TAG)) continue
      try {
        const j = JSON.parse(line.slice(INFO_TAG.length)) as Record<string, unknown>
        const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
        info = {
          title: typeof j.title === 'string' && j.title ? j.title.slice(0, 200) : 'YouTube video',
          duration: num(j.duration),
          size: num(j.filesize) || num(j.filesize_approx),
          ext: typeof j.ext === 'string' ? j.ext : '',
        }
        startResponse()
      } catch {
        /* malformed line: ignore */
      }
    }
    if (lineBuf.length > 16_000) lineBuf = ''
  })

  yt.stdout!.on('data', (chunk: Buffer) => {
    if (finished) return
    sent += chunk.length
    if (sent > cfg.maxBytes) {
      finish()
      return void (res.headersSent ? res.destroy() : sendJson(res, 413, { error: 'The audio file is too large.' }))
    }
    if (!res.headersSent) {
      pending.push(chunk)
      if (sent > 4 * 1024 * 1024) {
        // metadata line never arrived; stream anyway
        info ??= { title: 'YouTube video', duration: 0, size: 0, ext: '' }
        startResponse()
      }
      return
    }
    if (!res.write(chunk)) {
      yt.stdout!.pause()
      res.once('drain', () => yt.stdout!.resume())
    }
  })

  return new Promise<'done' | 'retry'>((resolve) => {
    yt.on('error', (e: NodeJS.ErrnoException) => {
      console.error(`[yt] spawn failed: ${e.code ?? e.message}`)
      finish()
      sendJson(res, 500, { error: 'YouTube support is not configured on this server.' })
      resolve('done')
    })
    yt.on('close', (code) => {
      if (finished) return resolve('done')
      finish()
      if (code === 0 && sent > 0) {
        if (!res.headersSent) {
          info ??= { title: 'YouTube video', duration: 0, size: 0, ext: '' }
          startResponse()
        }
        res.end()
        console.log(`[yt] ${id} ok: ${(sent / 1024).toFixed(0)} KiB in ${Date.now() - t0} ms`)
      } else if (code === 0 && !info) {
        // skipped by --match-filters
        sendJson(res, 400, { error: 'Only videos between 3 seconds and 20 minutes can be analysed (no live streams).' })
      } else {
        console.warn(`[yt] ${id} exit ${code}${proxy ? ' (via proxy)' : ''}: ${stderr.trim().split('\n').pop()?.slice(0, 300)}`)
        if (canRetry && !res.headersSent && sent === 0 && retryable(stderr)) return resolve('retry')
        const err = mapYtdlpError(stderr)
        sendJson(res, err.status, { error: err.message }) // destroys the socket if streaming already started
      }
      resolve('done')
    })
  })
}

// ---------------- handler ----------------

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  try {
    if (req.method === 'GET' || req.method === 'HEAD') {
      return sendJson(res, 200, { ok: true, youtube: await youtubeAvailable() })
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST')
      return sendJson(res, 405, { error: 'Method not allowed.' })
    }
    if (!sameOrigin(req)) return sendJson(res, 403, { error: 'Cross-origin requests are not allowed.' })
    const id = await readId(req)
    if (rateLimited(clientIp(req))) {
      res.setHeader('Retry-After', String(cfg.rateLimitWindowMs / 1000))
      return sendJson(res, 429, { error: 'Too many requests. Please wait a few minutes.' })
    }
    if (running >= cfg.maxConcurrent) return sendJson(res, 429, { error: 'The server is busy. Try again in a moment.' })
    const tries = routes()
    for (let i = 0; i < tries.length; i++) {
      if (res.destroyed) return
      if ((await streamAudio(id, res, tries[i], i + 1 < tries.length)) === 'done') return
    }
  } catch (e) {
    if (e instanceof HttpError) return sendJson(res, e.status, { error: e.message })
    console.error('[yt] unexpected error', e)
    sendJson(res, 500, { error: 'Internal error.' })
  }
}
