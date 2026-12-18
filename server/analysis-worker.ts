/** worker_threads entry: runs the (CPU-bound) analysis off the event loop. */
import { parentPort, workerData } from 'node:worker_threads'
import { analyzeAudio } from '../src/dsp/analyze.ts'

const samples = (workerData as { samples: Float32Array }).samples
try {
  const result = analyzeAudio(samples, (stage, frac) => parentPort!.postMessage({ type: 'progress', stage, frac }))
  parentPort!.postMessage({ type: 'result', result })
} catch (e) {
  parentPort!.postMessage({ type: 'error', message: e instanceof Error ? e.message : 'Analysis failed.' })
}
