import { useEffect, useRef, useState } from 'react'
import type { LyricsState } from '../lib/useLyrics.ts'
import type { Playback } from '../types.ts'

interface Props {
  lyrics: LyricsState
  time: number
  playback: Playback | null
  duration: number
}

export function LyricsPanel({ lyrics, time, playback, duration }: Props) {
  const { track, rows, tracks, loading, error, offset, setOffset } = lyrics
  const [draft, setDraft] = useState<{ base: string; text: string } | null>(null)
  const draftText = draft?.base === lyrics.query ? draft.text : lyrics.query
  const boxRef = useRef<HTMLDivElement>(null)
  const rowRefs = useRef<(HTMLDivElement | null)[]>([])

  let currentRow = -1
  if (rows && playback) for (let i = 0; i < rows.length && rows[i].t <= time; i++) currentRow = i

  // keep the current line in view (scrolls the lyrics box only, never the page)
  useEffect(() => {
    const box = boxRef.current
    const el = rowRefs.current[currentRow]
    if (!box || !el || currentRow < 0) return
    box.scrollTo({ top: Math.max(0, el.offsetTop - box.clientHeight / 3), behavior: 'smooth' })
  }, [currentRow])

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    const q = draftText.trim()
    if (q) lyrics.setQuery(q)
  }

  const durDiff = track && track.duration > 0 ? duration - track.duration : 0

  return (
    <div className="lyrics-panel">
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
                  r.segs.map((s, si) => <Segment key={si} chord={s.chord} text={s.text} />)
                )}
              </div>
            ))}
          </div>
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
    </div>
  )
}

/** A chord anchored above the first word of its text; the rest flows (and wraps) normally. */
function Segment({ chord, text }: { chord: string | null; text: string }) {
  if (!chord) return <span className="lyr-text">{text}</span>
  const sp = text.indexOf(' ')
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
