/** Client for the /api/youtube endpoint of the self-hosted server (same origin). */
import { ID_RE } from './ytid.ts'

const MAX_AUDIO_BYTES = 40 * 1024 * 1024

export interface ServerInfo {
  youtube: boolean
  /** an access code is required */
  locked: boolean
}

export async function serverAvailable(signal?: AbortSignal): Promise<ServerInfo> {
  try {
    const r = await fetch('api/youtube', { signal, cache: 'no-store', credentials: 'same-origin' })
    if (!r.ok || !(r.headers.get('content-type') ?? '').includes('application/json')) return { youtube: false, locked: false }
    const j = (await r.json()) as { youtube?: unknown; locked?: unknown }
    return { youtube: j.youtube === true, locked: j.locked === true }
  } catch {
    return { youtube: false, locked: false }
  }
}

/** Thrown when the server rejects the access code. */
export class AccessCodeError extends Error {}

export interface YouTubeAudio {
  bytes: ArrayBuffer
  title: string
  duration: number
  /** audio/mp4 (AAC) or audio/webm (Opus) */
  mime: string
}

/** Fetch the (low-bitrate) audio track of a video through the server. */
export async function fetchYouTubeAudio(id: string, code: string, onProgress: (frac: number) => void, signal: AbortSignal): Promise<YouTubeAudio> {
  if (!ID_RE.test(id)) throw new Error('Invalid video id.')
  let res: Response
  try {
    res = await fetch('api/youtube', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(code ? { id, code } : { id }),
      signal,
      credentials: 'same-origin',
      cache: 'no-store',
    })
  } catch (e) {
    if (signal.aborted) throw e
    throw new Error('Could not reach the Keysong server.', { cause: e })
  }
  const type = res.headers.get('content-type') ?? ''
  if (!res.ok || type.includes('application/json') || !res.body) {
    let msg = `Server error (${res.status}).`
    try {
      const j = (await res.json()) as { error?: unknown }
      if (typeof j.error === 'string') msg = j.error.slice(0, 300)
    } catch {
      /* not JSON */
    }
    if (res.status === 401) throw new AccessCodeError(msg)
    throw new Error(msg)
  }
  let title = 'YouTube video'
  try {
    title = decodeURIComponent(res.headers.get('x-title') ?? '').slice(0, 200) || title
  } catch {
    /* malformed header */
  }
  const duration = Number(res.headers.get('x-duration')) || 0
  const expected = Number(res.headers.get('x-audio-size')) || 0
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  for (;;) {
    let r: ReadableStreamReadResult<Uint8Array>
    try {
      r = await reader.read()
    } catch (e) {
      if (signal.aborted) throw e
      throw new Error('The download was interrupted. Please try again.', { cause: e })
    }
    if (r.done) break
    received += r.value.length
    if (received > MAX_AUDIO_BYTES) {
      void reader.cancel()
      throw new Error('The audio is too large.')
    }
    chunks.push(r.value)
    // without a size hint, assume ~130 kbit/s
    const total = expected || duration * 16500
    if (total > 0) onProgress(Math.min(0.99, received / total))
  }
  if (received === 0) throw new Error('The server returned no audio.')
  const bytes = new Uint8Array(received)
  let off = 0
  for (const c of chunks) {
    bytes.set(c, off)
    off += c.length
  }
  const mime = type.startsWith('audio/') ? type.split(';')[0] : 'audio/mp4'
  return { bytes: bytes.buffer, title, duration, mime }
}
