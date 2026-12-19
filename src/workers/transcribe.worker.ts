/**
 * Lyrics transcription worker: Whisper (transformers.js, ONNX Runtime WASM) with
 * word-level timestamps, entirely in the browser. The model files are downloaded
 * once from the Hugging Face Hub and cached by the browser; audio never leaves the device.
 *
 * Protocol (one job at a time):
 *   in:  { type: 'run', id, audio: Float32Array (16 kHz mono), pieces: [start, end][] (samples),
 *          model: ModelSize, language: string ('auto' or a Whisper language code) }
 *        { type: 'cancel', id }
 *   out: { type: 'progress', id, stage, frac } | { type: 'piece', id, words } |
 *        { type: 'done', id, language } | { type: 'error', id, message }
 */
import { env, pipeline, Tensor, type AutomaticSpeechRecognitionPipeline } from '@huggingface/transformers'
import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url'
import { repetitive } from '../lib/transcript.ts'
import { MODELS, type ModelSize, type TranscriptWord, type TranscribeRequest, type TranscribeResponse } from '../lib/transcribeProtocol.ts'

env.allowLocalModels = false
env.useBrowserCache = true
env.useWasmCache = false
// self-hosted ONNX Runtime binary (CSP: no third-party scripts)
if (env.backends.onnx.wasm) {
  env.backends.onnx.wasm.wasmPaths = { wasm: new URL(wasmUrl, self.location.href).href }
  env.backends.onnx.wasm.proxy = false
}

const SR = 16000
const post = (m: TranscribeResponse) => (self as unknown as Worker).postMessage(m)

let loaded: { size: ModelSize; asr: AutomaticSpeechRecognitionPipeline } | null = null
const cancelled = new Set<number>()
let queue: Promise<void> = Promise.resolve()

async function load(size: ModelSize, id: number): Promise<AutomaticSpeechRecognitionPipeline> {
  if (loaded?.size === size) return loaded.asr
  if (loaded) {
    await loaded.asr.dispose().catch(() => {})
    loaded = null
  }
  const files = new Map<string, { loaded: number; total: number }>()
  const asr = (await pipeline('automatic-speech-recognition', MODELS[size].repo, {
    device: 'wasm',
    dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
    progress_callback: (p: { status: string; file?: string; loaded?: number; total?: number }) => {
      if (p.status !== 'progress' || !p.file || !p.total) return
      files.set(p.file, { loaded: p.loaded ?? 0, total: p.total })
      let a = 0
      let b = 0
      for (const f of files.values()) {
        a += f.loaded
        b += f.total
      }
      post({ type: 'progress', id, stage: `Downloading speech model (${Math.round(b / 1e6)} MB, once)`, frac: b ? a / b : 0 })
    },
  })) as AutomaticSpeechRecognitionPipeline
  loaded = { size, asr }
  return asr
}

/**
 * Whisper language code, voted over up to 6 windows spread through the song (single
 * windows are noisy: Thai vs Vietnamese, Lao, Khmer…). The browser's language gets a
 * small prior, since most people analyse songs in their own language.
 */
async function detectLanguage(asr: AutomaticSpeechRecognitionPipeline, audio: Float32Array, pieces: [number, number][], hint: string): Promise<string> {
  const gc = asr.model.generation_config as unknown as { lang_to_id: Record<string, number>; decoder_start_token_id: number }
  const langs = Object.entries(gc.lang_to_id)
  // skip intro/outro, then sample evenly
  const inner = pieces.length > 3 ? pieces.slice(1, -1) : pieces
  const n = Math.min(6, inner.length)
  const picked = Array.from({ length: n }, (_, k) => inner[Math.floor(((k + 0.5) * inner.length) / n)])
  const votes = new Map<string, number>()
  for (const [a, b] of picked) {
    const { input_features } = await asr.processor(audio.subarray(a, b))
    const out = (await asr.model({
      input_features,
      decoder_input_ids: new Tensor('int64', BigInt64Array.from([BigInt(gc.decoder_start_token_id)]), [1, 1]),
    })) as { logits: Tensor }
    const data = out.logits.data as Float32Array
    const V = out.logits.dims.at(-1)!
    const off = data.length - V
    let max = -Infinity
    for (const [, tid] of langs) max = Math.max(max, data[off + tid])
    let z = 0
    for (const [, tid] of langs) z += Math.exp(data[off + tid] - max)
    for (const [tok, tid] of langs) {
      const p = Math.exp(data[off + tid] - max) / z
      votes.set(tok, (votes.get(tok) ?? 0) + p)
    }
  }
  const prior = `<|${hint}|>`
  if (votes.has(prior)) votes.set(prior, votes.get(prior)! * 1.5)
  const best = [...votes.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] ?? '<|en|>'
  return best.slice(2, -2)
}

