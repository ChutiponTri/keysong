/**
 * Lyrics: search LRCLIB (free, open lyrics database with time-synced LRC lyrics),
 * parse LRC, and lay the detected chords out over the lyric lines.
 *
 * Only the cleaned song title is sent to lrclib.net (no cookies, no referrer).
 * Everything returned is treated as untrusted text: types and sizes are validated
 * and React renders it as text.
 */
import type { ChordEvent } from '../dsp/analyze.ts'
import type { TimedLine } from './transcript.ts'

const API = 'https://lrclib.net/api/search'
const MAX_TEXT = 100_000
const MAX_RESULTS = 20

export interface LyricLine {
  t: number
  text: string
}

export interface LyricsTrack {
  id: number
  track: string
  artist: string
  album: string
  duration: number
  instrumental: boolean
  synced: LyricLine[] | null
  plain: string | null
}

// ---------------- title cleanup & search ----------------

const NOISE =
  /\b(official|music|lyrics?|video|audio|visuali[sz]er|mv|m\/v|hd|hq|4k|remaster(ed)?|full|version|explicit|clean|color coded)\b/gi

/** "Passenger | Let Her Go (Official Video)" → "Passenger Let Her Go" */
export function cleanTitle(raw: string): string {
  let s = raw.normalize('NFKC')
  s = s.replace(/\.(mp3|m4a|wav|flac|ogg|opus|aac|webm)$/i, '')
  s = s.replace(/^\s*\d{1,3}\s*[-.)_]\s+/, '') // "01 - " track numbers
  s = s.replace(/[([{【「][^)\]}】」]*[)\]}】」]/g, ' ') // (Official Video), [Lyrics], …
  s = s.replace(/\s(ft|feat|featuring)\.?\s.*$/i, ' ')
  s = s.replace(/\p{Extended_Pictographic}/gu, ' ')
  s = s.replace(NOISE, ' ')
  s = s.replace(/[|•·–—~_"“”/\\:]+|\s-\s|^-|-$/g, ' ')
  return s.replace(/\s+/g, ' ').trim().slice(0, 120)
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
const tokens = (s: string) => norm(s).split(/\s+/).filter(Boolean)
const VARIANT = /\b(karaoke|tribute|instrumental|cover|remix|8d|slowed|sped|nightcore|reverb|acoustic|live|piano)\b/

function score(c: LyricsTrack, query: string, duration: number): number {
  const q = tokens(query)
  const hay = norm(`${c.track} ${c.artist}`)
  const have = new Set(hay.split(/\s+/))
  const overlap = q.length ? q.filter((t) => have.has(t)).length / q.length : 0
  // penalise covers/karaoke/remixes unless the query asks for them
  const variant = VARIANT.exec(hay)
  const variantPenalty = variant && !norm(query).includes(variant[1]) ? 0.8 : 0
  // music videos often add an intro/outro, so be lenient about duration
  const dd = duration > 0 && c.duration > 0 ? Math.abs(c.duration - duration) : 15
  return 2 * overlap + (c.synced ? 0.6 : 0) - Math.min(dd, 40) / 15 - variantPenalty - (c.instrumental ? 3 : 0)
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '')

function toTrack(raw: unknown): LyricsTrack | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (typeof o.id !== 'number') return null
  const syncedText = typeof o.syncedLyrics === 'string' && o.syncedLyrics.length <= MAX_TEXT ? o.syncedLyrics : null
  const plain = typeof o.plainLyrics === 'string' && o.plainLyrics.length <= MAX_TEXT ? o.plainLyrics.trim() : null
  const synced = syncedText ? parseLrc(syncedText) : null
  const instrumental = o.instrumental === true
  if (!instrumental && !plain && !synced?.length) return null
  return {
    id: o.id,
    track: str(o.trackName, 200) || 'Unknown',
    artist: str(o.artistName, 200),
    album: str(o.albumName, 200),
    duration: typeof o.duration === 'number' && Number.isFinite(o.duration) ? o.duration : 0,
    instrumental,
    synced: synced && synced.length ? synced : null,
    plain: plain || (synced?.length ? synced.map((l) => l.text).join('\n') : null),
  }
}

/** Search LRCLIB and return candidates, best match first. */
export async function searchLyrics(query: string, duration: number, signal: AbortSignal): Promise<LyricsTrack[]> {
  const q = query.trim().slice(0, 120)
  if (!q) return []
  const r = await fetch(`${API}?q=${encodeURIComponent(q)}`, {
    signal,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    cache: 'force-cache',
  })
  if (!r.ok) throw new Error(r.status === 429 ? 'Lyrics service is rate-limiting; try again shortly.' : `Lyrics service error (${r.status}).`)
  const text = await r.text()
  if (text.length > 4 * 1024 * 1024) throw new Error('Lyrics response too large.')
  const data: unknown = JSON.parse(text)
  if (!Array.isArray(data)) return []
  const tracks = data.slice(0, 50).map(toTrack).filter((t): t is LyricsTrack => t !== null)
  return tracks
    .map((t) => ({ t, s: score(t, q, duration) }))
    .sort((a, b) => b.s - a.s)
    .slice(0, MAX_RESULTS)
    .map((x) => x.t)
}

// ---------------- LRC ----------------

/** Parse LRC text ("[mm:ss.xx] words"), including multi-timestamp lines and [offset:]. */
export function parseLrc(text: string): LyricLine[] {
  let offset = 0
  const out: LyricLine[] = []
  for (const raw of text.split(/\r?\n/).slice(0, 5000)) {
    const off = /^\s*\[offset:\s*([+-]?\d+)\s*\]/i.exec(raw)
    if (off) {
      offset = Number(off[1]) / 1000
      continue
    }
    const tags = [...raw.matchAll(/\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g)]
    if (!tags.length) continue
    const body = raw
      .replace(/\[[^\]]*\]/g, '')
      .replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, '') // enhanced-LRC word stamps
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 500)
    for (const m of tags) {
      const t = Number(m[1]) * 60 + Number.parseFloat(m[2].replace(':', '.'))
      if (Number.isFinite(t)) out.push({ t, text: body })
    }
  }
  // LRC: positive offset = lyrics shown earlier
  return out.map((l) => ({ t: Math.max(0, l.t - offset), text: l.text })).sort((a, b) => a.t - b.t)
}

