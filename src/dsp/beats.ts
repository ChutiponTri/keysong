/**
 * Tempo estimation (prior-weighted autocorrelation of the onset envelope with
 * harmonic reinforcement) and dynamic-programming beat tracking (Ellis 2007).
 */

function movingAverage(x: Float32Array, half: number): Float32Array {
  const out = new Float32Array(x.length)
  const pre = new Float64Array(x.length + 1)
  for (let i = 0; i < x.length; i++) pre[i + 1] = pre[i] + x[i]
  for (let i = 0; i < x.length; i++) {
    const lo = Math.max(0, i - half)
    const hi = Math.min(x.length, i + half + 1)
    out[i] = (pre[hi] - pre[lo]) / (hi - lo)
  }
  return out
}

/** Detrend + rectify + normalise the raw flux envelope. */
export function normaliseOnset(env: Float32Array, fps: number): Float32Array {
  const avg = movingAverage(env, Math.round(fps * 0.5))
  const out = new Float32Array(env.length)
  let s2 = 0
  for (let i = 0; i < env.length; i++) {
    const v = env[i] - avg[i]
    out[i] = v > 0 ? v : 0
    s2 += out[i] * out[i]
  }
  const std = Math.sqrt(s2 / Math.max(1, env.length))
  if (std > 0) for (let i = 0; i < out.length; i++) out[i] /= std
  return out
}

export interface Tempo {
  bpm: number
  /** beat period in onset frames */
  period: number
  /** 0..1, how peaked the tempo autocorrelation is */
  strength: number
}

export function estimateTempo(onset: Float32Array, fps: number): Tempo {
  const minLag = Math.max(2, Math.floor((fps * 60) / 220))
  const maxLag = Math.min(onset.length - 1, Math.ceil((fps * 60) / 45))
  const fallback = { bpm: 120, period: (fps * 60) / 120, strength: 0 }
  if (maxLag <= minLag * 2) return fallback
  // autocorrelation up to 2*maxLag for harmonic reinforcement
  const L = Math.min(onset.length - 1, maxLag * 2 + 2)
  const ac = new Float64Array(L + 1)
  for (let lag = 0; lag <= L; lag++) {
    let s = 0
    for (let i = lag; i < onset.length; i++) s += onset[i] * onset[i - lag]
    ac[lag] = s / (onset.length - lag)
  }
  if (ac[0] <= 0) return fallback
  const lag0 = (fps * 60) / 120
  const score = new Float64Array(maxLag + 1)
  let best = -1
  let bestLag = Math.round(lag0)
  for (let lag = minLag; lag <= maxLag; lag++) {
    const prior = Math.exp(-0.5 * Math.pow(Math.log2(lag / lag0) / 0.9, 2))
    const double = 2 * lag <= L ? 0.5 * Math.max(ac[2 * lag - 1], ac[2 * lag], ac[Math.min(L, 2 * lag + 1)]) : 0
    const s = prior * (ac[lag] + double)
    score[lag] = s
    if (s > best) {
      best = s
      bestLag = lag
    }
  }
  // Prefer the 70–145 BPM octave when the slower pulse is also well supported
  // (fast hi-hats otherwise pull ballads to double tempo).
  const slowLag = bestLag * 2
  if ((fps * 60) / bestLag >= 138 && slowLag <= maxLag && score[slowLag] >= 0.4 * best) {
    let b2 = slowLag
    for (const l of [slowLag - 1, slowLag + 1]) if (l <= maxLag && score[l] > score[b2]) b2 = l
    bestLag = b2
    best = score[b2]
  }
  let refined = bestLag
  if (bestLag > minLag && bestLag < maxLag) {
    const a = score[bestLag - 1]
    const b = score[bestLag]
    const c = score[bestLag + 1]
    const d = a - 2 * b + c
    if (d < 0) refined = bestLag + (0.5 * (a - c)) / d
  }
  let mean = 0
  for (let lag = minLag; lag <= maxLag; lag++) mean += score[lag]
  mean /= maxLag - minLag + 1
  const strength = best > 0 ? Math.max(0, Math.min(1, (best - mean) / best)) : 0
  return { bpm: (fps * 60) / refined, period: refined, strength }
}

/** Returns beat positions in onset-frame units. */
export function trackBeats(onset: Float32Array, period: number, tightness = 100): number[] {
  const n = onset.length
  if (n < period * 2) return []
  // local score: onset smoothed with a gaussian of width ~ period/32
  const sigma = Math.max(1, period / 32)
  const rad = Math.ceil(3 * sigma)
  const kern = new Float32Array(2 * rad + 1)
  for (let i = -rad; i <= rad; i++) kern[i + rad] = Math.exp(-0.5 * (i / sigma) ** 2)
  const local = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    let s = 0
    for (let k = -rad; k <= rad; k++) {
      const j = i + k
      if (j >= 0 && j < n) s += onset[j] * kern[k + rad]
    }
    local[i] = s
  }
  const lo = Math.round(period / 2)
  const hi = Math.round(period * 2)
  const txcost = new Float64Array(hi + 1)
  for (let d = lo; d <= hi; d++) txcost[d] = -tightness * Math.pow(Math.log(d / period), 2)
  const cum = new Float64Array(n)
  const back = new Int32Array(n).fill(-1)
  for (let i = 0; i < n; i++) {
    let best = -Infinity
    let arg = -1
    const start = Math.max(0, i - hi)
    for (let j = i - lo; j >= start; j--) {
      const v = cum[j] + txcost[i - j]
      if (v > best) {
        best = v
        arg = j
      }
    }
    if (arg >= 0 && best > 0) {
      cum[i] = local[i] + best
      back[i] = arg
    } else {
      cum[i] = local[i]
    }
  }
  // last beat: final local max of cum above half the median of local maxima
  const maxima: number[] = []
  for (let i = 1; i < n - 1; i++) if (cum[i] > cum[i - 1] && cum[i] >= cum[i + 1]) maxima.push(cum[i])
  if (!maxima.length) return []
  maxima.sort((a, b) => a - b)
  const thr = 0.5 * maxima[maxima.length >> 1]
  let last = -1
  for (let i = n - 2; i > 0; i--) {
    if (cum[i] > cum[i - 1] && cum[i] >= cum[i + 1] && cum[i] > thr) {
      last = i
      break
    }
  }
  if (last < 0) return []
  const beats: number[] = []
  for (let i = last; i >= 0; i = back[i]) beats.push(i)
  beats.reverse()
  return beats
}
