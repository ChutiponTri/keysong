/**
 * Pure helpers for transcribed lyrics: cutting the audio into Whisper-sized pieces
 * at quiet moments, cleaning Whisper's word list, and grouping words into lines.
 */
import type { TranscriptWord } from './transcribeProtocol.ts'

export const SPEECH_SR = 16000

/**
 * Split audio into pieces of at most `maxS` seconds, cutting at the quietest
 * 50 ms frame between `minS` and `maxS` (usually a breath between lyric lines).
 * Near-silent pieces are dropped (Whisper hallucinates on silence).
 */
export function splitPieces(audio: Float32Array, sr = SPEECH_SR, minS = 18, maxS = 29.5): [number, number][] {
  const hop = Math.round(sr * 0.05)
  const frames = Math.floor(audio.length / hop)
  const rms = new Float32Array(frames)
  let peak = 0
  for (let f = 0; f < frames; f++) {
    let s = 0
    for (let i = f * hop, e = i + hop; i < e; i++) s += audio[i] * audio[i]
    rms[f] = Math.sqrt(s / hop)
    if (rms[f] > peak) peak = rms[f]
  }
  const pieces: [number, number][] = []
  let start = 0
  while (start < frames) {
    const lo = start + Math.round(minS / 0.05)
    const hi = start + Math.round(maxS / 0.05)
    let end: number
    if (hi >= frames) end = frames
    else {
      // quietest point, averaged over 250 ms so a single drum gap doesn't win
      let best = lo
      let bestV = Infinity
      for (let f = lo; f <= hi; f++) {
        let v = 0
        for (let k = -2; k <= 2; k++) v += rms[Math.min(frames - 1, Math.max(0, f + k))]
        if (v < bestV) {
          bestV = v
          best = f
        }
      }
      end = best
    }
    let loud = 0
    for (let f = start; f < end; f++) if (rms[f] > peak * 0.05) loud++
    if (end - start >= 20 && loud >= 20) pieces.push([start * hop, Math.min(audio.length, end * hop)])
    start = end
  }
  return pieces
}