// ---------------- chords over lyrics ----------------

export interface LyricSeg {
  /** chord symbol placed at the start of this segment */
  chord: string | null
  text: string
  /** length of the word the chord sits on (default: up to the first space) */
  anchor?: number
}

export interface LyricRow {
  t: number
  segs: LyricSeg[]
  /** chord-only row (intro, solo, outro, long gaps) */
  instrumental: boolean
}

/** Snap a character index to the start of the word it falls in (or the next word, if nearer). */
function snapToWord(text: string, i: number): number {
  if (i <= 0) return 0
  if (i >= text.length) return text.length
  let a = i
  while (a > 0 && text[a - 1] !== ' ') a--
  let b = i
  while (b < text.length && text[b] !== ' ') b++
  while (b < text.length && text[b] === ' ') b++
  return i - a <= b - i || b >= text.length ? a : b
}

function rowFromPlacements(t: number, text: string, placed: { pos: number; chord: string; len?: number }[], instrumental: boolean): LyricRow {
  // merge chords that land on the same position ("G D" over one word)
  const merged: { pos: number; chord: string; len?: number }[] = []
  for (const p of placed) {
    const last = merged[merged.length - 1]
    if (last && p.pos <= last.pos) last.chord += ` ${p.chord}`
    else merged.push({ ...p })
  }
  const segs: LyricSeg[] = []
  if (!merged.length || merged[0].pos > 0) segs.push({ chord: null, text: text.slice(0, merged[0]?.pos ?? text.length) })
  merged.forEach((p, i) => {
    const seg: LyricSeg = { chord: p.chord, text: text.slice(p.pos, merged[i + 1]?.pos ?? text.length) }
    if (p.len !== undefined) seg.anchor = p.len
    segs.push(seg)
  })
  return { t, segs: segs.filter((s) => s.chord || s.text), instrumental }
}

/**
 * Place chords over synced lyric lines. Each line is assumed to be sung from its
 * timestamp for roughly its length in characters; chords in longer gaps get their own row.
 */
export function layoutLyrics(lines: LyricLine[], chords: ChordEvent[], name: (c: ChordEvent) => string, duration: number): LyricRow[] {
  const voiced = chords.filter((c) => c.root >= 0)
  const rows: LyricRow[] = []
  let lastShown = ''
  const push = (row: LyricRow) => {
    rows.push(row)
    for (const sg of row.segs) if (sg.chord) lastShown = sg.chord.split(' ').pop()!
  }
  // chords sounding in [a, b); a chord carried over from before `a` is dropped
  // if it barely overlaps or was the last chord already shown
  const chordsIn = (a: number, b: number) =>
    voiced.filter((c) => {
      if (!(c.start < b - 0.05 && c.end > a + 0.05)) return false
      if (c.start > a) return true
      return c.end - a >= 0.4 && name(c) !== lastShown
    })

  const instrumentalRow = (a: number, b: number) => {
    const cs = chordsIn(a, b)
    if (cs.length) push(rowFromPlacements(a, '', cs.map((c) => ({ pos: 0, chord: name(c) })), true))
  }

  if (lines.length && lines[0].t > 2) instrumentalRow(0, lines[0].t)
  for (let i = 0; i < lines.length; i++) {
    const { t, text } = lines[i]
    const next = i + 1 < lines.length ? lines[i + 1].t : duration
    if (next <= t) {
      if (text) push({ t, segs: [{ chord: null, text }], instrumental: false })
      continue
    }
    if (!text) {
      if (next - t >= 1) instrumentalRow(t, next)
      continue
    }
    const sung = Math.max(2.5, text.length * 0.18 + 1)
    const end = Math.min(next, t + sung)
    const gapIsLong = next - end >= 4
    const span = gapIsLong ? end : next
    const placed = chordsIn(t, span).map((c) => ({
      pos: c.start <= t ? 0 : snapToWord(text, Math.round(((c.start - t) / (span - t)) * text.length)),
      chord: name(c),
    }))
    push(rowFromPlacements(t, text, placed, false))
    if (gapIsLong) instrumentalRow(end, next)
  }
  return rows
}

