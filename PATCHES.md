# Two code lines in this fork (read this first)

## A. The running build - the five code files on this branch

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

Unit tests on this branch (`node --test test/*.test.mjs`, 2026-12-21): **18 of 20 pass.** The two failures, both in
`core.test.mjs`, are expectations of the 0.2.0 line, not defects of this build: `hydrate()` here returns the sha256 (the
bytes come from `loadPreparedBytes`), and the property that test is about holds - a changed file is refused ("Video
changed since read; read it again.") and so is a missing one; `rewrite()` defaults to `video_url` here, and `index.ts`
always passes the discovered capability's format, so the default is never used at run time. Port those two assertions
when this line is touched next.

## B. The 0.2.0 patch line (what `main` held before this branch)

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
