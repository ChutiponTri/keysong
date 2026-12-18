/** Client for the optional Keysong server (same origin only). */
import type { AnalysisResult } from '../dsp/analyze.ts'
import { ID_RE } from './ytid.ts'

const MAX_RESPONSE_BYTES = 20 * 1024 * 1024

export async function serverAvailable(signal?: AbortSignal): Promise<boolean> {
  try {
    const r = await fetch('api/health', { signal, cache: 'no-store', credentials: 'same-origin' })
    if (!r.ok || !(r.headers.get('content-type') ?? '').includes('application/json')) return false
    const j = (await r.json()) as { youtube?: unknown }
    return j.youtube === true
  } catch {
    return false
  }
}

function looksLikeResult(r: unknown): r is AnalysisResult {
  if (!r || typeof r !== 'object') return false
  const o = r as Record<string, unknown>
  return Array.isArray(o.chords) && Array.isArray(o.beats) && typeof o.duration === 'number' && !!o.key && typeof o.key === 'object'
}

export async function analyzeYouTube(
  id: string,
  onProgress: (stage: string, frac: number) => void,
  signal: AbortSignal,
): Promise<{ result: AnalysisResult; title: string }> {
  if (!ID_RE.test(id)) throw new Error('Invalid video id.')
  let res: Response
  try {
    res = await fetch('api/youtube', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
      signal,
      credentials: 'same-origin',
      cache: 'no-store',
    })
  } catch (e) {
    if (signal.aborted) throw e
    throw new Error('Could not reach the Keysong server.', { cause: e })
  }
  if (!res.ok || !res.body) {
    let msg = `Server error (${res.status}).`
    try {
      const j = (await res.json()) as { error?: unknown }
      if (typeof j.error === 'string') msg = j.error.slice(0, 300)
    } catch {
      /* not JSON */
    }
    throw new Error(msg)
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buf = ''
  let total = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    total += value.length
    if (total > MAX_RESPONSE_BYTES) {
      void reader.cancel()
      throw new Error('Response too large.')
    }
    buf += value
    let nl: number
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      let ev: { type?: unknown; stage?: unknown; frac?: unknown; result?: unknown; title?: unknown; message?: unknown }
      try {
        ev = JSON.parse(line)
      } catch {
        continue
      }
      if (ev.type === 'progress' && typeof ev.stage === 'string' && typeof ev.frac === 'number') {
        onProgress(ev.stage.slice(0, 100), Math.min(1, Math.max(0, ev.frac)))
      } else if (ev.type === 'result' && looksLikeResult(ev.result)) {
        void reader.cancel()
        return { result: ev.result, title: typeof ev.title === 'string' ? ev.title.slice(0, 200) : 'YouTube video' }
      } else if (ev.type === 'error') {
        void reader.cancel()
        throw new Error(typeof ev.message === 'string' ? ev.message.slice(0, 300) : 'Analysis failed.')
      }
    }
  }
  throw new Error('The server closed the connection unexpectedly.')
}
