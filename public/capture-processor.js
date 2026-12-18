// AudioWorklet: downmix the captured tab audio to mono and post it to the
// main thread in 8192-sample chunks (transferred, not copied).
class KeysongCapture extends AudioWorkletProcessor {
  constructor() {
    super()
    this.size = 8192
    this.buf = new Float32Array(this.size)
    this.n = 0
    this.active = true
    this.port.onmessage = (e) => {
      if (e.data === 'stop') this.active = false
    }
  }

  process(inputs) {
    if (!this.active) return false
    const input = inputs[0]
    if (input && input.length > 0) {
      const a = input[0]
      const b = input.length > 1 ? input[1] : null
      for (let i = 0; i < a.length; i++) {
        this.buf[this.n++] = b ? 0.5 * (a[i] + b[i]) : a[i]
        if (this.n === this.size) {
          this.port.postMessage(this.buf, [this.buf.buffer])
          this.buf = new Float32Array(this.size)
          this.n = 0
        }
      }
    }
    return true
  }
}

registerProcessor('keysong-capture', KeysongCapture)
