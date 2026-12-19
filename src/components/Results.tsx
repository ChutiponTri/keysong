import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react'
import type { AnalysisResult, ChordEvent } from '../dsp/analyze.ts'
import { MAJOR_SCALE, MINOR_SCALE, mod12, pcName } from '../dsp/music.ts'
import { buildBars, chordIndexAt, download, exportJson, exportText, formatTime, makeView, type ViewOptions } from '../lib/sheet.ts'
import { lyricsChordText } from '../lib/lyrics.ts'
import type { Playback } from '../types.ts'
import { useLyrics } from '../lib/useLyrics.ts'
import { useTranscript } from '../lib/useTranscript.ts'
import { LyricsPanel, type LyricSource } from './Lyrics.tsx'

interface Props {
  result: AnalysisResult
  live: boolean
  title: string
  playback: Playback | null
  options: ViewOptions
  onOptions: Dispatch<SetStateAction<ViewOptions>>
  /** the song's audio, for lyrics transcription */
  audio: Blob | null
}

function usePlaybackTime(playback: Playback | null): number {
  const [time, setTime] = useState(0)
  useEffect(() => {
    if (!playback) return
    const id = window.setInterval(() => {
      let t = 0
      try {
        t = playback.getTime()
      } catch {
        return
      }
      if (Number.isFinite(t)) setTime((prev) => (Math.abs(prev - t) > 0.04 ? t : prev))
    }, 100)
    return () => window.clearInterval(id)
  }, [playback])
  return time
}

// ≈ 15th percentile of chord confidence on real recordings
const LOW_CONF = 0.16

