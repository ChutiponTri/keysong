import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react'
import type { AnalysisResult } from '../dsp/analyze.ts'
import type { AnalyzerClient } from '../lib/analyzer.ts'
import { checkFile, decodeFile } from '../lib/decode.ts'
import type { Playback, Status } from '../types.ts'

interface Props {
  analyzer: AnalyzerClient
  onResult: (r: AnalysisResult | null, live: boolean) => void
  onStatus: (s: Status) => void
  onPlayback: (p: Playback | null) => void
  onTitle: (t: string) => void
  onAudio: (a: Blob | null) => void
}

export function FileSource({ analyzer, onResult, onStatus, onPlayback, onTitle, onAudio }: Props) {
  const [url, setUrl] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [drag, setDrag] = useState(false)
  const audioRef = useRef<HTMLAudioElement>(null)
  const jobRef = useRef(0)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => () => {
    if (url) URL.revokeObjectURL(url)
  }, [url])

  useEffect(() => {
    if (!url) return
    onPlayback({
      getTime: () => audioRef.current?.currentTime ?? 0,
      seek: (t) => {
        const a = audioRef.current
        if (!a) return
        a.currentTime = t
        if (a.paused) void a.play().catch(() => {})
      },
    })
    return () => onPlayback(null)
  }, [url, onPlayback])

  const handle = useCallback(
    async (file: File) => {
      const problem = checkFile(file)
      if (problem) {
        setError(problem)
        return
      }
      const job = ++jobRef.current
      setError(null)
      onResult(null, false)
      setName(file.name)
      onTitle(file.name.replace(/\.[^.]+$/, '').slice(0, 200))
      setUrl(URL.createObjectURL(file))
      onAudio(file)
      onStatus({ kind: 'busy', stage: 'Decoding audio', frac: 0 })
      try {
        const decoded = await decodeFile(file)
        if (job !== jobRef.current) return
        const { result } = await analyzer.analyze(decoded.samples, decoded.sampleRate, (stage, frac) => {
          if (job === jobRef.current) onStatus({ kind: 'busy', stage, frac })
        })
        if (job !== jobRef.current) return
        onResult(result, false)
        onStatus({ kind: 'idle' })
      } catch (e) {
        if (job !== jobRef.current) return
        onStatus({ kind: 'idle' })
        setError(e instanceof Error ? e.message : 'Analysis failed.')
      }
    },
    [analyzer, onResult, onStatus, onTitle, onAudio],
  )

  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    setDrag(false)
    const f = e.dataTransfer.files?.[0]
    if (f) void handle(f)
  }

  return (
    <div className="source">
      <div
        className={`dropzone${drag ? ' drag' : ''}`}
        onDragOver={(e) => {
          e.preventDefault()
          setDrag(true)
        }}
        onDragLeave={() => setDrag(false)}
        onDrop={onDrop}
      >
        <input
          ref={inputRef}
          id="file-input"
          type="file"
          accept="audio/*,.mp3,.wav,.m4a,.aac,.ogg,.opus,.flac,.webm,.aiff"
          className="visually-hidden"
          onChange={(e) => {
            const f = e.target.files?.[0]
            if (f) void handle(f)
            e.target.value = ''
          }}
        />
        <label htmlFor="file-input" className="drop-label">
          <span className="drop-icon" aria-hidden="true">
            ♪
          </span>
          <span>
            <b>Drop an MP3 here</b> or <u>browse</u>
          </span>
          <span className="muted small">MP3 · WAV · M4A · OGG · FLAC, up to 20 minutes. The file never leaves your device.</span>
        </label>
      </div>
      {error && (
        <p className="note error" role="alert">
          {error}
        </p>
      )}
      {url && (
        <div className="file-player">
          <span className="file-name" title={name}>
            {name}
          </span>
          <audio ref={audioRef} src={url} controls preload="metadata" />
        </div>
      )}
    </div>
  )
}
