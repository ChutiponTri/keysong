import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import type { AnalysisResult } from '../dsp/analyze.ts'
import { MAX_SECONDS } from '../dsp/analyze.ts'
import type { AnalyzerClient } from '../lib/analyzer.ts'
import { startTabCapture, tabCaptureSupported, type CaptureSession } from '../lib/capture.ts'
import { formatTime } from '../lib/sheet.ts'
import { TimeMap } from '../lib/timemap.ts'
import { PlayerState, YT_ERRORS, loadYouTubeApi, parseStartSeconds, parseYouTubeId, type YTPlayer } from '../lib/youtube.ts'
import type { Playback, Status } from '../types.ts'

interface Props {
  analyzer: AnalyzerClient
  onResult: (r: AnalysisResult | null, live: boolean) => void
  onStatus: (s: Status) => void
  onPlayback: (p: Playback | null) => void
  onTitle: (t: string) => void
}

/** Audio reaches the capture graph slightly after the player clock advances. */
const CAPTURE_LATENCY = 0.1
const LIVE_UPDATE_EVERY = 8

function mapResult(r: AnalysisResult, tm: TimeMap): AnalysisResult {
  if (tm.isEmpty) return r
  const m = (t: number) => tm.map(t)
  const chords = r.chords.map((c) => ({ ...c, start: m(c.start), end: m(c.end) })).filter((c) => c.end > c.start)
  chords.sort((a, b) => a.start - b.start)
  const beats = r.beats.map(m).sort((a, b) => a - b)
  return {
    ...r,
    duration: Math.max(m(r.duration), ...chords.map((c) => c.end)),
    beats,
    chords,
    keySections: r.keySections.map((s) => ({ ...s, start: m(s.start), end: m(s.end) })),
  }
}

