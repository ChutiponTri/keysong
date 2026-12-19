/**
 * Self-hosted Keysong server (Docker / VPS): serves the built app from dist/
 * and mounts the same /api/youtube handler that runs as a Vercel Function.
 * Stateless, zero npm dependencies.
 *
 * Run: node server/index.ts   (Node ≥ 24; needs yt-dlp on PATH or YTDLP_PATH)
 */
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { extname, join, normalize, resolve, sep } from 'node:path'
import youtube from '../api/youtube.ts'
import { SECURITY_HEADERS } from '../security.config.ts'

const PORT = Number.parseInt(process.env.PORT ?? '8787', 10)
const HOST = process.env.HOST ?? '0.0.0.0'
const STATIC_DIR = resolve(process.env.STATIC_DIR ?? 'dist')

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
}

function notFound(res: ServerResponse, status = 404, msg = 'Not found.') {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' })
  res.end(msg)
}

async function serveStatic(req: IncomingMessage, res: ServerResponse) {
  let pathname: string
  try {
    pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)
  } catch {
    return notFound(res, 400, 'Bad request.')
  }
  if (pathname.includes('\0')) return notFound(res, 400, 'Bad request.')
  if (pathname.endsWith('/')) pathname += 'index.html'
  const file = normalize(join(STATIC_DIR, pathname))
  if (!file.startsWith(STATIC_DIR + sep)) return notFound(res, 403, 'Forbidden.')
  const base = file.slice(file.lastIndexOf(sep) + 1)
  if (base.startsWith('.') || base === '_headers') return notFound(res)
  try {
    const st = await stat(file)
    if (!st.isFile()) return notFound(res)
    res.writeHead(200, {
      'Content-Type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    })
    if (req.method === 'HEAD') return res.end()
    createReadStream(file).pipe(res)
  } catch {
    notFound(res)
  }
}

const server = createServer((req, res) => {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v)
  const path = (req.url ?? '/').split('?')[0]
  if (path === '/api/youtube') return void youtube(req, res)
  if (path.startsWith('/api/')) return notFound(res)
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD')
    return notFound(res, 405, 'Method not allowed.')
  }
  void serveStatic(req, res)
})
server.headersTimeout = 15_000
server.requestTimeout = 180_000
server.keepAliveTimeout = 5_000
server.listen(PORT, HOST, () => console.log(`Keysong listening on http://${HOST}:${PORT}`))

const shutdown = () => {
  server.close(() => process.exit(0))
  server.closeIdleConnections() // don't keep serving browsers' keep-alive sockets
  setTimeout(() => process.exit(0), 5000).unref()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
