/**
 * YouTube helpers: strict link parsing and a minimal typed wrapper around the
 * official IFrame Player API (privacy-enhanced youtube-nocookie host).
 */

const ID_RE = /^[A-Za-z0-9_-]{11}$/
const HOSTS = new Set(['youtube.com', 'youtu.be', 'youtube-nocookie.com'])

/** Extract an 11-character video id from a link (or a bare id). Returns null for anything else. */
export function parseYouTubeId(input: string): string | null {
  const s = input.trim()
  if (!s || s.length > 2048) return null
  if (ID_RE.test(s)) return s
  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.username || url.password || url.port) return null
  const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, '')
  if (!HOSTS.has(host)) return null
  let id: string | null
  if (host === 'youtu.be') {
    id = url.pathname.split('/')[1] ?? null
  } else if (url.pathname === '/watch') {
    id = url.searchParams.get('v')
  } else {
    const m = url.pathname.match(/^\/(?:embed|shorts|live|v|e)\/([^/]+)/)
    id = m ? m[1] : null
  }
  return id && ID_RE.test(id) ? id : null
}

/** Optional start offset from a `t=` / `start=` parameter ("90", "1m30s", "1h2m3s"). */
export function parseStartSeconds(input: string): number {
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(input.trim()) ? input.trim() : `https://${input.trim()}`)
    const t = url.searchParams.get('t') ?? url.searchParams.get('start')
    if (!t) return 0
    if (/^\d{1,6}s?$/.test(t)) return parseInt(t, 10)
    const m = t.match(/^(?:(\d{1,2})h)?(?:(\d{1,3})m)?(?:(\d{1,5})s)?$/)
    if (!m) return 0
    return (+(m[1] ?? 0)) * 3600 + (+(m[2] ?? 0)) * 60 + +(m[3] ?? 0)
  } catch {
    return 0
  }
}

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
