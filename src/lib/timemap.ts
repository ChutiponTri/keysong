/**
 * Maps time in the captured-audio stream to time in the YouTube video.
 * Capture only accumulates while the video is playing; each chunk is tagged
 * with the player's clock. Continuous runs (no seek / rate change) are fitted
 * with a robust (median) offset, so the chord timeline stays in sync even if
 * the user pauses, seeks or changes playback speed.
 */
interface Run {
  capStart: number
  capEnd: number
  rate: number
  offsets: number[]
  offset: number
}

export class TimeMap {
  private runs: Run[] = []

  /** Register that captured audio now extends to `capEnd` s, heard at video time `videoTime` with `rate`. */
  add(capEnd: number, videoTime: number, rate: number): void {
    const run = this.runs[this.runs.length - 1]
    const off = videoTime - rate * capEnd
    if (run && run.rate === rate && Math.abs(off - run.offset) < 0.75) {
      run.capEnd = capEnd
      run.offsets.push(off)
      if (run.offsets.length > 200) run.offsets.shift()
      const s = [...run.offsets].sort((a, b) => a - b)
      run.offset = s[s.length >> 1]
      return
    }
    const capStart = run ? run.capEnd : 0
    this.runs.push({ capStart, capEnd, rate, offsets: [off], offset: off })
  }

  map(t: number): number {
    const runs = this.runs
    if (!runs.length) return t
    let lo = 0
    let hi = runs.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (runs[mid].capStart <= t) lo = mid
      else hi = mid - 1
    }
    const r = runs[lo]
    return Math.max(0, r.offset + r.rate * t)
  }

  get isEmpty(): boolean {
    return this.runs.length === 0
  }
}
