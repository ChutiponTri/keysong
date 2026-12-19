/**
 * MP3 encoder worker (LAME, pure JS): PCM in, MP3 bytes out. Used for the
 * "Download MP3" button, so the server never needs ffmpeg.
 *   in:  { left: Float32Array, right?: Float32Array, sampleRate, kbps }
 *   out: { type: 'progress', frac } | { type: 'done', mp3: Uint8Array } | { type: 'error', message }
 */
import { Mp3Encoder } from '@breezystack/lamejs'

const post = (m: unknown, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(m, transfer)

function toInt16(x: Float32Array, a: number, b: number): Int16Array {
  const out = new Int16Array(b - a)
  for (let i = a; i < b; i++) {
    const v = Math.max(-1, Math.min(1, x[i]))
    out[i - a] = v < 0 ? v * 0x8000 : v * 0x7fff
  }
  return out
}

self.onmessage = (e: MessageEvent<{ left: Float32Array; right?: Float32Array; sampleRate: number; kbps: number }>) => {
  try {
    const { left, right, sampleRate, kbps } = e.data
    if (!(left instanceof Float32Array) || ![32000, 44100, 48000].includes(sampleRate)) throw new Error('bad input')
    const stereo = right instanceof Float32Array && right.length === left.length
    const enc = new Mp3Encoder(stereo ? 2 : 1, sampleRate, Math.min(320, Math.max(64, kbps | 0)))
    const parts: Uint8Array[] = []
    const block = 1152 * 64
    let lastReport = 0
    for (let i = 0; i < left.length; i += block) {
      const j = Math.min(left.length, i + block)
      const buf = stereo ? enc.encodeBuffer(toInt16(left, i, j), toInt16(right!, i, j)) : enc.encodeBuffer(toInt16(left, i, j))
      if (buf.length) parts.push(buf.slice())
      if (j - lastReport > sampleRate * 10) {
        lastReport = j
        post({ type: 'progress', frac: j / left.length })
      }
    }
    const end = enc.flush()
    if (end.length) parts.push(end.slice())
    const total = parts.reduce((n, p) => n + p.length, 0)
    const mp3 = new Uint8Array(total)
    let off = 0
    for (const p of parts) {
      mp3.set(p, off)
      off += p.length
    }
    post({ type: 'done', mp3 }, [mp3.buffer])
  } catch (err) {
    console.error('[mp3]', err)
    post({ type: 'error', message: 'MP3 encoding failed.' })
  }
}
