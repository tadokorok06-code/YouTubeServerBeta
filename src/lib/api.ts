import type { ApiProbeResult, ImageProxyCdn, VideoResponse } from '../types/invidious';
import { loadAppSettings } from './appSettings';

function extractFirstJsonBlock(raw: string): string | null {
  const start = raw.search(/[\[{]/);
  if (start < 0) return null;
  const openCh = raw[start];
  const closeCh = openCh === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === openCh) {
      depth++;
    } else if (ch === closeCh) {
      depth--;
      if (depth === 0) {
        return raw.slice(start, i + 1);
      }
    }
  }
  return null;
}

export function safeParseJson<T = unknown>(rawText: string, statusHint?: number): T {
  const trimmed = (rawText || '').trim().replace(/^\uFEFF/, '');
  if (!trimmed) {
    throw new Error(`Empty JSON response${statusHint ? ` (${statusHint})` : ''}`);
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const extracted = extractFirstJsonBlock(trimmed);
    if (extracted) {
      try {
        return JSON.parse(extracted) as T;
      } catch {
        // fall through
      }
    }
    throw new Error(`Invalid JSON response${statusHint ? ` (${statusHint})` : ''}`);
  }
}

export async function safeResponseJson<T = unknown>(res: Response): Promise<T> {
  const text = await res.text();
  return safeParseJson<T>(text, res.status);
}

export async function probeApi<T>(
  path: string,
  init?: RequestInit,
): Promise<ApiProbeResult<T>> {
  const t0 = performance.now();
  const res = await fetch(path, init);
  const text = await res.text();
  const clientMs = Math.round((performance.now() - t0) * 100) / 100;

  const serverTimeHeader = res.headers.get('X-Response-Time');
  const parsedServerMs = serverTimeHeader
    ? parseFloat(serverTimeHeader.replace(/ms$/i, ''))
    : NaN;

  const latencyMs = Number.isFinite(parsedServerMs) ? parsedServerMs : clientMs;
  const cacheStatus = res.headers.get('X-Cache') || 'NONE';
  const upstreamNode = res.headers.get('X-Upstream-Node') || 'kurostream-edge';
  const payloadBytes = new Blob([text]).size;

  const data = safeParseJson<T>(text, res.status);

  if (!res.ok) {
    const errMsg =
      typeof data === 'object' && data !== null && 'error' in data
        ? String((data as { error?: unknown }).error)
        : `HTTP ${res.status}`;
    throw new Error(errMsg);
  }

  return {
    data,
    status: res.status,
    latencyMs,
    cacheStatus,
    upstreamNode,
    payloadBytes,
  };
}

const clientVideoCache = new Map<
  string,
  { result: ApiProbeResult<VideoResponse>; cachedAt: number }
>();
const inflightVideoRequests = new Map<string, Promise<ApiProbeResult<VideoResponse>>>();
const CLIENT_VIDEO_TTL_MS = 180_000;

export function updateClientVideoCache(videoId: string, data: VideoResponse, upstreamNode?: string): void {
  const existing = clientVideoCache.get(videoId);
  clientVideoCache.set(videoId, {
    cachedAt: Date.now(),
    result: {
      data,
      status: 200,
      latencyMs: existing?.result.latencyMs ?? 1,
      cacheStatus: 'HIT',
      upstreamNode: upstreamNode || existing?.result.upstreamNode || 'kurostream-edge',
      payloadBytes: existing?.result.payloadBytes ?? 0,
    },
  });
}

export function prefetchVideo(videoId: string): void {
  if (!videoId) return;
  const cached = clientVideoCache.get(videoId);
  if (cached && Date.now() - cached.cachedAt < CLIENT_VIDEO_TTL_MS) return;
  if (inflightVideoRequests.has(videoId)) return;

  const p = probeApi<VideoResponse>(`/api/v1/videos/${encodeURIComponent(videoId)}`, {
    priority: 'low' as RequestPriority,
  })
    .then((res) => {
      clientVideoCache.set(videoId, { result: res, cachedAt: Date.now() });
      return res;
    })
    .finally(() => {
      inflightVideoRequests.delete(videoId);
    });

  inflightVideoRequests.set(videoId, p);
  p.catch(() => {});
}

