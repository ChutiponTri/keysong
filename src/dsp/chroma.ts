/**
 * Spectral front-end.
 *
 *  1. Tuning estimate: magnitude-weighted circular mean of interpolated
 *     spectral-peak deviations from 12-TET.
 *  2. Log-frequency spectrum (3 bins / semitone, 84 semitones from A0),
 *     aligned to the estimated tuning.
 *  3. Spectral whitening (running mean/std over log frequency).
 *  4. Approximate note transcription: non-negative least squares against a
 *     dictionary of harmonic note profiles (in the spirit of Mauch's NNLS
 *     Chroma), solved with coordinate descent.
 *
 * The output is a per-frame note-activation matrix from which bass / treble /
 * full chroma are derived later.
 */
import { RealFFT, hann } from './fft.ts'

export const SR = 11025
export const N_FFT = 4096
export const HOP = 1024
export const N_NOTES = 84
export const MIDI_LOW = 21 // A0
const BINS_PER_SEMI = 3
const N_LOG = N_NOTES * BINS_PER_SEMI

export type Progress = (frac: number) => void

function frameInto(x: Float32Array, center: number, win: Float32Array, buf: Float32Array): void {
  const n = win.length
  const start = center - (n >> 1)
  if (start >= 0 && start + n <= x.length) {
    for (let i = 0; i < n; i++) buf[i] = x[start + i] * win[i]
  } else {
    for (let i = 0; i < n; i++) {
      const j = start + i
      buf[i] = j >= 0 && j < x.length ? x[j] * win[i] : 0
    }
  }
}

/** Returns the tuning offset in cents relative to A = 440 Hz, in [-50, 50). */
export function estimateTuning(x: Float32Array): number {
  const fft = new RealFFT(N_FFT)
  const win = hann(N_FFT)
  const buf = new Float32Array(N_FFT)
  const mag = new Float32Array(N_FFT / 2 + 1)
  const kLo = Math.ceil((150 * N_FFT) / SR)
  const kHi = Math.floor((2500 * N_FFT) / SR)
  const nFrames = Math.floor(x.length / HOP)
  // ~3 frames / second is plenty for a global estimate
  const stride = Math.max(1, Math.round(SR / HOP / 3))
  let sc = 0
  let ss = 0
  for (let f = 0; f < nFrames; f += stride) {
    frameInto(x, f * HOP, win, buf)
    fft.magnitude(buf, mag)
    let max = 0
    for (let k = kLo; k <= kHi; k++) if (mag[k] > max) max = mag[k]
    if (max < 1e-6) continue
    const thr = max * 0.1
    for (let k = kLo; k <= kHi; k++) {
      const b = mag[k]
      if (b < thr || b <= mag[k - 1] || b < mag[k + 1]) continue
      const a = Math.log(mag[k - 1] + 1e-12)
      const lb = Math.log(b)
      const c = Math.log(mag[k + 1] + 1e-12)
      const denom = a - 2 * lb + c
      const delta = denom < 0 ? (0.5 * (a - c)) / denom : 0
      const freq = ((k + delta) * SR) / N_FFT
      const cents = 1200 * Math.log2(freq / 440)
      const dev = cents - 100 * Math.round(cents / 100)
      const w = b / max
      const ang = (2 * Math.PI * dev) / 100
      sc += w * Math.cos(ang)
      ss += w * Math.sin(ang)
    }
  }
  if (sc === 0 && ss === 0) return 0
  return (100 * Math.atan2(ss, sc)) / (2 * Math.PI)
}

interface LogMap {
  // for each log bin: interpolation index/frac and optional max-range
  k0: Int32Array
  frac: Float32Array
  rLo: Int32Array
  rHi: Int32Array
}

function buildLogMap(tuningCents: number): LogMap {
  const k0 = new Int32Array(N_LOG)
  const frac = new Float32Array(N_LOG)
  const rLo = new Int32Array(N_LOG)
  const rHi = new Int32Array(N_LOG)
  const ref = 440 * Math.pow(2, tuningCents / 1200)
  const maxK = N_FFT / 2
  for (let j = 0; j < N_LOG; j++) {
    const midi = MIDI_LOW + (j - 1) / BINS_PER_SEMI
    const f = ref * Math.pow(2, (midi - 69) / 12)
    const k = (f * N_FFT) / SR
    const kk = Math.min(maxK - 1, Math.floor(k))
    k0[j] = kk
    frac[j] = Math.min(1, k - kk)
    const lo = Math.ceil(k * Math.pow(2, -1 / 72))
    const hi = Math.min(maxK, Math.floor(k * Math.pow(2, 1 / 72)))
    rLo[j] = lo
    rHi[j] = hi // empty when hi < lo
  }
  return { k0, frac, rLo, rHi }
}

