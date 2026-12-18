/**
 * Streaming band-limited resampler (windowed-sinc, polyphase table).
 * Accepts audio in arbitrary chunks, keeps only the input history it still
 * needs, and produces output incrementally. Used for live tab capture
 * (typically 48 kHz → 11025 Hz) and as a fallback for decoded files.
 */
const PHASES = 512

export class StreamingResampler {
  private readonly step: number
  private readonly halfTaps: number
  private readonly taps: number
  private readonly table: Float32Array
  private input = new Float32Array(1 << 16)
  private inStart = 0 // absolute index of input[0]
  private inLen = 0
  private output = new Float32Array(1 << 16)
  private outLen = 0
  private finished = false

  constructor(srIn: number, srOut: number) {
    if (!(srIn > 0 && srOut > 0)) throw new Error('Invalid sample rates')
    const ratio = srOut / srIn
    this.step = srIn / srOut
    const cutoff = Math.min(1, ratio) * 0.92 // fraction of input Nyquist
    this.halfTaps = Math.ceil(10 / cutoff)
    this.taps = this.halfTaps * 2
    this.table = new Float32Array((PHASES + 1) * this.taps)
    for (let p = 0; p <= PHASES; p++) {
      const frac = p / PHASES
      let sum = 0
      for (let t = 0; t < this.taps; t++) {
        const d = t - this.halfTaps + 1 - frac
        const x = d * cutoff
        const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x)
        const u = d / this.halfTaps
        const win = Math.abs(u) >= 1 ? 0 : 0.42 + 0.5 * Math.cos(Math.PI * u) + 0.08 * Math.cos(2 * Math.PI * u)
        const v = cutoff * sinc * win
        this.table[p * this.taps + t] = v
        sum += v
      }
      // normalise DC gain per phase
      if (sum !== 0) for (let t = 0; t < this.taps; t++) this.table[p * this.taps + t] /= sum
    }
  }

  get length(): number {
    return this.outLen
  }

  push(chunk: Float32Array): void {
    if (this.finished) return
    if (this.inLen + chunk.length > this.input.length) {
      const grown = new Float32Array(Math.max(this.input.length * 2, this.inLen + chunk.length))
      grown.set(this.input.subarray(0, this.inLen))
      this.input = grown
    }
    this.input.set(chunk, this.inLen)
    this.inLen += chunk.length
    this.process(false)
  }

  /** Process the remaining tail (zero-padded). No more input is accepted afterwards. */
  flush(): void {
    if (this.finished) return
    this.process(true)
    this.finished = true
  }

  /** View of all output produced so far (valid until the next push). */
  view(): Float32Array {
    return this.output.subarray(0, this.outLen)
  }

  private ensureOut(extra: number): void {
    if (this.outLen + extra <= this.output.length) return
    const grown = new Float32Array(Math.max(this.output.length * 2, this.outLen + extra))
    grown.set(this.output.subarray(0, this.outLen))
    this.output = grown
  }

  private process(final: boolean): void {
    const { step, halfTaps, taps, table, input } = this
    const inEnd = this.inStart + this.inLen
    const lastAvailable = final ? inEnd - 1 + halfTaps : inEnd - 1
    // output j needs input up to floor(j*step) + halfTaps
    const maxJ = Math.floor((lastAvailable - halfTaps) / step)
    const finalJ = final ? Math.floor((inEnd - 1) / step) : maxJ
    const upto = Math.min(maxJ, finalJ)
    const count = upto - this.outLen + 1
    if (count > 0) {
      this.ensureOut(count)
      const out = this.output
      for (let j = this.outLen; j <= upto; j++) {
        const pos = j * step
        const i0 = Math.floor(pos)
        const phase = Math.round((pos - i0) * PHASES)
        const base = phase * taps
        const first = i0 - halfTaps + 1 - this.inStart
        let acc = 0
        const tStart = first < 0 ? -first : 0
        const tEnd = Math.min(taps, this.inLen - first)
        for (let t = tStart; t < tEnd; t++) acc += table[base + t] * input[first + t]
        out[j] = acc
      }
      this.outLen = upto + 1
    }
    // drop input no longer needed
    const needFrom = Math.floor(this.outLen * step) - halfTaps + 1
    const drop = Math.min(this.inLen, Math.max(0, needFrom - this.inStart))
    if (drop > 4096) {
      this.input.copyWithin(0, drop, this.inLen)
      this.inLen -= drop
      this.inStart += drop
    }
  }
}

export function resampleBuffer(x: Float32Array, srIn: number, srOut: number): Float32Array {
  if (srIn === srOut) return x
  const r = new StreamingResampler(srIn, srOut)
  const CH = 1 << 16
  for (let i = 0; i < x.length; i += CH) r.push(x.subarray(i, Math.min(x.length, i + CH)))
  r.flush()
  return r.view().slice()
}
