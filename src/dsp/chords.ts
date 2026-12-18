/**
 * Beat-synchronous chord recognition.
 *
 * Each beat segment gets bass / treble chroma from the NNLS note activations.
 * Chord candidates (12 roots × 10 qualities + "no chord") are scored by
 * compressed-chroma template similarity plus a bass-note term, then decoded
 * with Viterbi using a sticky transition model and an optional key prior.
 */
import { BASS_WEIGHTS, N_NOTES, TREBLE_WEIGHTS, type NoteFrames } from './chroma.ts'
import { QUALITIES, chordInKey, mod12, type ChordLabel, type Mode } from './music.ts'

export const NQ = QUALITIES.length
export const N_STATES = 12 * NQ + 1
export const NO_CHORD = 12 * NQ

export function stateLabel(s: number): ChordLabel {
  if (s === NO_CHORD) return { root: -1, quality: 'maj', bass: -1 }
  return { root: Math.floor(s / NQ), quality: QUALITIES[s % NQ].id, bass: -1 }
}

export interface Segment {
  start: number
  end: number
  /** index into the beat grid, or -1 for a leading partial segment */
  beat: number
  treble: Float64Array
  bass: Float64Array
  full: Float64Array
  energy: number
}

export function buildSegments(frames: NoteFrames, bounds: number[], beatIndexOfBound: number[]): Segment[] {
  const { notes, energy, hopSec, nFrames } = frames
  const segs: Segment[] = []
  for (let s = 0; s + 1 < bounds.length; s++) {
    const t0 = bounds[s]
    const t1 = bounds[s + 1]
    const treble = new Float64Array(12)
    const bass = new Float64Array(12)
    const full = new Float64Array(12)
    let f0 = Math.ceil(t0 / hopSec)
    let f1 = Math.floor(t1 / hopSec - 1e-9)
    if (f1 < f0) {
      f0 = f1 = Math.min(nFrames - 1, Math.round((t0 + t1) / 2 / hopSec))
    }
    f1 = Math.min(f1, nFrames - 1)
    let wsum = 0
    let esum = 0
    const span = f1 - f0 + 1
    for (let f = f0; f <= f1; f++) {
      // taper: frames near segment edges overlap neighbouring chords in the analysis window
      const rel = span > 2 ? (f - f0 + 0.5) / span : 0.5
      const w = 0.35 + 0.65 * Math.sin(Math.PI * rel)
      wsum += w
      esum += w * energy[f]
      const off = f * N_NOTES
      for (let n = 0; n < N_NOTES; n++) {
        const v = notes[off + n]
        if (v === 0) continue
        const pc = (n + 9) % 12 // note index 0 = A0 → pitch class 9
        treble[pc] += w * v * TREBLE_WEIGHTS[n]
        bass[pc] += w * v * BASS_WEIGHTS[n]
        full[pc] += w * v
      }
    }
    if (wsum > 0) {
      for (let i = 0; i < 12; i++) {
        treble[i] /= wsum
        bass[i] /= wsum
        full[i] /= wsum
      }
    }
    segs.push({ start: t0, end: t1, beat: beatIndexOfBound[s], treble, bass, full, energy: wsum > 0 ? esum / wsum : 0 })
  }
  return segs
}

const TREBLE_POW = 0.7
const BASS_W = 0.15
const N_SCORE = 0.62

/** Chord scores (higher = better) for every state, for one segment. */
export function scoreSegment(seg: Segment, energyRef: number, out: Float64Array): void {
  const tn = new Float64Array(12)
  let norm = 0
  let tmax = 0
  for (let i = 0; i < 12; i++) {
    const v = Math.pow(seg.treble[i], TREBLE_POW)
    tn[i] = v
    norm += v * v
    if (seg.treble[i] > tmax) tmax = seg.treble[i]
  }
  norm = Math.sqrt(norm)
  let bmax = 0
  for (let i = 0; i < 12; i++) if (seg.bass[i] > bmax) bmax = seg.bass[i]
  const presence = tmax > 0 ? Math.min(1, bmax / (0.5 * tmax)) : bmax > 0 ? 1 : 0
  const bw = BASS_W * presence
  const relEnergy = energyRef > 0 ? seg.energy / energyRef : 0
  if (norm <= 1e-12 || relEnergy < 0.03) {
    out.fill(-1)
    out[NO_CHORD] = 1
    return
  }
  for (let i = 0; i < 12; i++) tn[i] /= norm
  for (let r = 0; r < 12; r++) {
    for (let q = 0; q < NQ; q++) {
      const iv = QUALITIES[q].intervals
      let s = 0
      let bt = 0
      for (let k = 0; k < iv.length; k++) {
        const pc = (r + iv[k]) % 12
        s += tn[pc]
        if (bmax > 0) {
          const bv = seg.bass[pc] / bmax
          const w = k === 0 ? bv : 0.7 * bv
          if (w > bt) bt = w
        }
      }
      out[r * NQ + q] = s / Math.sqrt(iv.length) + bw * bt + QUALITIES[q].prior
    }
  }
  // "no chord": a flat chroma scores ~0.5 against triads; quiet passages get a boost
  const quiet = relEnergy < 0.12 ? (0.12 - relEnergy) / 0.09 : 0
  out[NO_CHORD] = N_SCORE + bw * 0.35 + 0.4 * Math.min(1, quiet)
}