// Whisper code → the language name transformers.js expects
const NAMES: Record<string, string> = {
  en: 'english', th: 'thai', zh: 'chinese', ja: 'japanese', ko: 'korean', lo: 'lao', my: 'myanmar', vi: 'vietnamese',
  id: 'indonesian', ms: 'malay', es: 'spanish', fr: 'french', de: 'german', pt: 'portuguese', it: 'italian', ru: 'russian',
  hi: 'hindi', tl: 'tagalog', km: 'khmer', yue: 'cantonese', ar: 'arabic', tr: 'turkish', nl: 'dutch', pl: 'polish',
}
// languages written without spaces: split into per-token "words" for exact timings
const NO_SPACES = new Set(['thai', 'chinese', 'japanese', 'lao', 'myanmar', 'cantonese', 'khmer'])

async function run(req: Extract<TranscribeRequest, { type: 'run' }>) {
  const { id, audio, pieces, model } = req
  const asr = await load(model, id)
  if (cancelled.has(id)) return
  post({ type: 'progress', id, stage: 'Listening for the language', frac: 0 })
  const code = req.language === 'auto' ? await detectLanguage(asr, audio, pieces, req.hint) : req.language
  const language = NAMES[code] ?? code
  // transformers.js only splits on characters for these languages when it sees the
  // language token in the output; force it so Thai/Chinese/... get per-syllable timings
  const tok = asr.tokenizer as unknown as { collateWordTimestamps: (t: number[], ts: unknown, l?: string) => unknown }
  const proto = Object.getPrototypeOf(tok) as typeof tok
  tok.collateWordTimestamps = (t, ts) => proto.collateWordTimestamps.call(tok, t, ts, NO_SPACES.has(language) ? language : 'english')

  for (let i = 0; i < pieces.length; i++) {
    if (cancelled.has(id)) return
    post({ type: 'progress', id, stage: 'Transcribing lyrics', frac: i / pieces.length })
    const [a, b] = pieces[i]
    const out = (await asr(audio.subarray(a, b), {
      return_timestamps: 'word',
      language,
      task: 'transcribe',
    })) as { chunks?: { text: string; timestamp: [number, number | null] }[] }
    const off = a / SR
    const dur = (b - a) / SR
    const words: TranscriptWord[] = []
    for (const c of out.chunks ?? []) {
      const s = c.timestamp[0]
      // Whisper pads every piece to 30 s; words "sung" in the padding are invented
      if (!Number.isFinite(s) || s > dur + 0.2) continue
      const e = Math.min(dur, c.timestamp[1] ?? s + 0.5)
      words.push({ text: c.text, start: off + s, end: off + Math.max(s, e) })
    }
    // a decoder loop ("คุณ คุณ คุณ …") means the piece had no usable singing
    if (repetitive(words.map((w) => w.text).join(''))) words.length = 0
    post({ type: 'piece', id, words })
  }
  post({ type: 'done', id, language: code })
}

self.onmessage = (e: MessageEvent<TranscribeRequest>) => {
  const msg = e.data
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'cancel') {
    cancelled.add(msg.id)
    if (cancelled.size > 100) cancelled.delete(cancelled.values().next().value!)
    return
  }
  if (msg.type !== 'run' || !(msg.audio instanceof Float32Array) || !(msg.model in MODELS)) return
  // one job at a time: ONNX sessions can't run concurrently
  queue = queue.then(() => run(msg)).catch((err: unknown) => {
    console.error('[transcribe]', err)
    const text = err instanceof Error ? err.message : String(err)
    const message = /fetch|network|Failed to load/i.test(text)
      ? 'Could not download the speech model. Check your connection and try again.'
      : /memory|allocation|RangeError/i.test(text)
        ? 'Not enough memory for this model on this device. Try the “Fast” model.'
        : 'Transcription failed on this device.'
    post({ type: 'error', id: msg.id, message })
  })
}
