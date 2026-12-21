/** Video input capability, not video generation or image-only support. */

export function advertisedVideo(record) {
  if (!record || typeof record !== 'object') return undefined;
  const sources = [record, record.architecture, record.meta];
  let enabled = false;
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    if (typeof source.video_mode === 'string') {
      const vm = source.video_mode.toLowerCase();
      if (['off', 'disabled', 'none', 'false'].includes(vm)) return false;
      if (['native', 'frames', 'auto', 'pair', 'video_pair1'].includes(vm)) enabled = true;
    }
    if (source.video && typeof source.video === 'object') {
      if (source.video.enabled === false) return false;
      if (source.video.enabled === true) enabled = true;
    }
    for (const key of ['modalities', 'capabilities', 'input_modalities', 'inputModalities', 'input']) {
      const value = source[key];
      if (value?.video === false) return false;
      if (value?.video === true) enabled = true;
      if (Array.isArray(value) && value.some(item => String(item).toLowerCase() === 'video')) enabled = true;
    }
  }
  return enabled ? true : undefined;
}

function matches(record, id) {
  return record?.id === id || record?.name === id || record?.model === id || record?.aliases?.includes(id);
}

function declaredFormat(record) {
  const value = record?.video_input_format ?? record?.meta?.video_input_format ?? record?.video?.input_format;
  return ['input_video', 'video_url'].includes(value) ? value : undefined;
}

function positiveNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function extractVideoConfig(...records) {
  const out = {};
  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue;
    const sources = [rec, rec.meta, rec.video, rec.meta?.video];
    for (const s of sources) {
      if (!s || typeof s !== 'object') continue;
      if (!out.videoMode && typeof s.video_mode === 'string') out.videoMode = s.video_mode.toLowerCase();
      if (!out.videoMode && typeof s.mode === 'string' && ['native', 'frames', 'auto'].includes(s.mode.toLowerCase())) {
        out.videoMode = s.mode.toLowerCase();
      }
      out.fps ??= positiveNum(s.fps);
      out.maxPairs ??= positiveNum(s.max_pairs);
      out.maxFrames ??= positiveNum(s.max_frames);
      out.tokensPerPair ??= positiveNum(s.tokens_per_pair);
      out.maxEdge ??= positiveNum(s.max_edge ?? s.long_edge);
    }
  }
  return out;
}

/** Strata's /health carries the live video state: videos (bool), video_mode ("native"|"frames"|"off") and a
 *  human-readable video_frames line ("fps=2, long edge 768 px, at most 24 frames" - the 24 is the v1 FRAMES path's
 *  cap, not the native one; native caps temporal pairs, the serve's default being 64).  NoTensorStrata: the serve's
 *  /props has no video fields (only modalities.vision), so without this probe the Strata-aware path never ran. */
function strataHealthConfig(health) {
  if (!health || typeof health !== 'object') return undefined;
  const out = {};
  if (health.videos === false) out.disabled = true;
  if (typeof health.video_mode === 'string') {
    const vm = health.video_mode.toLowerCase();
    if (vm === 'off') out.disabled = true;
    else out.videoMode = vm;
  }
  if (typeof health.video_frames === 'string') {
    const fps = /fps\s*=\s*([0-9.]+)/.exec(health.video_frames);
    const edge = /long edge\s*([0-9]+)\s*px/.exec(health.video_frames);
    if (fps) out.fps ??= positiveNum(fps[1]);
    if (edge) out.maxEdge ??= positiveNum(edge[1]);
  }
  return Object.keys(out).length ? out : undefined;
}

function resolveEnvFormat() {
  const f = process.env.PI_VIDEO_FORMAT?.trim();
  return ['input_video', 'video_url'].includes(f) ? f : undefined;
}

