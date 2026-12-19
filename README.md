# Keysong: key & chord detector

Detects the **key**, **chords** (with a bar-by-bar chord sheet), **tempo** and **tuning** of a song from a
**YouTube link** or an **MP3 / audio file**. No database, no accounts, no tracking.

- **Audio files** are decoded and analysed entirely in the browser (Web Worker). They are never uploaded.
- **YouTube links** (works like a converter site): a tiny serverless function (`api/youtube.ts`, zero npm dependencies) uses **yt-dlp**
  to stream the audio track (AAC/M4A, ~4 MB) to the browser, which analyses it exactly like a file and offers it as an
  **MP3 download** (encoded in the browser with LAME, 128/192/320 kbps) or as the original `.m4a`. A typical 4-minute song is
  ready in **~10 s**. The same function runs on **Vercel** or inside the Docker/Node server.
- **Lyrics are transcribed from the audio** with Whisper (speech recognition, in the browser) with **word-level timing**, so each chord
  sits over the word where it changes.

Why Vite and not Next.js: this is a client-side audio tool. Vercel runs a Vite site plus `api/` functions natively, so Next.js
would add a framework (and make the strict CSP harder) with no benefit.

## Features

- **Audio files** (MP3, WAV, M4A, OGG, FLAC, … up to 20 min): decoded locally and analysed in about 1 s per 4 minutes of audio.
- **Lyrics + chords from the audio**: press *Transcribe lyrics*. Whisper (`onnx-community/whisper-*_timestamped`, int8, via
  transformers.js + a self-hosted ONNX Runtime WASM build) runs in a worker on your device. The audio is cut into ≤30 s pieces at
  quiet moments, the language is auto-detected (or chosen: Thai, English, Chinese, Japanese, Korean, …), and every word comes back
  with its timestamp. Thai/Chinese/Japanese get per-syllable timings and are split into words with `Intl.Segmenter`. Each chord
  change is placed on the word being sung at that moment; chords between lines get chord-only rows. Whisper's usual artefacts
  (`[Music]`, decoder loops like "คุณ คุณ คุณ…", "thanks for watching") are filtered out. Models: Fast 41 MB, Balanced 77 MB,
  Accurate 249 MB, downloaded once from the Hugging Face Hub and cached by the browser (auto-runs on later visits). A 4-minute song
  takes ~1–2 min on a laptop. The words can be wrong (it's speech recognition on music) but their timing follows the singing.
- **Online lyrics (optional)**: time-synced lyrics from [LRCLIB](https://lrclib.net) (free, open lyrics database) with the detected chords
  placed over the words, the current line highlighted and auto-scrolled, click a line to seek, timing nudge (±0.5 s or "next line
  starts now") for videos with intros, and a picker or search box when the wrong version is matched. Only the cleaned song title
  (from the video title or file name) is sent to LRCLIB, with no cookies or referrer. Included in the `.txt` export.
- **YouTube links**: paste a link, press *Convert & analyse*, and the song is fetched and analysed with a live progress bar, then
  offered as MP3 / M4A download. The video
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

Low-bitrate Opus (what the function streams) vs full-quality audio on 6 real songs: identical key and tempo, 96–97% chord
agreement (differences at chord boundaries).



## Develop / run

Requirements: Node ≥ 24; for YouTube locally also [yt-dlp](https://github.com/yt-dlp/yt-dlp) on `PATH` (or `YTDLP_PATH`).

```sh
npm install
npm run server   # API on :8787 (terminal 1)
npm run dev      # app on http://localhost:5173, /api is proxied to :8787 (terminal 2)

npm start        # production: build, then serve app + API on :8787
```

## Deploy

### Vercel (recommended)

Import the repo in Vercel (or run `npx vercel`). `vercel.json` already sets the Vite build, the security headers and the
`api/youtube.ts` function (120 s max, 1 GB). There is nothing else to install: on a cold start the function downloads the official
yt-dlp release binary to `/tmp` and verifies it against the release's SHA-256 checksums (pin with `YTDLP_VERSION` /
`YTDLP_SHA256`). Warm instances reuse it.

Recommended on Vercel: add a **Firewall rate-limit rule** for `POST /api/youtube` (the built-in limiter is per instance), and
set `YTDLP_PROXY` and/or `YTDLP_COOKIES_BASE64`, because YouTube bot-checks Vercel's IPs (see *YouTube bot checks* below).

### Docker / any Node host

```sh
docker build -t keysong .            # Node + checksum-verified yt-dlp release (no ffmpeg needed)
docker run -p 8080:8080 keysong      # app + API on :8080
```

Without Docker: `npm start` (needs yt-dlp). Static hosting only (Netlify, GitHub Pages…): `npm run build` and upload `dist/`.
File analysis works everywhere, and the YouTube tab detects the missing API and points users to file upload.

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `YTDLP_PATH` | (auto) | yt-dlp binary. Unset on Vercel → auto-download; elsewhere → `yt-dlp` on `PATH` |
| `YTDLP_AUTO_DOWNLOAD` | `0` | `1` = use the Vercel-style download-to-/tmp anywhere (Linux) |
| `YTDLP_VERSION` / `YTDLP_SHA256` | `latest` / from release | pin the downloaded release / its checksum |
| `YTDLP_COOKIES` / `YTDLP_COOKIES_BASE64` | none | Netscape cookies file path / its base64 content (for Vercel env vars). Helps with bot checks |
| `YTDLP_PROXY` | none | outbound proxy for yt-dlp, or a **comma-separated pool** (`http://…`, `socks5://…`): requests rotate through it and a blocked attempt is retried via the next proxy (max 3 tries) |
| `YTDLP_DIRECT_FIRST` | `0` | `1` = try the server's own IP first, proxies only as fallback |
| `RATE_LIMIT_MAX` | `15` | YouTube requests per IP per 10 minutes (per instance) |
| `MAX_CONCURRENT` | `4` | simultaneous downloads per instance |
| `JOB_TIMEOUT_MS` | `120000` | hard limit per request |
| `TRUST_PROXY` | `0` (`1` on Vercel) | use `X-Forwarded-For` for rate limiting; set `1` behind a load balancer |
| `PORT` / `HOST` | `8787` / `0.0.0.0` | self-hosted server only |

**Operational notes:** YouTube changes often, so keep yt-dlp current (rebuild the image).

### YouTube bot checks ("YouTube is blocking this server")

YouTube answers requests from most **datacenter IPs** (Vercel, AWS, cheap VPSs) with "Sign in to confirm you're not a bot",
whatever the client. The same code works from a home connection. Converter sites such as y2mate get around this with large pools
of proxies. Options, from most to least effective:

1. **Residential/rotating proxy**: `YTDLP_PROXY=http://user:pass@proxy1:port,http://user:pass@proxy2:port` (paid services; the
   pool is rotated and failed attempts retried automatically).
2. **Run the server on a home machine** (`docker run -p 8080:8080 keysong`) and reach it from your phone through e.g. a
   Cloudflare Tunnel or Tailscale. Home IPs are rarely challenged.
3. **Cookies** from a (throwaway) logged-in YouTube account: `YTDLP_COOKIES` / `YTDLP_COOKIES_BASE64` (Netscape format).

When the check still hits, the app says so and offers a one-tap switch to file upload.
Downloading from YouTube is against YouTube's Terms of Service, so run this for personal use and respect copyright.

## Security

- **No DB, no cookies, no analytics.** Audio files never leave the device; the browser only ever talks to its own origin.
- Strict **Content-Security-Policy** (single source: `security.config.ts`):
  - production builds get it as a `<meta>` tag;
  - `public/_headers` (Netlify/Cloudflare) and `vercel.json` add it as a header, plus `frame-ancestors 'none'`,
    `X-Frame-Options`, `nosniff`, `Referrer-Policy`, `Permissions-Policy`, COOP/CORP and HSTS
    (regenerated by `npm run headers`, which also runs on build).
  - The only third-party origins: YouTube's player API script, the embed frame, thumbnails, `connect-src https://lrclib.net`
    for online lyrics, and the Hugging Face Hub (`huggingface.co`, `*.hf.co`) for speech-model downloads. `'wasm-unsafe-eval'`
    allows the self-hosted ONNX Runtime to compile WebAssembly (no JavaScript `eval`). Lyrics are validated (types, size caps) and rendered as text.
- YouTube input is parsed with `URL` plus a host allowlist, and only an 11-character video id is ever used.
  `javascript:`/other schemes, credentials, ports and foreign hosts are rejected.
- The worker validates every message (types, sample-rate range, length caps, NaN/Inf scrubbing). File size (250 MB) and
  duration (20 min) are capped.
- **Server:** the API accepts only a JSON `{ "id": "<11-char id>" }` (regex-validated; the YouTube URL is built server-side).
  yt-dlp is spawned with an argument array (no shell), `--no-config` and a minimal environment (no secrets passed), so options
  can't be injected. The auto-downloaded binary is SHA-256 verified. There are hard
  caps on duration (20 min, also enforced in yt-dlp's `--match-filters`), download size (40 MB), job time and
  concurrency, plus per-IP rate limiting, a 1 KB body limit, same-origin `Origin` enforcement, and `Content-Type` checks.
  Clients that disconnect cancel the job (processes are killed). Raw tool errors are logged server-side and mapped to fixed
  user messages. Static file serving guards against path traversal and dotfiles, and every response carries the security headers.
  The container runs as an unprivileged user.
- No `innerHTML` / `eval`; everything is rendered as text by React. Download filenames are sanitised.
- Runtime dependencies: `react`, `react-dom`, `@huggingface/transformers` (lyrics worker) and `@breezystack/lamejs` (MP3 worker),
  all bundled. The ONNX Runtime `.wasm` is served from the site itself.

## Limitations

- YouTube mode needs the server (it can't run on static hosting) and depends on yt-dlp keeping up with YouTube.
- Live streams and videos longer than 20 minutes are rejected.
- Time signature detection covers 4/4 and 3/4.
- Lyrics transcription is speech recognition on a full mix: expect wrong words (especially with the Fast model and non-English
  songs). The timing, and so the chord positions, is much more reliable than the words. Phones with little memory should use Fast.
