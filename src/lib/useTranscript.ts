import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChordEvent } from '../dsp/analyze.ts'
import { layoutTimedLines, type LyricRow } from './lyrics.ts'
import { transcribe } from './transcribe.ts'
import { MODELS, type ModelSize, type TranscriptWord } from './transcribeProtocol.ts'
import { buildLines } from './transcript.ts'

export interface TranscriptState {
  model: ModelSize
  setModel: (m: ModelSize) => void
  language: string
  setLanguage: (l: string) => void
  status: 'idle' | 'running' | 'done' | 'error'
  stage: string
  frac: number
  error: string | null
  /** detected (or chosen) language of the finished transcript */
  detected: string | null
  rows: LyricRow[] | null
  start: () => void
  cancel: () => void
}

const LS_MODEL = 'keysong.asrModel'
const LS_LANG = 'keysong.asrLang'
const LS_USED = 'keysong.asrUsed'

const read = (k: string) => {
  try {
    return localStorage.getItem(k)
  } catch {
    return null
  }
}
const write = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v)
  } catch {
    /* private mode */
  }
}

function defaultModel(): ModelSize {
  const saved = read(LS_MODEL)
  if (saved && saved in MODELS) return saved as ModelSize
  const mobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent))
  const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8
  return mobile || mem <= 4 ? 'tiny' : 'base'
}

// finished transcripts by audio + settings, so re-analysis or remounts don't redo the work
const cache = new WeakMap<Blob, Map<string, { words: TranscriptWord[]; language: string }>>()

/** Transcribes the song's lyrics from its audio (Whisper in a worker) and lays the chords over the words. */
export function useTranscript(audio: Blob | null, duration: number, chords: ChordEvent[], name: (c: ChordEvent) => string): TranscriptState {
  const [model, setModelState] = useState<ModelSize>(defaultModel)
  const [language, setLanguageState] = useState(() => read(LS_LANG) ?? 'auto')
  const [job, setJob] = useState<{
    audio: Blob
    key: string
    status: TranscriptState['status']
    stage: string
    frac: number
    error: string | null
    words: TranscriptWord[]
    detected: string | null
  } | null>(null)
  const acRef = useRef<AbortController | null>(null)
  const key = `${model}|${language}`

  const start = useCallback(() => {
    if (!audio) return
    acRef.current?.abort()
    const hit = cache.get(audio)?.get(key)
    if (hit) {
      setJob({ audio, key, status: 'done', stage: '', frac: 1, error: null, words: hit.words, detected: hit.language })
      return
    }
    const ac = new AbortController()
    acRef.current = ac
    setJob({ audio, key, status: 'running', stage: 'Starting', frac: 0, error: null, words: [], detected: null })
    const live = () => !ac.signal.aborted
    transcribe(audio, {
      model,
      language,
      signal: ac.signal,
      onProgress: (stage, frac) => live() && setJob((j) => (j && j.audio === audio ? { ...j, stage, frac } : j)),
      onWords: (words) => live() && setJob((j) => (j && j.audio === audio ? { ...j, words } : j)),
    }).then(
      ({ words, language: detected }) => {
        if (!live()) return
        let m = cache.get(audio)
        if (!m) cache.set(audio, (m = new Map()))
        m.set(key, { words, language: detected })
        write(LS_USED, '1')
        setJob({ audio, key, status: 'done', stage: '', frac: 1, error: null, words, detected })
      },
      (e: unknown) => {
        if (!live()) return
        setJob((j) => ({
          audio,
          key,
          status: 'error',
          stage: '',
          frac: 0,
          error: e instanceof Error ? e.message : 'Transcription failed.',
          words: j?.words ?? [],
          detected: null,
        }))
      },
    )
  }, [audio, key, model, language])

  const cancel = useCallback(() => {
    acRef.current?.abort()
    acRef.current = null
    setJob((j) => (j && j.status === 'running' ? { ...j, status: j.words.length ? 'done' : 'idle' } : j))
  }, [])

  // returning users (model already downloaded): transcribe automatically
  const autoKey = useRef<Blob | null>(null)
  useEffect(() => {
    if (!audio || autoKey.current === audio || read(LS_USED) !== '1') return
    autoKey.current = audio
    const t = window.setTimeout(start, 0)
    return () => window.clearTimeout(t)
  }, [audio, start])

  useEffect(() => () => acRef.current?.abort(), [])

  const current = job && job.audio === audio ? job : null
  const words = current?.words
  const detected = current?.detected ?? null
  const fallbackLang = language === 'auto' ? 'en' : language
  const rows = useMemo(() => {
    if (!words?.length) return null
    const lines = buildLines(words, detected ?? guessLang(words, fallbackLang), duration)
    return lines.length ? layoutTimedLines(lines, chords, name, duration) : null
  }, [words, detected, fallbackLang, chords, name, duration])

  return {
    model,
    setModel: (m) => {
      setModelState(m)
      write(LS_MODEL, m)
    },
    language,
    setLanguage: (l) => {
      setLanguageState(l)
      write(LS_LANG, l)
    },
    status: current?.status ?? 'idle',
    stage: current?.stage ?? '',
    frac: current?.frac ?? 0,
    error: current?.error ?? null,
    detected: current?.detected ?? null,
    rows,
    start,
    cancel,
  }
}

/** While the language isn't known yet (partial results), guess Thai/CJK from the script. */
function guessLang(words: TranscriptWord[], fallback: string): string {
  const s = words
    .slice(0, 40)
    .map((w) => w.text)
    .join('')
  if (/[\u0E00-\u0E7F]/.test(s)) return 'th'
  if (/[\u3040-\u30FF]/.test(s)) return 'ja'
  if (/[\u4E00-\u9FFF]/.test(s)) return 'zh'
  return fallback
}