export function Results({ result, live, title, playback, options, onOptions, audio }: Props) {
  const view = useMemo(() => makeView(result, options), [result, options])
  const bars = useMemo(() => buildBars(result), [result])
  const time = usePlaybackTime(playback)
  const [lyricSource, setLyricSource] = useState<LyricSource>('audio')
  const lyrics = useLyrics(title, result.duration, result.chords, view.name, lyricSource === 'online')
  const transcript = useTranscript(audio, result.duration, result.chords, view.name)
  const [mode, setSheetMode] = useState<'grid' | 'lyrics'>('lyrics')
  const lyricRows = lyricSource === 'audio' ? transcript.rows : lyrics.rows
  const lyricsNote =
    lyricSource === 'audio' ? 'transcribed from the audio' : `${lyrics.track?.artist} – ${lyrics.track?.track}, via LRCLIB`
  const idx = chordIndexAt(result.chords, time)
  const current = idx >= 0 ? result.chords[idx] : null
  let next: ChordEvent | null = null
  for (let i = idx + 1; i < result.chords.length; i++) {
    if (result.chords[i].root >= 0) {
      next = result.chords[i]
      break
    }
  }
  const currentBar = bars.findIndex((b) => time >= b.start && time < b.end)

  const used = useMemo(() => {
    const m = new Map<string, { name: string; roman: string; dur: number }>()
    for (const c of result.chords) {
      if (c.root < 0) continue
      const name = view.name({ ...c, bass: -1 })
      const e = m.get(name) ?? { name, roman: view.roman(c), dur: 0 }
      e.dur += c.end - c.start
      m.set(name, e)
    }
    return [...m.values()].sort((a, b) => b.dur - a.dur)
  }, [result, view])
  const totalVoiced = used.reduce((a, u) => a + u.dur, 0) || 1

  const keyTonic = view.key.tonic
  const scale = (result.key.mode === 'major' ? MAJOR_SCALE : MINOR_SCALE.slice(0, 7)).map((i) => mod12(keyTonic + i))
  const relative =
    result.key.mode === 'major'
      ? view.keyLabel(result.key.tonic + 9, 'minor')
      : view.keyLabel(result.key.tonic + 3, 'major')
  const conf = Math.round(result.key.confidence * 100)
  const set = (patch: Partial<ViewOptions>) => onOptions((o) => ({ ...o, ...patch }))
  const shiftKey = (d: number) => onOptions((o) => ({ ...o, transpose: Math.max(-11, Math.min(11, o.transpose + d)) }))
  const baseName = title || 'keysong'

  return (
    <section className="results" aria-label="Analysis results">
      {live && (
        <p className="note live" role="status">
          Live preview: results sharpen as more of the song is heard. Final results appear when you stop or the video ends.
        </p>
      )}

      <div className="cards">
        <div className="card key-card">
          <div className="card-label">Key</div>
          <div className="key-name">{view.keyLabel(result.key.tonic, result.key.mode)}</div>
          <div className="meter" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={conf} aria-label="Key confidence">
            <div className="meter-fill" style={{ width: `${conf}%` }} />
          </div>
          <div className="muted small">
            {conf}% confidence · relative {relative}
          </div>
          {result.keyCandidates.length > 1 && (
            <div className="alts small">
              Also possible:{' '}
              {result.keyCandidates
                .slice(1, 3)
                .map((k) => `${view.keyLabel(k.tonic, k.mode)} (${Math.round(k.prob * 100)}%)`)
                .join(', ')}
            </div>
          )}
          <div className="scale" aria-label="Scale notes">
            {scale.map((pc) => (
              <span key={pc} className={pc === keyTonic ? 'tonic' : ''}>
                {pcName(pc, view.flats)}
              </span>
            ))}
          </div>
        </div>

        <div className="card now-card" aria-live="off">
          <div className="card-label">{playback ? `Now · ${formatTime(time)}` : 'Now'}</div>
          <div className={`now-chord${current && current.confidence < LOW_CONF ? ' unsure' : ''}`}>
            {current ? view.name(current) : '–'}
          </div>
          <div className="muted roman">{current && current.root >= 0 ? view.roman(current) : '\u00a0'}</div>
          <div className="next">
            Next: <b>{next ? view.name(next) : '–'}</b>
            {next && <span className="muted"> in {Math.max(0, next.start - time).toFixed(1)} s</span>}
          </div>
        </div>

        <div className="card stats-card">
          <div className="stat">
            <span className="card-label">Tempo</span>
            <span className="stat-value">{Math.round(result.bpm)}</span>
            <span className="muted small">BPM · {result.beatsPerBar}/4</span>
          </div>
          <div className="stat">
            <span className="card-label">Tuning</span>
            <span className="stat-value">
              {result.tuningCents > 0 ? '+' : ''}
              {result.tuningCents.toFixed(0)}
            </span>
            <span className="muted small">cents vs A440</span>
          </div>
          <div className="stat">
            <span className="card-label">Length</span>
            <span className="stat-value">{formatTime(result.duration)}</span>
            <span className="muted small">{result.chords.filter((c) => c.root >= 0).length} chord changes</span>
          </div>
          <PitchProfile chroma={result.chroma} scale={scale} transpose={options.transpose} flats={view.flats} />
        </div>
      </div>

      {result.keySections.length > 1 && (
        <div className="sections">
          <span className="card-label">Key changes</span>
          {result.keySections.map((s, i) => (
            <button key={i} type="button" className="chip" onClick={() => playback?.seek(s.start)} disabled={!playback}>
              {formatTime(s.start)} · {view.keyLabel(s.tonic, s.mode)}
            </button>
          ))}
        </div>
      )}

      <div className="toolbar" role="group" aria-label="Display options">
        <div className="stepper">
          <span className="card-label">Transpose</span>
          <button type="button" className="btn small" aria-label="Transpose down" onClick={() => shiftKey(-1)}>
            −
          </button>
          <span className="step-value">{options.transpose > 0 ? `+${options.transpose}` : options.transpose}</span>
          <button type="button" className="btn small" aria-label="Transpose up" onClick={() => shiftKey(1)}>
            +
          </button>
          {options.transpose !== 0 && (
            <button type="button" className="btn small ghost" onClick={() => set({ transpose: 0 })}>
              Reset
            </button>
          )}
        </div>
        <label className="toggle">
          <input type="checkbox" checked={options.simplify} onChange={(e) => set({ simplify: e.target.checked })} />
          Simple chords (no 7ths)
        </label>
        <label className="select">
          <span className="card-label">Spelling</span>
          <select value={options.spelling} onChange={(e) => set({ spelling: e.target.value as ViewOptions['spelling'] })}>
            <option value="auto">Auto (by key)</option>
            <option value="sharps">Sharps ♯</option>
            <option value="flats">Flats ♭</option>
          </select>
        </label>
        <div className="spacer" />
        <button type="button" className="btn small" onClick={() =>
            download(
              `${baseName} - chords.txt`,
              exportText(baseName, result, view, options) +
                (lyricRows ? `\n\nLyrics with chords (${lyricsNote})\n\n${lyricsChordText(lyricRows)}\n` : ''),
              'text/plain',
            )
          }>
          Export .txt
        </button>
        <button type="button" className="btn small" onClick={() => download(`${baseName} - chords.json`, exportJson(baseName, result, view), 'application/json')}>
          Export .json
        </button>
      </div>

      <div className="tabs sheet-tabs" role="group" aria-label="Sheet view">
        <button type="button" className={`tab${mode === 'grid' ? ' active' : ''}`} aria-pressed={mode === 'grid'} onClick={() => setSheetMode('grid')}>
          Chord grid
        </button>
        <button type="button" className={`tab${mode === 'lyrics' ? ' active' : ''}`} aria-pressed={mode === 'lyrics'} onClick={() => setSheetMode('lyrics')}>
          Lyrics + chords{(lyricSource === 'online' ? lyrics.loading : transcript.status === 'running') ? ' …' : ''}
        </button>
      </div>

      {mode === 'lyrics' && (
        <LyricsPanel
          source={lyricSource}
          onSource={setLyricSource}
          transcript={transcript}
          lyrics={lyrics}
          time={time}
          playback={playback}
          duration={result.duration}
          hasAudio={!!audio}
        />
      )}

      {mode === 'grid' && (
      <div className="sheet" aria-label="Chord sheet">
        {bars.map((bar, bi) => (
          <button
            key={bi}
            type="button"
            className={`bar${bi === currentBar ? ' current' : ''}`}
            onClick={() => playback?.seek(bar.start)}
            disabled={!playback}
            title={`Bar ${bi + 1} · ${formatTime(bar.start)}`}
          >
            {bi % 8 === 0 && <span className="bar-time">{formatTime(bar.start)}</span>}
            {bar.slots.map((s, si) => (
              <span
                key={si}
                className={`slot${s.chord && s.chord.confidence < LOW_CONF ? ' unsure' : ''}${s.show ? '' : ' cont'}${
                  bi === currentBar && time >= s.time && (si + 1 >= bar.slots.length || time < bar.slots[si + 1].time) ? ' beat-now' : ''
                }`}
              >
                {s.show && s.chord ? view.name(s.chord) : s.show ? '·' : ''}
              </span>
            ))}
          </button>
        ))}
      </div>
      )}

      {used.length > 0 && (
        <div className="used">
          <div className="card-label">Chords in this song</div>
          <ul>
            {used.map((u) => (
              <li key={u.name}>
                <span className="used-name">{u.name}</span>
                <span className="muted roman">{u.roman}</span>
                <span className="used-bar" style={{ width: `${Math.max(4, (u.dur / totalVoiced) * 100)}%` }} />
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}

function PitchProfile({ chroma, scale, transpose, flats }: { chroma: number[]; scale: number[]; transpose: number; flats: boolean }) {
  const inScale = new Set(scale)
  return (
    <div className="profile" aria-label="Pitch-class profile">
      {Array.from({ length: 12 }, (_, pc) => {
        const v = chroma[mod12(pc - transpose)] ?? 0
        return (
          <div key={pc} className="profile-col" title={`${pcName(pc, flats)}: ${Math.round(v * 100)}%`}>
            <div className="profile-bar-wrap">
              <div className={`profile-bar${inScale.has(pc) ? ' in' : ''}`} style={{ height: `${Math.max(2, v * 100)}%` }} />
            </div>
            <span>{pcName(pc, flats)}</span>
          </div>
        )
      })}
    </div>
  )
}
