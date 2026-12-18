/**
 * YouTube helpers: strict link parsing and a minimal typed wrapper around the
 * official IFrame Player API (privacy-enhanced youtube-nocookie host).
 */

export { parseStartSeconds, parseYouTubeId } from './ytid.ts'

// ---- minimal IFrame API typings ----
export const PlayerState = {
  UNSTARTED: -1,
  ENDED: 0,
  PLAYING: 1,
  PAUSED: 2,
  BUFFERING: 3,
  CUED: 5,
} as const

export interface YTPlayer {
  playVideo(): void
  pauseVideo(): void
  seekTo(seconds: number, allowSeekAhead: boolean): void
  getCurrentTime(): number
  getDuration(): number
  getPlayerState(): number
  getPlaybackRate(): number
  getVideoData?: () => { title?: string }
  destroy(): void
}

interface YTNamespace {
  Player: new (
    el: HTMLElement,
    opts: {
      host?: string
      videoId: string
      width?: string | number
      height?: string | number
      playerVars?: Record<string, string | number>
      events?: {
        onReady?: (e: { target: YTPlayer }) => void
        onStateChange?: (e: { data: number; target: YTPlayer }) => void
        onPlaybackRateChange?: (e: { data: number }) => void
        onError?: (e: { data: number }) => void
      }
    },
  ) => YTPlayer
}

declare global {
  interface Window {
    YT?: YTNamespace
    onYouTubeIframeAPIReady?: () => void
  }
}

let apiPromise: Promise<YTNamespace> | null = null

export function loadYouTubeApi(): Promise<YTNamespace> {
  if (window.YT?.Player) return Promise.resolve(window.YT)
  if (apiPromise) return apiPromise
  apiPromise = new Promise<YTNamespace>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      apiPromise = null
      reject(new Error('YouTube player failed to load. Check your connection or content blocker.'))
    }, 15000)
    const prev = window.onYouTubeIframeAPIReady
    window.onYouTubeIframeAPIReady = () => {
      window.clearTimeout(timer)
      prev?.()
      if (window.YT?.Player) resolve(window.YT)
      else reject(new Error('YouTube player API unavailable.'))
    }
    const s = document.createElement('script')
    s.src = 'https://www.youtube.com/iframe_api'
    s.async = true
    s.referrerPolicy = 'strict-origin-when-cross-origin'
    s.onerror = () => {
      window.clearTimeout(timer)
      apiPromise = null
      s.remove()
      reject(new Error('YouTube player failed to load. Check your connection or content blocker.'))
    }
    document.head.appendChild(s)
  })
  return apiPromise
}

export const YT_ERRORS: Record<number, string> = {
  2: 'Invalid video id.',
  5: 'This video cannot be played in an embedded player.',
  100: 'Video not found (removed or private).',
  101: 'The owner does not allow this video to be embedded.',
  150: 'The owner does not allow this video to be embedded.',
  153: 'YouTube rejected the embed (missing referrer).',
}
