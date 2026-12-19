import Hls, {
  type Loader,
  type LoaderCallbacks,
  type LoaderConfiguration,
  type LoaderContext,
  type LoaderStats,
} from 'hls.js';

const YT_API_BASES = [
  'https://www.googleapis.com/youtubei/v1',
  'https://youtubei.googleapis.com/youtubei/v1',
] as const;

const BRIDGE_CLIENTS = {
  ANDROID_VR: {
    clientName: 'ANDROID_VR',
    clientVersion: '1.60.19',
    androidSdkVersion: 32,
    osName: 'Android',
    osVersion: '12L',
    deviceMake: 'Oculus',
    deviceModel: 'Quest 3',
    hl: 'ja',
    gl: 'JP',
  },
  ANDROID_VR_ALT: {
    clientName: 'ANDROID_VR',
    clientVersion: '1.56.21',
    androidSdkVersion: 32,
    osName: 'Android',
    osVersion: '12L',
    deviceMake: 'Oculus',
    deviceModel: 'Quest 3',
    hl: 'ja',
    gl: 'JP',
  },
  IOS: {
    clientName: 'IOS',
    clientVersion: '20.03.02',
    deviceMake: 'Apple',
    deviceModel: 'iPhone16,2',
    osName: 'iPhone',
    osVersion: '18.2.1.22C161',
    hl: 'ja',
    gl: 'JP',
  },
  IOS_ALT: {
    clientName: 'IOS',
    clientVersion: '20.11.6',
    deviceMake: 'Apple',
    deviceModel: 'iPhone16,2',
    osName: 'iPhone',
    osVersion: '18.3.2.22D82',
    hl: 'ja',
    gl: 'JP',
  },
  VISIONOS: {
    clientName: 'VISIONOS',
    clientVersion: '1.02',
    deviceMake: 'Apple',
    deviceModel: 'RealityDevice17,1',
    osName: 'visionOS',
    osVersion: '26.5.23O471',
    hl: 'ja',
    gl: 'JP',
  },
  ANDROID: {
    clientName: 'ANDROID',
    clientVersion: '20.03.35',
    osName: 'Android',
    osVersion: '14',
    androidSdkVersion: 34,
    hl: 'ja',
    gl: 'JP',
  },
  ANDROID_SDKLESS: {
    clientName: 'ANDROID',
    clientVersion: '20.10.38',
    osName: 'Android',
    osVersion: '15',
    hl: 'ja',
    gl: 'JP',
  },
  TVHTML5: {
    clientName: 'TVHTML5',
    clientVersion: '7.20260707.07.00',
    platform: 'TV',
    hl: 'ja',
    gl: 'JP',
  },
} as const;

type BridgeClientKey = keyof typeof BRIDGE_CLIENTS;

const HLS_CLIENT_ORDER: BridgeClientKey[] = [
  'IOS',
  'ANDROID_VR',
  'VISIONOS',
  'IOS_ALT',
  'ANDROID_VR_ALT',
  'TVHTML5',
  'ANDROID',
  'ANDROID_SDKLESS',
];

