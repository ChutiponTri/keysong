/**
 * YouTube audio extraction: yt-dlp streams the best audio-only format to
 * stdout, ffmpeg decodes it straight to mono 11025 Hz float PCM. Nothing is
 * written to disk.
 *
 * Hardening:
 *  - only a validated 11-char video id reaches here; the URL is built by us
 *  - processes are spawned with an argv array (no shell), with --no-config so
 *    no config file can inject options, and are killed on timeout / abort
 *  - output size, duration and live streams are capped / rejected
 *  - raw stderr is never sent to clients (it is mapped to fixed messages)
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { ANALYSIS_SR, MAX_SECONDS, MIN_SECONDS } from '../src/dsp/analyze.ts'
import { ID_RE } from '../src/lib/ytid.ts'
import { config } from './config.ts'

export class UserError extends Error {
  readonly status: number
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}

const watchUrl = (id: string) => {
  if (!ID_RE.test(id)) throw new UserError('Invalid video id.')
  return `https://www.youtube.com/watch?v=${id}`
}

function baseArgs(): string[] {
  const a = ['--no-config', '--no-playlist', '--no-warnings', '--no-progress', '--no-cache-dir', '--socket-timeout', '20', '--js-runtimes', 'node']
  if (config.cookies) a.push('--cookies', config.cookies)
  if (config.proxy) a.push('--proxy', config.proxy)
  return a
}

function mapYtdlpError(stderr: string): UserError {
  const s = stderr.toLowerCase()
  if (s.includes('not a bot') || s.includes('sign in to confirm you')) {
    return new UserError('YouTube is blocking this server right now (bot check). Try again later, or upload the audio file instead.', 503)
  }
  if (s.includes('age') && s.includes('confirm')) return new UserError('This video is age-restricted and cannot be analysed.', 403)
  if (s.includes('members') && s.includes('only')) return new UserError('This video is for channel members only.', 403)
  if (s.includes('private video')) return new UserError('This video is private.', 404)
  if (s.includes('not available in your country') || s.includes('geo')) return new UserError('This video is not available in the server’s region.', 403)
  if (s.includes('unavailable') || s.includes('removed') || s.includes('does not exist')) return new UserError('Video unavailable.', 404)
  if (s.includes('live event') || s.includes('is live')) return new UserError('Live streams are not supported.', 400)
  return new UserError('Could not fetch audio from YouTube. Try again later, or upload the audio file.', 502)
}

function kill(p: ChildProcess | undefined) {
  if (p && p.exitCode === null && !p.killed) p.kill('SIGKILL')
}

function spawnTool(cmd: string, args: string[]): ChildProcess {
  return spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true, env: { ...process.env, PYTHONWARNINGS: 'ignore' } })
}

export interface VideoInfo {
  title: string
  duration: number
}

const INFO_TAG = 'KEYSONG_INFO '

/**
 * One yt-dlp invocation: metadata (printed to stderr, since stdout carries the
 * media), duration / live filtering, and the audio stream, decoded by ffmpeg
 * to mono float PCM at the analysis rate.
 */
