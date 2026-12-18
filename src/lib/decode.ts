/**
 * Local audio-file decoding. Files never leave the device: they are decoded
 * by the browser's own media stack straight to the analysis sample rate.
 */
import { ANALYSIS_SR, MAX_SECONDS, MIN_SECONDS } from '../dsp/analyze.ts'

export const MAX_FILE_BYTES = 250 * 1024 * 1024
const AUDIO_EXT = /\.(mp3|wav|wave|m4a|aac|mp4|ogg|oga|opus|flac|webm|aif|aiff|caf)$/i

export function checkFile(file: File): string | null {
  if (file.size === 0) return 'That file is empty.'
  if (file.size > MAX_FILE_BYTES) return 'That file is too large (limit 250 MB).'
  const typeOk = file.type.startsWith('audio/') || file.type.startsWith('video/')
  if (!typeOk && !AUDIO_EXT.test(file.name)) return 'Please choose an audio file (MP3, WAV, M4A, OGG, FLAC…).'
  return null
}

export interface Decoded {
  samples: Float32Array
  sampleRate: number
  duration: number
}

export async function decodeFile(file: File): Promise<Decoded> {
  const problem = checkFile(file)
  if (problem) throw new Error(problem)
  return decodeBytes(await file.arrayBuffer(), 'This file could not be decoded. Try MP3, WAV, M4A or OGG.')
}

/** Decode encoded audio (any format the browser supports) to mono PCM at the analysis rate. */
export async function decodeBytes(bytes: ArrayBuffer, failMessage = 'This audio could not be decoded.'): Promise<Decoded> {
  let ctx: OfflineAudioContext
  try {
    // decode + resample in one step with the browser's high-quality resampler
    ctx = new OfflineAudioContext(1, 1, ANALYSIS_SR)
  } catch {
    ctx = new OfflineAudioContext(1, 1, 44100)
  }
  let buf: AudioBuffer
  try {
    buf = await ctx.decodeAudioData(bytes)
  } catch (e) {
    throw new Error(failMessage, { cause: e })
  }
  if (buf.duration < MIN_SECONDS) throw new Error(`The audio is too short (minimum ${MIN_SECONDS} seconds).`)
  if (buf.duration > MAX_SECONDS) throw new Error('The audio is longer than 20 minutes.')
  const n = buf.length
  const out = new Float32Array(n)
  const chs = buf.numberOfChannels
  for (let c = 0; c < chs; c++) {
    const d = buf.getChannelData(c)
    for (let i = 0; i < n; i++) out[i] += d[i]
  }
  if (chs > 1) for (let i = 0; i < n; i++) out[i] /= chs
  return { samples: out, sampleRate: buf.sampleRate, duration: buf.duration }
}