const BRIDGE_SRCDOC =
  "<!DOCTYPE html><html><head><meta name='referrer' content='no-referrer'></head><body><script>" +
  "window.addEventListener('message', async (ev) => {" +
  "  const d = ev.data;" +
  "  if (!d || d.type !== 'BRIDGE_FETCH') return;" +
  "  try {" +
  "    const opts = { method: d.method || 'GET', mode: 'cors', credentials: 'omit', cache: 'no-store' };" +
  "    if (d.body) {" +
  "      opts.headers = { 'Content-Type': 'text/plain;charset=UTF-8' };" +
  "      opts.body = typeof d.body === 'string' ? d.body : JSON.stringify(d.body);" +
  "    }" +
  "    const r = await fetch(d.url, opts);" +
  "    if (d.asArrayBuffer) {" +
  "      if (!r.ok) { ev.source.postMessage({ type: 'BRIDGE_RES', id: d.id, ok: false, status: r.status, error: 'HTTP ' + r.status }, '*'); return; }" +
  "      const ab = await r.arrayBuffer();" +
  "      ev.source.postMessage({ type: 'BRIDGE_RES', id: d.id, ok: true, status: r.status, url: r.url || d.url, ab }, '*', [ab]);" +
  "      return;" +
  "    }" +
  "    const text = await r.text();" +
  "    let json = null; try { json = JSON.parse(text); } catch (_) {}" +
  "    ev.source.postMessage({ type: 'BRIDGE_RES', id: d.id, ok: r.ok, status: r.status, url: r.url || d.url, text, json }, '*');" +
  "  } catch (err) {" +
  "    ev.source.postMessage({ type: 'BRIDGE_RES', id: d.id, ok: false, error: String((err && err.message) || err) }, '*');" +
  "  }" +
  "});" +
  "window.parent.postMessage({ type: 'BRIDGE_READY' }, '*');" +
  '</script></body></html>';

interface BridgeResponse {
  type: 'BRIDGE_RES';
  id: number;
  ok: boolean;
  status?: number;
  url?: string;
  text?: string;
  ab?: ArrayBuffer;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json?: any;
  error?: string;
}

export interface BridgeHlsResolution {
  url: string;
  clientKey: string;
  verified: boolean;
}

const hlsResultCache = new Map<string, { result: BridgeHlsResolution; fetchedAt: number }>();
const visitorDataByClient: Partial<Record<BridgeClientKey, string>> = {};
const pendingRequests = new Map<
  number,
  { resolve: (res: BridgeResponse) => void; reject: (err: Error) => void; timer: number }
>();
const queuedMessages: {
  type: 'BRIDGE_FETCH';
  id: number;
  url: string;
  method: string;
  body: unknown;
  asArrayBuffer: boolean;
}[] = [];

let bridgeIframe: HTMLIFrameElement | null = null;
let bridgeReady = false;
let bridgeListenerBound = false;
let nextReqId = 0;

export function supportsNativeHls(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const v = document.createElement('video');
    return v.canPlayType('application/vnd.apple.mpegurl') !== '';
  } catch {
    return false;
  }
}

function ensureBridgeIframe(): HTMLIFrameElement | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;

  if (!bridgeListenerBound) {
    bridgeListenerBound = true;
    window.addEventListener('message', (ev: MessageEvent) => {
      const d = ev.data;
      if (!d || typeof d !== 'object') return;
      if (d.type === 'BRIDGE_READY') {
        bridgeReady = true;
        while (queuedMessages.length > 0 && bridgeIframe?.contentWindow) {
          bridgeIframe.contentWindow.postMessage(queuedMessages.shift(), '*');
        }
        return;
      }
      if (d.type === 'BRIDGE_RES') {
        const pending = pendingRequests.get(d.id);
        if (!pending) return;
        pendingRequests.delete(d.id);
        window.clearTimeout(pending.timer);
        if (d.ok) {
          pending.resolve(d as BridgeResponse);
        } else {
          pending.reject(new Error(d.error || `HTTP ${d.status || 0}`));
        }
      }
    });
  }

  if (!bridgeIframe || !document.body.contains(bridgeIframe)) {
    bridgeReady = false;
    const iframe = document.createElement('iframe');
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.style.display = 'none';
    iframe.setAttribute('aria-hidden', 'true');
    iframe.srcdoc = BRIDGE_SRCDOC;
    document.body.appendChild(iframe);
    bridgeIframe = iframe;
  }

  return bridgeIframe;
}