const NOISE_WORD = /^[\s[(♪*#~-]*(music|applause|laughter|instrumental|silence|intro|outro|音乐|音楽)?[\s\])♪*#~.-]*$/i
// scripts whose tokens are single syllables/characters (zero-length tokens are normal there)
const NO_SPACE_LANG_TEXT = /[\u0E00-\u0EFF\u1000-\u109F\u1780-\u17FF\u3040-\u30FF\u4E00-\u9FFF]/
const HALLUCINATION =
  /(thank(s| you) for watching|please subscribe|subscribe to|subtitles? by|captions? by|amara\.org|ขอบคุณที่รับชม|ติดตามช่อง|กดติดตาม|โปรดติดตาม|ซับไตเติ้ล|字幕|請不吝|ご視聴)/i

/** Remove Whisper artefacts: "[Music]", ♪, zero-length repeat chains and runaway durations. */
export function cleanWords(input: TranscriptWord[], duration: number): TranscriptWord[] {
  const words = input.slice().sort((a, b) => a.start - b.start)
  // decoder loops come out as dozens of words crammed into a fraction of a second
  // ("คุณ คุณ คุณ …", "you you you"); nobody sings that fast
  const junk = new Uint8Array(words.length)
  for (let i = 0, j = 0; i < words.length; i++) {
    if (j < i) j = i
    while (j < words.length && words[j].start < words[i].start + 1) j++
    const limit = NO_SPACE_LANG_TEXT.test(words[i].text) ? 30 : 12
    if (j - i > limit) junk.fill(1, i, j)
  }
  const out: TranscriptWord[] = []
  for (let i = 0; i < words.length; i++) {
    const w = words[i]
    const text = w.text.replace(/[♪♫]/g, '')
    if (!text.trim()) continue
    if (w.start >= duration) continue
    if (/^\s*[[(].*[\])]\s*$/.test(text)) continue // [Music], (instrumental)
    // a long "Music" is Whisper's label for an instrumental part, not a sung word
    if (NOISE_WORD.exec(text)?.[1] && w.end - w.start >= 1) continue
    if (junk[i]) continue
    out.push({ text, start: w.start, end: Math.min(w.end, w.start + 2.5, duration) })
  }
  return out
}

export interface TimedWord {
  /** display text, including its leading space if any */
  text: string
  start: number
  end: number
}

export interface TimedLine {
  start: number
  end: number
  words: TimedWord[]
}

const segmenters = new Map<string, Intl.Segmenter | null>()
function segmenter(lang: string): Intl.Segmenter | null {
  if (!segmenters.has(lang)) {
    try {
      segmenters.set(lang, new Intl.Segmenter(lang, { granularity: 'word' }))
    } catch {
      segmenters.set(lang, null)
    }
  }
  return segmenters.get(lang)!
}

/** Languages written without spaces between words. */
export const NO_SPACE_LANGS = new Set(['th', 'zh', 'ja', 'lo', 'my', 'km', 'yue'])

/**
 * Whisper tokens of one line → display words. Spaced languages: split at spaces.
 * Thai/Chinese/…: Intl.Segmenter word boundaries; each word is timed by its characters' tokens.
 */
function toDisplayWords(tokens: TranscriptWord[], lang: string): TimedWord[] {
  let text = ''
  const charTok: number[] = []
  tokens.forEach((t, ti) => {
    text += t.text
    for (let k = 0; k < t.text.length; k++) charTok.push(ti)
  })
  const bounds: [number, number][] = [] // [start, end) char ranges of words, leading space included
  const seg = NO_SPACE_LANGS.has(lang) ? segmenter(lang) : null
  if (seg) {
    let pendingStart = -1
    for (const s of seg.segment(text)) {
      if (!s.segment.trim()) {
        if (pendingStart < 0) pendingStart = s.index
        continue
      }
      // punctuation joins the previous word
      if (!s.isWordLike && bounds.length && !/\s/.test(text[s.index - 1] ?? '')) {
        bounds[bounds.length - 1][1] = s.index + s.segment.length
        continue
      }
      bounds.push([pendingStart >= 0 ? pendingStart : s.index, s.index + s.segment.length])
      pendingStart = -1
    }
  } else {
    const re = /\s*\S+/g
    let m: RegExpExecArray | null
    while ((m = re.exec(text))) bounds.push([m.index, m.index + m[0].length])
  }
  const words: TimedWord[] = []
  for (const [a, b] of bounds) {
    let first = a
    while (first < b - 1 && /\s/.test(text[first])) first++
    const t0 = tokens[charTok[first]]
    const t1 = tokens[charTok[b - 1]]
    words.push({ text: text.slice(a, b), start: t0.start, end: Math.max(t0.start, t1.end) })
  }
  if (words.length) words[0].text = words[0].text.trimStart()
  return words
}

/**
 * Group transcribed words into lyric lines: a new line starts at a pause in the
 * singing, or when a line gets long (preferably at a smaller pause).
 */
export function buildLines(raw: TranscriptWord[], lang: string, duration: number): TimedLine[] {
  const words = cleanWords(raw, duration)
  const noSpace = NO_SPACE_LANGS.has(lang)
  const maxChars = noSpace ? 30 : 42
  // Thai/Chinese/…: tokens are syllable pieces, so lines may only break at real word boundaries
  const boundary = new Set<number>()
  const seg = noSpace ? segmenter(lang) : null
  const offsets: number[] = []
  let full = ''
  for (const w of words) {
    offsets.push(full.length)
    full += w.text
  }
  if (seg) for (const sg of seg.segment(full)) boundary.add(sg.index)
  const groups: TranscriptWord[][] = []
  let cur: TranscriptWord[] = []
  let chars = 0
  for (let i = 0; i < words.length; i++) {
    const w = words[i]
    const prev = cur[cur.length - 1]
    const gap = prev ? w.start - prev.end : 0
    const startsWord = seg ? boundary.has(offsets[i]) && !/^\p{M}/u.test(w.text) : !noSpace || /^\s/.test(w.text) || !/^\p{M}/u.test(w.text)
    const brk =
      prev &&
      ((gap >= 0.9 && startsWord) ||
        gap >= 2.5 ||
        (gap >= 0.25 && chars >= maxChars * 0.45 && startsWord) ||
        (chars + w.text.length > maxChars && startsWord && (gap >= 0.1 || chars + w.text.length > maxChars * 1.3)))
    if (brk) {
      groups.push(cur)
      cur = []
      chars = 0
    }
    cur.push(w)
    chars += cur.length === 1 ? w.text.trimStart().length : w.text.length
  }
  if (cur.length) groups.push(cur)

  const lines: TimedLine[] = []
  for (const g of groups) {
    const ws = toDisplayWords(g, lang)
    if (!ws.length) continue
    const text = ws.map((w) => w.text).join('')
    if (HALLUCINATION.test(text) || repetitive(text)) continue
    lines.push({ start: ws[0].start, end: ws[ws.length - 1].end, words: ws })
  }
  // drop a line repeated 4+ times in a row (decoder loop); real choruses keep up to 3
  return lines.filter((l, i) => {
    const t = lineText(l)
    let n = 0
    for (let k = i - 1; k >= 0 && lineText(lines[k]) === t; k--) n++
    return n < 3
  })
}

/** "คุณ คุณ คุณ …", "oke oke oke": few distinct character trigrams for the length. */
export function repetitive(text: string): boolean {
  const t = text.replace(/\s+/g, ' ').trim()
  if (t.length < 12) return false
  const grams = new Set<string>()
  for (let i = 0; i + 3 <= t.length; i++) grams.add(t.slice(i, i + 3))
  return grams.size / (t.length - 2) < 0.4
}

export const lineText = (l: TimedLine) => l.words.map((w) => w.text).join('')
