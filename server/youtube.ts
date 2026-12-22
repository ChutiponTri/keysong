/**
 * YouTube audio endpoint, mounted by the self-hosted server (server/index.ts),
 * meant to run on a home machine and be reached through a Cloudflare Tunnel.
 *
 *   GET  /api/youtube                  → {"ok":true,"youtube":boolean,"locked":boolean}   (health)
 *   POST /api/youtube {"id":"<11 chars>","code"?:"…"}
 *        → 200 audio stream (AAC/M4A ~128 kbit/s, ~4 MB per song; Opus/WebM as fallback) with headers
 *          X-Title (URI-encoded), X-Duration (s), X-Audio-Size (bytes, if known)
 *        → 4xx/5xx {"error":"…"}
 *
 * The browser decodes the audio, runs the analysis and encodes the MP3 download
 * itself, so this only needs yt-dlp: no ffmpeg, little CPU.
 *
 * yt-dlp: YTDLP_PATH if set; else with YTDLP_AUTO_DOWNLOAD=1 (npm run home) the
 * official release binary is kept in a private data directory (mode 700), checked
 * against the release's SHA2-256SUMS at every start (which also updates it), and
 * never run from a shared location like /tmp; else `yt-dlp` on PATH.
 *
 * Fallback: if yt-dlp is blocked or unavailable, COBALT_INSTANCES (public or your own
 * cobalt API servers) are asked for the audio, which is streamed on (see streamViaCobalt).
 *
 * Security: strict id validation (the URL is built here), argv-only spawn with
 * --no-config/--no-plugin-dirs and a minimal environment, same-origin enforcement,
 * optional access code, per-IP (Cloudflare's CF-Connecting-IP when TRUST_PROXY=1)
 * and global rate limits, body/size/time/concurrency caps, and fixed error
 * messages (raw tool output is only logged).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, timingSafeEqual } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir, tmpdir } from 'node:os'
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
  // per-instance cap on conversions, protects the home IP's reputation with YouTube
  globalPerHour: int(env.GLOBAL_LIMIT_PER_HOUR, 60, 1, 100_000),
  trustProxy: env.TRUST_PROXY === '1',
  accessCode: (env.ACCESS_CODE ?? '').trim(),
  proxies: (env.YTDLP_PROXY ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter((p) => /^(https?|socks5h?|socks4a?):\/\/\S+$/i.test(p)),
  directFirst: env.YTDLP_DIRECT_FIRST === '1',
  // last-resort fallback when yt-dlp is blocked: public (or your own) cobalt API instances, called from this server
  cobalt: (env.COBALT_INSTANCES ?? 'https://api.cobalt.liubquanti.click,https://rue-cobalt.xenon.zone')
    .split(',')
    .map((u) => u.trim().replace(/\/+$/, ''))
    .filter((u) => /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(u)),
  cobaltKey: (env.COBALT_API_KEY ?? '').trim(),
  // e.g. "firefox" or "chrome": use the YouTube login of a browser on this machine (strongest fix for bot checks)
  cookiesFromBrowser: /^(firefox|chrome|chromium|brave|edge|opera|vivaldi|safari)(:[^\s]{1,200})?$/i.test(env.YTDLP_COOKIES_FROM_BROWSER ?? '')
    ? env.YTDLP_COOKIES_FROM_BROWSER!
    : '',
}

let proxyCursor = 0
/** Network routes to try, in order: proxies rotate between requests so load spreads over the pool. */
function routes(): (string | undefined)[] {
  const n = cfg.proxies.length
  // no proxies: one retry, since YouTube's bot check on home IPs is often intermittent
  if (!n) return [undefined, undefined]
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

async function fetchBytes(url: string, limit: number, timeoutMs = 60_000): Promise<Buffer> {
  const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) })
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

