# Keysong: key & chord detector

Detects the **key**, **chords** (with a bar-by-bar chord sheet), **tempo** and **tuning** of a song from a
**YouTube link** or an **MP3 / audio file**. No database, no accounts, no tracking.

- **Audio files** are decoded and analysed entirely in the browser (Web Worker). They are never uploaded.
- **YouTube links** are handled by a small stateless Node server (zero npm dependencies): **yt-dlp** streams the audio
  track, **ffmpeg** decodes it straight to PCM (no files on disk), and the same analysis engine runs in a worker thread.
  A typical 4-minute song is ready in **~10 s**; repeat requests are served from an in-memory cache in milliseconds.

## Features

- **Audio files** (MP3, WAV, M4A, OGG, FLAC, … up to 20 min): decoded locally and analysed in about 1 s per 4 minutes of audio.
- **YouTube links**: paste a link, press *Analyse*, and the whole song is analysed server-side with a live progress bar. The video
  is embedded (privacy-enhanced `youtube-nocookie.com`) so you can play along with the chord sheet. Videos whose owners block
  embedding still get analysed, just without synced playback. Works in any browser.
- Key with confidence, alternatives, relative key and **modulation detection**
- Chord vocabulary: maj, m, 7, maj7, m7, dim, m7♭5, aug, sus2, sus4, plus slash chords (inversions) and N.C.
- Roman-numeral analysis, transpose ±11, simplified chords, ♯/♭ spelling, click-to-seek chord sheet
- Export as `.txt` chord sheet or `.json`

## How the analysis works (`src/dsp/`)

1. **Tuning**: magnitude-weighted circular mean of interpolated spectral-peak deviations from 12-TET (accurate to ~1 cent).
2. **Log-frequency spectrum**: 3 bins/semitone over 84 semitones, aligned to the estimated tuning, then spectrally whitened.
3. **Note transcription**: NNLS against a dictionary of harmonic note profiles (in the spirit of NNLS-Chroma), giving
   separate **bass** and **treble** chroma.
4. **Beats**: spectral-flux onset envelope → prior-weighted autocorrelation tempo → dynamic-programming beat tracker.
5. **Chords**: half-beat-synchronous chroma scored against chord templates plus a bass term, decoded with a
   duration-weighted **Viterbi HMM** (tempo-invariant smoothing), then re-decoded with an in-key prior.
6. **Key**: pitch profiles (Krumhansl–Kessler + Temperley) **combined with chord function**
   (tonic/dominant/subdominant weighting, opening and closing chords), which fixes most relative major/minor errors. A sticky
   Viterbi over 24 keys finds modulations.

Regression suite on synthetic multi-instrument songs (piano + bass + loud melody + drums, detuned −25…+30 cents, 60–140 BPM):
**98.4 % triad accuracy, 97.5 % exact-chord accuracy, correct key, tuning within 1 cent, and modulation detection in every case.**
Real recordings: on a benchmark of 18 well-known songs (`tests/real/keys.txt`), key detection is **15/18 exact, MIREX key
score 89.4%**. The 3 misses are relative-key / i-vs-iv ambiguities, where the runner-up shown in the UI is the reference key.
There are no false key changes on these songs.

```sh
npm test            # synthetic accuracy/regression suite (Node ≥ 23.6 runs the TypeScript directly)
npm run test:real   # real-recording key benchmark (needs yt-dlp + ffmpeg; audio cached in .cache/, git-ignored)
```

## Develop / run

