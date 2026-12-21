import {referenceForTool, cleanToolMessage, cleanVideoMarkers} from './attachments.mjs';
import {videoBlock} from './capabilities.mjs';
import {findFfmpeg, probeVideo} from './ffmpeg.mjs';
import {createReadStream} from 'node:fs';
import {readFile, stat, mkdir, rename, rm, readdir} from 'node:fs/promises';
import {createHash, randomUUID} from 'node:crypto';
import {resolve, join} from 'node:path';
import {homedir} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const exec = promisify(execFile);

export const isVideo = p => /\.(mp4|m4v|mov|qt|webm|mkv|avi|flv|wmv|asf|mpg|mpeg|mpe|m2v|ts|mts|m2ts|3gp|3g2|ogv|ogg|rm|rmvb|vob|amv|mxf|gif|apng|webp)$/i.test(p);   // the common containers ffmpeg decodes (the serve reads any data URL; the plugin always sends a transcoded MP4); an audio-only file is refused by makeRef's ffprobe check
const ANIMATED_IMAGE = /\.(gif|apng|webp)$/i;
export const hash = b => createHash('sha256').update(b).digest('hex');
export const filePath = (p, cwd) =>
  resolve(cwd, p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p);

export const DEFAULT_MAX_EDGE = 768;             // Matches Strata v2 prepare() long edge (768 px)
export const DEFAULT_TARGET_FPS = 2;             // Matches Strata v2 temporal-pair fps (2 fps)
export const DEFAULT_MAX_PAIRS = 64;              // Strata's native cap is temporal PAIRS (serve default max_pairs 64 = 128 frames), not the v1 frames path's 24
export const DEFAULT_MAX_OUTPUT_BYTES = 45 * 1024 * 1024; // ~60 MiB base64 (safely < 64 MiB Strata limit)
export const CACHE_MAX_BYTES = 512 * 1024 * 1024;
export const CACHE_MAX_AGE_MS = 7 * 24 * 3600 * 1000;

export function cacheDir() {
  if (process.env.PI_VIDEO_CACHE_DIR) return process.env.PI_VIDEO_CACHE_DIR;
  const base = process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  return join(base, 'pi-video-v2');
}

export async function hashFile(path, signal) {
  signal?.throwIfAborted();
  return new Promise((resolveHash, rejectHash) => {
    const h = createHash('sha256');
    const stream = createReadStream(path, {highWaterMark: 256 * 1024});
    const onAbort = () => stream.destroy(signal.reason ?? new Error('Aborted'));
    signal?.addEventListener('abort', onAbort, {once: true});
    stream.on('data', chunk => h.update(chunk));
    stream.on('error', err => {
      signal?.removeEventListener('abort', onAbort);
      rejectHash(err);
    });
    stream.on('end', () => {
      signal?.removeEventListener('abort', onAbort);
      resolveHash(h.digest('hex'));
    });
  });
}

async function pruneCache(dir) {
  try {
    const names = await readdir(dir);
    const now = Date.now();
    const entries = [];
    for (const name of names) {
      if (!name.endsWith('.mp4')) continue;
      const p = join(dir, name);
      try {
        const s = await stat(p);
        if (now - s.mtimeMs > CACHE_MAX_AGE_MS) {
          await rm(p, {force: true});
        } else {
          entries.push({path: p, size: s.size, mtimeMs: s.mtimeMs});
        }
      } catch {}
    }
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    let total = 0;
    for (const e of entries) {
      total += e.size;
      if (total > CACHE_MAX_BYTES) await rm(e.path, {force: true});
    }
  } catch {}
}