interface Dictionary {
  /** sparse columns: for note n, bins[colStart[n]..colStart[n+1]) with weights */
  colStart: Int32Array
  bins: Int32Array
  weights: Float32Array
  /** Gram matrix WᵀW (N_NOTES²) */
  gram: Float64Array
}

function buildDictionary(): Dictionary {
  const SHAPE = 0.7 // harmonic amplitude decay
  const H = 20
  const dense = new Float64Array(N_NOTES * N_LOG)
  for (let n = 0; n < N_NOTES; n++) {
    const p0 = BINS_PER_SEMI * n + 1
    for (let h = 1; h <= H; h++) {
      const p = p0 + 12 * BINS_PER_SEMI * Math.log2(h)
      if (p > N_LOG - 1) break
      const amp = Math.pow(SHAPE, h - 1)
      for (let j = Math.floor(p - 1.5); j <= Math.ceil(p + 1.5); j++) {
        if (j < 0 || j >= N_LOG) continue
        const d = Math.abs(j - p)
        if (d >= 1.5) continue
        const c = Math.cos((Math.PI / 2) * (d / 1.5))
        dense[n * N_LOG + j] += amp * c * c
      }
    }
    let norm = 0
    for (let j = 0; j < N_LOG; j++) norm += dense[n * N_LOG + j] ** 2
    norm = Math.sqrt(norm)
    for (let j = 0; j < N_LOG; j++) dense[n * N_LOG + j] /= norm
  }
  const colStart = new Int32Array(N_NOTES + 1)
  const binsArr: number[] = []
  const wArr: number[] = []
  for (let n = 0; n < N_NOTES; n++) {
    colStart[n] = binsArr.length
    for (let j = 0; j < N_LOG; j++) {
      const v = dense[n * N_LOG + j]
      if (v > 1e-4) {
        binsArr.push(j)
        wArr.push(v)
      }
    }
  }
  colStart[N_NOTES] = binsArr.length
  const gram = new Float64Array(N_NOTES * N_NOTES)
  for (let a = 0; a < N_NOTES; a++) {
    for (let b = a; b < N_NOTES; b++) {
      let s = 0
      for (let j = 0; j < N_LOG; j++) s += dense[a * N_LOG + j] * dense[b * N_LOG + j]
      gram[a * N_NOTES + b] = s
      gram[b * N_NOTES + a] = s
    }
  }
  return { colStart, bins: Int32Array.from(binsArr), weights: Float32Array.from(wArr), gram }
}

let cachedDict: Dictionary | null = null

export interface NoteFrames {
  nFrames: number
  /** seconds between frames */
  hopSec: number
  /** nFrames × N_NOTES activations */
  notes: Float32Array
  /** per-frame spectral energy (RMS of magnitude spectrum) */
  energy: Float32Array
}

