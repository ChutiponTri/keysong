import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { AnalysisResult } from '../dsp/analyze.ts'
import type { AnalyzerClient } from '../lib/analyzer.ts'
import { fetchYouTubeAudio, serverAvailable } from '../lib/api.ts'
import { decodeBytes } from '../lib/decode.ts'
import { YT_ERRORS, loadYouTubeApi, parseStartSeconds, parseYouTubeId, type YTPlayer } from '../lib/youtube.ts'
import type { Playback, Status } from '../types.ts'

interface Props {
  analyzer: AnalyzerClient
  onResult: (r: AnalysisResult | null, live: boolean) => void
  onStatus: (s: Status) => void
  onPlayback: (p: Playback | null) => void
  onTitle: (t: string) => void
}

// results already computed this session (video id → analysis), newest last
const sessionCache = new Map<string, { result: AnalysisResult; title: string }>()

export function YouTubeSource({ analyzer, onResult, onStatus, onPlayback, onTitle }: Props) {
  const [input, setInput] = useState('')
  const [video, setVideo] = useState<{ id: string; start: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [playerError, setPlayerError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [server, setServer] = useState<'checking' | 'ok' | 'missing'>('checking')
  const hostRef = useRef<HTMLDivElement>(null)
  const jobRef = useRef<AbortController | null>(null)

  useEffect(() => {
    const ac = new AbortController()
    void serverAvailable(ac.signal).then((ok) => !ac.signal.aborted && setServer(ok ? 'ok' : 'missing'))
    return () => ac.abort()
  }, [])

  // cancel an in-flight analysis when leaving the tab
  useEffect(() => () => jobRef.current?.abort(), [])

  // embedded player: only for listening along and seeking; analysis happens on the server
  useEffect(() => {
    if (!video) return
    let cancelled = false
    let player: YTPlayer | null = null
    loadYouTubeApi()
      .then((YT) => {
        if (cancelled || !hostRef.current) return
        const el = document.createElement('div')
        hostRef.current.replaceChildren(el)
        player = new YT.Player(el, {
          host: 'https://www.youtube-nocookie.com',
          videoId: video.id,
          width: '100%',
          height: '100%',
          playerVars: { playsinline: 1, rel: 0, origin: window.location.origin, start: video.start },
          events: {
            onReady: (e) => {
              if (cancelled) return
              onPlayback({
                getTime: () => e.target.getCurrentTime(),
                seek: (t) => {
                  e.target.seekTo(t, true)
                  e.target.playVideo()
                },
              })
            },
            onError: (e) => setPlayerError(YT_ERRORS[e.data] ?? 'The video could not be played here.'),
          },
        })
      })
      .catch((e: Error) => !cancelled && setPlayerError(e.message))
    return () => {
      cancelled = true
      onPlayback(null)
      try {
        player?.destroy()
      } catch {
        /* player may not be initialised yet */
      }
    }
  }, [video, onPlayback])

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    const id = parseYouTubeId(input)
    if (!id) {
      setError('That doesn’t look like a YouTube link. Paste a youtube.com or youtu.be URL.')
      return
    }
    jobRef.current?.abort()
    const ac = new AbortController()
    jobRef.current = ac
    setError(null)
    setPlayerError(null)
    onResult(null, false)
    setVideo({ id, start: parseStartSeconds(input) })
    const cached = sessionCache.get(id)
    if (cached) {
      onTitle(cached.title)
      onResult(cached.result, false)
      return
    }
    setBusy(true)
    onStatus({ kind: 'busy', stage: 'Fetching audio from YouTube', frac: 0 })
    const live = () => !ac.signal.aborted
    try {
      const audio = await fetchYouTubeAudio(id, (f) => live() && onStatus({ kind: 'busy', stage: 'Downloading audio', frac: 0.05 + 0.45 * f }), ac.signal)
      if (!live()) return
      onStatus({ kind: 'busy', stage: 'Decoding audio', frac: 0.5 })
      const decoded = await decodeBytes(
        audio.bytes,
        'Your browser could not decode this audio (WebM/Opus). Try Chrome, Edge or Firefox, or upload the file instead.',
      )
      if (!live()) return
      const { result } = await analyzer.analyze(decoded.samples, decoded.sampleRate, (stage, frac) => live() && onStatus({ kind: 'busy', stage, frac: 0.55 + 0.45 * frac }))
      if (!live()) return
      sessionCache.set(id, { result, title: audio.title })
      if (sessionCache.size > 20) sessionCache.delete(sessionCache.keys().next().value!)
      onTitle(audio.title)
      onResult(result, false)
      onStatus({ kind: 'idle' })
    } catch (err) {
      if (ac.signal.aborted) return
      onStatus({ kind: 'idle' })
      setError(err instanceof Error ? err.message : 'Analysis failed.')
    } finally {
      if (jobRef.current === ac) {
        jobRef.current = null
        setBusy(false)
      }
    }
  }

  const cancel = () => {
    jobRef.current?.abort()
    jobRef.current = null
    setBusy(false)
    onStatus({ kind: 'idle' })
  }

  return (
    <div className="source">
      <form className="url-form" onSubmit={submit}>
        <label htmlFor="yt-url" className="visually-hidden">
          YouTube link
        </label>
        <input
          id="yt-url"
          type="url"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          maxLength={2048}
          placeholder="https://www.youtube.com/watch?v=…"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          disabled={busy}
        />
        {busy ? (
          <button type="button" className="btn" onClick={cancel}>
            Cancel
          </button>
        ) : (
          <button type="submit" className="btn primary" disabled={!input.trim() || server === 'missing'}>
            Analyse
          </button>
        )}
      </form>
      {server === 'missing' && (
        <p className="note warn">
          YouTube analysis needs the Keysong server, which isn’t running here (static hosting). Upload an MP3 instead, or
          run the server: see the README.
        </p>
      )}
      {error && (
        <p className="note error" role="alert">
          {error}
        </p>
      )}
      {playerError && (
        <p className="note warn">
          {playerError} The chord analysis still works, but without synced playback.
        </p>
      )}
      {video && !playerError && (
        <div className="player-frame">
          <div ref={hostRef} className="player-host" />
        </div>
      )}
    </div>
  )
}
