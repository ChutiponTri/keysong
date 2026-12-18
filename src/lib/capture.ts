/**
 * Captures this tab's own audio output (where the embedded YouTube player is
 * playing) via the Screen Capture API. The browser shows its own consent
 * prompt; nothing is recorded to disk or sent anywhere: PCM chunks go
 * straight to the analysis worker.
 */

export function tabCaptureSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    !!navigator.mediaDevices &&
    typeof navigator.mediaDevices.getDisplayMedia === 'function' &&
    typeof AudioWorkletNode !== 'undefined'
  )
}

export interface CaptureSession {
  sampleRate: number
  stop(): void
}

export async function startTabCapture(onChunk: (pcm: Float32Array) => void, onEnded: () => void): Promise<CaptureSession> {
  const options = {
    video: { frameRate: 1, width: { max: 320 }, height: { max: 240 } },
    audio: {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      suppressLocalAudioPlayback: false,
    },
    preferCurrentTab: true,
    selfBrowserSurface: 'include',
    surfaceSwitching: 'exclude',
    systemAudio: 'exclude',
    monitorTypeSurfaces: 'exclude',
  } as DisplayMediaStreamOptions
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getDisplayMedia(options)
  } catch (e) {
    const name = e instanceof DOMException ? e.name : ''
    if (name === 'NotAllowedError') throw new Error('Tab sharing was cancelled.', { cause: e })
    throw new Error('This browser cannot capture tab audio. Use desktop Chrome or Edge, or upload an audio file.', { cause: e })
  }
  const stopStream = () => stream.getTracks().forEach((t) => t.stop())
  const track = stream.getAudioTracks()[0]
  if (!track) {
    stopStream()
    throw new Error('No audio was shared. Choose “This tab” and keep “Also share tab audio” switched on.')
  }
  // The video track is unused (requested at 1 fps / 320 px, so it costs
  // almost nothing); it is kept alive so the share stays active in every browser.

  let ctx: AudioContext
  let node: AudioWorkletNode
  try {
    ctx = new AudioContext({ latencyHint: 'playback' })
    await ctx.audioWorklet.addModule(new URL(`${import.meta.env.BASE_URL}capture-processor.js`, document.baseURI).href)
    const src = ctx.createMediaStreamSource(new MediaStream([track]))
    node = new AudioWorkletNode(ctx, 'keysong-capture', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] })
    node.port.onmessage = (e: MessageEvent) => {
      if (e.data instanceof Float32Array) onChunk(e.data)
    }
    src.connect(node)
    node.connect(ctx.destination) // outputs silence; keeps the node pulled by the graph
    await ctx.resume()
  } catch {
    stopStream()
    throw new Error('Could not start audio processing in this browser.')
  }

  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    track.removeEventListener('ended', handleEnded)
    try {
      node.port.postMessage('stop')
      node.disconnect()
    } catch {
      /* already torn down */
    }
    stopStream()
    void ctx.close()
  }
  const handleEnded = () => {
    stop()
    onEnded()
  }
  track.addEventListener('ended', handleEnded)
  return { sampleRate: ctx.sampleRate, stop }
}
