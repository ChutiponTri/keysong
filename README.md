# Keysong: key & chord detector

Detects the **key**, **chords** (with a bar-by-bar chord sheet), **tempo** and **tuning** of a song from a
**YouTube link** or an **MP3 / audio file**. No database, no accounts, no tracking.

- **Audio files** are decoded and analysed entirely in the browser (Web Worker). They are never uploaded.
- **YouTube links** (works like a converter site): a small Node server (`server/`, zero npm dependencies) running on your own
  computer uses **yt-dlp**
  to stream the audio track (AAC/M4A, ~4 MB) to the browser, which analyses it exactly like a file and offers it as an
  **MP3 download** (encoded in the browser with LAME, 128/192/320 kbps) or as the original `.m4a`. A typical 4-minute song is
  ready in **~10 s**. A Cloudflare Tunnel makes it reachable from your phone anywhere (see *Run at home*).

## Features

- **Audio files** (MP3, WAV, M4A, OGG, FLAC, … up to 20 min): decoded locally and analysed in about 1 s per 4 minutes of audio.
- **Lyrics + chords**: time-synced lyrics from [LRCLIB](https://lrclib.net) (free, open lyrics database) with the detected chords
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



## Run at home (Cloudflare Tunnel)

Keysong runs on your own computer: home IPs pass YouTube's bot check, while cloud servers are blocked (see below). A Cloudflare
Tunnel gives it a public HTTPS address without opening any port on your router. Needs Node ≥ 24 (Linux, or set `YTDLP_PATH`) and
[`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/).

```sh
npm install                         # once
ACCESS_CODE='pick-a-passphrase' npm run home   # terminal 1: build, verify/update yt-dlp, serve on 127.0.0.1:8787
npm run tunnel                      # terminal 2: prints a https://….trycloudflare.com URL to open on your phone
```

- The quick-tunnel URL changes on every start. For a permanent address on your own domain: Cloudflare dashboard → Zero Trust →
  Networks → Tunnels → create a tunnel, add a public hostname pointing to `http://127.0.0.1:8787`, copy its token, then run
  `TUNNEL_TOKEN=<token> npm run tunnel`. You can also put **Cloudflare Access** (Zero Trust → Access → Applications, free for
  small teams) in front of that hostname, so only listed e-mail addresses can open the site at all.
- The computer has to be on (and awake) while you use the site. `Ctrl+C` in both terminals stops it.
- Restarting `npm run home` checks for a new yt-dlp release, which keeps up with YouTube's changes.

Development: `npm run server` (API on :8787) and `npm run dev` (app on http://localhost:5173, `/api` proxied).

### Settings (environment variables)

| Variable | Default | Purpose |
|---|---|---|
| `ACCESS_CODE` | none | **Recommended.** Passphrase required for YouTube conversions (asked once in the app, remembered on that device). Without it, anyone with the URL can use your connection |
| `GLOBAL_LIMIT_PER_HOUR` | `60` | conversions per hour for the whole server: protects your home IP from being flagged by YouTube |
| `RATE_LIMIT_MAX` | `15` | conversions (and access-code attempts) per visitor IP per 10 minutes |
| `MAX_CONCURRENT` | `4` | simultaneous downloads |
| `YTDLP_COOKIES_FROM_BROWSER` | none | `firefox`, `chrome`, …: use the YouTube login of a browser on this computer. Strongest fix if YouTube starts bot-checking your home IP. Prefer a separate browser profile with a spare Google account |
| `YTDLP_COOKIES` / `YTDLP_COOKIES_BASE64` | none | Netscape cookies file path / its base64 content |
| `COBALT_INSTANCES` | two public instances | last-resort fallback when yt-dlp is blocked or not set up: comma-separated [cobalt](https://github.com/imputnet/cobalt) API servers (`https://…`). The server asks them for the audio and streams it on. Public instances are flaky and rate-limited (current ones: [instances.cobalt.best](https://instances.cobalt.best)); your own instance on another network is reliable. Empty value = off |
| `COBALT_API_KEY` | none | API key for a cobalt instance that requires one (`Authorization: Api-Key …`) |
| `YTDLP_PROXY` | none | outbound proxy, or a **comma-separated pool** (`http://…`, `socks5://…`): rotated, blocked attempts retried via the next |
| `YTDLP_DIRECT_FIRST` | `0` | `1` = try your own IP first, proxies only as fallback |
| `YTDLP_PATH` | (auto) | use this yt-dlp binary instead of the auto-managed one |
| `YTDLP_VERSION` / `YTDLP_SHA256` | `latest` / from release | pin the auto-managed release / its checksum |
| `KEYSONG_DATA_DIR` | `~/.cache/keysong` | private directory (mode 700) for the yt-dlp binary and cookies |
| `TUNNEL_TOKEN` | none | named Cloudflare Tunnel token for `npm run tunnel` (permanent hostname) |
| `HOST` / `PORT` | `127.0.0.1` / `8787` | listen address. Keep `127.0.0.1` with a tunnel |
| `JOB_TIMEOUT_MS` | `120000` | hard limit per request |

`npm run home` sets `TRUST_PROXY=1` (rate limits use Cloudflare's `CF-Connecting-IP`) and `YTDLP_AUTO_DOWNLOAD=1`.

### YouTube bot checks ("YouTube is blocking this server") and how y2mate gets around them

YouTube decides by **IP address**. Requests from datacenter networks (Vercel, AWS, Google Cloud, most VPSs) get
"Sign in to confirm you're not a bot", whatever the code does. The same code works from a home connection (tested). No code
change can fix a blocked IP.

**How y2mate and similar converters do it:** their software is basically yt-dlp too. The difference is infrastructure, paid for by
heavy advertising:

- **Large rotating proxy pools**, often *residential* proxies (traffic exits through real home connections, which YouTube trusts).
  When an IP gets flagged it is dropped and replaced.
- **Many logged-in YouTube accounts** whose cookies are rotated, plus PO tokens ("proof of origin") generated with a headless browser.
- Dozens of download servers in many countries, and caching of popular videos.

Free shortcuts are unreliable: public Invidious/Piped servers are blocked or have their API off, and most public cobalt servers
need a key. Keysong still falls back to cobalt servers that answer without one (`COBALT_INSTANCES`), but in tests (December 2026)
they delivered audio only part of the time (2 of 6 and 0 of 6 attempts) and rate-limit quickly. They also return empty files
when YouTube blocks them.

**Ways to make Keysong always convert, best first:**

1. **Run it at home and open it from anywhere** (free, what this project does): see *Run at home*. Even home IPs get the check
   occasionally under heavy use, so keep the hourly limit and access code; failed attempts are retried once automatically.
2. **Cookies from your own browser** if your home IP starts getting checked too: `YTDLP_COOKIES_FROM_BROWSER=firefox`.
3. **Residential/rotating proxies** (paid), like y2mate: `YTDLP_PROXY=http://user:pass@p1:port,http://user:pass@p2:port`. The pool is
   rotated and blocked attempts are retried through the next proxy.
4. **A cookies file** from a throwaway logged-in YouTube account: `YTDLP_COOKIES` / `YTDLP_COOKIES_BASE64` (Netscape format).
   YouTube may flag the account after heavy use.

When the check still hits, the app says so and offers a one-tap switch to file upload.

## Security

Running a public URL from home means strangers could reach your computer, so the server is locked down:

- **Not reachable from your network or the internet directly.** It listens on `127.0.0.1` only, so only `cloudflared` on the same
  computer can connect, and no router port is opened. A tunnel URL exposes just this app, nothing else on the machine.
- **Access code** (`ACCESS_CODE`): conversions need the passphrase. It is compared in constant time, and wrong guesses count
  against the per-IP rate limit (15 per 10 min by default).
- **Rate limits that can't be dodged:** per visitor IP using Cloudflare's `CF-Connecting-IP` (set by Cloudflare's edge, unlike
  `X-Forwarded-For` which the visitor controls), plus a server-wide hourly cap and a concurrency cap. These protect your bandwidth
  and your home IP's reputation with YouTube.
- **yt-dlp binary integrity:** kept in a private directory (`~/.cache/keysong`, mode 700, owner checked), never in shared `/tmp`.
  It is checked against the release's SHA-256 list at every start and re-downloaded if it doesn't match.
- **No command injection:** the API accepts only JSON `{ "id": "<11 chars>", "code"? }` (regex-validated; the YouTube URL is built
  on the server). yt-dlp is started with an argument array (no shell), `--no-config --no-plugin-dirs`, a private `HOME` and a
  minimal environment, so it can't pick up options, plugins or secrets. Caps on duration (20 min), download size (40 MB), job
  time, a 1 KB body limit, `Content-Type` checks, and same-origin `Origin` enforcement. Disconnects kill the download.
  Raw tool errors are only logged, users see fixed messages.
- **Static files:** path traversal and dotfiles are refused, and only `GET`/`HEAD` are allowed.
- **Browser side:** strict Content-Security-Policy (from `security.config.ts`, sent as a header by the server and as a `<meta>` tag)
  with `frame-ancestors 'none'`, `X-Frame-Options`, `nosniff`, `Referrer-Policy`, `Permissions-Policy`, COOP/CORP and HSTS.
  The only third-party origins are YouTube's player script, embed and thumbnails, and LRCLIB for lyrics. No `innerHTML`/`eval`,
  everything is rendered as text by React, download filenames are sanitised. Audio files you upload never leave the device.
- **No database, no accounts, no analytics.** Runtime dependencies: `react`, `react-dom`, `@breezystack/lamejs`. `npm audit`: 0
  known vulnerabilities.

What stays your responsibility: keep the OS and Node updated, set an `ACCESS_CODE` (or Cloudflare Access), and only share the
URL with people you trust. The server runs with your user's permissions. For extra isolation, run it under a separate Linux user.

## Limitations

- YouTube mode needs the home server running and depends on yt-dlp keeping up with YouTube.
- Live streams and videos longer than 20 minutes are rejected.
- Time signature detection covers 4/4 and 3/4.
- On cloud hosting YouTube needs proxies or cookies; see *YouTube bot checks*.
