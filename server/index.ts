/**
 * Keysong server: serves the static app and one API endpoint that fetches a
 * YouTube video's audio and analyses it. Stateless: no database, no disk
 * writes; results are kept only in a bounded in-memory cache.
 *
 *   POST /api/youtube  {"id":"<11-char id>"}  → NDJSON stream of
 *        {"type":"progress","stage":…,"frac":…} … then {"type":"result",…} or {"type":"error",…}
 *   GET  /api/health
 *
 * Run: node server/index.ts   (Node ≥ 23.6; zero npm dependencies)
 */
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { extname, join, normalize, sep } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { AnalysisResult } from '../src/dsp/analyze.ts'
import { ID_RE } from '../src/lib/ytid.ts'
import { SECURITY_HEADERS } from '../security.config.ts'
import { config } from './config.ts'
import { UserError, fetchAudio, toolsAvailable } from './youtube.ts'

// ---------- helpers ----------

type Event =
  | { type: 'progress'; stage: string; frac: number }
  | { type: 'result'; result: AnalysisResult; title: string; cached: boolean }
  | { type: 'error'; message: string; status: number }

function setSecurityHeaders(res: ServerResponse) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v)
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const data = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(data) })
  res.end(data)
}

function clientIp(req: IncomingMessage): string {
  if (config.trustProxy) {
    const xff = req.headers['x-forwarded-for']
    const first = (Array.isArray(xff) ? xff[0] : xff)?.split(',')[0]?.trim()
    if (first) return first
  }
  return req.socket.remoteAddress ?? 'unknown'
}

async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > limit) throw new UserError('Request too large.', 413)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

// ---------- rate limiting (fixed window, in memory) ----------

const hits = new Map<string, { count: number; reset: number }>()
function rateLimited(ip: string): boolean {
  const now = Date.now()
  const h = hits.get(ip)
  if (!h || h.reset <= now) {
    hits.set(ip, { count: 1, reset: now + config.rateLimitWindowMs })
    return false
  }
  h.count++
  return h.count > config.rateLimitMax
}
setInterval(() => {
  const now = Date.now()
  for (const [ip, h] of hits) if (h.reset <= now) hits.delete(ip)
}, 60_000).unref()

// ---------- result cache (bounded LRU, in memory) ----------

const cache = new Map<string, { result: AnalysisResult; title: string; at: number }>()
function cacheGet(id: string) {
  const e = cache.get(id)
  if (!e) return null
  if (Date.now() - e.at > config.cacheTtlMs) {
    cache.delete(id)
    return null
  }
  cache.delete(id)
  cache.set(id, e) // refresh LRU position
  return e
}
function cachePut(id: string, result: AnalysisResult, title: string) {
  if (config.cacheSize <= 0) return
  cache.set(id, { result, title, at: Date.now() })
  while (cache.size > config.cacheSize) cache.delete(cache.keys().next().value!)
}

// ---------- jobs: one per video id, shared by concurrent requests ----------

interface Job {
  listeners: Set<(e: Event) => void>
  abort: AbortController
  last: Event | null
}
const jobs = new Map<string, Job>()
let running = 0

function runAnalysis(samples: Float32Array, signal: AbortSignal, onProgress: (stage: string, frac: number) => void): Promise<AnalysisResult> {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./analysis-worker.ts', import.meta.url), {
      workerData: { samples },
      transferList: [samples.buffer as ArrayBuffer],
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    })
    const onAbort = () => void w.terminate()
    signal.addEventListener('abort', onAbort, { once: true })
    w.on('message', (m: { type: string; stage?: string; frac?: number; result?: AnalysisResult; message?: string }) => {
      if (m.type === 'progress') onProgress(m.stage ?? '', m.frac ?? 0)
      else if (m.type === 'result') resolve(m.result!)
      else reject(new UserError(m.message ?? 'Analysis failed.', 422))
    })
    w.on('error', (e) => reject(e))
    w.on('exit', () => {
      signal.removeEventListener('abort', onAbort)
      // no-op if already settled; covers crashes / OOM without a message
      reject(signal.aborted ? new UserError('Cancelled.', 499) : new UserError('Analysis failed.', 500))
    })
  })
}

function startJob(id: string): Job {
  const job: Job = { listeners: new Set(), abort: new AbortController(), last: null }
  jobs.set(id, job)
  running++
  const emit = (e: Event) => {
    job.last = e
    for (const l of job.listeners) l(e)
  }
  const { signal } = job.abort
  const timer = setTimeout(() => job.abort.abort(), config.jobTimeoutMs)
  const t0 = Date.now()
  ;(async () => {
    emit({ type: 'progress', stage: 'Fetching video', frac: 0.01 })
    const { info, samples } = await fetchAudio(
      id,
      signal,
      () => emit({ type: 'progress', stage: 'Downloading & decoding audio', frac: 0.05 }),
      (f) => emit({ type: 'progress', stage: 'Downloading & decoding audio', frac: 0.05 + 0.6 * f }),
    )
    const tDl = Date.now()
    const result = await runAnalysis(samples, signal, (stage, f) => emit({ type: 'progress', stage, frac: 0.65 + 0.35 * f }))
    cachePut(id, result, info.title)
    console.log(`[job] ${id} ok: ${info.duration}s audio, fetch ${tDl - t0} ms, analysis ${Date.now() - tDl} ms`)
    emit({ type: 'result', result, title: info.title, cached: false })
  })()
    .catch((e: unknown) => {
      const err =
        e instanceof UserError
          ? e
          : signal.aborted
            ? new UserError('Timed out while processing the video.', 504)
            : new UserError('Something went wrong while processing the video.', 500)
      if (!(e instanceof UserError)) console.error(`[job] ${id} failed:`, e)
      emit({ type: 'error', message: err.message, status: err.status })
    })
    .finally(() => {
      clearTimeout(timer)
      running--
      jobs.delete(id)
    })
  return job
}

