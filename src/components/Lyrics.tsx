import { useEffect, useRef, useState } from 'react'
import type { LyricRow } from '../lib/lyrics.ts'
import type { LyricsState } from '../lib/useLyrics.ts'
import type { TranscriptState } from '../lib/useTranscript.ts'
import { MODELS, type ModelSize } from '../lib/transcribeProtocol.ts'
import type { Playback } from '../types.ts'

export type LyricSource = 'audio' | 'online'

interface Props {
  source: LyricSource
  onSource: (s: LyricSource) => void
  transcript: TranscriptState
  lyrics: LyricsState
  time: number
  playback: Playback | null
  duration: number
  hasAudio: boolean
}

export function LyricsPanel({ source, onSource, transcript, lyrics, time, playback, duration, hasAudio }: Props) {
  return (
    <div className="lyrics-panel">
      <div className="seg-control" role="group" aria-label="Lyrics source">
        <button type="button" aria-pressed={source === 'audio'} className={source === 'audio' ? 'active' : ''} onClick={() => onSource('audio')}>
          🎙 From the audio
        </button>
        <button type="button" aria-pressed={source === 'online'} className={source === 'online' ? 'active' : ''} onClick={() => onSource('online')}>
          🔎 Search online
        </button>
      </div>
      {source === 'audio' ? (
        <TranscribedLyrics transcript={transcript} time={time} playback={playback} hasAudio={hasAudio} />
      ) : (
        <OnlineLyrics lyrics={lyrics} time={time} playback={playback} duration={duration} />
      )}
    </div>
  )
}

const LANGUAGES: [string, string][] = [
  ['auto', 'Auto-detect'],
  ['th', 'ไทย Thai'],
  ['en', 'English'],
  ['zh', '中文 Chinese'],
  ['ja', '日本語 Japanese'],
  ['ko', '한국어 Korean'],
  ['vi', 'Tiếng Việt'],
  ['id', 'Bahasa Indonesia'],
  ['ms', 'Bahasa Melayu'],
  ['tl', 'Tagalog'],
  ['es', 'Español'],
  ['pt', 'Português'],
  ['fr', 'Français'],
  ['de', 'Deutsch'],
  ['it', 'Italiano'],
  ['ru', 'Русский'],
  ['hi', 'हिन्दी Hindi'],
]
const langLabel = (code: string) => LANGUAGES.find((l) => l[0] === code)?.[1] ?? code

