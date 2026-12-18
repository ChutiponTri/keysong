/** Promise-based client for the analysis worker. */
import type { AnalysisResult } from '../dsp/analyze.ts'
import type { WorkerRequest, WorkerResponse } from './protocol.ts'

export type ProgressFn = (stage: string, frac: number) => void

interface Pending {
  resolve: (r: { result: AnalysisResult; seconds: number }) => void
  reject: (e: Error) => void
  onProgress?: ProgressFn
}

export class AnalyzerClient {
  private readonly worker: Worker
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private busyCount = 0

  constructor() {
    this.worker = new Worker(new URL('../workers/analysis.worker.ts', import.meta.url), { type: 'module' })
    this.worker.onmessage = (e: MessageEvent<WorkerResponse>) => this.handle(e.data)
    this.worker.onerror = (e) => {
      e.preventDefault()
      this.failAll(new Error('The analysis engine crashed. Try a shorter file or reload the page.'))
    }
  }

  get busy(): boolean {
    return this.busyCount > 0
  }

  private handle(msg: WorkerResponse) {
    const p = this.pending.get(msg.id)
    if (!p) return
    if (msg.type === 'progress') {
      p.onProgress?.(msg.stage, msg.frac)
      return
    }
    this.pending.delete(msg.id)
    this.busyCount--
    if (msg.type === 'result') p.resolve({ result: msg.result, seconds: msg.seconds })
    else p.reject(new Error(msg.message))
  }

  private failAll(err: Error) {
    for (const p of this.pending.values()) p.reject(err)
    this.pending.clear()
    this.busyCount = 0
  }

  private send(msg: WorkerRequest, transfer: Transferable[] = []) {
    this.worker.postMessage(msg, transfer)
  }

  private request(build: (id: number) => [WorkerRequest, Transferable[]], onProgress?: ProgressFn) {
    const id = this.nextId++
    return new Promise<{ result: AnalysisResult; seconds: number }>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onProgress })
      this.busyCount++
      const [msg, transfer] = build(id)
      this.send(msg, transfer)
    })
  }

  /** Analyse a mono buffer. The buffer is transferred (detached) to the worker. */
  analyze(samples: Float32Array, sampleRate: number, onProgress?: ProgressFn) {
    return this.request((id) => [{ type: 'analyze', id, samples, sampleRate }, [samples.buffer]], onProgress)
  }

  liveStart(sampleRate: number) {
    this.send({ type: 'live-start', sampleRate })
  }

  liveChunk(samples: Float32Array) {
    this.send({ type: 'live-chunk', samples }, [samples.buffer])
  }

  liveAnalyze(final: boolean, onProgress?: ProgressFn) {
    return this.request((id) => [{ type: 'live-analyze', id, final }, []], onProgress)
  }

  liveReset() {
    this.send({ type: 'live-reset' })
  }

  dispose() {
    this.failAll(new Error('Cancelled.'))
    this.worker.terminate()
  }
}