/** Private per-user directory for the yt-dlp binary and cookies (never a shared dir like /tmp). */
let dataDirPromise: Promise<string> | null = null
function dataDir(): Promise<string> {
  dataDirPromise ??= (async () => {
    const dir = env.KEYSONG_DATA_DIR || join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'keysong')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const st = await lstat(dir)
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`${dir} is not a directory`)
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`${dir} is owned by another user`)
    if (st.mode & 0o077) await chmod(dir, 0o700)
    return dir
  })().catch((e) => {
    dataDirPromise = null
    throw e
  })
  return dataDirPromise
}

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex')

async function downloadYtdlp(): Promise<string> {
  if (process.platform !== 'linux') throw new Error('auto-download only supports Linux; set YTDLP_PATH')
  const asset = process.arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux'
  const version = env.YTDLP_VERSION || 'latest'
  if (version !== 'latest' && !/^\d{4}\.\d{2}\.\d{2}(\.\d+)?$/.test(version)) throw new Error('invalid YTDLP_VERSION')
  const base =
    version === 'latest'
      ? 'https://github.com/yt-dlp/yt-dlp/releases/latest/download'
      : `https://github.com/yt-dlp/yt-dlp/releases/download/${version}`
  const dest = join(await dataDir(), asset)
  const current = await readFile(dest).catch(() => null)

  // expected hash: pinned, else from the release's checksum list (fetched every start, so "latest" updates itself)
  let expected = (env.YTDLP_SHA256 || '').toLowerCase()
  if (!expected) {
    try {
      const sums = await fetchBytes(`${base}/SHA2-256SUMS`, 1024 * 1024)
      expected = (
        sums
          .toString('utf8')
          .split('\n')
          .map((l) => l.trim().split(/\s+/))
          .find((p) => p[1] === asset)?.[0] ?? ''
      ).toLowerCase()
    } catch (e) {
      // offline: reuse the copy verified last time, if it is unchanged
      const recorded = (await readFile(`${dest}.sha256`, 'utf8').catch(() => '')).trim()
      if (current && recorded && sha256(current) === recorded) {
        console.warn('[yt-dlp] could not check for updates; using the verified local copy')
        return dest
      }
      throw e
    }
  }
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('no checksum for yt-dlp release')
  if (current && sha256(current) === expected) {
    await chmod(dest, 0o700)
    return dest
  }
  console.log(`[yt-dlp] downloading ${asset} (${version}) from GitHub…`)
  // ~40 MB: allow slow connections (10 minutes)
  const bin = await fetchBytes(`${base}/${asset}`, 200 * 1024 * 1024, 600_000)
  if (sha256(bin) !== expected) throw new Error('yt-dlp checksum mismatch')
  const part = `${dest}.${process.pid}.part`
  await writeFile(part, bin, { mode: 0o700, flag: 'w' })
  await rename(part, dest)
  await writeFile(`${dest}.sha256`, expected + '\n', { mode: 0o600 })
  console.log(`[yt-dlp] installed ${asset} (${version}), verified, in ${dest}`)
  return dest
}

/** Install/verify yt-dlp right away at startup, so the first conversion doesn't wait for (or fail on) the download. */
export function prepareYtdlp(): void {
  if (env.YTDLP_PATH || env.YTDLP_AUTO_DOWNLOAD !== '1') return
  resolveYtdlp().then(
    (p) => console.log(`[yt-dlp] ready: ${p}`),
    (e: unknown) => console.error(`[yt-dlp] setup failed: ${e instanceof Error ? e.message : String(e)}. It will be retried on the next request.`),
  )
}

function resolveYtdlp(): Promise<string> {
  if (env.YTDLP_PATH) return Promise.resolve(env.YTDLP_PATH)
  if (env.YTDLP_AUTO_DOWNLOAD !== '1') return Promise.resolve('yt-dlp')
  ytdlpPromise ??= downloadYtdlp().catch((e) => {
    ytdlpPromise = null
    throw e
  })
  return ytdlpPromise
}

let cookiesPath: Promise<string | undefined> | null = null
/** YTDLP_COOKIES (file path) or YTDLP_COOKIES_BASE64 (file content), copied into the private data dir. */
function resolveCookies(): Promise<string | undefined> {
  cookiesPath ??= (async () => {
    if (env.YTDLP_COOKIES) return env.YTDLP_COOKIES
    if (!env.YTDLP_COOKIES_BASE64) return undefined
    const p = join(await dataDir(), 'cookies.txt')
    await writeFile(p, Buffer.from(env.YTDLP_COOKIES_BASE64, 'base64'), { mode: 0o600 })
    return p
  })()
  return cookiesPath
}

