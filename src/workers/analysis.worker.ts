/// <reference lib="webworker" />
/**
 * Analysis worker: all heavy DSP runs here, off the UI thread.
 * Every incoming message is validated: nothing from the main thread is
 * trusted blindly.
 */
import { ANALYSIS_SR, MAX_SECONDS, analyzeAudio } from '../dsp/analyze.ts'
import { StreamingResampler, resampleBuffer } from '../dsp/resample.ts'
import type { WorkerRequest, WorkerResponse } from '../lib/protocol.ts'

declare const self: DedicatedWorkerGlobalScope

let live: { resampler: StreamingResampler; rawSamples: number; sampleRate: number } | null = null

const post = (msg: WorkerResponse) => self.postMessage(msg)

const validRate = (sr: unknown): sr is number => typeof sr === 'number' && Number.isFinite(sr) && sr >= 3000 && sr <= 384000
const validId = (id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id)

function sanitise(x: Float32Array): Float32Array {
  for (let i = 0; i < x.length; i++) {
    const v = x[i]
    if (!(v >= -16 && v <= 16)) x[i] = 0 // NaN / ±Inf / absurd values
  }
  return x
}

function run(id: number, x: Float32Array) {
  const result = analyzeAudio(x, (stage, frac) => post({ type: 'progress', id, stage, frac }))
  post({ type: 'result', id, result, seconds: x.length / ANALYSIS_SR })
}

self.onmessage = (e: MessageEvent<WorkerRequest>) => {
  const msg = e.data
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return
  const id = 'id' in msg && validId(msg.id) ? msg.id : -1
  try {
    switch (msg.type) {
      case 'analyze': {
        if (!(msg.samples instanceof Float32Array) || !validRate(msg.sampleRate)) throw new Error('Invalid audio data.')
        if (msg.samples.length > MAX_SECONDS * msg.sampleRate) throw new Error('Audio is longer than 20 minutes.')
        const x = resampleBuffer(sanitise(msg.samples), msg.sampleRate, ANALYSIS_SR)
        run(id, x)
        break
      }
      case 'live-start': {
        if (!validRate(msg.sampleRate)) throw new Error('Invalid sample rate.')
        live = { resampler: new StreamingResampler(msg.sampleRate, ANALYSIS_SR), rawSamples: 0, sampleRate: msg.sampleRate }
        break
      }
      case 'live-chunk': {
        if (!live || !(msg.samples instanceof Float32Array)) return
        if (live.rawSamples + msg.samples.length > MAX_SECONDS * live.sampleRate) return // hard cap
        live.rawSamples += msg.samples.length
        live.resampler.push(sanitise(msg.samples))
        break
      }
      case 'live-analyze': {
        if (!live) throw new Error('No capture in progress.')
        if (msg.final) live.resampler.flush()
        run(id, live.resampler.view())
        if (msg.final) live = null
        break
      }
      case 'live-reset':
        live = null
        break
    }
  } catch (err) {
    post({ type: 'error', id, message: err instanceof Error ? err.message : 'Analysis failed.' })
  }
}
