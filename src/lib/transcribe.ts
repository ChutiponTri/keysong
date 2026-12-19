/** Page-side client for the lyrics transcription worker. */
import { SPEECH_SR, splitPieces } from './transcript.ts'
import type { ModelSize, TranscribeRequest, TranscribeResponse, TranscriptWord } from './transcribeProtocol.ts'

/** Decode to 16 kHz mono with bass and sub-bass rolled off (helps Whisper hear the voice over the band). */
export async function decodeForSpeech(audio: Blob): Promise<Float32Array> {
  const bytes = await audio.arrayBuffer()
  const probe = new OfflineAudioContext(1, 1, SPEECH_SR)
  const buf = await probe.decodeAudioData(bytes)
  const ctx = new OfflineAudioContext(1, buf.length, SPEECH_SR)
  const src = ctx.createBufferSource()
  src.buffer = buf
  const hp = ctx.createBiquadFilter()
  hp.type = 'highpass'
  hp.frequency.value = 140
  hp.Q.value = 0.7
  src.connect(hp).connect(ctx.destination)
  src.start()
  const out = (await ctx.startRendering()).getChannelData(0)
  // normalise loudness: quiet masters otherwise get fewer words
  let peak = 0
  for (let i = 0; i < out.length; i++) peak = Math.max(peak, Math.abs(out[i]))
  if (peak > 0 && peak < 0.9) {
    const g = 0.9 / peak
    for (let i = 0; i < out.length; i++) out[i] *= g
  }
  return out
}

export interface TranscribeJob {
  model: ModelSize
  language: string
  onProgress: (stage: string, frac: number) => void
  /** words so far (grows piece by piece) */
  onWords: (words: TranscriptWord[]) => void
  signal: AbortSignal
}

let worker: Worker | null = null
let nextId = 1
const listeners = new Map<number, (m: TranscribeResponse) => void>()

function getWorker(): Worker {
  if (worker) return worker
  worker = new Worker(new URL('../workers/transcribe.worker.ts', import.meta.url), { type: 'module' })
  worker.onmessage = (e: MessageEvent<TranscribeResponse>) => listeners.get(e.data.id)?.(e.data)
  worker.onerror = (e) => {
    e.preventDefault()
    for (const [id, l] of listeners) l({ type: 'error', id, message: 'The transcription engine crashed (out of memory?). Try the “Fast” model.' })
    worker?.terminate()
    worker = null
  }
  return worker
}

export async function transcribe(audio: Blob, job: TranscribeJob): Promise<{ words: TranscriptWord[]; language: string }> {
  job.onProgress('Preparing audio', 0)
  const pcm = await decodeForSpeech(audio)
  if (job.signal.aborted) throw new DOMException('Aborted', 'AbortError')
  const pieces = splitPieces(pcm)
  if (!pieces.length) return { words: [], language: job.language }
  const id = nextId++
  const w = getWorker()
  const words: TranscriptWord[] = []
  try {
    return await new Promise((resolve, reject) => {
      const onAbort = () => {
        w.postMessage({ type: 'cancel', id } satisfies TranscribeRequest)
        reject(new DOMException('Aborted', 'AbortError'))
      }
      job.signal.addEventListener('abort', onAbort, { once: true })
      listeners.set(id, (m) => {
        if (m.type === 'progress') job.onProgress(m.stage, m.frac)
        else if (m.type === 'piece') {
          words.push(...m.words)
          job.onWords(words.slice())
        } else if (m.type === 'done') resolve({ words, language: m.language })
        else if (m.type === 'error') reject(new Error(m.message))
      })
      w.postMessage({ type: 'run', id, audio: pcm, pieces, model: job.model, language: job.language, hint: (navigator.language || 'en').split('-')[0].toLowerCase() } satisfies TranscribeRequest, [pcm.buffer])
    })
  } finally {
    listeners.delete(id)
  }
}