function TranscribedLyrics({ transcript: tr, time, playback, hasAudio }: { transcript: TranscriptState; time: number; playback: Playback | null; hasAudio: boolean }) {
  const running = tr.status === 'running'
  return (
    <>
      <div className="lyrics-bar">
        <label className="select">
          <span className="card-label">Model</span>
          <select value={tr.model} onChange={(e) => tr.setModel(e.target.value as ModelSize)} disabled={running}>
            {(Object.keys(MODELS) as ModelSize[]).map((m) => (
              <option key={m} value={m}>
                {MODELS[m].label} ({MODELS[m].mb} MB)
              </option>
            ))}
          </select>
        </label>
        <label className="select">
          <span className="card-label">Language</span>
          <select value={tr.language} onChange={(e) => tr.setLanguage(e.target.value)} disabled={running}>
            {LANGUAGES.map(([code, label]) => (
              <option key={code} value={code}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {running ? (
          <button type="button" className="btn small" onClick={tr.cancel}>
            Stop
          </button>
        ) : (
          <button type="button" className="btn small primary" onClick={tr.start} disabled={!hasAudio}>
            {tr.status === 'idle' ? 'Transcribe lyrics' : 'Transcribe again'}
          </button>
        )}
      </div>
      {running && (
        <div className="progress small" role="status" aria-live="polite">
          <div className="progress-label">
            {tr.stage}… <span className="muted">{Math.round(tr.frac * 100)}%</span>
          </div>
          <div className="meter">
            <div className="meter-fill" style={{ width: `${Math.round(tr.frac * 100)}%` }} />
          </div>
        </div>
      )}
      {tr.error && <p className="note error">{tr.error}</p>}
      {!hasAudio && <p className="muted small">The audio isn’t available for transcription. Analyse the song again.</p>}
      {tr.status === 'idle' && hasAudio && (
        <p className="muted small">
          Listens to the song on your device (Whisper speech recognition) and writes down the words with their timing, so every
          chord sits on the word where it changes. The speech model is downloaded once ({MODELS[tr.model].mb} MB) and cached. A
          4-minute song takes about {tr.model === 'tiny' ? '1 minute' : tr.model === 'base' ? '2 minutes' : '6 minutes'} on a laptop,
          longer on phones. Lyrics appear as they are transcribed.
        </p>
      )}
      {tr.rows && <LyricRows rows={tr.rows} time={time} playback={playback} />}
      {tr.status === 'done' && !tr.rows && <p className="muted small">No singing was recognised in this audio.</p>}
      {(tr.rows || tr.status === 'done') && (
        <p className="muted small attribution">
          {tr.detected ? `Language: ${langLabel(tr.detected)}. ` : ''}Automatic transcription: words may be wrong, but their timing
          (and the chord positions) follows the singing. Tap a line to jump there.
        </p>
      )}
    </>
  )
}

/** Lyric lines with chords over the words; follows playback and seeks on click. */
function LyricRows({ rows, time, playback }: { rows: LyricRow[]; time: number; playback: Playback | null }) {
  const boxRef = useRef<HTMLDivElement>(null)
  const rowRefs = useRef<(HTMLDivElement | null)[]>([])
  let currentRow = -1
  if (playback) for (let i = 0; i < rows.length && rows[i].t <= time; i++) currentRow = i

  // keep the current line in view (scrolls the lyrics box only, never the page)
  useEffect(() => {
    const box = boxRef.current
    const el = rowRefs.current[currentRow]
    if (!box || !el || currentRow < 0) return
    box.scrollTo({ top: Math.max(0, el.offsetTop - box.clientHeight / 3), behavior: 'smooth' })
  }, [currentRow])

  return (
    <div className="lyrics" ref={boxRef} aria-label="Lyrics with chords">
      {rows.map((r, i) => (
        <div
          key={i}
          ref={(el) => {
            rowRefs.current[i] = el
          }}
          className={`lyr-row${r.instrumental ? ' instr' : ''}${i === currentRow ? ' current' : ''}${playback ? ' seekable' : ''}`}
          onClick={() => playback?.seek(Math.max(0, r.t))}
        >
          {r.instrumental ? (
            <span className="lyr-instr">
              <span aria-hidden="true">♪ </span>
              {r.segs.map((s, si) => (
                <span key={si} className="lyr-chord-inline">
                  {s.chord}
                </span>
              ))}
            </span>
          ) : (
            r.segs.map((s, si) => <Segment key={si} chord={s.chord} text={s.text} anchor={s.anchor} />)
          )}
        </div>
      ))}
    </div>
  )
}

function OnlineLyrics({ lyrics, time, playback, duration }: { lyrics: LyricsState; time: number; playback: Playback | null; duration: number }) {
  const { track, rows, tracks, loading, error, offset, setOffset } = lyrics
  const [draft, setDraft] = useState<{ base: string; text: string } | null>(null)
  const draftText = draft?.base === lyrics.query ? draft.text : lyrics.query

  let currentRow = -1
  if (rows && playback) for (let i = 0; i < rows.length && rows[i].t <= time; i++) currentRow = i

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    const q = draftText.trim()
    if (q) lyrics.setQuery(q)
  }

  const durDiff = track && track.duration > 0 ? duration - track.duration : 0

  return (
    <>
      <form className="lyrics-bar" onSubmit={submit}>
        <input
          className="input"
          value={draftText}
          onChange={(e) => setDraft({ base: lyrics.query, text: e.target.value })}
          placeholder="Artist and song title"
          aria-label="Search lyrics"
          maxLength={120}
          spellCheck={false}
        />
        <button type="submit" className="btn small">
          Search
        </button>
        {tracks.length > 1 && track && (
          <select value={track.id} onChange={(e) => lyrics.selectTrack(Number(e.target.value))} aria-label="Lyrics match">
            {tracks.map((t) => (
              <option key={t.id} value={t.id}>
                {t.artist ? `${t.artist} – ` : ''}
                {t.track} ({Math.floor(t.duration / 60)}:{String(Math.round(t.duration % 60)).padStart(2, '0')}){t.synced ? ' ⏱' : ''}
              </option>
            ))}
          </select>
        )}
      </form>

      {loading && <p className="muted small">Looking up lyrics…</p>}
      {!loading && error && <p className="note warn">{error}</p>}
      {!loading && !error && !track && <p className="muted small">No lyrics found. Try editing the search (artist + song title).</p>}
      {track?.instrumental && <p className="muted small">This track is listed as instrumental.</p>}

      {track && rows && (
        <>
          <div className="lyrics-sync small">
            <span className="card-label">Lyrics timing</span>
            <button type="button" className="btn small" onClick={() => setOffset((o) => o - 0.5)} aria-label="Lyrics earlier">
              −0.5 s
            </button>
            <span className="step-value">
              {offset > 0 ? '+' : ''}
              {offset.toFixed(1)} s
            </span>
            <button type="button" className="btn small" onClick={() => setOffset((o) => o + 0.5)} aria-label="Lyrics later">
              +0.5 s
            </button>
            {playback && currentRow >= 0 && (
              <button
                type="button"
                className="btn small ghost"
                title="Align the next lyric line to the current playback position"
                onClick={() => {
                  const nextRow = rows.slice(currentRow + 1).find((r) => !r.instrumental)
                  if (nextRow) setOffset((o) => o + (time - nextRow.t))
                }}
              >
                Next line starts now
              </button>
            )}
            {Math.abs(durDiff) > 4 && (
              <span className="muted">
                This audio is {Math.abs(durDiff).toFixed(0)} s {durDiff > 0 ? 'longer' : 'shorter'} than the lyrics’ recording
                {durDiff > 0 ? ' (maybe a video intro)' : ''}. Adjust the timing if lines are off.
              </span>
            )}
          </div>
          <LyricRows rows={rows} time={time} playback={playback} />
        </>
      )}

      {track && !rows && track.plain && (
        <>
          <p className="muted small">Only unsynced lyrics are available for this song, so chords can’t be placed over the words.</p>
          <pre className="lyrics plain">{track.plain}</pre>
        </>
      )}

      <p className="muted small attribution">
        Lyrics from{' '}
        <a href="https://lrclib.net" target="_blank" rel="noopener noreferrer">
          LRCLIB
        </a>{' '}
        (only the song title is sent). Chord placement over words is approximate.
      </p>
    </>
  )
}

/** A chord anchored above the first word of its text; the rest flows (and wraps) normally. */
function Segment({ chord, text, anchor }: { chord: string | null; text: string; anchor?: number }) {
  if (!chord) return <span className="lyr-text">{text}</span>
  const sp = anchor ?? text.indexOf(' ')
  const word = sp < 0 ? text : text.slice(0, sp)
  const rest = sp < 0 ? '' : text.slice(sp)
  return (
    <>
      <span className="lyr-anchor">
        <span className="lyr-chord">{chord}</span>
        <span className="lyr-text">{word || '\u00a0'}</span>
      </span>
      {rest && <span className="lyr-text">{rest}</span>}
    </>
  )
}
