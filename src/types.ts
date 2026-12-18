export interface Playback {
  getTime(): number
  seek(t: number): void
}

export type Status =
  | { kind: 'idle' }
  | { kind: 'busy'; stage: string; frac: number }
  | { kind: 'error'; message: string }
