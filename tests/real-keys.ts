/**
 * Optional key-accuracy benchmark on real recordings (MIREX key score).
 * Audio is fetched with yt-dlp + ffmpeg into .cache/real (git-ignored); only
 * video ids and their reference keys are stored in the repo (tests/real/keys.txt).
 *
 * Run: npm run test:real          (needs yt-dlp and ffmpeg on PATH, or YTDLP_PATH)
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { analyzeAudio } from '../src/dsp/analyze.ts'
import { keyName } from '../src/dsp/music.ts'
import { ID_RE } from '../src/lib/ytid.ts'

const NAMES: Record<string, number> = { C: 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, F: 5, 'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11 }
const ytdlp = process.env.YTDLP_PATH ?? 'yt-dlp'
const cache = new URL('../.cache/real/', import.meta.url)
mkdirSync(cache, { recursive: true })

const songs = readFileSync(new URL('./real/keys.txt', import.meta.url), 'utf8')
  .trim()
  .split('\n')
  .map((l) => {
    const [id, t, mode] = l.trim().split(/\s+/)
    if (!ID_RE.test(id) || !(t in NAMES) || (mode !== 'major' && mode !== 'minor')) throw new Error(`bad line: ${l}`)
    return { id, tonic: NAMES[t], mode: mode as 'major' | 'minor' }
  })

function fetchPcm(id: string): Promise<void> {
  const file = new URL(`${id}.f32`, cache)
  if (existsSync(file) && statSync(file).size > 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const yt = spawn(ytdlp, ['--no-config', '--no-warnings', '--no-progress', '--js-runtimes', 'node', '-f', 'bestaudio', '-o', '-', `https://www.youtube.com/watch?v=${id}`], { stdio: ['ignore', 'pipe', 'ignore'] })
    const ff = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', 'pipe:0', '-ac', '1', '-ar', '11025', '-f', 'f32le', 'pipe:1'], { stdio: ['pipe', 'pipe', 'ignore'] })
    yt.stdout.pipe(ff.stdin)
    ff.stdin.on('error', () => {})
    const chunks: Buffer[] = []
    ff.stdout.on('data', (c: Buffer) => chunks.push(c))
    yt.on('error', reject)
    ff.on('error', reject)
    ff.on('close', (code) => {
      if (code !== 0 || !chunks.length) return reject(new Error(`could not fetch ${id}`))
      writeFileSync(file, Buffer.concat(chunks))
      resolve()
    })
  })
}

function mirex(t: number, m: string, et: number, em: string): number {
  const d = (t - et + 12) % 12
  if (t === et && m === em) return 1
  if (m === em && (d === 7 || d === 5)) return 0.5
  if (m !== em && ((m === 'major' && (t + 9) % 12 === et) || (m === 'minor' && (t + 3) % 12 === et))) return 0.3
  if (m !== em && t === et) return 0.2
  return 0
}

try {
  execFileSync(ytdlp, ['--version'], { stdio: 'ignore' })
} catch {
  console.log('yt-dlp not found: skipping real-recording benchmark')
  process.exit(0)
}

let score = 0
let exact = 0
for (const s of songs) {
  await fetchPcm(s.id)
  const b = readFileSync(new URL(`${s.id}.f32`, cache))
  const r = analyzeAudio(new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4))
  const m = mirex(r.key.tonic, r.key.mode, s.tonic, s.mode)
  score += m
  if (m === 1) exact++
  console.log(`${m === 1 ? '  ok ' : 'MISS '} ${s.id}  want ${keyName(s.tonic, s.mode)}, got ${keyName(r.key.tonic, r.key.mode)} (${Math.round(r.key.confidence * 100)}%)`)
}
console.log(`\nexact ${exact}/${songs.length} · MIREX key score ${((100 * score) / songs.length).toFixed(1)}%`)