/** Query only the selected model's endpoint; do not infer capabilities from names. */
export async function discoverVideo(model, {fetchJson = async url => {
  const response = await fetch(url, {signal: AbortSignal.timeout(5000), redirect: 'error'});
  if (!response.ok) throw new Error('Capability discovery failed');
  return response.json();
}} = {}) {
  if (!model || model.api !== 'openai-completions') {
    return {supported: false, reason: 'This API does not yet have a pi-video transport adapter. Select an OpenAI-compatible video model.'};
  }
  let base;
  try {
    base = new URL(model.baseUrl);
  } catch {
    return {supported: false, reason: 'The selected model has no valid endpoint URL.'};
  }
  if (!['http:', 'https:'].includes(base.protocol)) {
    return {supported: false, reason: 'Unsupported endpoint protocol.'};
  }
  base.search = '';
  base.hash = '';
  const root = base.href.replace(/\/$/, '');
  const originRoot = root.replace(/\/v1$/, '');
  const safeFetch = async url => { try { return await fetchJson(url); } catch { return undefined; } };

  const own = advertisedVideo(model);
  if (own === false) return {supported: false, reason: 'The selected model explicitly disables video input.'};

  // Probe /models, /props and /health concurrently to cut discovery latency.
  const [catalog, props, health] = await Promise.all([
    safeFetch(root + '/models'),
    safeFetch(originRoot + '/props'),
    safeFetch(originRoot + '/health'),
  ]);

  const entries = [
    ...(Array.isArray(catalog?.data) ? catalog.data : []),
    ...(Array.isArray(catalog?.models) ? catalog.models : []),
  ];
  let selected = entries.filter(entry => matches(entry, model.id));
  if (selected.length === 0 && entries.length === 1) selected = entries;

  if (selected.some(entry => advertisedVideo(entry) === false)) {
    return {supported: false, reason: 'The selected model endpoint explicitly disables video input.'};
  }

  const singleModelServer = entries.length <= 1;
  const propsMatches = Boolean(
    props &&
    (singleModelServer ||
      props.model_path === model.id ||
      props.model_alias === model.id ||
      selected.some(entry => matches(entry, props.model_path)))
  );
  const healthMatches = Boolean(health && (singleModelServer || health.model === model.id || typeof health.video_mode === 'string'));
  const healthCfg = healthMatches ? strataHealthConfig(health) : undefined;
  if (healthCfg?.disabled) {
    return {supported: false, reason: 'The selected server has video input disabled (its /health says so).'};
  }

  const videoCfg = extractVideoConfig(model, propsMatches ? props : undefined, ...selected);
  if (healthCfg) {
    videoCfg.videoMode ??= healthCfg.videoMode;
    videoCfg.fps ??= healthCfg.fps;
    videoCfg.maxEdge ??= healthCfg.maxEdge;
  }
  const envFormat = resolveEnvFormat();
  const explicitFormat = envFormat || declaredFormat(model) || (propsMatches ? declaredFormat(props) : undefined) || selected.map(declaredFormat).find(Boolean);

  if (propsMatches) {
    const propsAdv = advertisedVideo(props);
    if (propsAdv === false || props.modalities?.video === false) {
      return {supported: false, reason: 'The selected server has video input disabled.'};
    }
    if (propsAdv === true || props.modalities?.video === true) {
      // Strata exposes video_mode / video config and expects OpenAI video_url on Chat Completions;
      // vanilla llama.cpp /props without video_mode uses input_video.
      const isStrataNative = Boolean(videoCfg.videoMode || props.video);
      return {
        supported: true,
        format: explicitFormat || (isStrataNative ? 'video_url' : 'input_video'),
        source: isStrataNative ? 'strata-props' : 'props',
        ...videoCfg,
      };
    }
  }

  if (own === true || selected.some(entry => advertisedVideo(entry) === true)) {
    const isStrata = Boolean(videoCfg.videoMode);
    return {
      supported: true,
      format: explicitFormat || 'video_url',
      source: isStrata ? 'strata-health' : 'model',
      ...videoCfg,
    };
  }

  return {
    supported: false,
    reason: 'The selected model does not advertise video input. Its model metadata must include video in input_modalities, modalities, capabilities, video_mode, or input.',
  };
}

export function videoBlock(bytes, format) {
  const data = bytes.toString('base64');
  if (format === 'input_video') return {type: 'input_video', input_video: {data}};
  if (format === 'video_url') return {type: 'video_url', video_url: {url: `data:video/mp4;base64,${data}`}};
  throw new Error('Unsupported video transport format');
}
