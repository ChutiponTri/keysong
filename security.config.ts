/**
 * Single source of truth for the Content-Security-Policy.
 * Run `npm run headers` after editing to regenerate public/_headers and vercel.json.
 *
 * Third-party origins: YouTube's official player API (script), the
 * privacy-enhanced embed (frame), video thumbnails (img), the LRCLIB
 * lyrics API (connect, receives only the song title) and the Hugging Face
 * Hub (connect, speech-model downloads only). Audio files never leave the device.
 * 'wasm-unsafe-eval' lets the self-hosted ONNX Runtime compile WebAssembly
 * (it does not allow JavaScript eval).
 */
export const CSP: string[] = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval' https://www.youtube.com https://s.ytimg.com",
  "frame-src https://www.youtube-nocookie.com https://www.youtube.com",
  "worker-src 'self'",
  "connect-src 'self' https://lrclib.net https://huggingface.co https://*.huggingface.co https://*.hf.co",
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
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), display-capture=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
}