export function YouTubeSource({ analyzer, onResult, onStatus, onPlayback, onTitle }: Props) {
  const [input, setInput] = useState('')
  const [video, setVideo] = useState<{ id: string; start: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [ready, setReady] = useState(false)
  const [listening, setListening] = useState(false)
  const [captured, setCaptured] = useState(0)
  const hostRef = useRef<HTMLDivElement>(null)
  const playerRef = useRef<YTPlayer | null>(null)
  const sessionRef = useRef<CaptureSession | null>(null)
  const capRef = useRef({ active: false, samples: 0, sr: 48000, lastAnalyzeAt: 0, map: new TimeMap() })
  const finishRef = useRef<() => void>(() => {})
  const supported = tabCaptureSupported()

  const finish = useCallback(() => {
    const cap = capRef.current
    if (!cap.active) return
    cap.active = false
    sessionRef.current?.stop()
    sessionRef.current = null
    setListening(false)
    if (cap.samples / cap.sr < 4) {
      analyzer.liveReset()
      onStatus({ kind: 'error', message: 'Not enough audio was captured. Let the video play for longer.' })
      return
    }
    onStatus({ kind: 'busy', stage: 'Finalising analysis', frac: 0.5 })
    analyzer
      .liveAnalyze(true, (stage, frac) => onStatus({ kind: 'busy', stage, frac }))
      .then(({ result }) => {
        onResult(mapResult(result, cap.map), false)
        onStatus({ kind: 'idle' })
      })
      .catch((e: Error) => onStatus({ kind: 'error', message: e.message }))
  }, [analyzer, onResult, onStatus])

  useEffect(() => {
    finishRef.current = finish
  }, [finish])

  // Create / replace the embedded player when the video changes.
  useEffect(() => {
    if (!video) return
    let cancelled = false
    let player: YTPlayer | null = null
    const cap = capRef.current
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
              playerRef.current = e.target
              setReady(true)
              const title = e.target.getVideoData?.().title
              onTitle(typeof title === 'string' && title ? title.slice(0, 200) : 'YouTube video')
              onPlayback({
                getTime: () => e.target.getCurrentTime(),
                seek: (t) => e.target.seekTo(t, true),
              })
            },
            onStateChange: (e) => {
              if (e.data === PlayerState.ENDED && capRef.current.active) finishRef.current()
            },
            onError: (e) => setError(YT_ERRORS[e.data] ?? 'The video could not be played.'),
          },
        })
      })
      .catch((e: Error) => !cancelled && setError(e.message))
    return () => {
      cancelled = true
      if (cap.active) {
        cap.active = false
        sessionRef.current?.stop()
        sessionRef.current = null
        analyzer.liveReset()
      }
      playerRef.current = null
      onPlayback(null)
      try {
        player?.destroy()
      } catch {
        /* player may not be initialised yet */
      }
    }
  }, [video, analyzer, onPlayback, onTitle])

  useEffect(
    () => () => {
      sessionRef.current?.stop()
    },
    [],
  )

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const id = parseYouTubeId(input)
    if (!id) {
      setError('That doesn’t look like a YouTube link. Paste a youtube.com or youtu.be URL.')
      return
    }
    setError(null)
    setListening(false)
    setReady(false)
    onResult(null, false)
    onStatus({ kind: 'idle' })
    setVideo({ id, start: parseStartSeconds(input) })
  }

  const start = async () => {
    const player = playerRef.current
    if (!player) return
    setError(null)
    onResult(null, false)
    analyzer.liveReset()
    const cap = capRef.current
    cap.samples = 0
    cap.lastAnalyzeAt = 0
    cap.map = new TimeMap()
    setCaptured(0)
    try {
      const session = await startTabCapture(
        (pcm) => {
          const c = capRef.current
          const p = playerRef.current
          if (!c.active || !p) return
          if (p.getPlayerState() !== PlayerState.PLAYING) return // only analyse what is actually playing
          const n = pcm.length
          analyzer.liveChunk(pcm) // transferred
          c.samples += n
          const capEnd = c.samples / c.sr
          const rate = p.getPlaybackRate() || 1
          c.map.add(capEnd, p.getCurrentTime() - CAPTURE_LATENCY * rate, rate)
          setCaptured(capEnd)
          if (capEnd >= MAX_SECONDS) {
            finishRef.current()
            return
          }
          if (capEnd >= 6 && capEnd - c.lastAnalyzeAt >= LIVE_UPDATE_EVERY && !analyzer.busy) {
            c.lastAnalyzeAt = capEnd
            analyzer
              .liveAnalyze(false)
              .then(({ result }) => {
                if (capRef.current === c && c.active) onResult(mapResult(result, c.map), true)
              })
              .catch(() => {
                /* a newer analysis will follow */
              })
          }
        },
        () => finishRef.current(),
      )
      sessionRef.current = session
      cap.sr = session.sampleRate
      analyzer.liveStart(session.sampleRate)
      cap.active = true
      setListening(true)
      onStatus({ kind: 'idle' })
      if (player.getPlayerState() !== PlayerState.PLAYING) player.playVideo()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not start listening.')
    }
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
        />
        <button type="submit" className="btn primary" disabled={!input.trim()}>
          Load video
        </button>
      </form>
      {!supported && (
        <p className="note warn">
          Live listening needs desktop Chrome or Edge (tab-audio capture). In this browser, upload an audio file instead.
        </p>
      )}
      {error && (
        <p className="note error" role="alert">
          {error}
        </p>
      )}
      {video && (
        <>
          <div className="player-frame">
            <div ref={hostRef} className="player-host" />
          </div>
          <div className="listen-bar">
            {!listening ? (
              <button type="button" className="btn primary" onClick={start} disabled={!ready || !supported}>
                <span className="dot" aria-hidden="true" /> Start listening
              </button>
            ) : (
              <button type="button" className="btn danger" onClick={finish}>
                ■ Stop &amp; finalise
              </button>
            )}
            <div className="listen-info" aria-live="polite">
              {listening ? (
                <>
                  <span className="rec" aria-hidden="true" /> Listening… {formatTime(captured)} analysed
                  <span className="muted"> · results refresh every {LIVE_UPDATE_EVERY} s</span>
                </>
              ) : (
                <span className="muted">
                  Click <b>Start listening</b>, pick <b>this tab</b> and keep <b>“Share tab audio”</b> on. The video plays and
                  is analysed in real time; play it to the end, or stop whenever you like.
                </span>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  )
}
