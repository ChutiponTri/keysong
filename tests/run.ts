/**
 * Accuracy / regression tests for the DSP pipeline.
 * Run: node tests/run.ts   (Node ≥ 23, native TypeScript type stripping)
 */
import { RealFFT } from '../src/dsp/fft.ts'
import { StreamingResampler, resampleBuffer } from '../src/dsp/resample.ts'
import { analyzeAudio, type AnalysisResult } from '../src/dsp/analyze.ts'
import { QUALITY_BY_ID, keyName, chordName, type QualityId } from '../src/dsp/music.ts'
import { render, type Song } from './synth.ts'

let failures = 0
function check(cond: boolean, msg: string) {
  if (!cond) failures++
  console.log(`${cond ? '  ok ' : 'FAIL '} ${msg}`)
}

// ---------- FFT vs naive DFT ----------
{
  const n = 64
  const x = Float64Array.from({ length: n }, (_, i) => Math.sin(i * 0.37) + 0.5 * Math.cos(i * 1.3) + (i % 5) * 0.1)
  const out = new Float32Array(n / 2 + 1)
  new RealFFT(n).magnitude(x, out)
  let maxErr = 0
  for (let k = 0; k <= n / 2; k++) {
    let re = 0
    let im = 0
    for (let i = 0; i < n; i++) {
      re += x[i] * Math.cos((2 * Math.PI * k * i) / n)
      im -= x[i] * Math.sin((2 * Math.PI * k * i) / n)
    }
    maxErr = Math.max(maxErr, Math.abs(Math.hypot(re, im) - out[k]))
  }
  check(maxErr < 1e-4, `FFT matches DFT (max err ${maxErr.toExponential(2)})`)
}

// ---------- resampler ----------
{
  const srIn = 48000
  const x = new Float32Array(srIn)
  for (let i = 0; i < x.length; i++) x[i] = Math.sin((2 * Math.PI * 440 * i) / srIn) + 0.5 * Math.sin((2 * Math.PI * 9000 * i) / srIn)
  const y = resampleBuffer(x, srIn, 11025)
  // the 9 kHz component must be removed, the 440 Hz one preserved
  let err = 0
  let cnt = 0
  for (let j = 500; j < y.length - 500; j++) {
    const ref = Math.sin((2 * Math.PI * 440 * j) / 11025)
    err += (y[j] - ref) ** 2
    cnt++
  }
  const rmsErr = Math.sqrt(err / cnt)
  check(Math.abs(y.length - 11025) <= 1, `resampler length ${y.length}`)
  check(rmsErr < 0.01, `resampler passband + anti-alias (rms err ${rmsErr.toFixed(4)})`)
}

// ---------- streaming resampler == one-shot resampler ----------
{
  const x = new Float32Array(48000 * 2)
  for (let i = 0; i < x.length; i++) x[i] = Math.sin(i * 0.031) * Math.cos(i * 0.0007)
  const whole = resampleBuffer(x, 48000, 11025)
  const r = new StreamingResampler(48000, 11025)
  for (let i = 0; i < x.length; i += 8192) r.push(x.subarray(i, Math.min(x.length, i + 8192)))
  r.flush()
  const streamed = r.view()
  let maxDiff = 0
  for (let i = 0; i < whole.length; i++) maxDiff = Math.max(maxDiff, Math.abs(whole[i] - streamed[i]))
  check(streamed.length === whole.length && maxDiff < 1e-6, `streaming resampler matches one-shot (${streamed.length} samples)`)
}

// ---------- full pipeline on synthetic songs ----------
const C = 0, Db = 1, D = 2, Eb = 3, E = 4, F = 5, G = 7, Ab = 8, A = 9, Bb = 10, B = 11
const ch = (root: number, quality: QualityId, beats = 4) => ({ root, quality, beats })

const songs: Song[] = [
  { name: 'G major pop, +18c', bpm: 100, cents: 18, key: { tonic: G, mode: 'major' }, repeats: 4,
    bars: [ch(G, 'maj'), ch(D, 'maj'), ch(E, 'min'), ch(C, 'maj')] },
  { name: 'A minor, -25c', bpm: 128, cents: -25, key: { tonic: A, mode: 'minor' }, repeats: 3, seed: 7,
    bars: [ch(A, 'min'), ch(F, 'maj'), ch(C, 'maj'), ch(G, 'maj'), ch(A, 'min'), ch(D, 'min'), ch(E, '7'), ch(A, 'min')] },
  { name: 'E♭ jazz 7ths', bpm: 90, cents: 0, key: { tonic: Eb, mode: 'major' }, repeats: 4, seed: 3,
    bars: [ch(Eb, 'maj7'), ch(C, 'm7'), ch(F, 'm7'), ch(Bb, '7')] },
  { name: 'D major, 2-beat changes', bpm: 112, cents: 5, key: { tonic: D, mode: 'major' }, repeats: 4, seed: 11,
    bars: [ch(D, 'maj', 2), ch(A, 'maj', 2), ch(B, 'min', 2), ch(G, 'maj', 2), ch(E, 'min', 2), ch(A, 'maj', 2), ch(D, 'maj', 4)] },
  { name: 'F minor ballad', bpm: 72, cents: -8, key: { tonic: F, mode: 'minor' }, repeats: 3, seed: 5,
    bars: [ch(F, 'min'), ch(Db, 'maj'), ch(Ab, 'maj'), ch(Eb, 'maj'), ch(Bb, 'min'), ch(C, '7')] },
  { name: 'B major sus/dim', bpm: 120, cents: 0, key: { tonic: B, mode: 'major' }, repeats: 3, seed: 9,
    bars: [ch(B, 'maj'), ch(E, 'maj'), ch(F + 1, 'sus4', 2), ch(F + 1, 'maj', 2), ch(A + 1, 'dim', 2), ch(B, 'maj', 2)] },
  { name: 'C major, 60 BPM', bpm: 60, cents: 12, key: { tonic: C, mode: 'major' }, repeats: 3, seed: 21,
    bars: [ch(C, 'maj'), ch(A, 'min'), ch(F, 'maj'), ch(G, '7'), ch(C, 'maj', 2), ch(E, 'min', 2), ch(F, 'maj', 2), ch(G, 'maj', 2)] },
  { name: 'E minor, 140 BPM', bpm: 140, cents: -3, key: { tonic: E, mode: 'minor' }, repeats: 3, seed: 33,
    bars: [ch(E, 'min', 2), ch(C, 'maj', 2), ch(G, 'maj', 2), ch(D, 'maj', 2), ch(E, 'min'), ch(B, '7')] },
  { name: 'A♭ major, no drums', bpm: 96, cents: 30, key: { tonic: Ab, mode: 'major' }, repeats: 4, seed: 41, drums: false,
    bars: [ch(Ab, 'maj'), ch(F, 'min'), ch(Db, 'maj'), ch(Eb, 'maj')] },
]