export function preloadNextVideos(videoIds: string[]): void {
  const unique = [...new Set(videoIds.filter(Boolean))].slice(0, 3);
  unique.forEach((id, idx) => {
    window.setTimeout(() => {
      prefetchVideo(id);
      const img = new Image();
      img.referrerPolicy = 'no-referrer';
      img.src = `/api/v1/thumbnail/${encodeURIComponent(id)}/hqdefault`;
    }, idx * 120);
  });
}

export async function fetchVideoCached(videoId: string, refresh = false): Promise<ApiProbeResult<VideoResponse>> {
  if (!refresh) {
    const cached = clientVideoCache.get(videoId);
    if (cached && Date.now() - cached.cachedAt < CLIENT_VIDEO_TTL_MS) {
      return {
        ...cached.result,
        latencyMs: 0.4,
        cacheStatus: 'HIT',
      };
    }
    const inflight = inflightVideoRequests.get(videoId);
    if (inflight) {
      return inflight;
    }
  } else {
    clientVideoCache.delete(videoId);
  }

  const qs = refresh ? '?refresh=true' : '';
  const p = probeApi<VideoResponse>(`/api/v1/videos/${encodeURIComponent(videoId)}${qs}`)
    .then((res) => {
      clientVideoCache.set(videoId, { result: res, cachedAt: Date.now() });
      return res;
    })
    .finally(() => {
      inflightVideoRequests.delete(videoId);
    });

  if (!refresh) {
    inflightVideoRequests.set(videoId, p);
  }
  return p;
}