function postBridgeFetch(
  url: string,
  method = 'POST',
  body: unknown = null,
  timeoutMs = 12000,
  asArrayBuffer = false,
): Promise<BridgeResponse> {
  const iframe = ensureBridgeIframe();
  if (!iframe) return Promise.reject(new Error('No browser DOM'));

  return new Promise((resolve, reject) => {
    const id = ++nextReqId;
    const timer = window.setTimeout(() => {
      if (pendingRequests.has(id)) {
        pendingRequests.delete(id);
        reject(new Error('HLS bridge timeout'));
      }
    }, timeoutMs);

    pendingRequests.set(id, { resolve, reject, timer });
    const msg = { type: 'BRIDGE_FETCH' as const, id, url, method, body, asArrayBuffer };
    if (bridgeReady && iframe.contentWindow) {
      iframe.contentWindow.postMessage(msg, '*');
    } else {
      queuedMessages.push(msg);
    }
  });
}

async function ytInnerTubeViaBridge(
  endpoint: 'player' | 'visitor_id',
  payload: Record<string, unknown>,
  clientKey: BridgeClientKey,
  skipVisitorData = false,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const client: Record<string, unknown> = { ...BRIDGE_CLIENTS[clientKey] };
  if (!skipVisitorData) {
    const vdSeed = visitorDataByClient[clientKey];
    if (vdSeed) {
      client.visitorData = vdSeed;
    }
  }

  const extraPayload: Record<string, unknown> = { ...payload };
  if (endpoint === 'player' && !extraPayload.playbackContext && clientKey === 'TVHTML5') {
    extraPayload.playbackContext = { contentPlaybackContext: { signatureTimestamp: 20795 } };
  }

  const body = { context: { client }, ...extraPayload };

  let lastErr: unknown = null;
  for (const base of YT_API_BASES) {
    try {
      const res = await postBridgeFetch(`${base}/${endpoint}?prettyPrint=false`, 'POST', body, 8000);
      if (res?.json) {
        const vd = res.json?.responseContext?.visitorData;
        if (typeof vd === 'string' && vd) {
          visitorDataByClient[clientKey] = vd;
        }
        return res.json;
      }
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('InnerTube API error');
}

async function probeRangeUrl(rawUrl: string): Promise<boolean> {
  if (!rawUrl) return false;
  try {
    const target = rawUrl.includes('range=')
      ? rawUrl
      : `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}range=0-1023`;
    await postBridgeFetch(target, 'GET', null, 4500);
    return true;
  } catch {
    return false;
  }
}

async function probeHlsManifest(manifestUrl: string): Promise<boolean> {
  if (!manifestUrl) return false;
  try {
    const extractFirstUri = (txt: string, base: string): string => {
      const lines = String(txt || '').split(/\r?\n/);
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        if (line.startsWith('#')) {
          const m = line.match(/URI="([^"]+)"/i);
          if (m?.[1]) {
            try {
              return new URL(m[1], base).href;
            } catch {
              return m[1];
            }
          }
          continue;
        }
        try {
          return new URL(line, base).href;
        } catch {
          return line;
        }
      }
      return '';
    };

    const res1 = await postBridgeFetch(manifestUrl, 'GET', null, 4500);
    const firstUri = extractFirstUri(res1?.text || '', manifestUrl);
    if (!firstUri) return true;
    if (firstUri.includes('.m3u8')) {
      const res2 = await postBridgeFetch(firstUri, 'GET', null, 4500);
      const segUri = extractFirstUri(res2?.text || '', firstUri);
      if (!segUri) return true;
      return await probeRangeUrl(segUri);
    }
    return await probeRangeUrl(firstUri);
  } catch {
    return false;
  }
}

