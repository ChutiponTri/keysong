/**
 * Real-input FFT (power-of-two sizes) computed with a half-size complex FFT
 * plus a split step. All tables are precomputed once per size, and the
 * transform allocates nothing per call.
 */
export class RealFFT {
  readonly size: number
  private readonly half: number
  private readonly rev: Uint32Array
  private readonly cosT: Float64Array
  private readonly sinT: Float64Array
  private readonly splitCos: Float64Array
  private readonly splitSin: Float64Array
  private readonly re: Float64Array
  private readonly im: Float64Array

  constructor(size: number) {
    if (!Number.isInteger(size) || size < 4 || (size & (size - 1)) !== 0) {
      throw new Error('FFT size must be a power of two ≥ 4')
    }
    this.size = size
    const m = size >> 1
    this.half = m
    this.re = new Float64Array(m)
    this.im = new Float64Array(m)

    const bits = Math.log2(m)
    this.rev = new Uint32Array(m)
    for (let i = 0; i < m; i++) {
      let r = 0
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b)
      this.rev[i] = r
    }
    this.cosT = new Float64Array(m >> 1 || 1)
    this.sinT = new Float64Array(m >> 1 || 1)
    for (let i = 0; i < m >> 1; i++) {
      this.cosT[i] = Math.cos((2 * Math.PI * i) / m)
      this.sinT[i] = Math.sin((2 * Math.PI * i) / m)
    }
    this.splitCos = new Float64Array(m + 1)
    this.splitSin = new Float64Array(m + 1)
    for (let k = 0; k <= m; k++) {
      this.splitCos[k] = Math.cos((2 * Math.PI * k) / size)
      this.splitSin[k] = -Math.sin((2 * Math.PI * k) / size)
    }
  }

  private complexFFT(): void {
    const { re, im, rev, cosT, sinT } = this
    const n = this.half
    for (let i = 0; i < n; i++) {
      const j = rev[i]
      if (j > i) {
        let t = re[i]
        re[i] = re[j]
        re[j] = t
        t = im[i]
        im[i] = im[j]
        im[j] = t
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const hl = len >> 1
      const step = n / len
      for (let i = 0; i < n; i += len) {
        for (let k = 0; k < hl; k++) {
          const wr = cosT[k * step]
          const wi = -sinT[k * step]
          const a = i + k
          const b = a + hl
          const tr = re[b] * wr - im[b] * wi
          const ti = re[b] * wi + im[b] * wr
          re[b] = re[a] - tr
          im[b] = im[a] - ti
          re[a] += tr
          im[a] += ti
        }
      }
    }
  }

  /**
   * Magnitude spectrum of `input` (length `size`, already windowed).
   * `out` receives size/2 + 1 bins.
   */
  magnitude(input: ArrayLike<number>, out: Float32Array): void {
    const m = this.half
    const { re, im, splitCos, splitSin } = this
    for (let i = 0; i < m; i++) {
      re[i] = input[2 * i]
      im[i] = input[2 * i + 1]
    }
    this.complexFFT()
    for (let k = 0; k <= m; k++) {
      const a = k % m
      const b = (m - k) % m
      const zr = re[a]
      const zi = im[a]
      const cr = re[b]
      const ci = -im[b]
      const er = 0.5 * (zr + cr)
      const ei = 0.5 * (zi + ci)
      // (Z - conj(Z'))/(2i)
      const dr = zr - cr
      const di = zi - ci
      const or = 0.5 * di
      const oi = -0.5 * dr
      const wr = splitCos[k]
      const wi = splitSin[k]
      const xr = er + wr * or - wi * oi
      const xi = ei + wr * oi + wi * or
      out[k] = Math.sqrt(xr * xr + xi * xi)
    }
  }
}

export function hann(n: number): Float32Array {
  const w = new Float32Array(n)
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n)
  return w
}
