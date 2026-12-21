# Two code lines in this fork (read this first)

## A. The running build - the five code files on `main`

This is the code pi actually ran since 2026-12-08: written in place in `~/.pi/agent/npm/node_modules/pi-video/`
(the installed upstream `npm:pi-video@0.2.0`) between 00:23 and 00:42 that night, and not committed until 2026-12-21.
It is **not** stock upstream - every code file differs from the npm tarball, which has 329 lines - and it is not the
patch line of section B. Until 2026-12-21 it was the only copy on the machine; `~/.pi/agent/pi-video-installed-20261221/`
is a byte-identical safety copy.

| file | sha256 (prefix) |
|---|---|
| `attachments.mjs` | `6ac14f4733954d1e…` |
| `capabilities.mjs` | `1f0074e3949e5367…` |
| `core.mjs` | `5b25ffb43c741487…` |
| `ffmpeg.mjs` | `9412cf12caa662ac…` |
| `index.ts` | `e64ea4e3113a637a…` |

What it adds over upstream 0.2.0: probing with ffprobe (`probeVideo`, `findFfprobe`); a client-side transcode to the
Strata v2 video format - `DEFAULT_MAX_EDGE` 768 px (the serve's prepare() long edge), `DEFAULT_TARGET_FPS` 2 (its
temporal-pair rate), `DEFAULT_MAX_PAIRS` 64 (its native cap), `DEFAULT_MAX_OUTPUT_BYTES` 45 MiB (about 60 MiB base64,
under the serve's 64 MiB limit); a conversion cache with pruning (`CACHE_MAX_BYTES` 512 MiB, `CACHE_MAX_AGE_MS` 7 days,
`cacheDir`, `loadPreparedBytes`); capability caching and Strata-aware discovery (`advertisedVideo`, and
`strataHealthConfig` in capabilities.mjs).

Knobs: `PI_VIDEO_CACHE_DIR`, `PI_VIDEO_FFMPEG`, `PI_VIDEO_FFPROBE`, `PI_VIDEO_FORMAT`, `PI_VIDEO_FPS`,
`PI_VIDEO_MAX_ATTACHED`, `PI_VIDEO_MAX_BYTES`, `PI_VIDEO_MAX_EDGE`, `XDG_CACHE_HOME`.

Checked before it was committed (2026-12-21): no absolute paths (the cache directory comes from `XDG_CACHE_HOME` or
`PI_VIDEO_CACHE_DIR`; `~` is expanded at run time), no URLs, hosts, addresses or keys. The one `Bearer` line forwards
the user's API key from pi's auth store into the request header, as upstream does.

**Fixed on this line, 2026-12-21 (1 and 2 found by the test port, 3 by the owner's session):**
1. `loadPreparedBytes()` validates the source before anything is sent - on the prepared-bytes fast path too. Without
   it, a video whose source file changed or vanished after the read was sent stale from the conversion cache.
2. The request hook no longer puts the raw error message into the model-visible text (it could carry an endpoint, a
   header value or a credential). The model gets the generic "Video could not be attached. Read the file again ..."
   sentence; the UI notification still shows the message.
3. `rewrite()` ranks videos by their most recent read. The rank used to stay at the first occurrence, so with four
   newer videos in the history a video that was read again was omitted every time - while the omission text told
   the model to "read again". Found in the owner's session (2026-12-21: a GIF re-read alone in a turn kept being
   dropped as "over the 4-video limit"); reproduced with the real pi CLI and confirmed fixed the same way. As
   before, every occurrence of an active video is attached, so a re-read also appears in its later turn.

**Tests on this line (2026-12-21, Node 24.11.1):**
- `npm test`: **22 of 22** - the two 0.2.0-line assertions ported to this build's contract, plus a regression test
  each for fixes 1 and 3 (each fails against the pre-fix code).
- `npm run test:visual`: **5 of 5**.
- `npm run test:pack` under the installed pi 1.8.0: direct checks 4/4, **hook checks 5 of 5** through the real pi
  CLI. Run it offline with `PI_VIDEO_TEST_PI_VERSION=1.8.0 PI_VIDEO_TEST_PI_DIR=<dir of @earendil-works/pi-coding-agent>`
  and a `TMPDIR` on disk. Three mocks were ported to this build's contract (its cache key and `preparedPath` fast
  path instead of `pi-video-v1/<sha>-640.mp4`; a two-entry catalog for the "switch to a text-only model" case, because
  this build matches a one-entry catalog whatever id pi asks for). No assertion was weakened.
- `scripts/e2e.sh` against a live NoTensorStrata serve (Qwen4-35B-A3B `gsq3xxs-1m`, native video): the transport
  checks PASS (native `video_url` payload, no marker leak, clean finish) and Qwen4 describes the video well - but
  the strict six-scene prose check FAILS in three runs, and is left as it is. The persistent miss is the vessel count:
  the verifier wants "nine", Qwen4 answers eight at 768 px and at 1280 px alike. The frame itself shows nine (eight
  along the back wall, one of them half behind the wooden pole, plus one in front) - so the model misses one, not the
  transcode. The other misses are wording (one sentence per scene is required).

## B. The 0.2.0 patch line (tag `patch-line-0.2.0` - what `main` held before the running build was merged)

### Local patches over upstream v0.2.0

Applied to the installed copy on 07./08.12.2026, verified there, and committed here as the record of that
work (the tree they ran on: `~/.pi/agent/pi-video-0.2.0-backup/`, full source transcription with [PATCH]
markers in the operator's pi-docs/pi-video-source.md).

1. **Animated images ride the video path** (core.mjs): `gif` / `apng` join `isVideo`; `prepare` forces a
   fixed 20 fps output rate (irregular GIF delays sample the timeline badly) and drops alpha onto black
   (`format=yuv420p`); the conversion cache keys the kind (`-a` suffix).
2. **Oversized sources are compressed instead of rejected** (core.mjs): the 256 MiB cap stays, but over it the
   source is auto-transcoded to 720p/crf28 under the source hash's cache key (`auto: true` on the ref).
   Hashing streams the file instead of loading it whole, so there is no RAM spike proportional to the source
   size (refinement added 2026-12-19 after code review; the normal path streams too).
3. **`PI_VIDEO_MAX_EDGE`** (core.mjs): the conversion's scale edge is an env knob (upstream hardcodes 640).
4. **Single-model discovery** (capabilities.mjs): a server that serves its loaded model regardless of the
   requested name — llama.cpp-class — matches its one catalog entry even when pi knows the model under a
   different id/alias.

Status on the reference stack (Strata serve, native video, 08.12.2026): everything tested that day ran on the
STOCK plugin and passed — formats 31/31, the elastic leg, and a 380 MB `.webm` in a 76-request multi-turn
(cache hit ≥ 0.989): the serve reads the file itself over `file://`, so #2 matters only on a stack without
native video. #1 is real here (stock flattens a GIF to one frame through the image path), #3 and #4 are
convenience/robustness.
