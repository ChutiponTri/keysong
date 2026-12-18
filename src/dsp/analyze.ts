/**
 * Full analysis pipeline. Pure and synchronous: runs inside a Web Worker in
 * the app and directly under Node in the tests.
 */
import { SR, computeNoteFrames, computeOnsetEnvelope, estimateTuning } from './chroma.ts'
import { estimateTempo, normaliseOnset, trackBeats } from './beats.ts'
import {
  DEFAULT_DECODE,
  NO_CHORD,
  NQ,
  N_STATES,
  buildSegments,
  decodeChords,
  scoreSegment,
  slashBass,
  stateLabel,
  type Segment,
} from './chords.ts'
import { KEY_PARAMS, chordKeyScores, chromaKeyScores, keyFromIndex, keyIndex, rankKeys, type TimedChord } from './key.ts'
import type { ChordLabel, Mode } from './music.ts'

export const ANALYSIS_SR = SR
export const MIN_SECONDS = 3
export const MAX_SECONDS = 20 * 60

export interface ChordEvent extends ChordLabel {
  start: number
  end: number
  confidence: number
}

export interface KeySection {
  start: number
  end: number
  tonic: number
  mode: Mode
}

export interface AnalysisResult {
  duration: number
  tuningCents: number
  bpm: number
  tempoConfidence: number
  beats: number[]
  beatsPerBar: 3 | 4
  /** index into `beats` of the first downbeat */
  downbeat: number
  key: { tonic: number; mode: Mode; confidence: number }
  keyCandidates: { tonic: number; mode: Mode; prob: number }[]
  keySections: KeySection[]
  chords: ChordEvent[]
  /** normalised global pitch-class profile (C..B) */
  chroma: number[]
}

export type StageProgress = (stage: string, frac: number) => void

function median(a: number[]): number {
  if (!a.length) return 0
  const s = [...a].sort((x, y) => x - y)
  return s[s.length >> 1]
}

/** Regularise the tracked beats into a grid covering the whole track. */
function beatGrid(beats: number[], duration: number, period: number): number[] {
  if (beats.length < 4) {
    const step = period > 0.25 && period < 1.5 ? period : 0.5
    const g: number[] = []
    for (let t = 0; t < duration; t += step) g.push(t)
    return g
  }
  const out = [...beats]
  const head = out[1] - out[0]
  while (out[0] - head > 0.05) out.unshift(out[0] - head)
  const tail = out[out.length - 1] - out[out.length - 2]
  while (out[out.length - 1] + tail < duration - 0.05) out.push(out[out.length - 1] + tail)
  // split implausibly long gaps (tracker dropouts) to keep segments beat-sized
  const fixed: number[] = [out[0]]
  for (let i = 1; i < out.length; i++) {
    const gap = out[i] - fixed[fixed.length - 1]
    const n = Math.round(gap / period)
    if (n >= 2) for (let k = 1; k < n; k++) fixed.push(fixed[fixed.length - 1] + gap / n)
    fixed.push(out[i])
  }
  return fixed
}

function meterAndPhase(states: Int32Array, segs: Segment[]): { beatsPerBar: 3 | 4; phase: number } {
  const changes: number[] = []
  for (let i = 1; i < segs.length; i++) {
    if (segs[i].beat >= 0 && states[i] !== states[i - 1] && states[i] !== NO_CHORD) changes.push(segs[i].beat)
  }
  const best = (m: number) => {
    let bp = 0
    let bc = -1
    for (let p = 0; p < m; p++) {
      const c = changes.filter((b) => b % m === p).length
      if (c > bc) {
        bc = c
        bp = p
      }
    }
    return { phase: bp, frac: changes.length ? bc / changes.length : 0 }
  }
  const four = best(4)
  const three = best(3)
  if (changes.length >= 8 && three.frac > four.frac + 0.2) return { beatsPerBar: 3, phase: three.phase }
  return { beatsPerBar: 4, phase: four.phase }
}

