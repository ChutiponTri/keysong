/**
 * Key estimation combining two independent sources of evidence:
 *  - pitch-class distribution vs. key profiles (Krumhansl–Kessler and
 *    Temperley–Kostka–Payne, averaged), and
 *  - harmonic function of the recognised chords (tonic / dominant /
 *    subdominant weighting, plus opening and closing chords),
 * which resolves most relative major/minor confusions that profile matching
 * alone gets wrong.
 */
import { KK_MAJOR, KK_MINOR, TKP_MAJOR, TKP_MINOR, chordInKey, mod12, type ChordLabel, type Mode } from './music.ts'

export interface KeyCandidate {
  tonic: number
  mode: Mode
  score: number
  prob: number
}

export const keyIndex = (tonic: number, mode: Mode): number => (mode === 'major' ? 0 : 12) + mod12(tonic)
export const keyFromIndex = (i: number): { tonic: number; mode: Mode } => ({
  tonic: i % 12,
  mode: i < 12 ? 'major' : 'minor',
})

function pearson(a: ArrayLike<number>, b: ArrayLike<number>, shift: number): number {
  let ma = 0
  let mb = 0
  for (let i = 0; i < 12; i++) {
    ma += a[i]
    mb += b[i]
  }
  ma /= 12
  mb /= 12
  let num = 0
  let da = 0
  let db = 0
  for (let i = 0; i < 12; i++) {
    const x = a[(i + shift) % 12] - ma
    const y = b[i] - mb
    num += x * y
    da += x * x
    db += y * y
  }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : 0
}

export function chromaKeyScores(chroma: ArrayLike<number>): Float64Array {
  const out = new Float64Array(24)
  for (let t = 0; t < 12; t++) {
    out[t] = 0.5 * (pearson(chroma, KK_MAJOR, t) + pearson(chroma, TKP_MAJOR, t))
    out[12 + t] = 0.5 * (pearson(chroma, KK_MINOR, t) + pearson(chroma, TKP_MINOR, t))
  }
  return out
}

function chordWeight(c: ChordLabel, tonic: number, mode: Mode): number {
  const d = mod12(c.root - tonic)
  const q = c.quality
  const majLike = q === 'maj' || q === 'maj7' || q === '7' || q === 'sus2' || q === 'sus4'
  const minLike = q === 'min' || q === 'm7'
  if (mode === 'major') {
    if (d === 0 && majLike && q !== '7') return 1
    if (d === 7 && majLike) return 0.7
    if (d === 5 && majLike && q !== '7') return 0.6
    if ((d === 9 || d === 2) && minLike) return 0.45
    if (d === 4 && minLike) return 0.35
    if (d === 11 && (q === 'dim' || q === 'm7b5')) return 0.3
    if (chordInKey(c.root, q, tonic, mode)) return 0.2
    // common borrowed / secondary chords: ♭VII, iv, ♭VI, II(V/V), III(V/vi)
    if ((d === 10 || d === 8) && majLike) return -0.1
    if (d === 5 && minLike) return -0.1
    if ((d === 2 || d === 4 || d === 9) && majLike) return -0.15
    return -0.4
  }
  if (d === 0 && minLike) return 1
  if (d === 7 && majLike) return 0.7
  if (d === 5 && minLike) return 0.6
  if (d === 7 && minLike) return 0.5
  if (d === 8 && majLike && q !== '7') return 0.5
  if ((d === 3 || d === 10) && majLike) return 0.45
  if (d === 2 && (q === 'dim' || q === 'm7b5')) return 0.3
  if (d === 11 && (q === 'dim' || q === 'm7b5')) return 0.3
  if (chordInKey(c.root, q, tonic, mode)) return 0.2
  if (d === 0 && majLike) return -0.1 // picardy third
  if (d === 5 && majLike) return -0.1 // dorian IV
  return -0.4
}

export interface TimedChord {
  label: ChordLabel
  duration: number
}

export function chordKeyScores(chords: TimedChord[]): Float64Array {
  const out = new Float64Array(24)
  const voiced = chords.filter((c) => c.label.root >= 0 && c.duration > 0)
  // √duration: closer to "how often" than "how long", so one long (or
  // wrongly merged) chord cannot outvote a recurring tonic
  const w = (c: TimedChord) => Math.pow(c.duration, KEY_PARAMS.durationPower)
  const total = voiced.reduce((a, c) => a + w(c), 0)
  if (total <= 0) return out
  const first = voiced[0]
  const last = voiced[voiced.length - 1]
  for (let k = 0; k < 24; k++) {
    const { tonic, mode } = keyFromIndex(k)
    let s = 0
    for (const c of voiced) s += w(c) * chordWeight(c.label, tonic, mode)
    s /= total
    const isTonic = (c: TimedChord) =>
      mod12(c.label.root) === tonic &&
      (mode === 'major'
        ? c.label.quality === 'maj' || c.label.quality === 'maj7'
        : c.label.quality === 'min' || c.label.quality === 'm7')
    if (isTonic(last)) s += 0.12
    if (isTonic(first)) s += 0.06
    out[k] = s
  }
  return out
}

/** Key-model weights (tuned on synthetic + real recordings, see tests/). */
export const KEY_PARAMS = {
  /** pitch-profile evidence relative to chord function (profiles over-reward the loudest pitch class in real mixes) */
  chromaWeight: 0.4,
  /** chord weight = duration^durationPower (0.5: "how often" rather than "how long") */
  durationPower: 0.5,
}

export function rankKeys(chromaScores: Float64Array, chordScores: Float64Array): KeyCandidate[] {
  const total = new Float64Array(24)
  let mx = -Infinity
  for (let k = 0; k < 24; k++) {
    total[k] = KEY_PARAMS.chromaWeight * chromaScores[k] + chordScores[k]
    if (total[k] > mx) mx = total[k]
  }
  const TEMP = 14
  let z = 0
  for (let k = 0; k < 24; k++) z += Math.exp(TEMP * (total[k] - mx))
  const list: KeyCandidate[] = []
  for (let k = 0; k < 24; k++) {
    const { tonic, mode } = keyFromIndex(k)
    list.push({ tonic, mode, score: total[k], prob: Math.exp(TEMP * (total[k] - mx)) / z })
  }
  return list.sort((a, b) => b.score - a.score)
}
