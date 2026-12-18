/** Music-theory helpers: chord vocabulary, key profiles, spelling, roman numerals. */

export type Mode = 'major' | 'minor'

export interface Quality {
  id: QualityId
  suffix: string
  intervals: readonly number[]
  /** Score offset favouring simpler chords when evidence is ambiguous. */
  prior: number
  /** Quality used by the "simplify" display option. */
  simple: QualityId
}

export type QualityId = 'maj' | 'min' | '7' | 'maj7' | 'm7' | 'dim' | 'm7b5' | 'aug' | 'sus2' | 'sus4'

export const QUALITIES: readonly Quality[] = [
  { id: 'maj', suffix: '', intervals: [0, 4, 7], prior: 0, simple: 'maj' },
  { id: 'min', suffix: 'm', intervals: [0, 3, 7], prior: 0, simple: 'min' },
  { id: '7', suffix: '7', intervals: [0, 4, 7, 10], prior: -0.042, simple: 'maj' },
  { id: 'maj7', suffix: 'maj7', intervals: [0, 4, 7, 11], prior: -0.056, simple: 'maj' },
  { id: 'm7', suffix: 'm7', intervals: [0, 3, 7, 10], prior: -0.05, simple: 'min' },
  { id: 'dim', suffix: 'dim', intervals: [0, 3, 6], prior: -0.085, simple: 'dim' },
  { id: 'm7b5', suffix: 'm7♭5', intervals: [0, 3, 6, 10], prior: -0.1, simple: 'dim' },
  { id: 'aug', suffix: 'aug', intervals: [0, 4, 8], prior: -0.125, simple: 'aug' },
  { id: 'sus2', suffix: 'sus2', intervals: [0, 2, 7], prior: -0.085, simple: 'sus2' },
  { id: 'sus4', suffix: 'sus4', intervals: [0, 5, 7], prior: -0.07, simple: 'sus4' },
]

export const QUALITY_BY_ID: Record<QualityId, Quality> = Object.fromEntries(
  QUALITIES.map((q) => [q.id, q]),
) as Record<QualityId, Quality>

export function isQualityId(v: unknown): v is QualityId {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(QUALITY_BY_ID, v)
}

const SHARP_NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B']
const FLAT_NAMES = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B']

export const mod12 = (n: number): number => ((n % 12) + 12) % 12

export function pcName(pc: number, flats: boolean): string {
  return (flats ? FLAT_NAMES : SHARP_NAMES)[mod12(pc)]
}

const MAJOR_FLAT_TONICS = new Set([0, 1, 3, 5, 8, 10])
const MINOR_FLAT_TONICS = new Set([0, 2, 3, 5, 7, 9, 10])

export function keyPrefersFlats(tonic: number, mode: Mode): boolean {
  return (mode === 'major' ? MAJOR_FLAT_TONICS : MINOR_FLAT_TONICS).has(mod12(tonic))
}

export function keyName(tonic: number, mode: Mode, flats?: boolean): string {
  const f = flats ?? keyPrefersFlats(tonic, mode)
  return `${pcName(tonic, f)} ${mode}`
}

export interface ChordLabel {
  root: number // -1 = no chord
  quality: QualityId
  bass: number // -1 = root position
}

export function chordName(c: ChordLabel, flats: boolean, simplify = false): string {
  if (c.root < 0) return 'N.C.'
  const q = QUALITY_BY_ID[simplify ? QUALITY_BY_ID[c.quality].simple : c.quality]
  let s = pcName(c.root, flats) + q.suffix
  if (c.bass >= 0 && mod12(c.bass) !== mod12(c.root)) s += '/' + pcName(c.bass, flats)
  return s
}

export const MAJOR_SCALE = [0, 2, 4, 5, 7, 9, 11]
export const MINOR_SCALE = [0, 2, 3, 5, 7, 8, 10, 11] // natural minor + leading tone

export function scaleSet(tonic: number, mode: Mode): Set<number> {
  return new Set((mode === 'major' ? MAJOR_SCALE : MINOR_SCALE).map((i) => mod12(tonic + i)))
}

export function chordInKey(root: number, quality: QualityId, tonic: number, mode: Mode): boolean {
  if (root < 0) return true
  const set = scaleSet(tonic, mode)
  return QUALITY_BY_ID[quality].intervals.every((i) => set.has(mod12(root + i)))
}

const MAJOR_NUMERALS = ['I', '♭II', 'II', '♭III', 'III', 'IV', '♯IV', 'V', '♭VI', 'VI', '♭VII', 'VII']
const MINOR_NUMERALS = ['I', '♭II', 'II', 'III', '♯III', 'IV', '♯IV', 'V', 'VI', '♯VI', 'VII', '♯VII']

export function romanNumeral(c: ChordLabel, tonic: number, mode: Mode, simplify = false): string {
  if (c.root < 0) return ''
  const deg = mod12(c.root - tonic)
  const base = (mode === 'major' ? MAJOR_NUMERALS : MINOR_NUMERALS)[deg]
  const q = simplify ? QUALITY_BY_ID[c.quality].simple : c.quality
  const lower = q === 'min' || q === 'm7' || q === 'dim' || q === 'm7b5'
  // keep accidentals as-is, lower-case only the numeral letters
  let s = lower ? base.replace(/[IV]+/, (m) => m.toLowerCase()) : base
  switch (q) {
    case 'dim':
      s += '°'
      break
    case 'm7b5':
      s += 'ø7'
      break
    case 'aug':
      s += '+'
      break
    case '7':
    case 'm7':
      s += '7'
      break
    case 'maj7':
      s += 'M7'
      break
    case 'sus2':
      s += 'sus2'
      break
    case 'sus4':
      s += 'sus4'
      break
  }
  return s
}

/** Krumhansl–Kessler probe-tone profiles. */
export const KK_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]
export const KK_MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]
/** Temperley–Kostka–Payne corpus profiles. */
export const TKP_MAJOR = [0.748, 0.06, 0.488, 0.082, 0.67, 0.46, 0.096, 0.715, 0.104, 0.366, 0.057, 0.4]
export const TKP_MINOR = [0.712, 0.084, 0.474, 0.618, 0.049, 0.46, 0.105, 0.747, 0.404, 0.067, 0.133, 0.33]