// ---------- API ----------

let tools: Awaited<ReturnType<typeof toolsAvailable>> = { ytdlp: null, ffmpeg: false }

async function handleYoutube(req: IncomingMessage, res: ServerResponse) {
  // Same-origin only: browsers always send Origin on cross-site POSTs.
  const origin = req.headers.origin
  if (origin) {
    let ok: boolean
    try {
      ok = new URL(origin).host === req.headers.host
    } catch {
      ok = false
    }
    if (!ok) return sendJson(res, 403, { error: 'Cross-origin requests are not allowed.' })
  }
  if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
    return sendJson(res, 415, { error: 'Expected application/json.' })
  }
  let id: unknown
  try {
    id = (JSON.parse(await readBody(req, 1024)) as { id?: unknown }).id
  } catch (e) {
    return sendJson(res, e instanceof UserError ? e.status : 400, { error: e instanceof UserError ? e.message : 'Invalid JSON.' })
  }
  if (typeof id !== 'string' || !ID_RE.test(id)) return sendJson(res, 400, { error: 'Invalid YouTube video id.' })
  if (!tools.ytdlp || !tools.ffmpeg) return sendJson(res, 503, { error: 'YouTube analysis is not available on this server.' })

  const hit = cacheGet(id)
  if (!hit && rateLimited(clientIp(req))) {
    res.setHeader('Retry-After', String(Math.ceil(config.rateLimitWindowMs / 1000)))
    return sendJson(res, 429, { error: 'Too many requests. Please wait a few minutes.' })
  }

  res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
  const write = (e: Event) => {
    if (!res.writableEnded) res.write(JSON.stringify(e) + '\n')
  }
  if (hit) {
    write({ type: 'result', result: hit.result, title: hit.title, cached: true })
    return res.end()
  }

  let job = jobs.get(id)
  if (!job) {
    if (running >= config.maxConcurrent) {
      write({ type: 'error', message: 'The server is busy analysing other songs. Try again in a minute.', status: 429 })
      return res.end()
    }
    job = startJob(id)
  }
  const j = job
  let lastFrac = -1
  const listener = (e: Event) => {
    if (e.type === 'progress') {
      if (e.frac - lastFrac < 0.01 && e.frac < 1) return
      lastFrac = e.frac
    }
    write(e)
    if (e.type !== 'progress') {
      j.listeners.delete(listener)
      res.end()
    }
  }
  j.listeners.add(listener)
  if (j.last?.type === 'progress') write(j.last)
  // cancel the job if every client has gone away
  res.on('close', () => {
    j.listeners.delete(listener)
    if (j.listeners.size === 0 && jobs.get(id) === j) j.abort.abort()
  })
}

// ---------- static files ----------

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
}

async function serveStatic(req: IncomingMessage, res: ServerResponse) {
  let pathname: string
  try {
    pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)
  } catch {
    return sendJson(res, 400, { error: 'Bad request.' })
  }
  if (pathname.includes('\0')) return sendJson(res, 400, { error: 'Bad request.' })
  if (pathname.endsWith('/')) pathname += 'index.html'
  const file = normalize(join(config.staticDir, pathname))
  if (!file.startsWith(config.staticDir + sep)) return sendJson(res, 403, { error: 'Forbidden.' })
  const base = file.slice(file.lastIndexOf(sep) + 1)
  if (base.startsWith('.') || base === '_headers') return sendJson(res, 404, { error: 'Not found.' })
  try {
    const st = await stat(file)
    if (!st.isFile()) throw new Error('not a file')
    const immutable = pathname.startsWith('/assets/')
    res.writeHead(200, {
      'Content-Type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    })
    if (req.method === 'HEAD') return res.end()
    createReadStream(file).pipe(res)
  } catch {
    sendJson(res, 404, { error: 'Not found.' })
  }
}

// ---------- server ----------

const server = createServer((req, res) => {
  setSecurityHeaders(res)
  const url = req.url ?? '/'
  const path = url.split('?')[0]
  if (path === '/api/youtube') {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      return sendJson(res, 405, { error: 'Method not allowed.' })
    }
    handleYoutube(req, res).catch((e) => {
      console.error('[api] unexpected', e)
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal error.' })
      else res.end()
    })
    return
  }
  if (path === '/api/health') return sendJson(res, 200, { ok: true, youtube: !!(tools.ytdlp && tools.ffmpeg) })
  if (path.startsWith('/api/')) return sendJson(res, 404, { error: 'Not found.' })
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD')
    return sendJson(res, 405, { error: 'Method not allowed.' })
  }
  void serveStatic(req, res)
})
server.headersTimeout = 15_000
server.requestTimeout = config.jobTimeoutMs + 30_000
server.keepAliveTimeout = 5_000

tools = await toolsAvailable()
if (!tools.ytdlp || !tools.ffmpeg) {
  console.warn(`[startup] YouTube analysis disabled: yt-dlp ${tools.ytdlp ? 'ok' : 'missing'}, ffmpeg ${tools.ffmpeg ? 'ok' : 'missing'}`)
} else {
  console.log(`[startup] yt-dlp ${tools.ytdlp}, ffmpeg ok`)
}
server.listen(config.port, config.host, () => console.log(`Keysong listening on http://${config.host}:${config.port}`))

const shutdown = () => {
  for (const j of jobs.values()) j.abort.abort()
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 5000).unref()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
