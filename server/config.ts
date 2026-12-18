/** Server configuration, from environment variables only (no files, no DB). */
import { resolve } from 'node:path'

const int = (v: string | undefined, def: number, min: number, max: number) => {
  const n = Number.parseInt(v ?? '', 10)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def
}

export const config = {
  port: int(process.env.PORT, 8787, 1, 65535),
  host: process.env.HOST ?? '0.0.0.0',
  staticDir: resolve(process.env.STATIC_DIR ?? 'dist'),
  ytdlp: process.env.YTDLP_PATH ?? 'yt-dlp',
  ffmpeg: process.env.FFMPEG_PATH ?? 'ffmpeg',
  /** Optional Netscape cookies file: helps when YouTube bot-checks the server's IP. */
  cookies: process.env.YTDLP_COOKIES || undefined,
  /** Optional outbound proxy for yt-dlp (e.g. a residential proxy). */
  proxy: process.env.YTDLP_PROXY || undefined,
  /** Honour X-Forwarded-For (only behind a trusted reverse proxy / load balancer). */
  trustProxy: process.env.TRUST_PROXY === '1',
  maxConcurrent: int(process.env.MAX_CONCURRENT, 2, 1, 32),
  rateLimitMax: int(process.env.RATE_LIMIT_MAX, 15, 1, 10_000),
  rateLimitWindowMs: 10 * 60_000,
  jobTimeoutMs: int(process.env.JOB_TIMEOUT_MS, 240_000, 10_000, 900_000),
  cacheSize: int(process.env.CACHE_SIZE, 300, 0, 100_000),
  cacheTtlMs: 12 * 3600_000,
}