function mergeChords(segs: Segment[], states: Int32Array, conf: Float32Array): ChordEvent[] {
  const out: ChordEvent[] = []
  let i = 0
  while (i < segs.length) {
    let j = i
    while (j + 1 < segs.length && states[j + 1] === states[i]) j++
    const s = states[i]
    const label = stateLabel(s)
    const bass = new Float64Array(12)
    const treble = new Float64Array(12)
    let cs = 0
    let dur = 0
    for (let k = i; k <= j; k++) {
      const d = segs[k].end - segs[k].start
      dur += d
      cs += conf[k] * d
      for (let p = 0; p < 12; p++) {
        bass[p] += segs[k].bass[p] * d
        treble[p] += segs[k].treble[p] * d
      }
    }
    if (s !== NO_CHORD) label.bass = slashBass(label.root, s % NQ, bass, treble)
    out.push({ ...label, start: segs[i].start, end: segs[j].end, confidence: dur > 0 ? cs / dur : 0 })
    i = j + 1
  }
  return out
}

const signature = (k: { tonic: number; mode: Mode }) => (k.mode === 'major' ? k.tonic : (k.tonic + 3) % 12)
const sameSignature = (a: { tonic: number; mode: Mode }, b: { tonic: number; mode: Mode }) => signature(a) === signature(b)

/** Sliding-window key tracking with a sticky Viterbi, to report modulations. */
function keySections(segs: Segment[], states: Int32Array, globalKey: number): KeySection[] {
  const n = segs.length
  const W = 16 // beats on each side
  if (n < W * 3) return []
  const timed: TimedChord[] = segs.map((s, i) => ({ label: stateLabel(states[i]), duration: s.end - s.start }))
  const obs: Float64Array[] = []
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - W)
    const hi = Math.min(n, i + W + 1)
    const chroma = new Float64Array(12)
    for (let k = lo; k < hi; k++) for (let p = 0; p < 12; p++) chroma[p] += segs[k].full[p]
    const cs = chromaKeyScores(chroma)
    const ch = chordKeyScores(timed.slice(lo, hi))
    const o = new Float64Array(24)
    for (let k = 0; k < 24; k++) o[k] = KEY_PARAMS.chromaWeight * cs[k] + ch[k] + (k === globalKey ? 0.05 : 0)
    obs.push(o)
  }
  const PEN = 12
  const BETA = 10
  const back = new Int32Array(n * 24)
  let prev = new Float64Array(24)
  for (let k = 0; k < 24; k++) prev[k] = BETA * obs[0][k]
  for (let t = 1; t < n; t++) {
    const cur = new Float64Array(24)
    let b = 0
    for (let k = 1; k < 24; k++) if (prev[k] > prev[b]) b = k
    for (let k = 0; k < 24; k++) {
      const sw = prev[b] - PEN
      if (prev[k] >= sw || b === k) {
        cur[k] = prev[k]
        back[t * 24 + k] = k
      } else {
        cur[k] = sw
        back[t * 24 + k] = b
      }
      cur[k] += BETA * obs[t][k]
    }
    prev = cur
  }
  const path = new Int32Array(n)
  let last = 0
  for (let k = 1; k < 24; k++) if (prev[k] > prev[last]) last = k
  path[n - 1] = last
  for (let t = n - 1; t > 0; t--) path[t - 1] = back[t * 24 + path[t]]
  const sections: KeySection[] = []
  let i = 0
  while (i < n) {
    let j = i
    while (j + 1 < n && path[j + 1] === path[i]) j++
    const { tonic, mode } = keyFromIndex(path[i])
    sections.push({ start: segs[i].start, end: segs[j].end, tonic, mode })
    i = j + 1
  }
  // ignore very short excursions; report only genuine modulations
  const solid = sections.filter((s) => s.end - s.start >= 30)
  if (solid.length < 2) return []
  const merged: KeySection[] = []
  for (const s of solid) {
    const prevS = merged[merged.length - 1]
    // a flip to the relative major/minor (same key signature) is not a modulation
    if (prevS && sameSignature(prevS, s)) prevS.end = s.end
    else merged.push({ ...s })
  }
  if (merged.length < 2) return []
  merged[0].start = 0
  for (let k = 1; k < merged.length; k++) merged[k].start = merged[k - 1].end
  merged[merged.length - 1].end = segs[n - 1].end
  return merged
}

