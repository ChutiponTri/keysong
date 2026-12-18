import type { AnalysisResult } from '../dsp/analyze.ts'

export type WorkerRequest =
  | { type: 'analyze'; id: number; samples: Float32Array; sampleRate: number }
  | { type: 'live-start'; sampleRate: number }
  | { type: 'live-chunk'; samples: Float32Array }
  | { type: 'live-analyze'; id: number; final: boolean }
  | { type: 'live-reset' }

export type WorkerResponse =
  | { type: 'progress'; id: number; stage: string; frac: number }
  | { type: 'result'; id: number; result: AnalysisResult; seconds: number }
  | { type: 'error'; id: number; message: string }