export interface DecodeOptions {
  beta: number
  switchPenalty: number
  key?: { tonic: number; mode: Mode; bonus: number }
}

export const DEFAULT_DECODE: DecodeOptions = { beta: 15, switchPenalty: 3.5 }

export interface Decoded {
  states: Int32Array
  confidence: Float32Array
}

/**
 * Viterbi decoding. `weights` scale each segment's emission by its duration
 * (relative to 0.5 s) so the smoothing behaves the same at any tempo.
 */
export function decodeChords(scores: Float64Array[], opts: DecodeOptions, weights?: Float64Array): Decoded {
  const T = scores.length
  const states = new Int32Array(T)
  const confidence = new Float32Array(T)
  if (!T) return { states, confidence }
  const S = N_STATES
  const bonus = new Float64Array(S)
  if (opts.key) {
    for (let s = 0; s < NO_CHORD; s++) {
      const l = stateLabel(s)
      if (chordInKey(l.root, l.quality, opts.key.tonic, opts.key.mode)) bonus[s] = opts.key.bonus
    }
  }
  const { beta, switchPenalty } = opts
  const back = new Int32Array(T * S)
  let prev = new Float64Array(S)
  let cur = new Float64Array(S)
  const w0 = weights ? weights[0] : 1
  for (let s = 0; s < S; s++) prev[s] = w0 * beta * (scores[0][s] + bonus[s])
  for (let t = 1; t < T; t++) {
    // best and runner-up previous states: switching into s comes from the
    // best state other than s itself
    let b1 = -Infinity
    let a1 = 0
    let b2 = -Infinity
    let a2 = 0
    for (let s = 0; s < S; s++) {
      const v = prev[s]
      if (v > b1) {
        b2 = b1
        a2 = a1
        b1 = v
        a1 = s
      } else if (v > b2) {
        b2 = v
        a2 = s
      }
    }
    const sc = scores[t]
    const wt = weights ? weights[t] : 1
    for (let s = 0; s < S; s++) {
      const stay = prev[s]
      const src = s === a1 ? a2 : a1
      const sw = (s === a1 ? b2 : b1) - switchPenalty
      let v: number
      if (stay >= sw) {
        v = stay
        back[t * S + s] = s
      } else {
        v = sw
        back[t * S + s] = src
      }
      cur[s] = v + wt * beta * (sc[s] + bonus[s])
    }
    const tmp = prev
    prev = cur
    cur = tmp
  }
  let best = 0
  for (let s = 1; s < S; s++) if (prev[s] > prev[best]) best = s
  states[T - 1] = best
  for (let t = T - 1; t > 0; t--) states[t - 1] = back[t * S + states[t]]
  for (let t = 0; t < T; t++) {
    // local posterior proxy: softmax of emission scores at this segment
    const sc = scores[t]
    let mx = -Infinity
    for (let s = 0; s < S; s++) if (sc[s] > mx) mx = sc[s]
    let z = 0
    for (let s = 0; s < S; s++) z += Math.exp(beta * (sc[s] - mx))
    confidence[t] = Math.exp(beta * (sc[states[t]] - mx)) / z
  }
  return { states, confidence }
}

/** Pick the bass note to show as an inversion, if the evidence is clear. */
export function slashBass(root: number, quality: number, bass: Float64Array, treble: Float64Array): number {
  let bmax = 0
  let barg = -1
  for (let i = 0; i < 12; i++) {
    if (bass[i] > bmax) {
      bmax = bass[i]
      barg = i
    }
  }
  let tmax = 0
  for (let i = 0; i < 12; i++) if (treble[i] > tmax) tmax = treble[i]
  if (barg < 0 || bmax < 0.5 * tmax || barg === root) return -1
  const iv = QUALITIES[quality].intervals
  const isTone = iv.some((i) => mod12(root + i) === barg)
  if (!isTone) return -1
  if (bass[root] > 0.55 * bmax) return -1
  return barg
}
