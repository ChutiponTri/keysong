/**
 * Single source of truth for the Content-Security-Policy.
 * Run `npm run headers` after editing to regenerate public/_headers and vercel.json.
 *
 * The only third-party origins are YouTube's official player API (script),
 * the privacy-enhanced embed (frame) and video thumbnails (img).
 * No connect-src to anything but self: the app makes no network requests
 * of its own, and audio never leaves the device.
 */
export const CSP: string[] = [
  "default-src 'self'",
  "script-src 'self' https://www.youtube.com https://s.ytimg.com",
  "frame-src https://www.youtube-nocookie.com https://www.youtube.com",
  "worker-src 'self'",
  "connect-src 'self'",
  "img-src 'self' data: https://i.ytimg.com",
  "media-src 'self' blob:",
  "style-src 'self'",
  "style-src-attr 'unsafe-inline'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
]

export const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': CSP.join('; '),
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  // YouTube embeds require the origin to be sent as the referrer
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), display-capture=(self)',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
}
