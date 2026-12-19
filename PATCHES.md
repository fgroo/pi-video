# Local patches over upstream v0.2.0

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
