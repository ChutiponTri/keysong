import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'
import { CSP } from './security.config.ts'

/**
 * Inject the Content-Security-Policy as a <meta> tag in production builds,
 * so it applies even on static hosts that cannot set headers (GitHub Pages,
 * S3, …). Skipped in dev because Vite's HMR client needs inline scripts.
 * `frame-ancestors` is not valid in <meta>; it is set via public/_headers
 * and vercel.json instead.
 */
function cspMeta(): Plugin {
  return {
    name: 'keysong-csp-meta',
    apply: 'build',
    transformIndexHtml(html) {
      const meta = CSP.filter((d) => !d.startsWith('frame-ancestors')).join('; ')
      return html.replace('<!--CSP-->', `<meta http-equiv="Content-Security-Policy" content="${meta}" />`)
    },
  }
}

export default defineConfig({
  base: './',
  plugins: [react(), cspMeta()],
  build: {
    target: 'es2022',
    sourcemap: false,
    modulePreload: { polyfill: false },
  },
  server: {
    // `npm run server` in another terminal provides /api during development
    proxy: { '/api': 'http://127.0.0.1:8787' },
  },
  worker: {
    format: 'es',
  },
})
