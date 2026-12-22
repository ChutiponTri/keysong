import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { AnalysisResult } from '../dsp/analyze.ts'
import type { AnalyzerClient } from '../lib/analyzer.ts'
import { AccessCodeError, fetchYouTubeAudio, serverAvailable } from '../lib/api.ts'
import { decodeBytes } from '../lib/decode.ts'
import { encodeMp3, saveBlob } from '../lib/mp3.ts'
import { formatTime } from '../lib/sheet.ts'
import { YT_ERRORS, loadYouTubeApi, parseStartSeconds, parseYouTubeId, type YTPlayer } from '../lib/youtube.ts'
import type { Playback, Status } from '../types.ts'

interface Props {
  analyzer: AnalyzerClient
  onResult: (r: AnalysisResult | null, live: boolean) => void
  onStatus: (s: Status) => void
  onPlayback: (p: Playback | null) => void
  onTitle: (t: string) => void
  onUseFile: () => void
}

interface Fetched {
  id: string
  blob: Blob
  title: string
  duration: number
}

// results already computed this session (video id → analysis + audio), newest last
const sessionCache = new Map<string, { result: AnalysisResult; audio: Fetched }>()

export function YouTubeSource({ analyzer, onResult, onStatus, onPlayback, onTitle, onUseFile }: Props) {
  const [input, setInput] = useState('')
  const [video, setVideo] = useState<{ id: string; start: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [playerError, setPlayerError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [blocked, setBlocked] = useState(false)
  const [fetched, setFetched] = useState<Fetched | null>(null)
  const [server, setServer] = useState<'checking' | 'ok' | 'missing'>('checking')
  const [locked, setLocked] = useState(false)
  const [code, setCode] = useState(() => readCode())
  const hostRef = useRef<HTMLDivElement>(null)
  const jobRef = useRef<AbortController | null>(null)

  useEffect(() => {
    const ac = new AbortController()
    void serverAvailable(ac.signal).then((info) => {
      if (ac.signal.aborted) return
      setServer(info.youtube ? 'ok' : 'missing')
      setLocked(info.locked)
    })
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
    setBlocked(false)
    setPlayerError(null)
    setFetched(null)
    onResult(null, false)
    setVideo({ id, start: parseStartSeconds(input) })
    const cached = sessionCache.get(id)
    if (cached) {
      setFetched(cached.audio)
      onTitle(cached.audio.title)
      onResult(cached.result, false)
      return
    }
    setBusy(true)
    onStatus({ kind: 'busy', stage: 'Fetching audio from YouTube', frac: 0 })
    const live = () => !ac.signal.aborted
    try {
      const progress = (stage: string) => (f: number) => live() && onStatus({ kind: 'busy', stage, frac: 0.05 + 0.45 * f })
      if (locked) saveCode(code.trim())
      const audio = await fetchYouTubeAudio(id, locked ? code.trim() : '', progress('Downloading audio'), ac.signal)
      if (!live()) return
      // keep a copy: decoding detaches the buffer
      const got: Fetched = { id, blob: new Blob([audio.bytes], { type: audio.mime }), title: audio.title, duration: audio.duration }
      setFetched(got)
      onTitle(audio.title)
      onStatus({ kind: 'busy', stage: 'Decoding audio', frac: 0.5 })
      const decoded = await decodeBytes(
        audio.bytes,
        'Your browser could not decode this audio (WebM/Opus). Try Chrome, Edge or Firefox, or upload the file instead.',
      )
      if (!live()) return
      const { result } = await analyzer.analyze(decoded.samples, decoded.sampleRate, (stage, frac) => live() && onStatus({ kind: 'busy', stage, frac: 0.55 + 0.45 * frac }))
      if (!live()) return
      sessionCache.set(id, { result, audio: got })
      if (sessionCache.size > 8) sessionCache.delete(sessionCache.keys().next().value!)
      onResult(result, false)
      onStatus({ kind: 'idle' })
    } catch (err) {
      if (ac.signal.aborted) return
      onStatus({ kind: 'idle' })
      if (err instanceof AccessCodeError) saveCode('')
      const msg = err instanceof Error ? err.message : 'Analysis failed.'
      setError(msg)
      setBlocked(/blocking|bot check|busy or unavailable|could not set up|could not decode/i.test(msg))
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
          <button type="submit" className="btn primary" disabled={!input.trim() || server === 'missing' || (locked && !code.trim())}>
            Convert &amp; analyse
          </button>
        )}
      </form>
      {locked && (
        <div className="code-row">
          <label htmlFor="access-code" className="card-label">
            Access code
          </label>
          <input
            id="access-code"
            type="password"
            autoComplete="current-password"
            maxLength={200}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="Ask the owner of this server"
            disabled={busy}
          />
        </div>
      )}
      {server === 'missing' && (
        <p className="note warn">
          YouTube conversion needs the Keysong server, which isn’t running here. Upload an MP3 instead, or start it with
          <code> npm run home</code> (see the README).
        </p>
      )}
      {error && (
        <div className="note error" role="alert">
          {error}
          {blocked && (
            <div className="note-actions">
              <button type="button" className="btn small" onClick={onUseFile}>
                ♪ Upload the audio file instead
              </button>
            </div>
          )}
        </div>
      )}
      {fetched && <DownloadCard audio={fetched} />}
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

const MP3_RATES = [128, 192, 320] as const

/** Converted-file card: thumbnail, title and MP3 / original-audio downloads. */
function DownloadCard({ audio }: { audio: Fetched }) {
  const [kbps, setKbps] = useState<number>(192)
  const [enc, setEnc] = useState<{ frac: number } | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const acRef = useRef<AbortController | null>(null)
  useEffect(() => () => acRef.current?.abort(), [])
  const ext = audio.blob.type === 'audio/webm' ? 'webm' : 'm4a'
  const mb = (audio.blob.size / 1e6).toFixed(1)

  const mp3 = async () => {
    acRef.current?.abort()
    const ac = new AbortController()
    acRef.current = ac
    setErr(null)
    setEnc({ frac: 0 })
    try {
      const out = await encodeMp3(audio.blob, kbps, (frac) => !ac.signal.aborted && setEnc({ frac }), ac.signal)
      if (ac.signal.aborted) return
      saveBlob(out, `${audio.title}.mp3`)
    } catch (e) {
      if (!ac.signal.aborted) setErr(e instanceof Error && e.name !== 'EncodingError' ? e.message : 'This browser could not convert the audio to MP3.')
    } finally {
      if (acRef.current === ac) setEnc(null)
    }
  }

  return (
    <div className="dl-card">
      <img className="dl-thumb" src={`https://i.ytimg.com/vi/${audio.id}/mqdefault.jpg`} alt="" width={160} height={90} loading="lazy" referrerPolicy="no-referrer" />
      <div className="dl-body">
        <div className="dl-title" title={audio.title}>
          {audio.title}
        </div>
        <div className="muted small">
          {audio.duration > 0 ? `${formatTime(audio.duration)} · ` : ''}audio ready ({mb} MB)
        </div>
        <div className="dl-actions">
          <div className="dl-mp3">
            <label className="visually-hidden" htmlFor="mp3-rate">
              MP3 quality
            </label>
            <select id="mp3-rate" value={kbps} onChange={(e) => setKbps(Number(e.target.value))} disabled={!!enc}>
              {MP3_RATES.map((r) => (
                <option key={r} value={r}>
                  MP3 {r} kbps
                </option>
              ))}
            </select>
            <button type="button" className="btn small primary" onClick={() => void mp3()} disabled={!!enc}>
              {enc ? `Converting… ${Math.round(enc.frac * 100)}%` : '⬇ Download MP3'}
            </button>
          </div>
          <button type="button" className="btn small" onClick={() => saveBlob(audio.blob, `${audio.title}.${ext}`)}>
            ⬇ Original .{ext}
          </button>
        </div>
        {err && <p className="note error">{err}</p>}
      </div>
    </div>
  )
}

// the access code is remembered on this device only after it worked once
const CODE_KEY = 'keysong.accessCode'
function readCode(): string {
  try {
    return localStorage.getItem(CODE_KEY) ?? ''
  } catch {
    return ''
  }
}
function saveCode(v: string) {
  try {
    if (v) localStorage.setItem(CODE_KEY, v)
    else localStorage.removeItem(CODE_KEY)
  } catch {
    /* private mode */
  }
}