function parsePositiveInt(raw, fallback) {
  const n = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseNonNegativeNum(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export async function makeRef(path, signal, {startSec, durationSec} = {}) {
  signal?.throwIfAborted();
  const s = await stat(path);
  if (!s.isFile()) throw Error('Video must be a regular file.');

  const meta = await probeVideo(path, {signal});
  if (meta && meta.hasVideo === false) {
    throw Error(`File ${path} contains no video stream (audio-only media is not supported).`);
  }

  const start = parseNonNegativeNum(startSec, undefined);
  const duration = durationSec !== undefined ? parseNonNegativeNum(durationSec, undefined) : undefined;
  if (start !== undefined && meta?.duration !== undefined && start >= meta.duration) {
    throw Error(`start_sec (${start}s) is past end of video (${meta.duration.toFixed(1)}s).`);
  }

  const sha256 = await hashFile(path, signal);
  return {
    version: 1,
    path,
    size: s.size,
    sha256,
    animated: ANIMATED_IMAGE.test(path),
    ...(start !== undefined ? {startSec: start} : {}),
    ...(duration !== undefined && duration > 0 ? {durationSec: duration} : {}),
    ...(meta ? {meta} : {}),
  };
}

export async function hydrate(ref, signal) {
  const s = await stat(ref.path);
  if (s.size !== ref.size) throw Error('Video changed since read; read it again.');
  const sha = await hashFile(ref.path, signal);
  if (sha !== ref.sha256) throw Error('Video changed since read; read it again.');
  return sha;
}

function resolvePrepareSpec(ref, opts = {}) {
  const edge = parsePositiveInt(process.env.PI_VIDEO_MAX_EDGE, opts.maxEdge || DEFAULT_MAX_EDGE);
  const envFps = parseNonNegativeNum(process.env.PI_VIDEO_FPS, undefined);
  // PI_VIDEO_FPS=0 disables FPS reduction; otherwise match Strata's advertised fps (default 2).
  let targetFps = envFps !== undefined ? envFps : (opts.fps || DEFAULT_TARGET_FPS);

  const srcDur = ref.meta?.duration;
  const clipDur = ref.durationSec !== undefined
    ? (srcDur !== undefined ? Math.min(ref.durationSec, Math.max(0, srcDur - (ref.startSec ?? 0))) : ref.durationSec)
    : (srcDur !== undefined ? Math.max(0, srcDur - (ref.startSec ?? 0)) : undefined);

  // Guarantee at least 2 frames (1 temporal pair for Strata ENCV) on very short clips/GIFs.
  if (targetFps > 0 && clipDur !== undefined && clipDur > 0 && clipDur * targetFps < 2) {
    targetFps = Math.min(20, Math.ceil(2 / clipDur));
  }
  const maxBytes = parsePositiveInt(process.env.PI_VIDEO_MAX_BYTES, opts.maxOutputBytes || DEFAULT_MAX_OUTPUT_BYTES);
  return {edge, targetFps, clipDur, maxBytes};
}

async function runTranscode({ffmpeg, srcPath, outPath, edge, targetFps, animated, startSec, durationSec, crf, signal}) {
  const scale = `scale=${edge}:${edge}:force_original_aspect_ratio=decrease:force_divisible_by=2`;
  const vfParts = [scale];
  if (targetFps > 0) vfParts.push(`fps=${targetFps}`);
  if (animated) {
    // Exact alpha compositing over pure black before yuv420p (prevents neon/garbage fringes).
    vfParts.push('format=rgba', 'premultiply=inplace=1', 'format=yuv420p', 'setsar=1');
  } else {
    vfParts.push('setsar=1');
  }

  const args = ['-nostdin', '-v', 'error', '-y'];
  if (startSec !== undefined && startSec > 0) args.push('-ss', String(startSec));
  args.push('-i', srcPath);
  if (durationSec !== undefined && durationSec > 0) args.push('-t', String(durationSec));
  args.push(
    '-map', '0:v:0',
    '-an',
    '-vf', vfParts.join(','),
    '-fps_mode', 'cfr',
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', String(crf),
    '-pix_fmt', 'yuv420p',
    '-map_metadata', '-1',
    '-metadata:s:v:0', 'rotate=0',
    '-movflags', '+faststart',
    outPath
  );
  await exec(ffmpeg, args, {signal, maxBuffer: 1024 * 1024});
}

export async function prepare(ref, signal, opts = {}) {
  const cache = cacheDir();
  await mkdir(cache, {recursive: true});

  const {edge, targetFps, maxBytes} = resolvePrepareSpec(ref, opts);
  const sliceKey = `${ref.startSec ?? '0'}_${ref.durationSec ?? 'all'}`;
  const key = `${ref.sha256}-${edge}-f${targetFps}-${sliceKey}${ref.animated ? '-a' : ''}`;
  const target = join(cache, `${key}.mp4`);

  // Fast path: if already prepared in disk cache, use immutable cache without re-hashing huge source.
  try {
    const existing = await stat(target);
    if (existing.size > 0 && existing.size <= maxBytes) {
      ref.preparedPath = target;
      ref.preparedSize = existing.size;
      ref.preparedEdge = edge;
      ref.preparedFps = targetFps;
      if (!ref.preparedSha256) ref.preparedSha256 = await hashFile(target, signal);
      return target;
    }
  } catch {}

  await hydrate(ref, signal);
  const ffmpeg = await findFfmpeg();
  const pending = join(cache, `${randomUUID()}.mp4`);
  try {
    await runTranscode({
      ffmpeg,
      srcPath: ref.path,
      outPath: pending,
      edge,
      targetFps,
      animated: Boolean(ref.animated),
      startSec: ref.startSec,
      durationSec: ref.durationSec,
      crf: 22,
      signal,
    });

    let outStat = await stat(pending);
    if (outStat.size > maxBytes) {
      // Automatic fallback pass so inline base64 always stays below Strata's 64 MiB limit.
      const fallbackEdge = Math.min(edge, 512);
      await runTranscode({
        ffmpeg,
        srcPath: ref.path,
        outPath: pending,
        edge: fallbackEdge,
        targetFps: targetFps > 0 ? Math.min(targetFps, 2) : 2,
        animated: Boolean(ref.animated),
        startSec: ref.startSec,
        durationSec: ref.durationSec,
        crf: 28,
        signal,
      });
      outStat = await stat(pending);
      if (outStat.size > maxBytes) {
        throw Error(
          `Prepared video is ${(outStat.size / (1024 * 1024)).toFixed(1)} MiB, exceeding the ` +
          `${(maxBytes / (1024 * 1024)).toFixed(0)} MiB inline limit. Read a shorter slice with start_sec and duration_sec.`
        );
      }
    }

    await rename(pending, target);
    ref.preparedPath = target;
    ref.preparedSize = outStat.size;
    ref.preparedEdge = edge;
    ref.preparedFps = targetFps;
    ref.preparedSha256 = await hashFile(target, signal);
    void pruneCache(cache);
    return target;
  } finally {
    await rm(pending, {force: true});
  }
}

export async function loadPreparedBytes(ref, signal, opts = {}) {
  // The source is validated before anything is sent - on this fast path too. Without it a prepared file that is
  // still in the cache would be sent for a source that changed or vanished after the read (fixed 2026-12-21).
  await hydrate(ref, signal);
  if (ref.preparedPath) {
    try {
      const bytes = await readFile(ref.preparedPath, {signal});
      if (!ref.preparedSha256 || hash(bytes) === ref.preparedSha256) return bytes;
    } catch {}
  }
  const path = await prepare(ref, signal, opts);
  return readFile(path, {signal});
}

export function describeVideoRef(ref, capability = {}) {
  const parts = [`Video read from ${ref.path}`];
  if (ref.startSec !== undefined || ref.durationSec !== undefined) {
    const end = ref.durationSec !== undefined ? `${(ref.startSec ?? 0) + ref.durationSec}s` : 'end';
    parts.push(`slice ${ref.startSec ?? 0}s..${end}`);
  } else if (ref.meta?.duration !== undefined) {
    parts.push(`duration ${ref.meta.duration.toFixed(1)}s`);
  }
  if (ref.meta?.width && ref.meta?.height) {
    parts.push(`src ${ref.meta.width}x${ref.meta.height}`);
  }
  if (ref.preparedEdge) {
    parts.push(`sent <=${ref.preparedEdge}px @ ${ref.preparedFps || 'src'}fps`);
  }
  if (capability.videoMode === 'native') {
    // Strata v2 native caps TEMPORAL PAIRS (serve default max_pairs 64 = 128 frames), not frames: the 24-frame
    // figure in /health's video_frames line is the v1 frames path's cap and does not apply here.
    const fps = capability.fps || DEFAULT_TARGET_FPS;
    const maxPairs = capability.maxPairs || DEFAULT_MAX_PAIRS;
    const dur = ref.durationSec ?? (ref.meta?.duration !== undefined ? Math.max(0, ref.meta.duration - (ref.startSec ?? 0)) : undefined);
    const estPairs = dur !== undefined ? Math.min(maxPairs, Math.max(1, Math.ceil(dur * fps / 2))) : undefined;
    const tokPerPair = capability.tokensPerPair || 256;
    if (estPairs !== undefined) {
      parts.push(`native temporal-pair (~${estPairs} pairs, ~${estPairs * tokPerPair} tokens)`);
    }
    if (dur !== undefined && dur * fps / 2 > maxPairs) {
      parts.push(`note: clip exceeds the ${maxPairs}-pair window (${(maxPairs * 2 / fps).toFixed(0)}s @ ${fps}fps); use start_sec/duration_sec to inspect specific segments`);
    }
  }
  parts.push('visual only; no audio');
  return parts.join(' | ') + '.';
}

function refDedupeKey(ref) {
  return ref.preparedSha256 || `${ref.sha256}:${ref.startSec ?? ''}:${ref.durationSec ?? ''}`;
}

export async function rewrite(payload, refs, load, format = 'video_url', {maxAttached, capability} = {}) {
  if (!Array.isArray(payload?.messages)) return cleanVideoMarkers(payload);
  const envMax = parseNonNegativeNum(process.env.PI_VIDEO_MAX_ATTACHED, undefined);
  const limit = maxAttached ?? (envMax !== undefined ? envMax : 4); // NoTensorStrata: 4, not 2 - the serve has no per-request video COUNT limit (its caps are 64 pairs, 300 s, 64 MiB per video, a 256 MiB body); every eviction rewrites earlier history, which breaks the prompt-cache prefix and re-prefills the whole context (78-86 s on a 138K context, measured). 0 = unlimited

  // First pass: collect ordered unique refs so we know which are the newest `limit` videos. A video's rank
  // follows its MOST RECENT read - read again, it is the newest again, so "read again" can actually bring it
  // back. (Until 2026-12-21 the rank stayed at the first occurrence: with `limit` newer videos in the
  // history a re-read was omitted every time.) Every occurrence of an active video is attached, as before:
  // a video read again in a later turn appears in that turn too.
  const orderedKeys = [];
  const seenPass1 = new Set();
  for (const m of payload.messages) {
    if (m.role !== 'tool') continue;
    const ref = referenceForTool(m, refs);
    if (!ref) continue;
    const dk = refDedupeKey(ref);
    if (seenPass1.has(dk)) orderedKeys.splice(orderedKeys.indexOf(dk), 1);
    else seenPass1.add(dk);
    orderedKeys.push(dk);
  }
  const activeKeys = limit > 0 && orderedKeys.length > limit
    ? new Set(orderedKeys.slice(-limit))
    : new Set(orderedKeys);

  const messages = [];
  for (let i = 0; i < payload.messages.length; i++) {
    const m = payload.messages[i];
    messages.push(cleanToolMessage(m));
    if (m.role !== 'tool') continue;

    const group = [m];
    while (payload.messages[i + 1]?.role === 'tool') {
      group.push(payload.messages[++i]);
      messages.push(cleanToolMessage(group.at(-1)));
    }

    const content = [];
    const seen = new Set();
    for (const t of group) {
      const ref = referenceForTool(t, refs);
      if (!ref) continue;
      const dk = refDedupeKey(ref);
      if (seen.has(dk)) continue;
      seen.add(dk);

      if (!activeKeys.has(dk)) {
        content.push({
          type: 'text',
          text: `Earlier video ${ref.path} omitted to stay within the ${limit}-video per-request limit. Call read again if you need to re-inspect it.`,
        });
        continue;
      }

      content.push({type: 'text', text: describeVideoRef(ref, capability)});
      content.push(videoBlock(await load(ref), format));
    }

    if (content.length) {
      // Avoid consecutive user messages if the next message is already a user turn.
      const nextMsg = payload.messages[i + 1];
      if (nextMsg?.role === 'user') {
        i++;
        const nextContent = Array.isArray(nextMsg.content)
          ? nextMsg.content
          : [{type: 'text', text: String(nextMsg.content ?? '')}];
        messages.push({...nextMsg, content: [...content, ...nextContent]});
      } else {
        messages.push({role: 'user', content});
      }
    }
  }
  return cleanVideoMarkers({...payload, messages});
}
