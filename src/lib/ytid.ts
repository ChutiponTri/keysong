/** Pure YouTube link parsing, shared by the browser app and the server. */

export const ID_RE = /^[A-Za-z0-9_-]{11}$/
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
