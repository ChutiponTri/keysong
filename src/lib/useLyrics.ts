import { useEffect, useMemo, useState } from 'react'
import type { ChordEvent } from '../dsp/analyze.ts'
import { cleanTitle, layoutLyrics, searchLyrics, type LyricRow, type LyricsTrack } from './lyrics.ts'

type Fetched = { query: string; tracks: LyricsTrack[]; error: string | null }

export interface LyricsState {
  query: string
  setQuery: (q: string) => void
  loading: boolean
  error: string | null
  tracks: LyricsTrack[]
  track: LyricsTrack | null
  selectTrack: (id: number) => void
  offset: number
  setOffset: (f: (o: number) => number) => void
  rows: LyricRow[] | null
}

/** Finds lyrics for the song title and lays the chords out over them. */
export function useLyrics(title: string, duration: number, chords: ChordEvent[], name: (c: ChordEvent) => string, enabled = true): LyricsState {
  // user edits are tied to the title they were made for, so a new song resets them
  const [custom, setCustom] = useState<{ title: string; query: string } | null>(null)
  const query = custom?.title === title ? custom.query : cleanTitle(title)
  const [fetched, setFetched] = useState<Fetched | null>(null)
  const [choice, setChoice] = useState<{ query: string; id: number } | null>(null)
  const [offsetState, setOffsetState] = useState<{ id: number; offset: number } | null>(null)

  useEffect(() => {
    if (!query || !enabled) return
    const ac = new AbortController()
    searchLyrics(query, duration, ac.signal).then(
      (tracks) => setFetched({ query, tracks, error: null }),
      (e: unknown) => {
        if (!ac.signal.aborted) setFetched({ query, tracks: [], error: e instanceof Error ? e.message : 'Lyrics lookup failed.' })
      },
    )
    return () => ac.abort()
  }, [query, duration, enabled])

  const current = fetched?.query === query ? fetched : null
  const tracks = current?.tracks ?? []
  const track = (choice?.query === query ? tracks.find((t) => t.id === choice.id) : undefined) ?? tracks[0] ?? null
  const offset = track && offsetState?.id === track.id ? offsetState.offset : 0

  const rows = useMemo(() => {
    if (!track?.synced) return null
    const lines = track.synced.map((l) => ({ t: l.t + offset, text: l.text }))
    return layoutLyrics(lines, chords, name, duration)
  }, [track, offset, chords, name, duration])

  return {
    query,
    setQuery: (q) => setCustom({ title, query: q }),
    loading: enabled && !!query && !current,
    error: current?.error ?? null,
    tracks,
    track,
    selectTrack: (id) => setChoice({ query, id }),
    offset,
    setOffset: (f) => track && setOffsetState({ id: track.id, offset: Math.round(f(offset) * 10) / 10 }),
    rows,
  }
}
