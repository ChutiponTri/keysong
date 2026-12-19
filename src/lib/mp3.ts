/** Encode an audio Blob (any format the browser decodes) to MP3, off the main thread. */

export async function encodeMp3(audio: Blob, kbps: number, onProgress: (frac: number) => void, signal?: AbortSignal): Promise<Blob> {
  const bytes = await audio.arrayBuffer()
  let ctx: OfflineAudioContext
  try {
    ctx = new OfflineAudioContext(2, 1, 44100)
  } catch {
    ctx = new OfflineAudioContext(2, 1, 48000)
  }
  const buf = await ctx.decodeAudioData(bytes)
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  const left = buf.getChannelData(0).slice()
  const right = buf.numberOfChannels > 1 ? buf.getChannelData(1).slice() : undefined
  const worker = new Worker(new URL('../workers/mp3.worker.ts', import.meta.url), { type: 'module' })
  try {
    return await new Promise<Blob>((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
      worker.onerror = (e) => {
        e.preventDefault()
        reject(new Error('MP3 encoding failed.'))
      }
      worker.onmessage = (e: MessageEvent<{ type: string; frac?: number; mp3?: Uint8Array; message?: string }>) => {
        const m = e.data
        if (m.type === 'progress') onProgress(m.frac ?? 0)
        else if (m.type === 'done' && m.mp3) resolve(new Blob([m.mp3 as BlobPart], { type: 'audio/mpeg' }))
        else reject(new Error(m.message ?? 'MP3 encoding failed.'))
      }
      const transfer: Transferable[] = [left.buffer]
      if (right) transfer.push(right.buffer)
      worker.postMessage({ left, right, sampleRate: buf.sampleRate, kbps }, transfer)
    })
  } finally {
    worker.terminate()
  }
}

/** Save a Blob under a safe file name. */
export function saveBlob(blob: Blob, name: string) {
  // eslint-disable-next-line no-control-regex -- strip control characters from file names
  const safe = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 150) || 'audio'
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = safe
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}