export function analyzeAudio(x: Float32Array, progress?: StageProgress): AnalysisResult {
  const duration = x.length / SR
  if (duration < MIN_SECONDS) throw new Error(`Audio is too short (need at least ${MIN_SECONDS} s).`)
  if (duration > MAX_SECONDS + 1) throw new Error('Audio is longer than 20 minutes.')

  progress?.('Estimating tuning', 0)
  const tuningCents = estimateTuning(x)

  progress?.('Transcribing notes', 0.05)
  const frames = computeNoteFrames(x, tuningCents, (f) => progress?.('Transcribing notes', 0.05 + 0.7 * f))

  progress?.('Tracking beats', 0.76)
  const { env, fps } = computeOnsetEnvelope(x)
  const onset = normaliseOnset(env, fps)
  const tempo = estimateTempo(onset, fps)
  const beatFrames = trackBeats(onset, tempo.period)
  const periodSec = tempo.period / fps
  const grid = beatGrid(
    beatFrames.map((b) => b / fps),
    duration,
    periodSec,
  )

  progress?.('Recognising chords', 0.85)
  const bounds: number[] = []
  const beatIdx: number[] = []
  if (grid[0] > 0.05) {
    bounds.push(0)
    beatIdx.push(-1)
  }
  // Half-beat resolution: chord boundaries survive beat-phase / tempo-octave
  // errors; duration-weighted decoding keeps the smoothing tempo-invariant.
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] >= duration - 0.05) break
    bounds.push(Math.max(0, grid[i]))
    beatIdx.push(i)
    const next = i + 1 < grid.length ? grid[i + 1] : grid[i] + periodSec
    const mid = (grid[i] + next) / 2
    if (mid < duration - 0.05) {
      bounds.push(mid)
      beatIdx.push(-1)
    }
  }
  bounds.push(duration)
  const segs = buildSegments(frames, bounds, beatIdx)
  const energyRef = median(segs.map((s) => s.energy))
  const scores = segs.map((s) => {
    const o = new Float64Array(N_STATES)
    scoreSegment(s, energyRef, o)
    return o
  })

  // global pitch-class profile (energy-weighted by segment duration)
  const chroma = new Float64Array(12)
  for (const s of segs) for (let p = 0; p < 12; p++) chroma[p] += s.full[p] * (s.end - s.start)

  const weights = Float64Array.from(segs, (s) => Math.min(2.5, Math.max(0.3, (s.end - s.start) / 0.5)))

  // pass 1: no key prior → initial key estimate
  const pass1 = decodeChords(scores, DEFAULT_DECODE, weights)
  const timed1 = segs.map((s, i) => ({ label: stateLabel(pass1.states[i]), duration: s.end - s.start }))
  const chromaScores = chromaKeyScores(chroma)
  const key1 = rankKeys(chromaScores, chordKeyScores(timed1))[0]

  // pass 2: decode with a gentle in-key prior, then re-estimate the key
  progress?.('Estimating key', 0.93)
  const pass2 = decodeChords(scores, {
    ...DEFAULT_DECODE,
    key: { tonic: key1.tonic, mode: key1.mode, bonus: 0.035 * Math.min(1, key1.prob + 0.3) },
  }, weights)
  const timed2 = segs.map((s, i) => ({ label: stateLabel(pass2.states[i]), duration: s.end - s.start }))
  const ranked = rankKeys(chromaScores, chordKeyScores(timed2))
  const best = ranked[0]

  const chords = mergeChords(segs, pass2.states, pass2.confidence)
  const { beatsPerBar, phase } = meterAndPhase(pass2.states, segs)
  const sections = keySections(segs, pass2.states, keyIndex(best.tonic, best.mode))

  let cmax = 0
  for (let p = 0; p < 12; p++) cmax = Math.max(cmax, chroma[p])
  progress?.('Done', 1)
  return {
    duration,
    tuningCents: Math.round(tuningCents * 10) / 10,
    bpm: Math.round(tempo.bpm * 10) / 10,
    tempoConfidence: tempo.strength,
    beats: grid.filter((t) => t < duration),
    beatsPerBar,
    downbeat: phase,
    key: { tonic: best.tonic, mode: best.mode, confidence: best.prob },
    keyCandidates: ranked.slice(0, 4).map((k) => ({ tonic: k.tonic, mode: k.mode, prob: k.prob })),
    keySections: sections,
    chords,
    chroma: Array.from(chroma, (v) => (cmax > 0 ? v / cmax : 0)),
  }
}