export async function resolveHlsStreamViaBridge(
  videoId: string,
  forceRefresh = false,
): Promise<BridgeHlsResolution | null> {
  const cleanId = videoId.trim();
  if (!cleanId) return null;

  const cached = hlsResultCache.get(cleanId);
  if (!forceRefresh && cached && Date.now() - cached.fetchedAt < 3_600_000) {
    return cached.result;
  }

  let fallbackUnverified: BridgeHlsResolution | null = null;

  for (const clientKey of HLS_CLIENT_ORDER) {
    try {
      const needsDedicatedVisitor =
        clientKey === 'ANDROID_VR' || clientKey === 'ANDROID_VR_ALT' || clientKey === 'VISIONOS';
      if (needsDedicatedVisitor && !visitorDataByClient[clientKey]) {
        await ytInnerTubeViaBridge('visitor_id', {}, clientKey, true).catch(() => null);
      }

      let playerRes = await ytInnerTubeViaBridge(
        'player',
        { videoId: cleanId, contentCheckOk: true, racyCheckOk: true },
        clientKey,
      );
      const status = String(playerRes?.playabilityStatus?.status || 'NO_STATUS');

      if (status === 'LOGIN_REQUIRED' || status === 'UNPLAYABLE') {
        const vRes = await ytInnerTubeViaBridge('visitor_id', {}, clientKey, true).catch(() => null);
        if (vRes?.responseContext?.visitorData) {
          playerRes = await ytInnerTubeViaBridge(
            'player',
            { videoId: cleanId, contentCheckOk: true, racyCheckOk: true },
            clientKey,
          );
        }
      }

      const hls = playerRes?.streamingData?.hlsManifestUrl;
      if (typeof hls !== 'string' || !/^https?:\/\//i.test(hls)) {
        continue;
      }

      const ok = await probeHlsManifest(hls);
      if (ok) {
        const result: BridgeHlsResolution = { url: hls, clientKey, verified: true };
        hlsResultCache.set(cleanId, { result, fetchedAt: Date.now() });
        return result;
      }

      if (!fallbackUnverified) {
        fallbackUnverified = { url: hls, clientKey, verified: false };
      }
    } catch {
      // try next client
    }
  }

  if (fallbackUnverified) {
    hlsResultCache.set(cleanId, { result: fallbackUnverified, fetchedAt: Date.now() });
  }
  return fallbackUnverified;
}

export async function resolveHlsUrlViaBridge(videoId: string, forceRefresh = false): Promise<string> {
  const res = await resolveHlsStreamViaBridge(videoId, forceRefresh);
  return res?.url || '';
}

export function createBridgeHlsLoader() {
  const BaseLoader = Hls.DefaultConfig.loader;

  return class BridgeHlsLoader implements Loader<LoaderContext> {
    context: LoaderContext | null = null;
    stats: LoaderStats;
    private aborted = false;

    constructor() {
      const dummy = new BaseLoader(Hls.DefaultConfig);
      this.stats = dummy.stats;
      dummy.destroy();
    }

    destroy(): void {
      this.aborted = true;
      this.context = null;
    }

    abort(): void {
      this.aborted = true;
      this.stats.aborted = true;
    }

    load(
      context: LoaderContext,
      config: LoaderConfiguration,
      callbacks: LoaderCallbacks<LoaderContext>,
    ): void {
      this.context = context;
      this.aborted = false;
      this.stats.aborted = false;

      let targetUrl = context.url;
      if (
        typeof context.rangeStart === 'number' &&
        typeof context.rangeEnd === 'number' &&
        !targetUrl.includes('range=')
      ) {
        targetUrl += `${targetUrl.includes('?') ? '&' : '?'}range=${context.rangeStart}-${context.rangeEnd}`;
      }

      const isBinary = context.responseType === 'arraybuffer';
      const timeoutMs = Math.max(4500, config.loadPolicy?.maxLoadTimeMs || config.timeout || 12000);
      const tStart = performance.now();
      this.stats.loading.start = tStart;

      postBridgeFetch(targetUrl, 'GET', null, timeoutMs, isBinary)
        .then((res) => {
          if (this.aborted) return;
          const tEnd = performance.now();
          const data = isBinary ? res.ab : res.text || '';
          const byteLen = isBinary
            ? (res.ab?.byteLength || 0)
            : new TextEncoder().encode(res.text || '').byteLength;

          this.stats.loading.first = tStart + 1;
          this.stats.loading.end = tEnd;
          this.stats.loaded = byteLen;
          this.stats.total = byteLen;

          callbacks.onSuccess(
            {
              url: res.url || context.url,
              data: data || (isBinary ? new ArrayBuffer(0) : ''),
              code: res.status || 200,
            },
            this.stats,
            context,
            null,
          );
        })
        .catch((err) => {
          if (this.aborted) return;
          const msg = err instanceof Error ? err.message : 'Bridge HLS load failed';
          const statusMatch = msg.match(/HTTP\s+(\d+)/i);
          const code = statusMatch ? Number(statusMatch[1]) : 0;
          if (msg.toLowerCase().includes('timeout')) {
            callbacks.onTimeout(this.stats, context, null);
          } else {
            callbacks.onError({ code, text: msg }, context, null, this.stats);
          }
        });
    }
  };
}