Requirements: Node ≥ 23.6; for YouTube also [yt-dlp](https://github.com/yt-dlp/yt-dlp) and ffmpeg on `PATH`.

```sh
npm install
npm run server   # API on :8787 (terminal 1)
npm run dev      # app on http://localhost:5173, /api is proxied to :8787 (terminal 2)

npm start        # production: build, then serve app + API on :8787
```

## Deploy

**Full app (files + YouTube):** one stateless container, so any container host works (Google Cloud Run, Fly.io, Render,
Railway, a VPS):

```sh
docker build -t keysong .            # ffmpeg + checksum-verified yt-dlp release
docker run -p 8080:8080 keysong
```

**Files only:** `npm run build` and host `dist/` on any static host (Netlify, Cloudflare Pages, Vercel, GitHub Pages, S3).
The YouTube tab detects that the server is missing and points users to file upload.

### Server configuration (environment variables)

| Variable | Default | Purpose |
|---|---|---|
| `PORT` / `HOST` | `8787` / `0.0.0.0` | listen address |
| `YTDLP_PATH`, `FFMPEG_PATH` | `yt-dlp`, `ffmpeg` | tool locations |
| `YTDLP_COOKIES` | none | Netscape cookies file. Helps when YouTube bot-checks the server IP |
| `YTDLP_PROXY` | none | outbound proxy for yt-dlp |
| `TRUST_PROXY` | `0` | set `1` behind a load balancer (Cloud Run, Fly…) so rate limits use `X-Forwarded-For` |
| `MAX_CONCURRENT` | `2` | simultaneous YouTube jobs (each ≈ 1 CPU-second of analysis + download) |
| `RATE_LIMIT_MAX` | `15` | uncached YouTube requests per IP per 10 minutes |
| `JOB_TIMEOUT_MS` | `240000` | hard limit per job |
| `CACHE_SIZE` | `300` | results kept in memory (LRU, 12 h TTL) |

**Operational notes:** YouTube changes often, so keep yt-dlp current (rebuild the image). Datacenter IPs sometimes get
a "confirm you're not a bot" challenge: the app shows a clear message, and `YTDLP_COOKIES` or `YTDLP_PROXY` usually fixes it.
Downloading from YouTube is against YouTube's Terms of Service, so run this for personal use and respect copyright.

## Security

- **No DB, no cookies, no analytics.** Audio files never leave the device; the browser only ever talks to its own origin.
- Strict **Content-Security-Policy** (single source: `security.config.ts`):
  - production builds get it as a `<meta>` tag;
  - `public/_headers` (Netlify/Cloudflare) and `vercel.json` add it as a header, plus `frame-ancestors 'none'`,
    `X-Frame-Options`, `nosniff`, `Referrer-Policy`, `Permissions-Policy`, COOP/CORP and HSTS
    (regenerated by `npm run headers`, which also runs on build).
  - The only third-party origins: YouTube's player API script, the embed frame, and thumbnails.
- YouTube input is parsed with `URL` plus a host allowlist, and only an 11-character video id is ever used.
  `javascript:`/other schemes, credentials, ports and foreign hosts are rejected.
- The worker validates every message (types, sample-rate range, length caps, NaN/Inf scrubbing). File size (250 MB) and
  duration (20 min) are capped.
- **Server:** the API accepts only a JSON `{ "id": "<11-char id>" }` (regex-validated; the YouTube URL is built server-side).
  yt-dlp/ffmpeg are spawned with an argument array (no shell) and `--no-config`, so options can't be injected. There are hard
  caps on duration (20 min, also enforced in yt-dlp's `--match-filters`), download size, decoded PCM size, job time and
  concurrency, plus per-IP rate limiting, a 1 KB body limit, same-origin `Origin` enforcement, and `Content-Type` checks.
  Clients that disconnect cancel the job (processes are killed). Raw tool errors are logged server-side and mapped to fixed
  user messages. Static file serving guards against path traversal and dotfiles, and every response carries the security headers.
  The container runs as an unprivileged user.
- No `innerHTML` / `eval`; everything is rendered as text by React. Download filenames are sanitised.
- Runtime dependencies: `react`, `react-dom` only.

## Limitations

- YouTube mode needs the server (it can't run on static hosting) and depends on yt-dlp keeping up with YouTube.
- Live streams and videos longer than 20 minutes are rejected.
- Time signature detection covers 4/4 and 3/4.
