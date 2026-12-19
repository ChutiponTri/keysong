/** Display-side helpers: transposition, spelling, bar layout and export. */
import type { AnalysisResult, ChordEvent } from '../dsp/analyze.ts'
import { chordName, keyName, keyPrefersFlats, mod12, romanNumeral, type Mode } from '../dsp/music.ts'

export type Spelling = 'auto' | 'sharps' | 'flats'

export interface ViewOptions {
  transpose: number
  simplify: boolean
  spelling: Spelling
}

export interface View {
  key: { tonic: number; mode: Mode }
  flats: boolean
  name: (c: ChordEvent) => string
  roman: (c: ChordEvent) => string
  keyLabel: (tonic: number, mode: Mode) => string
}

export function makeView(result: AnalysisResult, opts: ViewOptions): View {
  const tonic = mod12(result.key.tonic + opts.transpose)
  const mode = result.key.mode
  const flats = opts.spelling === 'auto' ? keyPrefersFlats(tonic, mode) : opts.spelling === 'flats'
  const shift = (c: ChordEvent) => ({
    ...c,
    root: c.root < 0 ? -1 : mod12(c.root + opts.transpose),
    bass: c.bass < 0 ? -1 : mod12(c.bass + opts.transpose),
  })
  return {
    key: { tonic, mode },
    flats,
    name: (c) => chordName(shift(c), flats, opts.simplify),
    roman: (c) => romanNumeral(c, result.key.tonic, result.key.mode, opts.simplify),
    keyLabel: (t, m) => keyName(mod12(t + opts.transpose), m, opts.spelling === 'auto' ? undefined : flats),
  }
}

/** Index of the chord sounding at time t (binary search; chords are sorted and contiguous). */
export function chordIndexAt(chords: ChordEvent[], t: number): number {
  let lo = 0
  let hi = chords.length - 1
  if (hi < 0 || t < chords[0].start) return -1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (chords[mid].start <= t) lo = mid
    else hi = mid - 1
  }
  return t < chords[lo].end ? lo : -1
}

export interface BarSlot {
  time: number
  chord: ChordEvent | null
  /** show the symbol here (chord changed, or first beat of the bar) */
  show: boolean
  changed: boolean
}

export interface Bar {
  start: number
  end: number
  slots: BarSlot[]
}

export function buildBars(result: AnalysisResult): Bar[] {
  const { beats, chords, beatsPerBar, downbeat, duration } = result
  if (!beats.length) return []
  const bars: Bar[] = []
  let prev: ChordEvent | null = null
  let ci = 0
  let cur: Bar | null = null
  for (let i = 0; i < beats.length; i++) {
    const t = beats[i]
    // sample slightly after the beat so a change on the beat is attributed to it
    const probe = Math.min(duration - 1e-3, t + 0.08)
    while (ci < chords.length - 1 && chords[ci].end <= probe) ci++
    const chord = chords[ci] && chords[ci].start <= probe && probe < chords[ci].end ? chords[ci] : null
    const isDownbeat = (i - downbeat) % beatsPerBar === 0
    if (!cur || isDownbeat) {
      cur = { start: t, end: t, slots: [] }
      bars.push(cur)
    }
    const changed = chord !== prev
    cur.slots.push({ time: t, chord, show: changed || cur.slots.length === 0, changed })
    prev = chord
  }
  for (let b = 0; b < bars.length; b++) bars[b].end = b + 1 < bars.length ? bars[b + 1].start : duration
  return bars
}

export function formatTime(s: number): string {
  if (!Number.isFinite(s) || s < 0) s = 0
  const m = Math.floor(s / 60)
  const sec = Math.floor(s % 60)
  return `${m}:${sec.toString().padStart(2, '0')}`
}

export function exportText(title: string, result: AnalysisResult, view: View, opts: ViewOptions): string {
  const lines: string[] = []
  lines.push(title)
  lines.push(`Key: ${view.keyLabel(result.key.tonic, result.key.mode)}  ·  Tempo: ${Math.round(result.bpm)} BPM  ·  Tuning: ${result.tuningCents >= 0 ? '+' : ''}${result.tuningCents} cents`)
  if (opts.transpose) lines.push(`Transposed ${opts.transpose > 0 ? '+' : ''}${opts.transpose} semitones`)
  if (result.keySections.length > 1) {
    lines.push('Key changes: ' + result.keySections.map((s) => `${formatTime(s.start)} ${view.keyLabel(s.tonic, s.mode)}`).join(', '))
  }
  lines.push('')
  const bars = buildBars(result)
  const cells = bars.map((bar) => {
    const parts = bar.slots.map((s) => (s.show && s.chord ? view.name(s.chord) : '.'))
    return ' ' + parts.join(' ') + ' '
  })
  for (let i = 0; i < cells.length; i += 4) {
    lines.push(`${formatTime(bars[i].start).padStart(5)}  |${cells.slice(i, i + 4).join('|')}|`)
  }
  lines.push('')
  lines.push('Generated locally by Keysong. Automatic transcription may contain errors.')
  return lines.join('\n')
}

export function exportJson(title: string, result: AnalysisResult, view: View): string {
  return JSON.stringify(
    {
      title,
      key: view.keyLabel(result.key.tonic, result.key.mode),
      keyConfidence: Number(result.key.confidence.toFixed(3)),
      bpm: result.bpm,
      tuningCents: result.tuningCents,
      beatsPerBar: result.beatsPerBar,
      keySections: result.keySections.map((s) => ({ start: +s.start.toFixed(2), end: +s.end.toFixed(2), key: view.keyLabel(s.tonic, s.mode) })),
      chords: result.chords.map((c) => ({
        start: +c.start.toFixed(2),
        end: +c.end.toFixed(2),
        chord: view.name(c),
        roman: view.roman(c),
        confidence: +c.confidence.toFixed(3),
      })),
    },
    null,
    2,
  )
}

/** Trigger a local download of generated text (Blob URL, revoked right after). */
export function download(filename: string, text: string, mime: string) {
  const blob = new Blob([text], { type: `${mime};charset=utf-8` })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename.replace(/[^\p{L}\p{M}\p{N}\-. ()[\]]+/gu, '_').slice(0, 120) || 'keysong'
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
