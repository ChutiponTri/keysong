/** Generates public/_headers (Netlify / Cloudflare Pages) and vercel.json from security.config.ts. */
import { writeFileSync } from 'node:fs'
import { SECURITY_HEADERS } from '../security.config.ts'

const root = new URL('..', import.meta.url)
const entries = Object.entries(SECURITY_HEADERS)

writeFileSync(new URL('public/_headers', root), `/*\n${entries.map(([k, v]) => `  ${k}: ${v}`).join('\n')}\n`)

writeFileSync(
  new URL('vercel.json', root),
  JSON.stringify(
    {
      $schema: 'https://openapi.vercel.sh/vercel.json',
      framework: 'vite',
      buildCommand: 'npm run build',
      outputDirectory: 'dist',
      functions: {
        // fetches yt-dlp on cold start, then streams ~2 MB of audio per request
        'api/youtube.ts': { maxDuration: 120, memory: 1024 },
      },
      headers: [{ source: '/(.*)', headers: entries.map(([key, value]) => ({ key, value })) }],
    },
    null,
    2,
  ) + '\n',
)
console.log('wrote public/_headers and vercel.json')