let healthCache: { at: number; ok: boolean } | null = null
async function youtubeAvailable(): Promise<boolean> {
  // the auto-downloaded binary is fetched lazily; don't trigger a download for a health check
  if (env.YTDLP_AUTO_DOWNLOAD === '1') return true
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

let globalWindow = { count: 0, reset: 0 }
function globalLimited(): boolean {
  const now = Date.now()
  if (globalWindow.reset <= now) globalWindow = { count: 0, reset: now + 3600_000 }
  return ++globalWindow.count > cfg.globalPerHour
}

/**
 * Behind Cloudflare (TRUST_PROXY=1), CF-Connecting-IP is set by Cloudflare's edge and
 * overwrites anything the client sent, unlike X-Forwarded-For whose first entry the
 * client controls. Only trust it when the server listens on localhost (the default),
 * so nothing but cloudflared can reach it.
 */
function clientIp(req: IncomingMessage): string {
  if (cfg.trustProxy) {
    const cf = req.headers['cf-connecting-ip']
    const ip = (Array.isArray(cf) ? cf[0] : cf)?.trim()
    if (ip && ip.length <= 64) return ip
  }
  return req.socket?.remoteAddress ?? 'unknown'
}

function codeOk(given: unknown): boolean {
  if (!cfg.accessCode) return true
  if (typeof given !== 'string' || given.length > 200) return false
  // constant-time comparison of hashes (also hides the code's length)
  const a = createHash('sha256').update(given).digest()
  const b = createHash('sha256').update(cfg.accessCode).digest()
  return timingSafeEqual(a, b)
}

function sameOrigin(req: IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site']
  if (site && site !== 'same-origin') return false
  const origin = req.headers.origin
  if (!origin) return true // non-browser client; still rate limited
  const host = req.headers.host
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

async function readBody(req: IncomingMessage): Promise<{ id: string; code: unknown }> {
  if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) throw new HttpError(415, 'Expected application/json.')
  let body = ''
  if (!req.readableEnded) {
    for await (const chunk of req as AsyncIterable<Buffer>) {
      body += chunk.toString('utf8')
      if (body.length > 1024) throw new HttpError(413, 'Request too large.')
    }
  }
  let parsed: { id?: unknown; code?: unknown }
  try {
    parsed = JSON.parse(body) as { id?: unknown; code?: unknown }
  } catch {
    throw new HttpError(400, 'Invalid JSON.')
  }
  if (!parsed || typeof parsed !== 'object') throw new HttpError(400, 'Invalid JSON.')
  const { id, code } = parsed
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new HttpError(400, 'Invalid YouTube video id.')
  return { id, code }
}

function mapYtdlpError(stderr: string): HttpError {
  const s = stderr.toLowerCase()
  if (s.includes('not a bot') || s.includes('sign in to confirm you')) {
    return new HttpError(503, 'YouTube is blocking this server’s network (bot check), so it can’t convert here. Upload the audio file instead. Site owner: run Keysong from a home connection or add proxies (see README).')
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
const pick = (...keys: string[]) => Object.fromEntries(keys.filter((k) => env[k]).map((k) => [k, env[k]!]))
let running = 0

function kill(p: ChildProcess) {
  if (p.exitCode === null && !p.killed) p.kill('SIGKILL')
}

/**
 * Streams the audio and resolves 'done' once a response was sent. If the attempt failed in a
 * way another route might not (bot check, network) and canRetry is set, resolves the error
 * instead, without responding.
 */
async function streamAudio(id: string, res: ServerResponse, proxy: string | undefined, canRetry: boolean): Promise<'done' | HttpError> {
  let bin: string, cookies: string | undefined, home: string
  try {
    ;[bin, cookies, home] = await Promise.all([resolveYtdlp(), resolveCookies(), dataDir()])
  } catch (e) {
    console.error(`[yt-dlp] not available: ${e instanceof Error ? e.message : String(e)}`)
    const err = new HttpError(503, 'The server could not set up its YouTube downloader (yt-dlp) yet. Try again in a minute.')
    if (canRetry) return err
    throw err
  }
  const args = [
    '--no-config', '--no-plugin-dirs', '--no-playlist', '--no-warnings', '--no-progress', '--no-cache-dir', '--no-part',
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
  else if (cfg.cookiesFromBrowser) args.push('--cookies-from-browser', cfg.cookiesFromBrowser)
  if (proxy) args.push('--proxy', proxy)
  args.push(`https://www.youtube.com/watch?v=${id}`)

  const yt = spawn(bin, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    // browser cookies are found via the real HOME (and the desktop keyring for Chrome); otherwise a private HOME
    env: cfg.cookiesFromBrowser
      ? { PATH: env.PATH ?? '/usr/bin:/bin', HOME: homedir(), TMPDIR: tmpdir(), LANG: 'C.UTF-8', ...pick('DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'DISPLAY') }
      : { PATH: env.PATH ?? '/usr/bin:/bin', HOME: home, TMPDIR: tmpdir(), LANG: 'C.UTF-8' },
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

  return new Promise<'done' | HttpError>((resolve) => {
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
        const err = mapYtdlpError(stderr)
        if (canRetry && !res.headersSent && sent === 0 && retryable(stderr)) return resolve(err)
        sendJson(res, err.status, { error: err.message }) // destroys the socket if streaming already started
      }
      resolve('done')
    })
  })
}

// ---------------- cobalt fallback ----------------

const AUDIO_MIME: Record<string, string> = { webm: 'audio/webm', opus: 'audio/ogg', ogg: 'audio/ogg', m4a: 'audio/mp4', mp4: 'audio/mp4', mp3: 'audio/mpeg' }

/**
 * Ask cobalt instances (https://github.com/imputnet/cobalt) for the audio and stream it on.
 * Instances download from YouTube with their own IPs, so this can help when ours is bot-checked.
 * Only the YouTube URL is sent. The download link must be on the instance itself (no fetching
 * of arbitrary URLs), and an empty stream (what instances return when YouTube refuses them too)
 * counts as a failure. Resolves true once audio is being sent.
 */
async function streamViaCobalt(id: string, res: ServerResponse): Promise<boolean> {
  const list = cfg.cobalt
  if (!list.length) return false
  const ac = new AbortController()
  const onClose = () => ac.abort()
  res.on('close', onClose)
  running++
  try {
    const start = Math.floor(Math.random() * list.length)
    const order = [...list.slice(start), ...list.slice(0, start)]
    for (let round = 0; round < 2; round++) {
      for (const origin of order) {
        if (ac.signal.aborted) return true
        try {
          if (await cobaltAttempt(origin, id, round === 0 ? 'best' : 'mp3', res, ac.signal)) {
            console.log(`[cobalt] ${id} ok via ${origin}`)
            return true
          }
        } catch (e) {
          if (res.headersSent) {
            res.destroy()
            return true
          }
          console.warn(`[cobalt] ${origin}: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
      await new Promise((r) => setTimeout(r, 1000))
    }
    return false
  } finally {
    running--
    res.off('close', onClose)
  }
}

async function cobaltAttempt(origin: string, id: string, format: 'best' | 'mp3', res: ServerResponse, signal: AbortSignal): Promise<boolean> {
  const r = await fetch(`${origin}/`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'keysong',
      ...(cfg.cobaltKey ? { Authorization: `Api-Key ${cfg.cobaltKey}` } : {}),
    },
    body: JSON.stringify({ url: `https://www.youtube.com/watch?v=${id}`, downloadMode: 'audio', audioFormat: format, audioBitrate: '128' }),
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  })
  const text = await r.text()
  if (text.length > 64 * 1024) throw new Error('response too large')
  const j = JSON.parse(text) as { status?: unknown; url?: unknown; filename?: unknown; error?: { code?: unknown } }
  if ((j.status !== 'tunnel' && j.status !== 'redirect') || typeof j.url !== 'string') {
    throw new Error(typeof j.error?.code === 'string' ? j.error.code : `status ${r.status}`)
  }
  const url = new URL(j.url)
  if (url.protocol !== 'https:' || url.origin !== origin) throw new Error('download link not on the instance')
  const name = typeof j.filename === 'string' ? j.filename : ''
  const m = /^(.*)\.([a-z0-9]{2,4})$/i.exec(name.trim())
  const title = ((m ? m[1] : name).trim() || 'YouTube video').slice(0, 200)
  const ext = (m?.[2] ?? '').toLowerCase()

  const dl = await fetch(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(cfg.jobTimeoutMs)]) })
  if (!dl.ok || !dl.body) throw new Error(`download HTTP ${dl.status}`)
  const reader = dl.body.getReader()
  // hold back the first 16 KB: an empty or tiny stream means the instance failed
  const head: Uint8Array[] = []
  let got = 0
  let done = false
  while (got < 16_384) {
    const c = await reader.read()
    if (c.done) {
      done = true
      break
    }
    head.push(c.value)
    got += c.value.length
  }
  if (got < 10_000) {
    void reader.cancel()
    throw new Error('empty audio')
  }
  const type = (dl.headers.get('content-type') ?? '').split(';')[0]
  res.writeHead(200, {
    'Content-Type': /^(audio|video)\/[\w.+-]+$/.test(type) ? type : (AUDIO_MIME[ext] ?? 'application/octet-stream'),
    'X-Title': encodeURIComponent(title),
    'X-Duration': '0',
  })
  for (const c of head) res.write(c)
  let sent = got
  while (!done) {
    const c = await reader.read()
    if (c.done) break
    sent += c.value.length
    if (sent > cfg.maxBytes) {
      void reader.cancel()
      res.destroy()
      return true
    }
    if (!res.write(c.value)) await new Promise((r) => res.once('drain', r))
  }
  res.end()
  return true
}

// ---------------- handler ----------------

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  try {
    if (req.method === 'GET' || req.method === 'HEAD') {
      return sendJson(res, 200, { ok: true, youtube: await youtubeAvailable(), locked: !!cfg.accessCode })
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST')
      return sendJson(res, 405, { error: 'Method not allowed.' })
    }
    if (!sameOrigin(req)) return sendJson(res, 403, { error: 'Cross-origin requests are not allowed.' })
    const { id, code } = await readBody(req)
    // counted before the code check, so guessing the code is rate limited too
    if (rateLimited(clientIp(req))) {
      res.setHeader('Retry-After', String(cfg.rateLimitWindowMs / 1000))
      return sendJson(res, 429, { error: 'Too many requests. Please wait a few minutes.' })
    }
    if (!codeOk(code)) return sendJson(res, 401, { error: 'Wrong or missing access code.', locked: true })
    if (running >= cfg.maxConcurrent) return sendJson(res, 429, { error: 'The server is busy. Try again in a moment.' })
    if (globalLimited()) return sendJson(res, 429, { error: 'This server has reached its hourly conversion limit. Try again later.' })
    const tries = routes()
    const fallback = cfg.cobalt.length > 0
    let lastErr: HttpError | null = null
    for (let i = 0; i < tries.length; i++) {
      if (res.destroyed) return
      if (i > 0) await new Promise((r) => setTimeout(r, 1500))
      const out = await streamAudio(id, res, tries[i], fallback || i + 1 < tries.length)
      if (out === 'done') return
      lastErr = out
    }
    if (res.destroyed) return
    if (await streamViaCobalt(id, res)) return
    const err = lastErr ?? new HttpError(502, 'Could not fetch audio from YouTube. Try again later, or upload the audio file.')
    sendJson(res, err.status, { error: err.message })
  } catch (e) {
    if (e instanceof HttpError) return sendJson(res, e.status, { error: e.message })
    console.error('[yt] unexpected error', e)
    sendJson(res, 500, { error: 'Internal error.' })
  }
}