/**
 * Place chords over transcribed lyrics with word timings: every chord change sits on
 * the word being sung when it happens. Chords between lines get chord-only rows.
 */
export function layoutTimedLines(lines: TimedLine[], chords: ChordEvent[], name: (c: ChordEvent) => string, duration: number): LyricRow[] {
  const voiced = chords.filter((c) => c.root >= 0)
  const rows: LyricRow[] = []
  let lastShown = ''
  let ci = 0 // next chord not yet placed
  const push = (row: LyricRow) => {
    rows.push(row)
    for (const sg of row.segs) if (sg.chord) lastShown = sg.chord.split(' ').pop()!
  }
  // chords that start before `until` and haven't been placed: chord-only rows of up to 8
  const instrumental = (until: number) => {
    const cs: ChordEvent[] = []
    while (ci < voiced.length && voiced[ci].start < until) cs.push(voiced[ci++])
    const named = cs.map((c) => ({ t: c.start, chord: name(c) })).filter((c, i, a) => i === 0 ? c.chord !== lastShown : c.chord !== a[i - 1].chord)
    for (let i = 0; i < named.length; i += 8) {
      const part = named.slice(i, i + 8)
      push(rowFromPlacements(part[0].t, '', part.map((c) => ({ pos: 0, chord: c.chord })), true))
    }
  }

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]
    const words = line.words
    if (!words.length) continue
    const nextStart = li + 1 < lines.length ? lines[li + 1].start : duration
    // a chord that lands just before the first word (anticipation) belongs to this line
    instrumental(line.start - 0.6)
    const lineEnd = Math.min(nextStart - 0.6, line.end + 0.4)
    let text = ''
    const pos: number[] = []
    const len: number[] = []
    for (const w of words) {
      const lead = w.text.length - w.text.trimStart().length
      pos.push(text.length + lead)
      len.push(w.text.trim().length)
      text += w.text
    }
    const placed: { pos: number; chord: string; len: number }[] = []
    // the chord already sounding when the line starts
    const sounding = voiced.find((c) => c.start <= line.start && c.end > line.start + 0.05)
    if (sounding && name(sounding) !== lastShown) placed.push({ pos: pos[0], chord: name(sounding), len: len[0] })
    while (ci < voiced.length && voiced[ci].start < lineEnd) {
      const c = voiced[ci++]
      if (c.start <= line.start) {
        if (c === sounding || c.end <= line.start + 0.05) continue
        placed.push({ pos: pos[0], chord: name(c), len: len[0] })
        continue
      }
      // the word sung at the chord change: the one starting nearest to it
      let best = 0
      for (let k = 1; k < words.length; k++) if (Math.abs(words[k].start - c.start) < Math.abs(words[best].start - c.start)) best = k
      const nm = name(c)
      const prevChord = placed[placed.length - 1]?.chord ?? lastShown
      if (nm === prevChord) continue
      placed.push({ pos: pos[best], chord: nm, len: len[best] })
    }
    placed.sort((a, b) => a.pos - b.pos)
    push(rowFromPlacements(line.start, text, placed, false))
  }
  instrumental(duration + 1)
  return rows
}

/** Plain-text chord sheet with chords above lyrics (monospace). */
export function lyricsChordText(rows: LyricRow[]): string {
  const out: string[] = []
  for (const r of rows) {
    if (r.instrumental) {
      out.push(`[${r.segs.map((s) => s.chord).join(' | ')}]`)
      continue
    }
    let chordLine = ''
    let textLine = ''
    // columns count visible characters (Thai vowel/tone marks take no column)
    const width = (x: string) => x.replace(/\p{M}/gu, '').length
    for (const s of r.segs) {
      if (s.chord) {
        const col = Math.max(width(textLine), chordLine.length ? chordLine.length + 1 : 0)
        textLine += ' '.repeat(Math.max(0, col - width(textLine)))
        chordLine = chordLine.padEnd(col) + s.chord
      }
      textLine += s.text
    }
    if (chordLine.trim()) out.push(chordLine.trimEnd())
    out.push(textLine.trimEnd())
  }
  return out.join('\n')
}
