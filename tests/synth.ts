/** Synthetic multi-instrument test songs with known ground truth. */
import { QUALITY_BY_ID, type QualityId } from '../src/dsp/music.ts'

export const SR = 11025

export interface TruthChord {
  root: number
  quality: QualityId
  beats: number
}

export interface Song {
  name: string
  bpm: number
  cents: number
  key: { tonic: number; mode: 'major' | 'minor' }
  bars: TruthChord[]
  repeats: number
  melody?: boolean
  drums?: boolean
  seed?: number
}

function rng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 4294967296
  }
}

function addTone(out: Float32Array, t0: number, dur: number, midi: number, amp: number, cents: number, harm: number, decay: number) {
  const f0 = 440 * Math.pow(2, (midi - 69) / 12 + cents / 1200)
  const i0 = Math.floor(t0 * SR)
  const n = Math.min(out.length - i0, Math.floor(dur * SR))
  for (let h = 1; h <= 12; h++) {
    const f = f0 * h * (1 + 0.0004 * (h - 1)) // slight inharmonicity
    if (f > SR / 2 - 200) break
    const a = amp * Math.pow(harm, h - 1)
    const w = (2 * Math.PI * f) / SR
    for (let i = 0; i < n; i++) {
      const t = i / SR
      const env = Math.min(1, t / 0.008) * Math.exp(-t * decay * (1 + 0.3 * (h - 1))) * Math.min(1, (n - i) / (0.02 * SR))
      out[i0 + i] += a * env * Math.sin(w * i)
    }
  }
}

export function render(song: Song): { audio: Float32Array; truth: { start: number; end: number; root: number; quality: QualityId }[] } {
  const beat = 60 / song.bpm
  const rand = rng(song.seed ?? 1)
  const totalBeats = song.bars.reduce((a, b) => a + b.beats, 0) * song.repeats
  const lead = 1.0 // silence at start
  const dur = lead + totalBeats * beat + 1.5
  const out = new Float32Array(Math.ceil(dur * SR))
  const truth: { start: number; end: number; root: number; quality: QualityId }[] = []
  let t = lead
  for (let r = 0; r < song.repeats; r++) {
    for (const c of song.bars) {
      const start = t
      truth.push({ start, end: start + c.beats * beat, root: c.root, quality: c.quality })
      const iv = QUALITY_BY_ID[c.quality].intervals
      for (let b = 0; b < c.beats; b++) {
        const tb = start + b * beat
        // piano voicing around middle C
        for (const i of iv) {
          const pc = (c.root + i) % 12
          const midi = 60 + ((pc - 0 + 12) % 12) - (pc > 7 ? 12 : 0)
          addTone(out, tb, beat * 1.05, midi, 0.12, song.cents, 0.55, 2.5)
        }
        // bass root
        const bassMidi = 36 + c.root - (c.root > 7 ? 12 : 0)
        addTone(out, tb, beat * 0.95, bassMidi, 0.22, song.cents, 0.5, 1.5)
        if (song.melody !== false) {
          // melody: chord tones and passing scale notes, louder than the chords
          for (let k = 0; k < 2; k++) {
            const useChord = rand() < 0.7
            const pc = useChord
              ? (c.root + iv[Math.floor(rand() * iv.length)]) % 12
              : (song.key.tonic + [0, 2, 4, 5, 7, 9, 11][Math.floor(rand() * 7)] - (song.key.mode === 'minor' ? 3 : 0) + 12) % 12
            addTone(out, tb + (k * beat) / 2, beat / 2, 72 + pc, 0.16, song.cents, 0.4, 3)
          }
        }
        if (song.drums !== false) {
          const i0 = Math.floor(tb * SR)
          const isKick = b % 2 === 0
          for (let i = 0; i < 0.15 * SR && i0 + i < out.length; i++) {
            const tt = i / SR
            if (isKick) out[i0 + i] += 0.5 * Math.exp(-tt * 25) * Math.sin(2 * Math.PI * (50 + 80 * Math.exp(-tt * 40)) * tt)
            else out[i0 + i] += 0.25 * Math.exp(-tt * 30) * (rand() * 2 - 1)
          }
          const ih = Math.floor((tb + beat / 2) * SR)
          for (let i = 0; i < 0.04 * SR && ih + i < out.length; i++) out[ih + i] += 0.08 * Math.exp(-(i / SR) * 80) * (rand() * 2 - 1)
        }
      }
      t += c.beats * beat
    }
  }
  for (let i = 0; i < out.length; i++) out[i] += 0.003 * (rand() * 2 - 1)
  return { audio: out, truth }
}