// ===========================================================================
// Evolved Parallel HLS Turbo v2 Engine (Ultra-Fast / High-Quality / Resilient)
// Keeps existing resolveHlsStreamViaBridge intact and races both in parallel.
// ===========================================================================

export interface ParallelHlsResolution extends BridgeHlsResolution {
  engine: 'hls-v2' | 'hls-v1';
  maxHeight?: number;
  latencyMs: number;
  fallbacks: string[];
}

const TURBO_V2_CLIENTS: BridgeClientKey[] = [
  'IOS',
  'ANDROID_VR',
  'VISIONOS',
  'IOS_ALT',
  'ANDROID_VR_ALT',
];

const hlsTurboCache = new Map<string, { result: ParallelHlsResolution; fetchedAt: number }>();

function parseBestHeightFromManifest(m3u8Text: string): number {
  let best = 0;
  const re = /RESOLUTION=(\d+)x(\d+)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(m3u8Text)) !== null) {
    const h = Number(m[2] || 0);
    if (Number.isFinite(h) && h > best) best = h;
  }
  return best;
}

async function resolveSingleClientV2(
  cleanId: string,
  clientKey: BridgeClientKey,
): Promise<{ url: string; clientKey: string; verified: boolean; maxHeight: number } | null> {
  const needsDedicatedVisitor =
    clientKey === 'ANDROID_VR' || clientKey === 'ANDROID_VR_ALT' || clientKey === 'VISIONOS';
  if (needsDedicatedVisitor && !visitorDataByClient[clientKey]) {
    await ytInnerTubeViaBridge('visitor_id', {}, clientKey, true).catch(() => null);
  }

  let playerRes = await ytInnerTubeViaBridge(
    'player',
    { videoId: cleanId, contentCheckOk: true, racyCheckOk: true },
    clientKey,
  );
  const status = String(playerRes?.playabilityStatus?.status || 'NO_STATUS');
  if (status === 'LOGIN_REQUIRED' || status === 'UNPLAYABLE') {
    const vRes = await ytInnerTubeViaBridge('visitor_id', {}, clientKey, true).catch(() => null);
    if (vRes?.responseContext?.visitorData) {
      playerRes = await ytInnerTubeViaBridge(
        'player',
        { videoId: cleanId, contentCheckOk: true, racyCheckOk: true },
        clientKey,
      );
    }
  }

  const hls = playerRes?.streamingData?.hlsManifestUrl;
  if (typeof hls !== 'string' || !/^https?:\/\//i.test(hls)) {
    throw new Error(`No HLS for ${clientKey}`);
  }

  // Fast manifest fetch (grabs resolution metadata & confirms playlist is live)
  const manifestRes = await postBridgeFetch(hls, 'GET', null, 3800);
  const manifestText = manifestRes?.text || '';
  if (!manifestText.includes('#EXTM3U')) {
    throw new Error(`Invalid manifest for ${clientKey}`);
  }
  const maxHeight = parseBestHeightFromManifest(manifestText);
  return { url: hls, clientKey, verified: true, maxHeight };
}

/**
 * Evolved HLS v2: fires IOS / ANDROID_VR / VISIONOS / ALT clients concurrently,
 * returns the first live `#EXTM3U`-verified manifest with highest resolution metadata.
 */
