import {execFile} from 'node:child_process';
import {dirname, join} from 'node:path';
import {promisify} from 'node:util';

const exec = promisify(execFile);

export function installHint(platform = process.platform) {
  if (platform === 'darwin') return 'Please install ffmpeg with: brew install ffmpeg';
  if (platform === 'win32') return 'Please install ffmpeg with: winget install Gyan.FFmpeg';
  return 'Please install ffmpeg using your package manager (Debian/Ubuntu: sudo apt install ffmpeg).';
}

export async function findFfmpeg({
  override = process.env.PI_VIDEO_FFMPEG,
  probe = path => exec(path, ['-version'], {timeout: 5000}),
  platform = process.platform,
} = {}) {
  const executable = override || 'ffmpeg';
  try {
    await probe(executable);
    return executable;
  } catch {
    throw new Error(
      `pi-video could not run ${override ? 'PI_VIDEO_FFMPEG' : 'ffmpeg on PATH'}. ` +
      `${installHint(platform)} Then restart pi so it receives the updated PATH, or set PI_VIDEO_FFMPEG to the executable.`
    );
  }
}

export async function findFfprobe({
  override = process.env.PI_VIDEO_FFPROBE,
  ffmpegPath = process.env.PI_VIDEO_FFMPEG,
  probe = path => exec(path, ['-version'], {timeout: 5000}),
} = {}) {
  const candidates = [];
  if (override) candidates.push(override);
  if (ffmpegPath && (ffmpegPath.includes('/') || ffmpegPath.includes('\\'))) {
    const ext = ffmpegPath.endsWith('.exe') ? '.exe' : '';
    candidates.push(join(dirname(ffmpegPath), `ffprobe${ext}`));
  }
  candidates.push('ffprobe');

  for (const bin of candidates) {
    try {
      await probe(bin);
      return bin;
    } catch {}
  }
  return undefined;
}

function parseRate(rate) {
  if (typeof rate !== 'string' || !rate.includes('/')) return undefined;
  const [n, d] = rate.split('/').map(Number);
  if (!Number.isFinite(n) || !Number.isFinite(d) || d <= 0 || n <= 0) return undefined;
  return n / d;
}

export async function probeVideo(filePath, {signal} = {}) {
  const ffprobe = await findFfprobe();
  if (!ffprobe) return undefined;
  try {
    const {stdout} = await exec(
      ffprobe,
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      {signal, timeout: 10000, maxBuffer: 2 * 1024 * 1024}
    );
    const info = JSON.parse(stdout);
    const streams = Array.isArray(info?.streams) ? info.streams : [];
    const video = streams.find(s => s.codec_type === 'video');
    const audio = streams.some(s => s.codec_type === 'audio');
    if (!video) return {hasVideo: false, hasAudio: audio};
    const durationRaw = Number(video.duration ?? info?.format?.duration);
    const duration = Number.isFinite(durationRaw) && durationRaw > 0 ? durationRaw : undefined;
    const fps = parseRate(video.avg_frame_rate) ?? parseRate(video.r_frame_rate);
    return {
      hasVideo: true,
      hasAudio: audio,
      codec: video.codec_name || undefined,
      width: Number(video.width) || undefined,
      height: Number(video.height) || undefined,
      duration,
      fps,
    };
  } catch {
    return undefined;
  }
}