const simpleTriad = (q: QualityId) => QUALITY_BY_ID[q].simple

function evaluate(res: AnalysisResult, truth: ReturnType<typeof render>['truth']) {
  let n = 0, exact = 0, triad = 0, root = 0
  for (const tc of truth) {
    for (let t = tc.start + 0.15; t < tc.end - 0.15; t += 0.05) {
      const d = res.chords.find((c) => c.start <= t && t < c.end)
      n++
      if (!d || d.root < 0) continue
      if (d.root === tc.root) root++
      if (d.root === tc.root && simpleTriad(d.quality) === simpleTriad(tc.quality)) triad++
      if (d.root === tc.root && d.quality === tc.quality) exact++
    }
  }
  return { exact: exact / n, triad: triad / n, root: root / n }
}

let sumExact = 0
let sumTriad = 0
for (const song of songs) {
  const { audio, truth } = render(song)
  const t0 = performance.now()
  const res = analyzeAudio(audio)
  const ms = performance.now() - t0
  const acc = evaluate(res, truth)
  sumExact += acc.exact
  sumTriad += acc.triad
  console.log(`\n# ${song.name}  (${(audio.length / 11025).toFixed(1)} s audio, analysed in ${ms.toFixed(0)} ms)`)
  console.log(`  key=${keyName(res.key.tonic, res.key.mode)} (${(res.key.confidence * 100).toFixed(0)}%)  tuning=${res.tuningCents}c  bpm=${res.bpm}  meter=${res.beatsPerBar}`)
  console.log(`  chords: ${res.chords.slice(0, 14).map((c) => chordName(c, false)).join(' ')}`)
  console.log(`  accuracy exact=${(acc.exact * 100).toFixed(1)}%  triad=${(acc.triad * 100).toFixed(1)}%  root=${(acc.root * 100).toFixed(1)}%`)
  check(res.key.tonic === song.key.tonic && res.key.mode === song.key.mode, `key ${keyName(song.key.tonic, song.key.mode)}`)
  check(Math.abs(res.tuningCents - song.cents) < 6, `tuning ${song.cents}c (got ${res.tuningCents}c)`)
  const bpmOk = [1, 2, 0.5].some((m) => Math.abs(res.bpm - song.bpm * m) / (song.bpm * m) < 0.03)
  check(bpmOk, `tempo ${song.bpm} (got ${res.bpm})`)
  check(acc.triad > 0.85, `triad accuracy > 85%`)
}
// ---------- modulation: C major → D major ----------
{
  const prog = (t: number) => [ch(t, 'maj'), ch((t + 9) % 12, 'min'), ch((t + 5) % 12, 'maj'), ch((t + 7) % 12, 'maj')]
  const a = render({ name: 'mod-a', bpm: 110, cents: 0, key: { tonic: C, mode: 'major' }, repeats: 8, seed: 51, bars: prog(C) })
  const b = render({ name: 'mod-b', bpm: 110, cents: 0, key: { tonic: D, mode: 'major' }, repeats: 8, seed: 52, bars: prog(D) })
  const audio = new Float32Array(a.audio.length + b.audio.length)
  audio.set(a.audio)
  audio.set(b.audio, a.audio.length)
  const res = analyzeAudio(audio)
  const secs = res.keySections.map((s) => `${keyName(s.tonic, s.mode)} ${s.start.toFixed(0)}–${s.end.toFixed(0)}s`).join(', ')
  console.log(`\n# modulation C→D (${(audio.length / 11025).toFixed(0)} s): sections: ${secs || 'none'}`)
  check(
    res.keySections.length === 2 && res.keySections[0].tonic === C && res.keySections[1].tonic === D &&
      Math.abs(res.keySections[1].start - a.audio.length / 11025) < 6,
    'detects modulation C major → D major',
  )
}

// ---------- silence / too short ----------
{
  let threw = false
  try {
    analyzeAudio(new Float32Array(11025))
  } catch {
    threw = true
  }
  check(threw, 'rejects audio shorter than the minimum')
  const res = analyzeAudio(new Float32Array(11025 * 10))
  check(res.chords.every((c) => c.root < 0), 'silence → no chords')
}

console.log(`\nmean exact=${((sumExact / songs.length) * 100).toFixed(1)}%  mean triad=${((sumTriad / songs.length) * 100).toFixed(1)}%`)
if (failures) {
  console.log(`\n${failures} check(s) failed`)
  process.exit(1)
}
console.log('\nall checks passed')