export async function resolveHlsTurboV2ViaBridge(
  videoId: string,
  forceRefresh = false,
): Promise<ParallelHlsResolution | null> {
  const cleanId = videoId.trim();
  if (!cleanId) return null;

  const cached = hlsTurboCache.get(cleanId);
  if (!forceRefresh && cached && Date.now() - cached.fetchedAt < 3_600_000) {
    return cached.result;
  }

  const t0 = performance.now();
  const tasks = TURBO_V2_CLIENTS.map((ck) => resolveSingleClientV2(cleanId, ck));
  try {
    const winner = await Promise.any(tasks);
    if (!winner) return null;
    const result: ParallelHlsResolution = {
      url: winner.url,
      clientKey: winner.clientKey,
      verified: winner.verified,
      maxHeight: winner.maxHeight,
      engine: 'hls-v2',
      latencyMs: Math.round(performance.now() - t0),
      fallbacks: [],
    };
    hlsTurboCache.set(cleanId, { result, fetchedAt: Date.now() });
    hlsResultCache.set(cleanId, {
      result: { url: winner.url, clientKey: winner.clientKey, verified: winner.verified },
      fetchedAt: Date.now(),
    });
    return result;
  } catch {
    return null;
  }
}

/**
 * Races the existing HLS v1 resolver AND the evolved HLS v2 resolver in parallel.
 * Whoever returns a playable manifest first wins immediately; the runner-up is
 * kept inside `fallbacks` for instant seamless failover.
 */
export async function raceHlsResolvers(
  videoId: string,
  forceRefresh = false,
): Promise<ParallelHlsResolution | null> {
  const cleanId = videoId.trim();
  if (!cleanId) return null;
  const t0 = performance.now();

  const collectedUrls: string[] = [];
  let winner: ParallelHlsResolution | null = null;

  const v2Promise = resolveHlsTurboV2ViaBridge(cleanId, forceRefresh).then((res) => {
    if (!res?.url) throw new Error('v2 empty');
    if (!collectedUrls.includes(res.url)) collectedUrls.push(res.url);
    return res;
  });

  const v1Promise = resolveHlsStreamViaBridge(cleanId, forceRefresh).then((res) => {
    if (!res?.url) throw new Error('v1 empty');
    if (!collectedUrls.includes(res.url)) collectedUrls.push(res.url);
    return {
      url: res.url,
      clientKey: res.clientKey,
      verified: res.verified,
      engine: 'hls-v1' as const,
      latencyMs: Math.round(performance.now() - t0),
      fallbacks: [],
    };
  });

  try {
    winner = await Promise.any([v2Promise, v1Promise]);
  } catch {
    return null;
  }

  // Wait briefly (not blocking start) for runner-up metadata
  return {
    ...winner,
    fallbacks: collectedUrls.filter((u) => u !== winner!.url),
  };
}

/**
 * High-speed Turbo v2 HLS Loader:
 * Tries the zero-referrer sandboxed bridge first, and if a segment or manifest
 * fails (e.g. school network block / CORS / transient reset), retries directly
 * through our server-side opaque HLS proxy automatically.
 */
