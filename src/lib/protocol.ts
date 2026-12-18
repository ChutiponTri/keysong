import type { AnalysisResult } from '../dsp/analyze.ts'

export type WorkerRequest =
  | { type: 'analyze'; id: number; samples: Float32Array; sampleRate: number }

export type WorkerResponse =
  | { type: 'progress'; id: number; stage: string; frac: number }
  | { type: 'result'; id: number; result: AnalysisResult; seconds: number }
  | { type: 'error'; id: number; message: string }
