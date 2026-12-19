import { useCallback, useRef, useState } from 'react'
import './App.css'
import { FileSource } from './components/FileSource.tsx'
import { Results } from './components/Results.tsx'
import { YouTubeSource } from './components/YouTubeSource.tsx'
import type { AnalysisResult } from './dsp/analyze.ts'
import { AnalyzerClient } from './lib/analyzer.ts'
import type { ViewOptions } from './lib/sheet.ts'
import type { Playback, Status } from './types.ts'

type Tab = 'youtube' | 'file'

// One analysis worker for the lifetime of the page.
let sharedAnalyzer: AnalyzerClient | null = null
const getAnalyzer = () => (sharedAnalyzer ??= new AnalyzerClient())

export default function App() {
  const [analyzer] = useState(getAnalyzer)
  const [tab, setTab] = useState<Tab>('youtube')
  const [result, setResult] = useState<AnalysisResult | null>(null)
  const [live, setLive] = useState(false)
  const [status, setStatus] = useState<Status>({ kind: 'idle' })
  const [playback, setPlayback] = useState<Playback | null>(null)
  const [title, setTitle] = useState('')
  const [audio, setAudio] = useState<Blob | null>(null)
  const [options, setOptions] = useState<ViewOptions>({ transpose: 0, simplify: false, spelling: 'auto' })
  const tabRefs = useRef<Record<Tab, HTMLButtonElement | null>>({ youtube: null, file: null })

  const onResult = useCallback((r: AnalysisResult | null, isLive: boolean) => {
    setResult(r)
    setLive(isLive)
    if (!r) setOptions((o) => ({ ...o, transpose: 0 }))
  }, [])

  const switchTab = (t: Tab) => {
    if (t === tab) return
    setTab(t)
    setResult(null)
    setLive(false)
    setStatus({ kind: 'idle' })
    setTitle('')
    setAudio(null)
  }

  const onTabKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    const next: Tab = tab === 'youtube' ? 'file' : 'youtube'
    switchTab(next)
    tabRefs.current[next]?.focus()
  }

  const sourceProps = {
    onResult,
    onStatus: setStatus,
    onPlayback: setPlayback,
    onTitle: setTitle,
    onAudio: setAudio,
  }

  return (
    <div className="app">
      <header className="header">
        <div className="brand">
          <span className="logo" aria-hidden="true">
            ♯
          </span>
          <div>
            <h1>Keysong</h1>
            <p className="tagline">Key, chords &amp; lyrics from a YouTube link or an MP3</p>
          </div>
        </div>
        <span className="badge" title="Audio files are analysed and transcribed on your device. No database, no accounts, no tracking.">
          🔒 Private · no tracking
        </span>
      </header>

      <main>
        <div className="panel">
          <div className="tabs" role="tablist" aria-label="Audio source" onKeyDown={onTabKey}>
            {(['youtube', 'file'] as const).map((t) => (
              <button
                key={t}
                ref={(el) => {
                  tabRefs.current[t] = el
                }}
                role="tab"
                id={`tab-${t}`}
                aria-selected={tab === t}
                aria-controls={`panel-${t}`}
                tabIndex={tab === t ? 0 : -1}
                className={`tab${tab === t ? ' active' : ''}`}
                onClick={() => switchTab(t)}
              >
                {t === 'youtube' ? '▶ YouTube link' : '♪ Audio file (MP3)'}
              </button>
            ))}
          </div>
          <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
            {tab === 'youtube' ? <YouTubeSource key="yt" analyzer={analyzer} onUseFile={() => switchTab('file')} {...sourceProps} /> : <FileSource key="file" analyzer={analyzer} {...sourceProps} />}
          </div>

          {status.kind === 'busy' && (
            <div className="progress" role="status" aria-live="polite">
              <div className="progress-label">
                {status.stage}… <span className="muted">{Math.round(status.frac * 100)}%</span>
              </div>
              <div className="meter">
                <div className="meter-fill" style={{ width: `${Math.round(status.frac * 100)}%` }} />
              </div>
            </div>
          )}
          {status.kind === 'error' && (
            <p className="note error" role="alert">
              {status.message}
            </p>
          )}
        </div>

        {result ? (
          <Results result={result} live={live} title={title} playback={playback} options={options} onOptions={setOptions} audio={audio} />
        ) : (
          status.kind !== 'busy' && (
            <section className="howto">
              <div>
                <h2>How it works</h2>
                <ol>
                  <li>
                    <b>YouTube:</b> paste a link and press <i>Convert &amp; analyse</i>. The server fetches the audio track, your
                    browser analyses it in seconds, and you can download it as MP3 and play the video along with the chord sheet.
                  </li>
                  <li>
                    <b>MP3 / audio file:</b> drop it in. Decoding and analysis take a few seconds and happen on your device.
                  </li>
                  <li>
                    <b>Lyrics:</b> open <i>Lyrics + chords</i> and press <i>Transcribe lyrics</i>. Speech recognition runs on your
                    device and places every chord over the word where it changes.
                  </li>
                </ol>
              </div>
              <div>
                <h2>Under the hood</h2>
                <p className="muted">
                  Tuning estimation → harmonic note transcription (NNLS chroma) → beat tracking → beat-synchronous chord
                  recognition with an HMM → key detection from pitch profiles <i>and</i> chord function. Lyrics are transcribed
                  with Whisper (word-level timing) and the chords are placed over the words. It runs in a background
                  worker in your browser. Files are never uploaded; for YouTube links the server only fetches the audio. There is
                  no database.
                </p>
              </div>
            </section>
          )
        )}
      </main>

      <footer className="footer muted small">
        Automatic transcription can make mistakes, so trust your ears. Keysong is not affiliated with YouTube.
      </footer>
    </div>
  )
}
