import {prepareVideoContext, omitVideos, cleanVideoMarkers} from './attachments.mjs';
import {createReadToolDefinition, type ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {isVideo, filePath, makeRef, prepare, loadPreparedBytes, describeVideoRef, rewrite} from './core.mjs';
import {discoverVideo} from './capabilities.mjs';
import {findFfmpeg, findFfprobe} from './ffmpeg.mjs';

const CAPABILITY_TTL_MS = 30_000;

export default function(pi: ExtensionAPI) {
  const builtin = createReadToolDefinition(process.cwd());
  let refs = new Map();
  let controller = new AbortController();
  const capCache = new Map<string, {expiresAt: number; value: any}>();

  pi.on('session_shutdown', () => {
    controller.abort();
    controller = new AbortController();
    refs.clear();
    capCache.clear();
  });
  pi.on('agent_end', () => {
    controller.abort();
    controller = new AbortController();
  });
  pi.on('session_start', async (_event, ctx) => {
    capCache.clear();
    try {
      await findFfmpeg();
      const ffprobe = await findFfprobe();
      if (!ffprobe) ctx.ui.notify('pi-video: ffprobe not found; duration/slice metadata will be limited.', 'warning');
    } catch (error) {
      ctx.ui.notify((error as Error).message, 'warning');
    }
  });

  async function route(ctx: any, {bypassCache = false} = {}) {
    const model = ctx.model;
    if (!model) return {supported: false, reason: 'Select a model before reading video.'};
    if (model.api !== 'openai-completions') return discoverVideo(model);

    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    const active = {...model, baseUrl: auth.ok && auth.baseUrl ? auth.baseUrl : model.baseUrl};
    const cacheKey = `${active.api}|${active.baseUrl ?? ''}|${active.id ?? ''}`;
    const now = Date.now();
    if (!bypassCache) {
      const hit = capCache.get(cacheKey);
      if (hit && hit.expiresAt > now) return hit.value;
    }

    const headers = new Headers();
    const deletedHeaders = new Set<string>();
    for (const source of [model.headers, auth.ok ? auth.headers : undefined]) {
      for (const [key, value] of Object.entries(source || {})) {
        if (value === null) {
          headers.delete(key);
          deletedHeaders.add(key.toLowerCase());
        } else if (typeof value === 'string') {
          headers.set(key, value);
          deletedHeaders.delete(key.toLowerCase());
        }
      }
    }
    if (auth.ok && auth.apiKey && !headers.has('Authorization') && !deletedHeaders.has('authorization')) {
      headers.set('Authorization', `Bearer ${auth.apiKey}`);
    }

    const result = await discoverVideo(active, {
      fetchJson: async (url: string) => {
        const response = await fetch(url, {headers, redirect: 'error', signal: AbortSignal.timeout(5000)});
        if (!response.ok) throw new Error(`Capability discovery failed (${response.status})`);
        return response.json();
      },
    });
    // Cache successful discoveries for 30s; don't cache transient failures if server just booted.
    if (result.supported) capCache.set(cacheKey, {expiresAt: now + CAPABILITY_TTL_MS, value: result});
    return result;
  }

  // Extend builtin read parameters cleanly with optional video time-slicing fields.
  const baseParams = builtin.parameters as any;
  const extendedParameters = baseParams?.properties
    ? {
        ...baseParams,
        properties: {
          ...baseParams.properties,
          start_sec: {
            type: 'number',
            description: 'Video only: start timestamp in seconds for slicing long recordings.',
          },
          duration_sec: {
            type: 'number',
            description: 'Video only: clip duration in seconds (e.g. 60 for full 2 fps native temporal detail within Strata\'s 64-pair window).',
          },
        },
      }
    : builtin.parameters;

  pi.registerTool({
    ...builtin,
    parameters: extendedParameters,
    description:
      builtin.description +
      ' Also read local video/animated files (mp4/mov/webm/mkv/avi/flv/wmv/mpg/ts/3gp/ogv/rmvb/vob/gif/apng/webp and other ffmpeg-decodable containers) directly when the selected model advertises video input. ' +
      'For long videos, pass start_sec and duration_sec to inspect a segment at full 2 fps native temporal resolution (up to 64 temporal pairs = 128 frames per clip). No audio.',
    async execute(id, params: any, signal, onUpdate, ctx) {
      if (!isVideo(params.path)) {
        if (params.start_sec !== undefined || params.duration_sec !== undefined) {
          throw Error('start_sec/duration_sec only apply to video files.');
        }
        return builtin.execute(id, params, signal, onUpdate, ctx);
      }
      if (params.offset !== undefined || params.limit !== undefined) {
        throw Error('Line offset/limit do not apply to video. Use start_sec and duration_sec instead.');
      }

      const capability = await route(ctx, {bypassCache: true});
      if (!capability.supported) throw Error(capability.reason);

      const resolved = filePath(params.path, ctx.cwd);
      onUpdate?.({content: [{type: 'text', text: 'Probing and hashing video…'}]});
      const ref = await makeRef(resolved, signal, {
        startSec: params.start_sec,
        durationSec: params.duration_sec,
      });

      const modeLabel = capability.videoMode ? `${capability.videoMode} video` : 'video';
      onUpdate?.({
        content: [{
          type: 'text',
          text: `Preparing ${modeLabel} (${capability.maxEdge || 768}px @ ${capability.fps || 2}fps)…`,
        }],
      });
      await prepare(ref, signal, capability);

      const summary = describeVideoRef(ref, capability);
      return {
        content: [{type: 'text', text: `${summary} Native video will be attached to the next request.`}],
        details: {piVideo: ref},
      };
    },
  });

  pi.on('context', async event => {
    const prepared = prepareVideoContext(event.messages);
    refs = prepared.refs;
    return {messages: prepared.messages};
  });

  pi.on('before_provider_request', async (event, ctx) => {
    const requestRefs = refs;
    if (!requestRefs.size) return cleanVideoMarkers(event.payload);
    try {
      const capability = await route(ctx);
      if (!capability.supported) {
        return omitVideos(event.payload, requestRefs, capability.reason);
      }
      return await rewrite(
        event.payload,
        requestRefs,
        async (ref: any) => loadPreparedBytes(ref, controller.signal, capability),
        capability.format,
        {capability}
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      // The raw message can carry an endpoint, a header value or a credential: it goes to the UI, never into
      // the request. The model gets the generic sentence only (fixed 2026-12-21).
      ctx.ui?.notify?.(`pi-video attach failed: ${msg}`, 'warning');
      return omitVideos(
        event.payload,
        requestRefs,
        'Video could not be attached. Read the file again and check ffmpeg and the selected model configuration.'
      );
    }
  });
}