export function fetchAudio(
  id: string,
  signal: AbortSignal,
  onInfo: (info: VideoInfo) => void,
  onProgress: (frac: number) => void,
): Promise<{ info: VideoInfo; samples: Float32Array }> {
  return new Promise((resolve, reject) => {
    const maxBytes = Math.ceil((MAX_SECONDS + 15) * ANALYSIS_SR) * 4
    const chunks: Buffer[] = []
    let len = 0
    let info: VideoInfo | null = null
    let ytErr = ''
    let ffErr = ''
    let lineBuf = ''
    let failed: Error | null = null

    const yt = spawnTool(config.ytdlp, [
      ...baseArgs(),
      '--match-filters', `duration<=${MAX_SECONDS} & duration>=${MIN_SECONDS} & !is_live`,
      '--print', `before_dl:${INFO_TAG}%(.{title,duration})j`,
      '-f', 'bestaudio/best[height<=480]',
      '--max-filesize', '200M',
      '-o', '-',
      watchUrl(id),
    ])
    const ff = spawnTool(config.ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-i', 'pipe:0',
      '-vn', '-ac', '1', '-ar', String(ANALYSIS_SR),
      '-t', String(MAX_SECONDS),
      '-f', 'f32le', 'pipe:1',
    ])
    const fail = (e: Error) => {
      if (failed) return
      failed = e
      kill(yt)
      kill(ff)
    }
    const onAbort = () => fail(new UserError('Cancelled.', 499))
    signal.addEventListener('abort', onAbort, { once: true })

    yt.stdout!.pipe(ff.stdin!)
    ff.stdin!.on('error', () => {
      /* EPIPE when ffmpeg exits early: reported via exit codes */
    })
    yt.stderr!.setEncoding('utf8').on('data', (d: string) => {
      if (ytErr.length < 64_000) ytErr += d
      if (info) return
      lineBuf += d
      let nl: number
      while ((nl = lineBuf.indexOf('\n')) >= 0) {
        const line = lineBuf.slice(0, nl)
        lineBuf = lineBuf.slice(nl + 1)
        if (!line.startsWith(INFO_TAG)) continue
        try {
          const j = JSON.parse(line.slice(INFO_TAG.length)) as { title?: unknown; duration?: unknown }
          const duration = typeof j.duration === 'number' && Number.isFinite(j.duration) ? j.duration : 0
          info = { title: typeof j.title === 'string' && j.title ? j.title.slice(0, 200) : 'YouTube video', duration }
          onInfo(info)
        } catch {
          /* ignore malformed line */
        }
      }
      if (lineBuf.length > 16_000) lineBuf = ''
    })
    ff.stderr!.setEncoding('utf8').on('data', (d: string) => {
      if (ffErr.length < 16_000) ffErr += d
    })
    let lastReport = 0
    ff.stdout!.on('data', (chunk: Buffer) => {
      if (failed) return
      if (len + chunk.length > maxBytes) return fail(new UserError('Videos longer than 20 minutes are not supported.', 400))
      chunks.push(chunk)
      len += chunk.length
      if (info && info.duration > 0) {
        const frac = Math.min(1, len / (info.duration * ANALYSIS_SR * 4))
        if (frac - lastReport >= 0.02) {
          lastReport = frac
          onProgress(frac)
        }
      }
    })
    for (const [p, name] of [[yt, 'yt-dlp'], [ff, 'ffmpeg']] as const) {
      p.on('error', (e: NodeJS.ErrnoException) =>
        fail(e.code === 'ENOENT' ? new UserError(`Server misconfigured: ${name} is not installed.`, 500) : e),
      )
    }
    let ytCode: number | null = null
    yt.on('close', (code) => {
      ytCode = code
    })
    ff.on('close', (code) => {
      signal.removeEventListener('abort', onAbort)
      // let yt-dlp's close event land first (it normally exits before ffmpeg)
      setImmediate(() => {
        kill(yt)
        if (failed) return reject(failed)
        if (ytCode !== null && ytCode !== 0) {
          console.warn(`[yt-dlp] ${id} exit ${ytCode}: ${ytErr.trim().split('\n').pop()?.slice(0, 300)}`)
          return reject(mapYtdlpError(ytErr))
        }
        if (!info) {
          // yt-dlp skipped the video because of --match-filters
          return reject(new UserError('Only videos between 3 seconds and 20 minutes can be analysed (live streams are not supported).'))
        }
        if (code !== 0 || len < MIN_SECONDS * ANALYSIS_SR * 4) {
          console.warn(`[ffmpeg] ${id} exit ${code}: ${ffErr.trim().slice(0, 300)}`)
          return reject(new UserError('Could not decode the audio.', 502))
        }
        const all = Buffer.concat(chunks, len)
        const samples = new Float32Array(Math.floor(len / 4))
        Buffer.from(samples.buffer).set(all.subarray(0, samples.length * 4))
        resolve({ info, samples })
      })
    })
  })
}

/** True when both external tools can be executed. */
export async function toolsAvailable(): Promise<{ ytdlp: string | null; ffmpeg: boolean }> {
  const run = (cmd: string, args: string[]) =>
    new Promise<string | null>((res) => {
      const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'], shell: false })
      let out = ''
      p.stdout.setEncoding('utf8').on('data', (d: string) => (out += d))
      p.on('error', () => res(null))
      p.on('close', (c) => res(c === 0 ? out.trim().split('\n')[0] : null))
    })
  const [y, f] = await Promise.all([run(config.ytdlp, ['--version']), run(config.ffmpeg, ['-version'])])
  return { ytdlp: y, ffmpeg: f !== null }
}
