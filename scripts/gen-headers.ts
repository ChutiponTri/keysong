/** Generates public/_headers (Netlify / Cloudflare Pages) and vercel.json from security.config.ts. */
import { writeFileSync } from 'node:fs'
import { SECURITY_HEADERS } from '../security.config.ts'

const root = new URL('..', import.meta.url)
const entries = Object.entries(SECURITY_HEADERS)

writeFileSync(new URL('public/_headers', root), `/*\n${entries.map(([k, v]) => `  ${k}: ${v}`).join('\n')}\n`)

writeFileSync(
  new URL('vercel.json', root),
  JSON.stringify({ headers: [{ source: '/(.*)', headers: entries.map(([key, value]) => ({ key, value })) }] }, null, 2) + '\n',
)
console.log('wrote public/_headers and vercel.json')