export function computeNoteFrames(x: Float32Array, tuningCents: number, progress?: Progress): NoteFrames {
  const dict = (cachedDict ??= buildDictionary())
  const map = buildLogMap(tuningCents)
  const fft = new RealFFT(N_FFT)
  const win = hann(N_FFT)
  const buf = new Float32Array(N_FFT)
  const mag = new Float32Array(N_FFT / 2 + 1)
  const logSpec = new Float64Array(N_LOG)
  const white = new Float64Array(N_LOG)
  const pre = new Float64Array(N_LOG + 1)
  const pre2 = new Float64Array(N_LOG + 1)
  const b = new Float64Array(N_NOTES)
  const h = new Float64Array(N_NOTES)
  const g = new Float64Array(N_NOTES)
  const nFrames = Math.floor(x.length / HOP) + 1
  const notes = new Float32Array(nFrames * N_NOTES)
  const energy = new Float32Array(nFrames)
  const { gram, colStart, bins, weights } = dict
  const HALF_W = 18 // whitening half-window (half an octave each side)

  for (let f = 0; f < nFrames; f++) {
    frameInto(x, f * HOP, win, buf)
    fft.magnitude(buf, mag)
    let e = 0
    for (let k = 0; k < mag.length; k++) e += mag[k] * mag[k]
    energy[f] = Math.sqrt(e / mag.length)
    if (e < 1e-10) continue

    // log-frequency spectrum
    for (let j = 0; j < N_LOG; j++) {
      const k = map.k0[j]
      let v = mag[k] + map.frac[j] * (mag[k + 1] - mag[k])
      for (let r = map.rLo[j]; r <= map.rHi[j]; r++) if (mag[r] > v) v = mag[r]
      logSpec[j] = v
    }
    // whitening: subtract running mean, divide by running std, half-wave rectify
    pre[0] = 0
    pre2[0] = 0
    for (let j = 0; j < N_LOG; j++) {
      pre[j + 1] = pre[j] + logSpec[j]
      pre2[j + 1] = pre2[j] + logSpec[j] * logSpec[j]
    }
    let any = false
    for (let j = 0; j < N_LOG; j++) {
      const lo = Math.max(0, j - HALF_W)
      const hi = Math.min(N_LOG, j + HALF_W + 1)
      const n = hi - lo
      const mean = (pre[hi] - pre[lo]) / n
      const varc = Math.max(0, (pre2[hi] - pre2[lo]) / n - mean * mean)
      const std = Math.sqrt(varc)
      const v = std > 1e-9 ? (logSpec[j] - mean) / std : 0
      white[j] = v > 0 ? v : 0
      if (v > 0) any = true
    }
    if (!any) continue

    // NNLS via coordinate descent: min ||W h - y||², h ≥ 0
    for (let n = 0; n < N_NOTES; n++) {
      let s = 0
      for (let i = colStart[n]; i < colStart[n + 1]; i++) s += weights[i] * white[bins[i]]
      b[n] = s
      h[n] = 0
      g[n] = -s
    }
    for (let sweep = 0; sweep < 40; sweep++) {
      let maxDelta = 0
      for (let n = 0; n < N_NOTES; n++) {
        const gn = g[n]
        if (h[n] === 0 && gn >= 0) continue
        const nv = Math.max(0, h[n] - gn / gram[n * N_NOTES + n])
        const d = nv - h[n]
        if (d === 0) continue
        h[n] = nv
        const row = n * N_NOTES
        for (let m = 0; m < N_NOTES; m++) g[m] += d * gram[row + m]
        const ad = d < 0 ? -d : d
        if (ad > maxDelta) maxDelta = ad
      }
      if (maxDelta < 1e-3) break
    }
    const off = f * N_NOTES
    for (let n = 0; n < N_NOTES; n++) notes[off + n] = h[n]
    if (progress && (f & 255) === 0) progress(f / nFrames)
  }
  return { nFrames, hopSec: HOP / SR, notes, energy }
}

/** Note-index weighting for bass and treble chroma (indices relative to MIDI_LOW). */
export const BASS_WEIGHTS = new Float32Array(N_NOTES)
export const TREBLE_WEIGHTS = new Float32Array(N_NOTES)
for (let n = 0; n < N_NOTES; n++) {
  const m = n + MIDI_LOW
  // bass: E1(28)…G3(55), full weight C1(24)+ ramp, fades out above F3
  BASS_WEIGHTS[n] = m < 24 ? 0 : m < 31 ? (m - 23) / 8 : m <= 50 ? 1 : m < 58 ? (58 - m) / 8 : 0
  // treble: chord voicings, ramps in from G2(43), full from C3(48) to C6(84), fades by C7
  TREBLE_WEIGHTS[n] = m < 43 ? 0 : m < 48 ? (m - 42) / 6 : m <= 84 ? 1 : m < 96 ? (96 - m) / 12 : 0
}

export const ONSET_N = 1024
export const ONSET_HOP = 256

/** Log-compressed spectral-flux onset strength envelope. */
export function computeOnsetEnvelope(x: Float32Array): { env: Float32Array; fps: number } {
  const fft = new RealFFT(ONSET_N)
  const win = hann(ONSET_N)
  const buf = new Float32Array(ONSET_N)
  const nb = ONSET_N / 2 + 1
  let prev = new Float32Array(nb)
  let cur = new Float32Array(nb)
  const nFrames = Math.floor(x.length / ONSET_HOP) + 1
  const env = new Float32Array(nFrames)
  // gain-normalise so the log compression behaves the same for quiet and loud masters
  let sum = 0
  for (let i = 0; i < x.length; i += 7) sum += x[i] * x[i]
  const rms = Math.sqrt(sum / Math.max(1, Math.ceil(x.length / 7))) || 1
  const gamma = 100 / (rms * 10)
  const kLo = Math.floor((30 * ONSET_N) / SR)
  for (let f = 0; f < nFrames; f++) {
    frameInto(x, f * ONSET_HOP, win, buf)
    fft.magnitude(buf, cur)
    let flux = 0
    for (let k = kLo; k < nb; k++) {
      const c = Math.log1p(gamma * cur[k])
      cur[k] = c
      const d = c - prev[k]
      if (d > 0 && f > 0) flux += d
    }
    env[f] = flux
    const t = prev
    prev = cur
    cur = t
  }
  return { env, fps: SR / ONSET_HOP }
}