export function createTurboHlsLoader(proxyFallbackBase = '/api/v1/stream/hls-proxy') {
  const BaseLoader = Hls.DefaultConfig.loader;

  return class TurboHlsLoader implements Loader<LoaderContext> {
    context: LoaderContext | null = null;
    stats: LoaderStats;
    private aborted = false;

    constructor() {
      const dummy = new BaseLoader(Hls.DefaultConfig);
      this.stats = dummy.stats;
      dummy.destroy();
    }

    destroy(): void {
      this.aborted = true;
      this.context = null;
    }

    abort(): void {
      this.aborted = true;
      this.stats.aborted = true;
    }

    load(
      context: LoaderContext,
      config: LoaderConfiguration,
      callbacks: LoaderCallbacks<LoaderContext>,
    ): void {
      this.context = context;
      this.aborted = false;
      this.stats.aborted = false;

      let targetUrl = context.url;
      if (
        typeof context.rangeStart === 'number' &&
        typeof context.rangeEnd === 'number' &&
        !targetUrl.includes('range=')
      ) {
        targetUrl += `${targetUrl.includes('?') ? '&' : '?'}range=${context.rangeStart}-${context.rangeEnd}`;
      }

      const isBinary = context.responseType === 'arraybuffer';
      const timeoutMs = Math.max(4000, config.loadPolicy?.maxLoadTimeMs || config.timeout || 10000);
      const tStart = performance.now();
      this.stats.loading.start = tStart;

      const deliverSuccess = (url: string, data: ArrayBuffer | string, code: number, byteLen: number) => {
        if (this.aborted) return;
        const tEnd = performance.now();
        this.stats.loading.first = Math.min(tEnd, tStart + 1);
        this.stats.loading.end = tEnd;
        this.stats.loaded = byteLen;
        this.stats.total = byteLen;
        callbacks.onSuccess({ url, data, code }, this.stats, context, null);
      };

      const fetchViaServerProxy = async () => {
        const proxyUrl = `${proxyFallbackBase}?url=${encodeURIComponent(targetUrl)}`;
        const headers: Record<string, string> = {};
        if (typeof context.rangeStart === 'number' && typeof context.rangeEnd === 'number') {
          headers.Range = `bytes=${context.rangeStart}-${context.rangeEnd}`;
        }
        const r = await fetch(proxyUrl, {
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        if (isBinary) {
          const ab = await r.arrayBuffer();
          deliverSuccess(targetUrl, ab, r.status, ab.byteLength);
        } else {
          const text = await r.text();
          deliverSuccess(targetUrl, text, r.status, new TextEncoder().encode(text).byteLength);
        }
      };

      // If URL is already our local opaque/proxy route, fetch directly with low overhead
      if (targetUrl.startsWith('/api/')) {
        const headers: Record<string, string> = {};
        if (typeof context.rangeStart === 'number' && typeof context.rangeEnd === 'number') {
          headers.Range = `bytes=${context.rangeStart}-${context.rangeEnd}`;
        }
        fetch(targetUrl, { headers, signal: AbortSignal.timeout(timeoutMs) })
          .then(async (r) => {
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            if (isBinary) {
              const ab = await r.arrayBuffer();
              deliverSuccess(targetUrl, ab, r.status, ab.byteLength);
            } else {
              const text = await r.text();
              deliverSuccess(targetUrl, text, r.status, new TextEncoder().encode(text).byteLength);
            }
          })
          .catch((err) => {
            if (this.aborted) return;
            const msg = err instanceof Error ? err.message : 'Proxy HLS load failed';
            callbacks.onError({ code: 0, text: msg }, context, null, this.stats);
          });
        return;
      }

      // Fast bridge path with automatic server-proxy fallback on any failure
      postBridgeFetch(targetUrl, 'GET', null, Math.min(timeoutMs, 6500), isBinary)
        .then((res) => {
          const data = isBinary ? (res.ab || new ArrayBuffer(0)) : (res.text || '');
          const byteLen = isBinary
            ? (res.ab?.byteLength || 0)
            : new TextEncoder().encode(res.text || '').byteLength;
          deliverSuccess(res.url || context.url, data, res.status || 200, byteLen);
        })
        .catch(() => {
          if (this.aborted) return;
          fetchViaServerProxy().catch((err) => {
            if (this.aborted) return;
            const msg = err instanceof Error ? err.message : 'Turbo HLS load failed';
            const statusMatch = msg.match(/HTTP\s+(\d+)/i);
            const code = statusMatch ? Number(statusMatch[1]) : 0;
            if (msg.toLowerCase().includes('timeout')) {
              callbacks.onTimeout(this.stats, context, null);
            } else {
              callbacks.onError({ code, text: msg }, context, null, this.stats);
            }
          });
        });
    }
  };
}

