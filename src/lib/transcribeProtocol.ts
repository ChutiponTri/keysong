/** Messages between the page and the lyrics transcription worker. */

export type ModelSize = 'tiny' | 'base' | 'small'

/** Whisper checkpoints exported with cross-attentions (needed for word timestamps), int8-quantised. */
export const MODELS: Record<ModelSize, { repo: string; label: string; mb: number }> = {
  tiny: { repo: 'onnx-community/whisper-tiny_timestamped', label: 'Fast', mb: 41 },
  base: { repo: 'onnx-community/whisper-base_timestamped', label: 'Balanced', mb: 77 },
  small: { repo: 'onnx-community/whisper-small_timestamped', label: 'Accurate', mb: 249 },
}

export interface TranscriptWord {
  text: string
  /** seconds from the start of the audio */
  start: number
  end: number
}

export type TranscribeRequest =
  | { type: 'run'; id: number; audio: Float32Array; pieces: [number, number][]; model: ModelSize; language: string; hint: string }
  | { type: 'cancel'; id: number }

export type TranscribeResponse =
  | { type: 'progress'; id: number; stage: string; frac: number }
  | { type: 'piece'; id: number; words: TranscriptWord[] }
  | { type: 'done'; id: number; language: string }
  | { type: 'error'; id: number; message: string }