export function formatDuration(seconds: number): string {
  if (!seconds || seconds <= 0) return 'LIVE';
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatCompactNumber(num: number): string {
  if (!num || num <= 0) return '0';
  if (num >= 1_000_000_000) return `${(num / 1_000_000_000).toFixed(1)}B`;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return num.toLocaleString();
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function extractVideoId(input: string): string {
  const trimmed = input.trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;
  try {
    const u = new URL(trimmed);
    if (u.searchParams.has('v')) return u.searchParams.get('v') || trimmed;
    if (u.hostname.includes('youtu.be')) return u.pathname.replace(/^\//, '').split('/')[0] || trimmed;
    const embedMatch = u.pathname.match(/\/(?:embed|shorts|v)\/([a-zA-Z0-9_-]{11})/);
    if (embedMatch) return embedMatch[1];
  } catch {
    // not a URL
  }
  return trimmed;
}

// Keep existing exports untouched above...
export const IMAGE_PROXY_CDN_ORDER: ImageProxyCdn[] = [
  'local',
  'wsrv',
  'wp',
  'weserv',
  'wp2',
  'ddg',
];

export const IMAGE_PROXY_CDN_LIST: { id: ImageProxyCdn; label: string }[] = [
  { id: 'local', label: '独自' },
  { id: 'wsrv', label: 'wsrv.nl' },
  { id: 'wp', label: 'i0.wp.com' },
  { id: 'weserv', label: 'weserv.nl' },
  { id: 'wp2', label: 'i2.wp.com' },
  { id: 'ddg', label: 'DDG画像' },
];

export function buildCdnImageProxyUrl(rawUrl: string, cdn: ImageProxyCdn): string {
  const clean = rawUrl.trim();
  if (!clean) return '';
  if (cdn === 'wsrv') {
    return `https://wsrv.nl/?url=${encodeURIComponent(clean)}&n=-1`;
  }
  if (cdn === 'weserv') {
    return `https://images.weserv.nl/?url=${encodeURIComponent(clean)}&n=-1`;
  }
  if (cdn === 'wp') {
    const withoutProto = clean.replace(/^https?:\/\//i, '');
    return `https://i0.wp.com/${withoutProto}`;
  }
  if (cdn === 'wp2') {
    const withoutProto = clean.replace(/^https?:\/\//i, '');
    return `https://i2.wp.com/${withoutProto}`;
  }
  if (cdn === 'ddg') {
    return `https://external-content.duckduckgo.com/iu/?u=${encodeURIComponent(clean)}`;
  }
  return clean;
}

export function unwrapImageProxyTarget(maybeProxied: string): string {
  if (!maybeProxied.startsWith('/api/')) return maybeProxied;
  try {
    const u = new URL(maybeProxied, 'http://localhost');
    const inner = u.searchParams.get('url');
    return inner || maybeProxied;
  } catch {
    return maybeProxied;
  }
}

export function toProxyImageUrl(
  rawUrl?: string,
  serverNum: 1 | 2 | 3 | 4 | 5 = 2,
  cdnOverride?: ImageProxyCdn,
): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
    return trimmed;
  }

  const cdn = cdnOverride ?? loadAppSettings().imageProxyCdn;

  if (trimmed.startsWith('/api/m/')) {
    return trimmed;
  }

  if (trimmed.startsWith('/api/pixiv/image-proxy') || trimmed.startsWith('/api/manga/image-proxy')) {
    try {
      const parsed = new URL(trimmed, 'http://localhost');
      const targetUrl = parsed.searchParams.get('url');
      if (targetUrl && cdn !== 'local') {
        parsed.searchParams.set('cdn', cdn);
        return `${parsed.pathname}?${parsed.searchParams.toString()}`;
      }
      if (cdn === 'local') {
        parsed.searchParams.delete('cdn');
        return `${parsed.pathname}?${parsed.searchParams.toString()}`;
      }
    } catch {
      // keep trimmed
    }
    return trimmed;
  }

  if (trimmed.startsWith('/api/')) {
    return trimmed;
  }

  const normalized = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
  if (!/^https?:\/\//i.test(normalized)) return trimmed;
  try {
    const u = new URL(normalized);
    const host = u.hostname.toLowerCase();
    if (
      host.endsWith('ytimg.com') ||
      host.endsWith('ggpht.com') ||
      host.endsWith('googleusercontent.com')
    ) {
      return `/api/v1/media-proxy?url=${encodeURIComponent(normalized)}`;
    }
    if (host.endsWith('pximg.net') || host.endsWith('donmai.us') || host.endsWith('yande.re')) {
      const cdnParam = cdn !== 'local' ? `&cdn=${cdn}` : '';
      return `/api/pixiv/image-proxy?url=${encodeURIComponent(normalized)}${cdnParam}`;
    }
    if (
      host.endsWith('momon-ga.com') ||
      host.endsWith('momon-ga.la') ||
      host.endsWith('momon-ga.me') ||
      host.endsWith('ddd-smart.net') ||
      host.endsWith('rawkuma.net') ||
      host.endsWith('rawkuma.com')
    ) {
      const cdnParam = cdn !== 'local' ? `&cdn=${cdn}` : '';
      return `/api/manga/image-proxy?url=${encodeURIComponent(normalized)}${cdnParam}`;
    }
    if (host.endsWith('scratch.mit.edu') || host.endsWith('turbowarp.org')) {
      return `/api/scratch/asset-proxy?url=${encodeURIComponent(normalized)}`;
    }
    return `/api/proxy/asset?srv=${serverNum}&url=${encodeURIComponent(normalized)}`;
  } catch {
    return trimmed;
  }
}

export function toServerProxiedImageUrl(
  rawUrl?: string,
  cdn: ImageProxyCdn = loadAppSettings().imageProxyCdn,
  serverNum: 1 | 2 | 3 | 4 | 5 = 2,
): string {
  if (!rawUrl) return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('data:') || trimmed.startsWith('blob:') || trimmed.startsWith('/api/m/')) return trimmed;
  if (trimmed.startsWith('/api/manga/image-proxy') || trimmed.startsWith('/api/pixiv/image-proxy')) {
    return toProxyImageUrl(trimmed, serverNum, cdn);
  }
  if (trimmed.startsWith('/api/')) return trimmed;
  return toProxyImageUrl(trimmed, serverNum, cdn);
}

export function nextOpaqueImageFallbackUrl(currentSrc: string): string | null {
  if (!currentSrc || !currentSrc.startsWith('/api/m/')) return null;
  const basePath = currentSrc.split('?')[0];
  const m = currentSrc.match(/[?&]fb=(\d+)/);
  const currentFb = m ? Number(m[1]) : 0;
  if (currentFb >= 3) return null;
  return `${basePath}?fb=${currentFb + 1}`;
}

export function nextServerMangaFallbackUrl(
  rawUrl: string,
  currentSrc: string,
  preferredCdn: ImageProxyCdn = 'local',
): string | null {
  if (rawUrl.startsWith('/api/m/') || currentSrc.startsWith('/api/m/')) {
    return nextOpaqueImageFallbackUrl(currentSrc.startsWith('/api/m/') ? currentSrc : rawUrl);
  }
  const targetRaw = unwrapImageProxyTarget(rawUrl);
  const cdns: ImageProxyCdn[] = [preferredCdn, ...IMAGE_PROXY_CDN_ORDER.filter((c) => c !== preferredCdn)];
  const candidates: string[] = cdns.map((c) => toServerProxiedImageUrl(rawUrl, c));
  if (/^https?:\/\//i.test(targetRaw)) {
    const srv2Asset = `/api/proxy/asset?srv=2&url=${encodeURIComponent(targetRaw)}`;
    const srv5Asset = `/api/proxy/asset?srv=5&url=${encodeURIComponent(targetRaw)}`;
    if (!candidates.includes(srv2Asset)) candidates.push(srv2Asset);
    if (!candidates.includes(srv5Asset)) candidates.push(srv5Asset);
  }
  const idx = candidates.findIndex((u) => u === currentSrc || currentSrc.endsWith(u));
  if (idx >= 0 && idx + 1 < candidates.length) return candidates[idx + 1];
  if (idx < 0 && candidates.length > 0 && currentSrc !== candidates[0]) return candidates[0];
  return null;
}

export function toDirectCdnImageUrl(
  rawUrl?: string,
  cdn: ImageProxyCdn = loadAppSettings().imageProxyCdn,
): string {
  if (!rawUrl) return '';
  if (rawUrl.startsWith('/api/m/') || rawUrl.startsWith('/api/manga/image-proxy')) {
    return toServerProxiedImageUrl(rawUrl, cdn);
  }
  const target = unwrapImageProxyTarget(rawUrl);
  if (!/^https?:\/\//i.test(target)) return toProxyImageUrl(rawUrl, 2, cdn);
  if (cdn !== 'local') {
    return buildCdnImageProxyUrl(target, cdn);
  }
  return toProxyImageUrl(rawUrl, 2, 'local');
}

export function nextFallbackImageUrl(
  rawUrl: string,
  currentSrc: string,
  preferredCdn: ImageProxyCdn,
): string | null {
  if (rawUrl.startsWith('/api/m/') || currentSrc.startsWith('/api/m/')) {
    return nextOpaqueImageFallbackUrl(currentSrc.startsWith('/api/m/') ? currentSrc : rawUrl);
  }
  if (rawUrl.startsWith('/api/manga/image-proxy')) {
    return nextServerMangaFallbackUrl(rawUrl, currentSrc, preferredCdn);
  }
  const candidates = [preferredCdn, ...IMAGE_PROXY_CDN_ORDER.filter((c) => c !== preferredCdn)];
  const urls = candidates.map((c) => toDirectCdnImageUrl(rawUrl, c));
  const localApiUrl = toProxyImageUrl(rawUrl, 2, 'local');
  if (!urls.includes(localApiUrl)) urls.push(localApiUrl);
  const idx = urls.findIndex((u) => u === currentSrc || currentSrc.endsWith(u));
  if (idx >= 0 && idx + 1 < urls.length) return urls[idx + 1];
  if (idx < 0 && urls.length > 0 && currentSrc !== urls[0]) return urls[0];
  return null;
}
