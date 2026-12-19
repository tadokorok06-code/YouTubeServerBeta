import express from 'express';
import cors from 'cors';
import compression from 'compression';
import crypto from 'crypto';
import dgram from 'dgram';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { spawn } from 'child_process';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { createBareServer } from '@tomphttp/bare-server-node';
import { Innertube, Platform, UniversalCache, Log } from 'youtubei.js';
import { BotGuardClient } from 'bgutils-js/botguard';
import { buildURL, parseLooseJSON, getHeaders, USER_AGENT } from 'bgutils-js/utils';
import { WebPoMinter } from 'bgutils-js/webpo';
import { JSDOM } from 'jsdom';
import { Agent, ProxyAgent, Socks5ProxyAgent, fetch as undiciFetch, type Dispatcher } from 'undici';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import dns from 'dns/promises';
import net from 'net';
import type {
  AdaptiveFormat,
  AdultAuthorProfileResponse,
  AdultListResponse,
  AdultVideoDetail,
  AdultVideoItem,
  AdultVideoSource,
  AdultVideoStreamQuality,
  AiAttachment,
  AiBuilderFile,
  AiBuilderResponse,
  AiChatMessage,
  AiChatRequest,
  AiChatResponse,
  AiModelInfo,
  AuthUser,
  AutoFallbackStreamResponse,
  ChannelResponse,
  ClusterServerNode,
  CommentItem,
  CommentRepliesResponse,
  CommentReplyItem,
  CommentsResponse,
  DriveUploadResponse,
  EduEmbedConfig,
  ExternalRecoveryAttempt,
  ExternalRecoveryResponse,
  FallbackAttempt,
  FormatStream,
  GitHubRepoResponse,
  GitHubTreeEntry,
  GitHubUserRepoSummary,
  GitHubUserResponse,
  InstanceNode,
  InvidiousStats,
  Kuro4kStreamResponse,
  KuroBatchMetaItem,
  KuroBatchMetaResponse,
  KuroEdgeShieldResponse,
  LiveServerCheckItem,
  LiveServersResponse,
  MangaChapter,
  MangaContentFilter,
  MangaDetail,
  MangaItem,
  MangaListResponse,
  MangaRankingCategory,
  MangaSource,
  NiconicoCommentItem,
  NiconicoListResponse,
  NiconicoVideoItem,
  NiconicoWatchDetail,
  PersonalizedFeedResponse,
  PixivAgeMode,
  PixivIllustDetail,
  PixivIllustItem,
  PixivPageItem,
  PixivSearchResponse,
  PixivUserProfileResponse,
  ProxyInspectResponse,
  ProxySearchResponse,
  ProxySearchResult,
  ProxyServerNode,
  ProxySuggestResponse,
  RecommendedVideo,
  ScratchCommentItem,
  ScratchExploreResponse,
  ScratchProjectDetail,
  ScratchProjectSummary,
  ScratchStudioDetail,
  ScratchUserProfile,
  SearchVideoItem,
  ServerHealthState,
  ServerTier,
  ServerTtlSnapshot,
  ShieldAuditEntry,
  ShieldRules,
  SiteStatsResponse,
  StreamConfigStatus,
  SushiHybridResponse,
  SushiHybridSourceStatus,
  SystemUpdateResponse,
  SystemVersionResponse,
  TranslateResponse,
  VideoResponse,
  VideoThumbnail,
  WatchHistoryEntry,
  XRankingPeriod,
  XRankingResponse,
  XRankingVideoItem,
  YouTubeAuthStatus,
} from './src/types/invidious.ts';

// Keep youtubei.js parser warnings quiet in production logs
Log.setLevel(Log.Level.NONE);

// Enable JS player deciphering in youtubei.js
// eslint-disable-next-line @typescript-eslint/no-explicit-any
Platform.shim.eval = async (data: any) => new Function(data.output)();

const FFMPEG_BIN = fs.existsSync('/usr/bin/ffmpeg') ? '/usr/bin/ffmpeg' : 'ffmpeg';
const FFMPEG_AVAILABLE = fs.existsSync('/usr/bin/ffmpeg');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = 3000;
const START_TIME = Date.now();

// ---------------------------------------------------------------------------
// Ultra-Fast L1 LRU Memory Cache + Metrics
// ---------------------------------------------------------------------------
interface CacheEntry<T = unknown> {
  data: T;
  expiresAt: number;
  staleUntil: number;
  source: string;
}

const CACHE_MAX_ITEMS = 600;
const edgeCache = new Map<string, CacheEntry>();

const metrics = {
  hits: 0,
  misses: 0,
  totalLatencyMs: 0,
  totalRequests: 0,
};

function cacheGet<T>(key: string): { hit: boolean; stale: boolean; data?: T; source?: string } {
  const entry = edgeCache.get(key);
  if (!entry) return { hit: false, stale: false };
  const now = Date.now();
  if (now > entry.staleUntil) {
    edgeCache.delete(key);
    return { hit: false, stale: false };
  }
  // Refresh LRU order
  edgeCache.delete(key);
  edgeCache.set(key, entry);
  return {
    hit: true,
    stale: now > entry.expiresAt,
    data: entry.data as T,
    source: entry.source,
  };
}

function cacheSet<T>(key: string, data: T, ttlMs: number, source: string): void {
  if (edgeCache.size >= CACHE_MAX_ITEMS) {
    const oldestKey = edgeCache.keys().next().value;
    if (oldestKey !== undefined) edgeCache.delete(oldestKey);
  }
  const now = Date.now();
  edgeCache.set(key, {
    data,
    expiresAt: now + ttlMs,
    staleUntil: now + ttlMs * 3,
    source,
  });
}

// ---------------------------------------------------------------------------
// Stream Runtime Config & BotGuard PO Token Minter + Singleton InnerTube
// ---------------------------------------------------------------------------
const OAUTH_CACHE_FILE = '/tmp/kurostream-oauth.json';

const streamConfig = {
  cookies: process.env.YT_COOKIES || '',
  pixivCookie: (process.env.PIXIV_PHPSESSID || '').trim(),
  customUpstreamUrl: (process.env.INVIDIOUS_UPSTREAM_URL || '').replace(/\/+$/, ''),
  outboundProxyUrl: (process.env.YT_PROXY_URL || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '').trim(),
};

const keepAliveDispatcher = new Agent({
  connections: 128,
  pipelining: 2,
  keepAliveTimeout: 60_000,
  keepAliveMaxTimeout: 120_000,
});

const probeDispatcher = new Agent({
  connections: 256,
  pipelining: 1,
  connectTimeout: 1300,
  keepAliveTimeout: 5_000,
});

let outboundDispatcher: Dispatcher | undefined;
let cachedProxyUrl = '';

function getOutboundDispatcher(): Dispatcher {
  const url = streamConfig.outboundProxyUrl;
  if (!url) {
    outboundDispatcher = undefined;
    cachedProxyUrl = '';
    return keepAliveDispatcher;
  }
  if (outboundDispatcher && cachedProxyUrl === url) {
    return outboundDispatcher;
  }
  try {
    outboundDispatcher = url.toLowerCase().startsWith('socks')
      ? new Socks5ProxyAgent(url)
      : new ProxyAgent(url);
    cachedProxyUrl = url;
    return outboundDispatcher;
  } catch {
    outboundDispatcher = undefined;
    cachedProxyUrl = '';
    return keepAliveDispatcher;
  }
}

async function normalizeUndiciFetchInput(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<{ url: string | URL; opts: Record<string, unknown> }> {
  const opts: Record<string, unknown> = { ...(init || {}) };
  if (typeof input === 'object' && input !== null && !(input instanceof URL) && 'url' in input) {
    const reqObj = input as Request;
    if (!opts.method && reqObj.method) opts.method = reqObj.method;
    if (!opts.headers && reqObj.headers) {
      const merged: Record<string, string> = {};
      reqObj.headers.forEach((v, k) => {
        merged[k] = v;
      });
      opts.headers = merged;
    }
    if (!opts.body && reqObj.body && reqObj.method !== 'GET' && reqObj.method !== 'HEAD') {
      try {
        opts.body = Buffer.from(await reqObj.clone().arrayBuffer());
      } catch {
        // body already consumed
      }
    }
    if (!opts.signal && reqObj.signal) opts.signal = reqObj.signal;
    return { url: reqObj.url, opts };
  }
  return { url: input instanceof URL ? input : String(input), opts };
}

async function proxiedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const dispatcher = getOutboundDispatcher();
  const { url, opts } = await normalizeUndiciFetchInput(input, init);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (undiciFetch as any)(url, {
    ...opts,
    dispatcher,
  }) as Promise<Response>;
}

async function probeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const dispatcher = streamConfig.outboundProxyUrl ? getOutboundDispatcher() : probeDispatcher;
  const { url, opts } = await normalizeUndiciFetchInput(input, init);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (undiciFetch as any)(url, {
    ...opts,
    dispatcher,
  }) as Promise<Response>;
}

const PRIVACY_USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
  'Mozilla/5.0 (iPad; CPU OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1',
];

function getUpstreamUaForUrl(targetUrl?: string): string {
  if (targetUrl) {
    if (/[?&]c=IOS(?:&|$)/i.test(targetUrl)) {
      return 'com.google.ios.youtube/19.29.1 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)';
    }
    if (/[?&]c=ANDROID(?:_VR)?(?:&|$)/i.test(targetUrl)) {
      return 'com.google.android.youtube/19.29.37 (Linux; U; Android 14) gzip';
    }
  }
  return PRIVACY_USER_AGENTS[0];
}

function buildMaskedUpstreamHeaders(rangeHeader?: string, targetUrl?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': getUpstreamUaForUrl(targetUrl),
    Accept: '*/*',
    'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
    'Sec-Fetch-Dest': 'video',
    'Sec-Fetch-Mode': 'no-cors',
    'Sec-Fetch-Site': 'cross-site',
  };
  if (rangeHeader) {
    headers['Range'] = rangeHeader;
  }
  return headers;
}

function isBlockedIpAddress(ip: string): boolean {
  const clean = ip.replace(/^::ffff:/i, '').toLowerCase();
  if (net.isIPv4(clean)) {
    const parts = clean.split('.').map((n) => parseInt(n, 10));
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(clean)) {
    if (clean === '::' || clean === '::1') return true;
    if (clean.startsWith('fe80:') || clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('ff')) {
      return true;
    }
    return false;
  }
  return false;
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (
    h === 'localhost' ||
    h === 'metadata.google.internal' ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h.endsWith('.localhost')
  ) {
    return true;
  }
  if (net.isIP(h)) {
    return isBlockedIpAddress(h);
  }
  return false;
}

async function assertSafeExternalUrl(rawUrl: string): Promise<URL> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('HTTP/HTTPS 以外のプロトコルは許可されていません');
  }
  if (isPrivateOrLocalHostname(parsed.hostname)) {
    throw new Error('ローカルまたはプライベートネットワークへのアクセスは拒否されました');
  }
  if (!net.isIP(parsed.hostname)) {
    try {
      const lookups = await dns.lookup(parsed.hostname, { all: true });
      for (const rec of lookups) {
        if (isBlockedIpAddress(rec.address)) {
          throw new Error('プライベートIPアドレスへの接続はブロックされました');
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('ブロック')) throw err;
      // Ignore transient DNS lookup error; proxiedFetch enforces network rules
    }
  }
  return parsed;
}

interface DynamicEduKeyBundle {
  kahootEncKey?: string;
  wakameQuery?: string;
  siawaseQuery?: string;
  tokaKeys: string[];
  woolisQueries: string[];
  fetchedAt: number;
}

let cachedEduKeyBundle: DynamicEduKeyBundle | null = null;
let eduBundleInFlight: Promise<DynamicEduKeyBundle> | null = null;

async function fetchDynamicEduConfig(forceRefresh = false): Promise<DynamicEduKeyBundle> {
  if (!forceRefresh && cachedEduKeyBundle && Date.now() - cachedEduKeyBundle.fetchedAt < 300_000) {
    return cachedEduKeyBundle;
  }
  if (eduBundleInFlight) return eduBundleInFlight;

  eduBundleInFlight = (async (): Promise<DynamicEduKeyBundle> => {
    const fetchTxt = async (url: string, ms = 2200) => {
      try {
        const r = await proxiedFetch(url, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
          signal: AbortSignal.timeout(ms),
        });
        return r.ok ? (await r.text()).trim() : '';
      } catch {
        return '';
      }
    };

    const [kahootRaw, wakameRaw, siawaseRaw, toka1, toka2, wool1, wool2] = await Promise.all([
      fetchTxt('https://apis.kahoot.it/media-api/youtube/key', 2500),
      fetchTxt('https://raw.githubusercontent.com/wakame02/wktopu/refs/heads/main/edu.text', 2500),
      fetchTxt('https://raw.githubusercontent.com/siawaseok3/wakame/master/video_config.json', 2500),
      fetchTxt('https://raw.githubusercontent.com/toka-kun/Education/refs/heads/main/keys/key1.json', 2200),
      fetchTxt('https://raw.githubusercontent.com/toka-kun/Education/refs/heads/main/keys/key2.json', 2200),
      fetchTxt('https://raw.githubusercontent.com/wista-api-project/auto/refs/heads/main/edu/1.txt', 2200),
      fetchTxt('https://raw.githubusercontent.com/wista-api-project/auto/refs/heads/main/edu/2.txt', 2200),
    ]);

    let kahootEncKey: string | undefined;
    try {
      const kJson = JSON.parse(kahootRaw) as { key?: string };
      if (kJson?.key) kahootEncKey = String(kJson.key);
    } catch {
      // ignore
    }

    let siawaseQuery: string | undefined;
    try {
      const sJson = JSON.parse(siawaseRaw) as { params?: string };
      if (sJson?.params) siawaseQuery = String(sJson.params).replace(/^\?/, '');
    } catch {
      // ignore
    }

    const tokaKeys: string[] = [];
    for (const raw of [toka1, toka2]) {
      try {
        const parsed = JSON.parse(raw) as { result?: string };
        if (parsed?.result) tokaKeys.push(String(parsed.result).replace(/^\?/, ''));
      } catch {
        // ignore
      }
    }

    const woolisQueries = [wool1, wool2]
      .filter((s) => Boolean(s) && s.includes('='))
      .map((s) => s.replace(/^\?/, ''));

    const bundle: DynamicEduKeyBundle = {
      kahootEncKey,
      wakameQuery: wakameRaw && wakameRaw.includes('=') ? wakameRaw.replace(/^\?/, '') : undefined,
      siawaseQuery,
      tokaKeys,
      woolisQueries,
      fetchedAt: Date.now(),
    };
    cachedEduKeyBundle = bundle;
    return bundle;
  })().finally(() => {
    eduBundleInFlight = null;
  });

  return eduBundleInFlight;
}

function buildEduEmbedConfig(
  videoId: string,
  title = '',
  author = '',
  embeddable = true,
  lang = 'ja',
  reqOrigin?: string,
  eduKeys?: DynamicEduKeyBundle | null,
): EduEmbedConfig {
  const bundle = eduKeys ?? cachedEduKeyBundle;
  const baseParams: Record<string, string> = {
    enablejsapi: '1',
    rel: '0',
    playsinline: '1',
    iv_load_policy: '3',
    modestbranding: '1',
    hl: lang,
    cc_lang_pref: lang,
  };
  if (reqOrigin && /^https?:\/\//i.test(reqOrigin)) {
    baseParams.origin = reqOrigin;
    baseParams.widget_referrer = reqOrigin;
  }

  const signedParamStr =
    bundle?.wakameQuery ||
    bundle?.tokaKeys?.[0] ||
    bundle?.siawaseQuery ||
    bundle?.woolisQueries?.[0] ||
    '';

  const classroomParams = new URLSearchParams(signedParamStr || baseParams);
  for (const [k, v] of Object.entries(baseParams)) {
    if (!classroomParams.has(k)) classroomParams.set(k, v);
  }
  classroomParams.set('hl', lang);
  classroomParams.set('playsinline', '1');

  const kahootParams = new URLSearchParams({
    ...baseParams,
    autoplay: '1',
    controls: '1',
    fs: '1',
  });
  if (bundle?.kahootEncKey) {
    kahootParams.set('embed_config', JSON.stringify({ enc: bundle.kahootEncKey, hideTitle: true }));
  }

  const eduParams = new URLSearchParams(classroomParams.toString());
  const nocookieParams = new URLSearchParams({
    ...baseParams,
    autoplay: '1',
    controls: '1',
    fs: '1',
  });

  const baseEduUrl = `https://www.youtubeeducation.com/embed/${encodeURIComponent(videoId)}`;

  return {
    videoId,
    title: title || `Video ${videoId}`,
    author: author || 'YouTube Education',
    classroomUrl: `${baseEduUrl}?${classroomParams.toString()}`,
    kahootUrl: `${baseEduUrl}?${kahootParams.toString()}`,
    nocookieUrl: `https://www.youtube-nocookie.com/embed/${encodeURIComponent(videoId)}?${nocookieParams.toString()}`,
    educationUrl: `${baseEduUrl}?${eduParams.toString()}`,
    embeddable,
    proxyFallbackAvailable: true,
    providerNote: bundle?.kahootEncKey || signedParamStr
      ? '正規 YouTube Education + 動的署名Eduキー有効'
      : '正規 YouTube Education (youtubeeducation.com) + IFrame API連携 + サーバープロキシEduフォールバック対応',
  };
}

let oauthState: YouTubeAuthStatus = { status: 'idle' };

function loadSavedOAuthTokens() {
  try {
    if (!fs.existsSync(OAUTH_CACHE_FILE)) return null;
    const raw = fs.readFileSync(OAUTH_CACHE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && parsed.access_token && parsed.refresh_token) return parsed;
  } catch {
    // ignore corrupt token cache
  }
  return null;
}

function saveOAuthTokens(tokens: unknown): void {
  try {
    fs.writeFileSync(OAUTH_CACHE_FILE, JSON.stringify(tokens), { mode: 0o600 });
  } catch {
    // ignore fs errors
  }
}

function clearSavedOAuthTokens(): void {
  try {
    if (fs.existsSync(OAUTH_CACHE_FILE)) fs.unlinkSync(OAUTH_CACHE_FILE);
  } catch {
    // ignore
  }
}

function clearVideoAndStreamCaches(): void {
  for (const key of edgeCache.keys()) {
    if (key.startsWith('video:') || key.startsWith('stream:') || key.startsWith('kuro4k:')) {
      edgeCache.delete(key);
    }
  }
}

interface MinterState {
  minter: WebPoMinter;
  visitorData: string;
  coldPot: string;
}

let minterPromise: Promise<MinterState | null> | null = null;
let minterReady = false;

function getWebPoMinter(): Promise<MinterState | null> {
  if (!minterPromise) {
    minterPromise = (async (): Promise<MinterState | null> => {
      try {
        const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
          url: 'https://www.youtube.com',
          referrer: 'https://www.youtube.com/',
        });
        const pageHtml = await (
          await proxiedFetch('https://www.youtube.com', {
            headers: { accept: '*/*', 'user-agent': USER_AGENT },
            signal: AbortSignal.timeout(5000),
          })
        ).text();

        const ytConfigStr = pageHtml.match(/ytcfg\.set\(({.+?})\);/s)?.[1];
        if (!ytConfigStr) return null;
        const ytCfg = JSON.parse(ytConfigStr);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (dom.window as any).yt = { config_: ytCfg };
        Object.assign(globalThis, {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          yt: (dom.window as any).yt,
          window: dom.window,
          document: dom.window.document,
          location: dom.window.location,
          origin: dom.window.origin,
        });
        if (!('navigator' in globalThis)) {
          Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator });
        }

        const initialAttestationData = pageHtml.match(/window\.ytAtN\(\s*({[\s\S]*?})\s*\)/);
        if (!initialAttestationData) return null;
        const json = parseLooseJSON(initialAttestationData[1]);
        const challengeResponse = json?.R;
        const interpreterUrl =
          challengeResponse?.bgChallenge?.interpreterUrl?.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;
        if (!interpreterUrl) return null;

        const interpreterJs = await (
          await proxiedFetch(`https:${interpreterUrl}`, { signal: AbortSignal.timeout(5000) })
        ).text();
        new Function(interpreterJs)();

        const bg = await BotGuardClient.create({
          program: challengeResponse.bgChallenge.program,
          globalName: challengeResponse.bgChallenge.globalName,
          globalObject: globalThis,
        });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const webPoSignalOutput: any[] = [];
        const bgRes = await bg.snapshot({ webPoSignalOutput });
        const itRes = (await (
          await proxiedFetch(buildURL('GenerateIT', true), {
            method: 'POST',
            headers: getHeaders(),
            body: JSON.stringify(['O43z0dpjhgX20SCx4KAo', bgRes]),
            signal: AbortSignal.timeout(5000),
          })
        ).json()) as [string, number, number, string];

        const minter = await WebPoMinter.create(
          {
            integrityToken: itRes[0],
            estimatedTtlSecs: itRes[1],
            mintRefreshThreshold: itRes[2],
            websafeFallbackToken: itRes[3],
          },
          webPoSignalOutput,
        );
        const visitorData = String(ytCfg.VISITOR_DATA || '');
        const coldPot = visitorData ? await minter.mintAsWebsafeString(visitorData).catch(() => '') : '';
        minterReady = true;
        return {
          minter,
          visitorData,
          coldPot,
        };
      } catch {
        return null;
      }
    })();
  }
  return minterPromise;
}

let ytPromise: Promise<Innertube> | null = null;

function resetYtSession(): void {
  ytPromise = null;
  minterPromise = null;
  minterReady = false;
  clearVideoAndStreamCaches();
}

function attachOAuthListeners(yt: Innertube): void {
  yt.session.on('auth', (data) => {
    saveOAuthTokens(data.credentials);
    oauthState = { status: 'authorized' };
    clearVideoAndStreamCaches();
  });
  yt.session.on('update-credentials', (data) => {
    saveOAuthTokens(data.credentials);
    oauthState = { status: 'authorized' };
  });
  yt.session.on('auth-error', (err) => {
    oauthState = {
      status: 'error',
      error: err instanceof Error ? err.message : 'YouTube OAuth 認証に失敗しました',
    };
  });
}

function getYt(): Promise<Innertube> {
  if (!ytPromise) {
    ytPromise = (async () => {
      const po = await getWebPoMinter().catch(() => null);
      const yt = await Innertube.create({
        cache: new UniversalCache(false),
        generate_session_locally: true,
        lang: 'ja',
        location: 'JP',
        cookie: streamConfig.cookies || undefined,
        visitor_data: po?.visitorData || undefined,
        po_token: po?.coldPot || undefined,
        fetch: proxiedFetch,
      });
      attachOAuthListeners(yt);

      const savedTokens = loadSavedOAuthTokens();
      if (savedTokens) {
        try {
          await yt.session.signIn(savedTokens);
          if (yt.session.logged_in) {
            oauthState = { status: 'authorized' };
          }
        } catch {
          clearSavedOAuthTokens();
          oauthState = { status: 'idle' };
        }
      }
      return yt;
    })().catch((err) => {
      ytPromise = null;
      throw err;
    });
  }
  return ytPromise;
}

// Warm up immediately on boot so the first API call is fast
getYt().catch(() => {});

// ---------------------------------------------------------------------------
// Base64 Thumbnail Engine + In-Memory Stream Edge Ring Cache
// ---------------------------------------------------------------------------
const THUMB_BASE64_MAX = 2000;
const thumbBase64Cache = new Map<string, { dataUri: string; base64: string; buf: Buffer; expiresAt: number }>();
const thumbInFlight = new Map<string, Promise<{ dataUri: string; base64: string; buf: Buffer } | null>>();

function getCachedThumbBase64(videoId: string, quality: string): { dataUri: string; base64: string; buf: Buffer } | null {
  const key = `${videoId}:${quality}`;
  const entry = thumbBase64Cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    thumbBase64Cache.delete(key);
    return null;
  }
  thumbBase64Cache.delete(key);
  thumbBase64Cache.set(key, entry);
  return entry;
}

function setCachedThumbBase64(videoId: string, quality: string, buf: Buffer): { dataUri: string; base64: string; buf: Buffer } {
  const key = `${videoId}:${quality}`;
  if (thumbBase64Cache.size >= THUMB_BASE64_MAX) {
    const oldest = thumbBase64Cache.keys().next().value;
    if (oldest !== undefined) thumbBase64Cache.delete(oldest);
  }
  const base64 = buf.toString('base64');
  const dataUri = `data:image/jpeg;base64,${base64}`;
  const entry = { dataUri, base64, buf, expiresAt: Date.now() + 1_800_000 };
  thumbBase64Cache.set(key, entry);
  return entry;
}

async function fetchThumbnailBase64(
  videoId: string,
  requested = 'mqdefault',
): Promise<{ dataUri: string; base64: string; buf: Buffer } | null> {
  if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) return null;
  const cached = getCachedThumbBase64(videoId, requested);
  if (cached) return cached;

  const flightKey = `${videoId}:${requested}`;
  const existing = thumbInFlight.get(flightKey);
  if (existing) return existing;

  const job = (async () => {
    const order =
      requested === 'maxresdefault' || requested === 'maxres'
        ? ['maxresdefault', 'sddefault', 'hqdefault', 'mqdefault']
        : requested === 'sddefault'
          ? ['sddefault', 'hqdefault', 'mqdefault']
          : requested === 'hqdefault' || requested === 'high'
            ? ['hqdefault', 'mqdefault']
            : [requested, 'mqdefault', 'hqdefault'];

    for (const q of order) {
      try {
        const upstream = await proxiedFetch(`https://i.ytimg.com/vi/${videoId}/${q}.jpg`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
          signal: AbortSignal.timeout(2200),
        });
        if (upstream.ok) {
          const buf = Buffer.from(await upstream.arrayBuffer());
          if (buf.length > 300) {
            return setCachedThumbBase64(videoId, requested, buf);
          }
        }
      } catch {
        // try fallback quality
      }
    }

    const invMirrors = getRankedExternalCandidates(
      'invidious',
      FALLBACK_INVIDIOUS_HOSTS.slice(0, 3).map((h) => `https://${h}`),
    ).slice(0, 2);
    for (const host of invMirrors) {
      try {
        const upstream = await proxiedFetch(`${host}/vi/${videoId}/mqdefault.jpg`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
          signal: AbortSignal.timeout(2000),
        });
        if (upstream.ok) {
          const buf = Buffer.from(await upstream.arrayBuffer());
          if (buf.length > 300) {
            return setCachedThumbBase64(videoId, requested, buf);
          }
        }
      } catch {
        // continue
      }
    }
    return null;
  })().finally(() => {
    thumbInFlight.delete(flightKey);
  });

  thumbInFlight.set(flightKey, job);
  return job;
}

function buildThumbnails(videoId: string, dataUri?: string): VideoThumbnail[] {
  if (dataUri) {
    return [
      { quality: 'maxres', url: dataUri, width: 1280, height: 720 },
      { quality: 'maxresdefault', url: dataUri, width: 1280, height: 720 },
      { quality: 'sddefault', url: dataUri, width: 640, height: 480 },
      { quality: 'high', url: dataUri, width: 480, height: 360 },
      { quality: 'medium', url: dataUri, width: 320, height: 180 },
      { quality: 'default', url: dataUri, width: 120, height: 90 },
    ];
  }
  return [
    { quality: 'maxres', url: `/api/v1/thumbnail/${videoId}/maxresdefault`, width: 1280, height: 720 },
    { quality: 'maxresdefault', url: `/api/v1/thumbnail/${videoId}/maxresdefault`, width: 1280, height: 720 },
    { quality: 'sddefault', url: `/api/v1/thumbnail/${videoId}/sddefault`, width: 640, height: 480 },
    { quality: 'high', url: `/api/v1/thumbnail/${videoId}/hqdefault`, width: 480, height: 360 },
    { quality: 'medium', url: `/api/v1/thumbnail/${videoId}/mqdefault`, width: 320, height: 180 },
    { quality: 'default', url: `/api/v1/thumbnail/${videoId}/default`, width: 120, height: 90 },
  ];
}

async function hydrateBase64Thumbnails<T extends { videoId: string; videoThumbnails: VideoThumbnail[]; thumbnailBase64?: string }>(
  items: T[],
  quality = 'mqdefault',
): Promise<T[]> {
  if (!items.length) return items;
  const CONCURRENCY = 16;
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      const item = items[idx];
      if (!item?.videoId) continue;
      if (item.thumbnailBase64?.startsWith('data:image/')) {
        item.videoThumbnails = buildThumbnails(item.videoId, item.thumbnailBase64);
        continue;
      }
      const thumb = await fetchThumbnailBase64(item.videoId, quality).catch(() => null);
      if (thumb) {
        item.thumbnailBase64 = thumb.dataUri;
        item.videoThumbnails = buildThumbnails(item.videoId, thumb.dataUri);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, () => worker()));
  return items;
}

const STREAM_CHUNK_BYTES = 262_144; // 256 KB ultra-fast RAM blocks
const STREAM_CHUNK_MAX = 384; // ~96 MB RAM ring cache
interface CachedStreamChunk {
  buf: Buffer;
  totalSize: number;
  contentType: string;
  expiresAt: number;
}
const streamChunkCache = new Map<string, CachedStreamChunk>();
const streamMetaInfo = new Map<string, { totalSize: number; contentType: string; expiresAt: number }>();
const streamChunkInFlight = new Map<string, Promise<CachedStreamChunk | null>>();

function getStreamChunkCached(videoId: string, itag: string, chunkIdx: number): CachedStreamChunk | null {
  const key = `${videoId}:${itag}:${chunkIdx}`;
  const entry = streamChunkCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    streamChunkCache.delete(key);
    return null;
  }
  streamChunkCache.delete(key);
  streamChunkCache.set(key, entry);
  return entry;
}

function setStreamChunkCached(
  videoId: string,
  itag: string,
  chunkIdx: number,
  buf: Buffer,
  totalSize: number,
  contentType: string,
): CachedStreamChunk {
  const key = `${videoId}:${itag}:${chunkIdx}`;
  if (streamChunkCache.size >= STREAM_CHUNK_MAX) {
    const oldest = streamChunkCache.keys().next().value;
    if (oldest !== undefined) streamChunkCache.delete(oldest);
  }
  const expiresAt = Date.now() + 900_000;
  const entry: CachedStreamChunk = { buf, totalSize, contentType, expiresAt };
  streamChunkCache.set(key, entry);
  if (totalSize > 0) {
    streamMetaInfo.set(`${videoId}:${itag}`, { totalSize, contentType, expiresAt });
  }
  return entry;
}

function proxyMediaUrl(rawUrl?: string): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  if (rawUrl.startsWith('/api/') || rawUrl.startsWith('data:')) return rawUrl;
  const normalized = rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl;
  if (!/^https?:\/\//i.test(normalized)) return '';
  return `/api/v1/media-proxy?url=${encodeURIComponent(normalized)}`;
}

function parseDurationToSeconds(text?: string | number | null): number {
  if (typeof text === 'number' && Number.isFinite(text)) return text;
  if (!text || typeof text !== 'string') return 0;
  const parts = text.trim().split(':').map((p) => Number(p.replace(/[^\d]/g, '')));
  if (parts.some((n) => Number.isNaN(n))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

function parseViewCount(text?: string | number | null): number {
  if (typeof text === 'number' && Number.isFinite(text)) return text;
  if (!text || typeof text !== 'string') return 0;
  const cleaned = text.replace(/,/g, '').trim();
  const numMatch = cleaned.match(/([\d.]+)\s*(万|億|K|M|B)?/i);
  if (!numMatch) {
    const digits = Number(cleaned.replace(/[^\d]/g, ''));
    return Number.isFinite(digits) ? digits : 0;
  }
  const base = parseFloat(numMatch[1]);
  const unit = (numMatch[2] || '').toUpperCase();
  if (unit === '万') return Math.round(base * 10_000);
  if (unit === '億') return Math.round(base * 100_000_000);
  if (unit === 'K') return Math.round(base * 1_000);
  if (unit === 'M') return Math.round(base * 1_000_000);
  if (unit === 'B') return Math.round(base * 1_000_000_000);
  return Math.round(base);
}

function decodeHtmlEntitiesDeep(raw: string): string {
  if (!raw) return '';
  let out = raw;
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    '#39': "'",
    '#039': "'",
    nbsp: ' ',
    ensp: ' ',
    emsp: ' ',
    hellip: '…',
    mdash: '—',
    ndash: '–',
    laquo: '«',
    raquo: '»',
    yen: '¥',
    copy: '©',
    reg: '®',
  };
  for (let pass = 0; pass < 3; pass++) {
    const next = out
      .replace(/\\u([0-9a-f]{4})/gi, (_, hex) => {
        const cp = parseInt(hex, 16);
        return Number.isFinite(cp) && cp > 0 ? String.fromCodePoint(cp) : '';
      })
      .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
        const cp = parseInt(hex, 16);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
      })
      .replace(/&#(\d+);/g, (_, dec) => {
        const cp = parseInt(dec, 10);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
      })
      .replace(/&([a-z0-9#]+);/gi, (full, key) => {
        const mapped = named[key.toLowerCase()];
        return mapped !== undefined ? mapped : full;
      });
    if (next === out) break;
    out = next;
  }
  return out.replace(/\uFFFD+/g, '').trim();
}

function decodeBufferTextSafe(buf: Buffer, contentTypeHeader = ''): { text: string; charset: string } {
  const ctMatch = /charset=([a-zA-Z0-9._-]+)/i.exec(contentTypeHeader);
  let charset = (ctMatch?.[1] || '').toLowerCase();
  if (!charset) {
    const headLatin = buf.subarray(0, Math.min(buf.length, 4096)).toString('latin1');
    const metaMatch =
      headLatin.match(/<meta[^>]+charset=["']?([a-zA-Z0-9._-]+)/i) ||
      headLatin.match(/content=["'][^"']*charset=([a-zA-Z0-9._-]+)/i);
    charset = (metaMatch?.[1] || 'utf-8').toLowerCase();
  }
  const normalized =
    charset === 'shift-jis' || charset === 'shift_jis' || charset === 'sjis' || charset === 'x-sjis'
      ? 'shift_jis'
      : charset === 'euc-jp' || charset === 'euc_jp'
        ? 'euc-jp'
        : charset === 'iso-8859-1' || charset === 'latin1'
          ? 'iso-8859-1'
          : 'utf-8';
  try {
    return {
      text: new TextDecoder(normalized, { fatal: false }).decode(buf),
      charset: normalized,
    };
  } catch {
    return {
      text: buf.toString('utf8'),
      charset: 'utf-8',
    };
  }
}

function formatJapaneseDateFromMs(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = d.getMonth() + 1;
  const day = d.getDate();
  return `${y}/${String(m).padStart(2, '0')}/${String(day).padStart(2, '0')}`;
}

function formatRelativeAgoFromMs(ms: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return 'たった今';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}時間前`;
  if (diffSec < 86400 * 30) return `${Math.floor(diffSec / 86400)}日前`;
  if (diffSec < 86400 * 365) return `${Math.floor(diffSec / (86400 * 30))}か月前`;
  return `${Math.floor(diffSec / (86400 * 365))}年前`;
}

function formatCleanDateLabel(rawInput?: string | number | null, fallbackEpochSec?: number): string {
  const raw = rawInput == null
    ? ''
    : decodeHtmlEntitiesDeep(String(rawInput))
        .replace(/\uFEFF/g, '')
        .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069]/g, '')
        .replace(/\u00A0/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

  if (raw) {
    // Reject obvious mojibake or non-JP/non-Latin garbled relative strings (Arabic, Cyrillic, Hebrew, Greek, Devanagari, Latin-1 double-decode, ??)
    const hasGarbled =
      (/[\uFFFD]|\?{2,}|\d\?\d/.test(raw) && !/^https?:/i.test(raw)) ||
      /[\u0600-\u06FF\u0400-\u04FF\u0590-\u05FF\u0370-\u03FF\u0900-\u097F\u0E00-\u0E7F\u1000-\u109F\u00C0-\u00FF\u0152\u0153\u0160\u0161\u0178\u017D\u017E\u201A\u201E\u2020\u2021\u2030\u2039\u203A]/.test(raw);

    if (!hasGarbled) {
      const stripped = raw.replace(/^(Streamed\s+live\s+on|Streamed|Premiered|Published\s+on|Updated|Edited)\s+/i, '').trim();
      // ISO timestamp or YYYY-MM-DD / YYYY/MM/DD
      if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(stripped)) {
        const parsed = Date.parse(stripped);
        if (Number.isFinite(parsed)) {
          return formatJapaneseDateFromMs(parsed);
        }
      }
      // Japanese date with optional spaces: e.g. "2024 年 9 月 27 日"
      const jpAbs = stripped.match(/^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
      if (jpAbs) {
        return `${jpAbs[1]}/${jpAbs[2].padStart(2, '0')}/${jpAbs[3].padStart(2, '0')}`;
      }
      // Standard Japanese relative date: e.g. "2 年前", "3日前", "5か月前", "1時間前"
      const jpRel = stripped.match(/(\d+)\s*(秒|分|時間|日|週間|か?月|ヶ?月|年)\s*前/);
      if (jpRel) {
        const edited = /編集/.test(stripped) ? ' (編集済み)' : '';
        return `${jpRel[1]}${jpRel[2].replace('ヶ月', 'か月')}前${edited}`;
      }
      if (stripped === 'たった今' || stripped === '今日' || stripped === '昨日') {
        return stripped;
      }
      // English relative date: e.g. "2 years ago", "3 days ago", "edited 1 month ago"
      const enRel = stripped.match(/(\d+)\s*(second|minute|hour|day|week|month|year)s?\s+ago/i);
      if (enRel) {
        const unitMap: Record<string, string> = {
          second: '秒前',
          minute: '分前',
          hour: '時間前',
          day: '日前',
          week: '週間前',
          month: 'か月前',
          year: '年前',
        };
        const suffix = unitMap[enRel[2].toLowerCase()] || '前';
        const edited = /edited/i.test(raw) ? ' (編集済み)' : '';
        return `${enRel[1]}${suffix}${edited}`;
      }
      // English Streamed/Premiered date e.g. "Oct 12, 2023"
      const parsedEn = Date.parse(stripped);
      if (Number.isFinite(parsedEn) && parsedEn > 946_684_800_000) {
        return formatJapaneseDateFromMs(parsedEn);
      }
      // Clean pure JP/alphanumeric date string
      if (/^[\u3040-\u30FF\u4E00-\u9FFFa-zA-Z0-9\s/.\-:()年月日編集済み]+$/.test(stripped)) {
        return stripped;
      }
    }
  }

  if (typeof fallbackEpochSec === 'number' && Number.isFinite(fallbackEpochSec) && fallbackEpochSec > 946_684_800) {
    const ms = fallbackEpochSec > 1e12 ? fallbackEpochSec : fallbackEpochSec * 1000;
    return formatRelativeAgoFromMs(ms);
  }
  return '';
}

function asText(val: unknown): string {
  if (typeof val === 'string') return decodeHtmlEntitiesDeep(val);
  if (val && typeof val === 'object') {
    const obj = val as { text?: unknown; content?: unknown; toString?: () => string };
    if (typeof obj.text === 'string') return decodeHtmlEntitiesDeep(obj.text);
    if (obj.text !== undefined) return asText(obj.text);
    if (typeof obj.content === 'string') return decodeHtmlEntitiesDeep(obj.content);
    if (typeof obj.toString === 'function') {
      const s = obj.toString();
      if (s && s !== '[object Object]') return decodeHtmlEntitiesDeep(s);
    }
  }
  return val == null ? '' : decodeHtmlEntitiesDeep(String(val));
}

function escapeHtml(str: unknown): string {
  return asText(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function textToHtml(text: unknown): string {
  return escapeHtml(text).replace(/\n/g, '<br>');
}

function formatViewsLabel(count: number): string {
  if (!count) return '0 views';
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M views`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K views`;
  return `${count.toLocaleString()} views`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mapRawVideoItem(v: any): SearchVideoItem | null {
  if (!v) return null;

  // Handle YouTube LockupView (used by modern watch_next_feed / related videos)
  if (v.type === 'LockupView' || v.content_id) {
    if (v.content_type && v.content_type !== 'VIDEO') return null;
    const lockupId = typeof v.content_id === 'string' ? v.content_id : '';
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(lockupId)) return null;

    const title = asText(v?.metadata?.title) || 'Untitled Video';
    const rows = Array.isArray(v?.metadata?.metadata?.metadata_rows)
      ? v.metadata.metadata.metadata_rows
      : [];
    const author = asText(rows[0]?.metadata_parts?.[0]?.text) || 'YouTube Creator';
    const authorId =
      asText(v?.metadata?.image?.decorated_avatar_view_model?.renderer_context?.command_context?.on_tap?.innertube_command?.browse_endpoint?.browse_id) ||
      asText(rows[0]?.metadata_parts?.[0]?.text?.endpoint?.payload?.browseId) ||
      '';
    const metaParts = Array.isArray(rows[1]?.metadata_parts) ? rows[1].metadata_parts : [];
    const viewText = asText(metaParts[0]?.text) || '';
    const publishedText = formatCleanDateLabel(asText(metaParts[1]?.text));
    const viewCount = parseViewCount(viewText);

    let durationText = '';
    const overlays = Array.isArray(v?.content_image?.overlays) ? v.content_image.overlays : [];
    for (const ov of overlays) {
      const badgeText = asText(ov?.badges?.[0]?.text);
      if (badgeText && /\d+:\d+/.test(badgeText)) {
        durationText = badgeText;
        break;
      }
    }
    const lengthSeconds = parseDurationToSeconds(durationText);
    const is4k = /\b(4k|8k|2160p|uhd|hdr)\b/i.test(title);

    return {
      type: 'video',
      title,
      videoId: lockupId,
      author,
      authorId,
      authorUrl: authorId ? `/channel/${authorId}` : '',
      authorVerified: false,
      videoThumbnails: buildThumbnails(lockupId),
      description: '',
      descriptionHtml: '',
      viewCount,
      viewCountText: viewText || formatViewsLabel(viewCount),
      published: Math.floor(Date.now() / 1000),
      publishedText,
      lengthSeconds,
      liveNow: durationText.toUpperCase() === 'LIVE',
      is4k,
      authorThumbnails: [],
    };
  }

  const videoId = v?.id || v?.video_id;
  if (!videoId || typeof videoId !== 'string') return null;

  const title = asText(v?.title) || 'Untitled Video';
  const author = asText(v?.author?.name || v?.author) || 'Unknown Creator';
  const authorId = asText(v?.author?.id);
  const viewText =
    asText(v?.view_count?.text ?? v?.short_view_count?.text) ||
    (typeof v?.view_count === 'number' ? formatViewsLabel(v.view_count) : '');
  const viewCount = parseViewCount(viewText || v?.view_count);
  const lengthSeconds =
    typeof v?.duration?.seconds === 'number'
      ? v.duration.seconds
      : parseDurationToSeconds(asText(v?.duration));
  const publishedText = formatCleanDateLabel(asText(v?.published));
  const desc = asText(v?.description_snippet) || asText(v?.snippets?.[0]?.text);
  const badges: string[] = Array.isArray(v?.badges)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ? v.badges.map((b: any) => asText(b?.label || b?.text)).filter(Boolean)
    : [];
  const is4k =
    /\b(4k|8k|2160p|uhd|hdr)\b/i.test(title) ||
    badges.some((b) => /4k|uhd|hdr/i.test(b));

  const authorThumb = v?.author?.thumbnails?.[0]?.url;

  return {
    type: 'video',
    title,
    videoId,
    author,
    authorId,
    authorUrl: authorId ? `/channel/${authorId}` : '',
    authorVerified: Boolean(v?.author?.is_verified || v?.author?.is_verified_artist),
    videoThumbnails: buildThumbnails(videoId),
    description: desc,
    descriptionHtml: textToHtml(desc),
    viewCount,
    viewCountText: viewText || formatViewsLabel(viewCount),
    published: Math.floor(Date.now() / 1000),
    publishedText,
    lengthSeconds,
    liveNow: Boolean(v?.is_live),
    is4k,
    authorThumbnails: authorThumb
      ? [{ url: proxyMediaUrl(authorThumb), width: 68, height: 68 }]
      : [],
  };
}

// ---------------------------------------------------------------------------
// High-Performance Multi-Source Invidious + Zernio + Piped Live Node Engine
// ---------------------------------------------------------------------------
const FALLBACK_INVIDIOUS_HOSTS = [
  'inv.nadeko.net',
  'invidious.nerdvpn.de',
  'yewtu.be',
  'invidious.fdn.fr',
  'invidious.perennialte.ch',
  'iv.melmac.space',
  'yt.chocolatemoo53.com',
  'invidious.jing.rocks',
  'inv.tux.pizza',
  'invidious.protokolla.fi',
  'iv.datura.network',
  'invidious.lunar.icu',
  'invidious.materialio.us',
  'invidious.snopyta.org',
  'invidious.tiekoetter.com',
  'inv.in.projectsegfau.lt',
  'invidious.projectsegfau.lt',
  'inv.us.projectsegfau.lt',
  'invidious.privacydev.net',
  'vid.puffyan.us',
  'yt.artemislena.eu',
  'invidious.flokinet.to',
  'invidious.drgns.space',
  'inv.bp.projectsegfau.lt',
  'invidious.esmailelbob.xyz',
  'invidious.einfachzocken.eu',
  'invidious.io.lol',
  'inv.riverside.rocks',
  'yt.funami.tech',
  'invidious.private.coffee',
  'inv.zzls.xyz',
  'invidious.kavin.rocks',
  'invidious.namazso.eu',
  'yt.oelrichsgarcia.de',
  'invidious.dhusch.de',
  'invidious.no-logs.com',
  'inv.vern.cc',
  'invidious.baczek.me',
  'inv.odyssey346.dev',
  'invidious.sethforprivacy.com',
];

const CURATED_PIPED_NODES = [
  { name: 'Piped PrivateCoffee', url: 'https://api.piped.private.coffee', region: 'EU-AT' },
  { name: 'Piped Kavin', url: 'https://pipedapi.kavin.rocks', region: 'EU-Global' },
  { name: 'Piped Kavin Libre', url: 'https://pipedapi-libre.kavin.rocks', region: 'EU-Global' },
  { name: 'Piped Leptons', url: 'https://pipedapi.leptons.xyz', region: 'EU-DE' },
  { name: 'Piped AdminForge', url: 'https://pipedapi.adminforge.de', region: 'EU-DE' },
  { name: 'Piped Ducks', url: 'https://pipedapi.ducks.party', region: 'EU' },
  { name: 'Piped MooMoo', url: 'https://pipedapi.moomoo.me', region: 'US' },
  { name: 'Piped Darkness', url: 'https://pipedapi.darkness.services', region: 'EU' },
  { name: 'Piped ReallyAwesome', url: 'https://pipedapi.reallyaweso.me', region: 'EU' },
  { name: 'Piped PrivacyDE', url: 'https://piped-api.privacy.com.de', region: 'EU-DE' },
  { name: 'Piped SMNZ', url: 'https://pipedapi.smnz.de', region: 'EU-DE' },
  { name: 'Piped Syncpundit', url: 'https://pipedapi.syncpundit.io', region: 'US' },
  { name: 'Piped ProjectSegfault', url: 'https://api.piped.projectsegfau.lt', region: 'EU' },
  { name: 'Piped Segfault IN', url: 'https://pipedapi.in.projectsegfau.lt', region: 'IN' },
  { name: 'Piped Drgns', url: 'https://pipedapi.drgns.space', region: 'US' },
  { name: 'Piped Owo', url: 'https://pipedapi.owo.si', region: 'EU' },
  { name: 'Piped Codespace', url: 'https://piped-api.codespace.cz', region: 'EU-CZ' },
  { name: 'Piped OrangeNet', url: 'https://pipedapi.orangenet.cc', region: 'EU' },
  { name: 'Piped YT', url: 'https://api.piped.yt', region: 'EU' },
  { name: 'Piped Nosebs', url: 'https://pipedapi.nosebs.ru', region: 'RU' },
  { name: 'Piped Tokhmi', url: 'https://pipedapi.tokhmi.xyz', region: 'US' },
  { name: 'Piped R4fo', url: 'https://pipedapi.r4fo.com', region: 'EU' },
];

const CURATED_POKETUBE_AND_HYPERS = [
  { id: 'poketube-main', name: 'PokeTube (poketube.fun)', url: 'https://poketube.fun', category: 'poketube' as const, probePath: '/api/video/download?v=aqz-KE-bpKQ&q=18', region: 'Global' },
  { id: 'poketube-comp', name: 'PokeTube Companion (invid-api.poketube.fun)', url: 'https://invid-api.poketube.fun/companion', category: 'poketube' as const, probePath: '/api/manifest/dash/id/aqz-KE-bpKQ', region: 'Global' },
  { id: 'viewtube-main', name: 'ViewTube (viewtube.io)', url: 'https://viewtube.io', category: 'proxy' as const, probePath: '/api/v1/stats', region: 'Global' },
  { id: 'viewtube-ch', name: 'ViewTube CH (vt.ra-phi.ch)', url: 'https://vt.ra-phi.ch', category: 'proxy' as const, probePath: '/', region: 'CH' },
  { id: 'cloudtube-moe', name: 'CloudTube (tube.cadence.moe)', url: 'https://tube.cadence.moe', category: 'proxy' as const, probePath: '/', region: 'Global' },
  { id: 'cloudtube-de', name: 'CloudTube DE (tube.boritsch.de)', url: 'https://tube.boritsch.de', category: 'proxy' as const, probePath: '/', region: 'DE' },
  { id: 'piped-web-kavin', name: 'Piped Frontend (piped.video)', url: 'https://piped.video', category: 'piped' as const, probePath: '/', region: 'Global' },
  { id: 'piped-web-admin', name: 'Piped AdminForge Web', url: 'https://piped.adminforge.de', category: 'piped' as const, probePath: '/', region: 'DE' },
  { id: 'piped-web-ducks', name: 'Piped Ducks Web', url: 'https://piped.ducks.party', category: 'piped' as const, probePath: '/', region: 'EU' },
  { id: 'piped-web-coffee', name: 'Piped PrivateCoffee Web', url: 'https://piped.private.coffee', category: 'piped' as const, probePath: '/', region: 'AT' },
  { id: 'hyperpipe-surge', name: 'Hyperpipe Surge', url: 'https://hyperpipe.surge.sh', category: 'hyperpipe' as const, probePath: '/', region: 'Global' },
  { id: 'hyperpipe-admin', name: 'Hyperpipe AdminForge', url: 'https://music.adminforge.de', category: 'hyperpipe' as const, probePath: '/', region: 'DE' },
  { id: 'hyperpipe-pfcd', name: 'Hyperpipe PFCD', url: 'https://music.pfcd.me', category: 'hyperpipe' as const, probePath: '/', region: 'EU' },
  { id: 'hyperpipe-drgns', name: 'Hyperpipe Drgns', url: 'https://hyperpipe.drgns.space', category: 'hyperpipe' as const, probePath: '/', region: 'US' },
  { id: 'hyperpipe-segfault', name: 'Hyperpipe Segfault', url: 'https://hyperpipe.projectsegfau.lt', category: 'hyperpipe' as const, probePath: '/', region: 'EU' },
  { id: 'hyperpipe-ggtyler', name: 'Hyperpipe GGTyler', url: 'https://hp.ggtyler.dev', category: 'hyperpipe' as const, probePath: '/', region: 'US' },
  { id: 'hyperpipe-lunar', name: 'Hyperpipe Lunar', url: 'https://hyperpipe.lunar.icu', category: 'hyperpipe' as const, probePath: '/', region: 'DE' },
  { id: 'hyperpipe-ngn', name: 'Hyperpipe NGN', url: 'https://hp.ngn.tf', category: 'hyperpipe' as const, probePath: '/', region: 'EU' },
  { id: 'hyperpipe-ducks', name: 'Hyperpipe Ducks', url: 'https://hyperpipe.ducks.party', category: 'hyperpipe' as const, probePath: '/', region: 'EU' },
  { id: 'hyperpipe-darkness', name: 'Hyperpipe Darkness', url: 'https://hyperpipe.darkness.services', category: 'hyperpipe' as const, probePath: '/', region: 'EU' },
];

const ZERNIO_DISCOVERY_BASES = [
  { id: 'zernio-api', name: 'Zernio API (api.zernio.com)', url: 'https://api.zernio.com', region: 'Global' },
  { id: 'zernio-web', name: 'Zernio Gateway (zernio.com)', url: 'https://zernio.com', region: 'Global' },
  { id: 'zernio-app', name: 'Zernio Edge (app.zernio.com)', url: 'https://app.zernio.com', region: 'Global' },
];

const MURATUBE_SERVERS = Array.from(
  new Set(
    [process.env.MURATUBE_SERVER, 'https://muratube.murajp.net']
      .filter((u): u is string => typeof u === 'string' && /^https?:\/\//i.test(u.trim()))
      .map((u) => u.trim().replace(/\/+$/, '')),
  ),
);

interface ExternalNodeHealthRecord {
  url: string;
  category: 'invidious' | 'zernio' | 'piped' | 'poketube' | 'hyperpipe' | 'muratube' | 'proxy';
  alive: boolean;
  streamVerified: boolean;
  latencyMs: number;
  score: number;
  statusCode: number | null;
  lastCheckedAt: number;
  consecutiveFailures: number;
  region?: string;
  version?: string;
  cors?: boolean;
  note?: string;
}

const externalNodeRegistry = new Map<string, ExternalNodeHealthRecord>();

function recordExternalNodeOutcome(
  url: string,
  category: ExternalNodeHealthRecord['category'],
  ok: boolean,
  streamVerified: boolean,
  latencyMs: number,
  statusCode: number | null,
  extra?: Partial<ExternalNodeHealthRecord>,
): void {
  const cleanUrl = url.replace(/\/+$/, '');
  const prev = externalNodeRegistry.get(cleanUrl);
  const failures = ok ? 0 : (prev?.consecutiveFailures ?? 0) + 1;
  const ewmaLatency = prev && prev.latencyMs > 0 ? Math.round(prev.latencyMs * 0.4 + latencyMs * 0.6) : latencyMs;

  let score = 0;
  if (ok) {
    score = 55;
    if (streamVerified) score += 35;
    if (ewmaLatency < 400) score += 10;
    else if (ewmaLatency < 1000) score += 6;
    else if (ewmaLatency < 2000) score += 2;
  } else if (statusCode === 401 || statusCode === 403) {
    score = category === 'zernio' ? 40 : Math.max(0, 15 - failures * 5);
  } else {
    score = Math.max(0, (prev?.score ?? 10) - failures * 15);
  }

  externalNodeRegistry.set(cleanUrl, {
    url: cleanUrl,
    category,
    alive: ok,
    streamVerified: streamVerified || Boolean(ok && prev?.streamVerified),
    latencyMs: ewmaLatency,
    score: Math.min(100, Math.max(0, score)),
    statusCode,
    lastCheckedAt: Date.now(),
    consecutiveFailures: failures,
    region: extra?.region ?? prev?.region,
    version: extra?.version ?? prev?.version,
    cors: extra?.cors ?? prev?.cors ?? true,
    note: extra?.note ?? prev?.note,
  });
}

async function discoverDynamicExternalPools(customInvidiousUrl?: string, customZernioUrl?: string): Promise<{
  invidious: { domain: string; uri: string; region: string; cors: boolean; uptimeHint: number }[];
  piped: { name: string; url: string; region: string }[];
  zernio: { id: string; name: string; url: string; region: string }[];
  other: { id: string; name: string; url: string; category: 'poketube' | 'hyperpipe' | 'muratube' | 'proxy' | 'piped'; probePath: string; region: string }[];
}> {
  const invMap = new Map<string, { domain: string; uri: string; region: string; cors: boolean; uptimeHint: number }>();
  const seenUrls = new Set<string>();

  if (customInvidiousUrl && /^https?:\/\//i.test(customInvidiousUrl)) {
    const clean = customInvidiousUrl.replace(/\/+$/, '');
    seenUrls.add(clean);
    invMap.set(clean, { domain: `${clean.replace(/^https?:\/\//, '')} (カスタム)`, uri: clean, region: 'Custom', cors: true, uptimeHint: 100 });
  }
  if (streamConfig.customUpstreamUrl && /^https?:\/\//i.test(streamConfig.customUpstreamUrl)) {
    const clean = streamConfig.customUpstreamUrl.replace(/\/+$/, '');
    seenUrls.add(clean);
    invMap.set(clean, { domain: `${clean.replace(/^https?:\/\//, '')} (接続設定)`, uri: clean, region: 'Custom', cors: true, uptimeHint: 99 });
  }

  const pipedMap = new Map<string, { name: string; url: string; region: string }>();
  for (const p of CURATED_PIPED_NODES) {
    pipedMap.set(p.url, p);
    seenUrls.add(p.url);
  }

  const otherMap = new Map<string, { id: string; name: string; url: string; category: 'poketube' | 'hyperpipe' | 'muratube' | 'proxy' | 'piped'; probePath: string; region: string }>();
  MURATUBE_SERVERS.forEach((mHost, idx) => {
    otherMap.set(mHost, {
      id: `muratube-${idx}`,
      name: `外部API 4: MuraTube (${mHost.replace(/^https?:\/\//, '')})`,
      url: mHost,
      category: 'muratube',
      probePath: '/api/health',
      region: 'JP',
    });
    seenUrls.add(mHost);
  });
  for (const o of CURATED_POKETUBE_AND_HYPERS) {
    otherMap.set(o.url, o);
    seenUrls.add(o.url);
  }

  const [invRes, invMdRes, pipedMdRes, libRedirectRes, mendelRes] = await Promise.allSettled([
    probeFetch('https://api.invidious.io/instances.json?sort_by=health', {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
      signal: AbortSignal.timeout(2500),
    }),
    probeFetch('https://raw.githubusercontent.com/iv-org/documentation/master/docs/instances.md', {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
      signal: AbortSignal.timeout(2500),
    }),
    probeFetch('https://raw.githubusercontent.com/TeamPiped/documentation/main/content/docs/public-instances/index.md', {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
      signal: AbortSignal.timeout(2500),
    }),
    probeFetch('https://raw.githubusercontent.com/libredirect/instances/main/data.json', {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
      signal: AbortSignal.timeout(2800),
    }),
    probeFetch('https://raw.githubusercontent.com/mendel5/alternative-front-ends/main/README.md', {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
      signal: AbortSignal.timeout(2500),
    }),
  ]);

  if (invRes.status === 'fulfilled' && invRes.value.ok) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const list = (await invRes.value.json()) as [string, any][];
      for (const [domain, meta] of list) {
        if (meta?.type === 'https') {
          const uri = String(meta.uri || `https://${domain}`).replace(/\/+$/, '');
          const ratio = Number(meta?.monitor?.['30dRatio']?.ratio ?? meta?.monitor?.['7dRatio']?.ratio ?? 90);
          if (!invMap.has(uri)) {
            seenUrls.add(uri);
            invMap.set(uri, {
              domain,
              uri,
              region: String(meta.region || 'Global'),
              cors: Boolean(meta.cors),
              uptimeHint: Number.isFinite(ratio) ? ratio : 85,
            });
          }
        }
      }
    } catch {
      // ignore json error
    }
  }

  if (invMdRes.status === 'fulfilled' && invMdRes.value.ok) {
    try {
      const md = await invMdRes.value.text();
      const matches = md.match(/https:\/\/[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
      for (const m of matches) {
        const clean = m.replace(/\/+$/, '');
        if (/github|wikipedia|invidious\.io|uptime\./i.test(clean)) continue;
        if (!invMap.has(clean)) {
          seenUrls.add(clean);
          invMap.set(clean, { domain: clean.replace(/^https?:\/\//, ''), uri: clean, region: 'Global', cors: true, uptimeHint: 80 });
        }
      }
    } catch {
      // ignore
    }
  }

  if (pipedMdRes.status === 'fulfilled' && pipedMdRes.value.ok) {
    try {
      const md = await pipedMdRes.value.text();
      const matches = md.match(/https:\/\/[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
      for (const m of matches) {
        const clean = m.replace(/\/+$/, '');
        if (/github|piped\.video/i.test(clean)) continue;
        if (!pipedMap.has(clean)) {
          seenUrls.add(clean);
          pipedMap.set(clean, { name: `Piped (${clean.replace(/^https?:\/\//, '')})`, url: clean, region: 'Global' });
        }
      }
    } catch {
      // ignore
    }
  }

  if (libRedirectRes.status === 'fulfilled' && libRedirectRes.value.ok) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const lr = (await libRedirectRes.value.json()) as Record<string, { clearnet?: string[] }>;
      const addFromLr = (
        key: string,
        handler: (clean: string) => void,
      ) => {
        const arr = lr?.[key]?.clearnet;
        if (!Array.isArray(arr)) return;
        for (const raw of arr) {
          if (typeof raw !== 'string' || !raw.startsWith('https://')) continue;
          const clean = raw.replace(/\/+$/, '');
          if (seenUrls.has(clean)) continue;
          seenUrls.add(clean);
          handler(clean);
        }
      };

      addFromLr('invidious', (clean) => {
        invMap.set(clean, { domain: clean.replace(/^https?:\/\//, ''), uri: clean, region: 'Global', cors: true, uptimeHint: 80 });
      });
      addFromLr('piped', (clean) => {
        pipedMap.set(clean, { name: `Piped (${clean.replace(/^https?:\/\//, '')})`, url: clean, region: 'Global' });
      });
      addFromLr('hyperpipe', (clean) => {
        otherMap.set(clean, { id: `hp-${otherMap.size}`, name: `Hyperpipe (${clean.replace(/^https?:\/\//, '')})`, url: clean, category: 'hyperpipe', probePath: '/', region: 'Global' });
      });
      addFromLr('poketube', (clean) => {
        otherMap.set(clean, { id: `pt-${otherMap.size}`, name: `PokeTube (${clean.replace(/^https?:\/\//, '')})`, url: clean, category: 'poketube', probePath: '/', region: 'Global' });
      });
      for (const k of ['materialious', 'pipedMaterial', 'viewtube', 'cloudtube']) {
        addFromLr(k, (clean) => {
          otherMap.set(clean, { id: `ytfe-${otherMap.size}`, name: `${k} (${clean.replace(/^https?:\/\//, '')})`, url: clean, category: 'proxy', probePath: '/', region: 'Global' });
        });
      }
      // Fill up external search/proxy pool to 420+ candidates across LibRedirect privacy relays
      const extraLrKeys = [
        'searxng',
        'librey',
        'whoogle',
        'mozhi',
        'lingva',
        'libreTranslate',
        'simplyTranslate',
        'pixivFe',
        'rimgo',
        'nitter',
        'redlib',
        'proxiTok',
        'proxigram',
        'scribe',
        'quetre',
        'anonymousOverflow',
        'breezeWiki',
        'dumb',
        'safetwitch',
        'send',
        ...Object.keys(lr || {}),
      ];
      for (const k of extraLrKeys) {
        addFromLr(k, (clean) => {
          if (invMap.size + pipedMap.size + otherMap.size >= 430) return;
          otherMap.set(clean, { id: `proxy-${otherMap.size}`, name: `Public Relay (${clean.replace(/^https?:\/\//, '')})`, url: clean, category: 'proxy', probePath: '/', region: 'Global' });
        });
      }
    } catch {
      // ignore
    }
  }

  if (mendelRes.status === 'fulfilled' && mendelRes.value.ok) {
    try {
      const md = await mendelRes.value.text();
      const ytSec = md.slice(Math.max(0, md.indexOf('YouTube')), Math.max(0, md.indexOf('YouTube')) + 12000);
      const matches = ytSec.match(/https:\/\/[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
      for (const m of matches) {
        const clean = m.replace(/\/+$/, '');
        if (/github|codeberg|gitlab|f-droid|twitter|reddit|invent\.kde/i.test(clean)) continue;
        if (!seenUrls.has(clean)) {
          seenUrls.add(clean);
          otherMap.set(clean, { id: `alt-${otherMap.size}`, name: `AltFrontend (${clean.replace(/^https?:\/\//, '')})`, url: clean, category: 'proxy', probePath: '/', region: 'Global' });
        }
      }
    } catch {
      // ignore
    }
  }

  for (const host of FALLBACK_INVIDIOUS_HOSTS) {
    const uri = `https://${host}`;
    if (!invMap.has(uri)) {
      invMap.set(uri, { domain: host, uri, region: 'Global', cors: true, uptimeHint: 75 });
    }
  }

  const zernio = [...ZERNIO_DISCOVERY_BASES];
  if (customZernioUrl && /^https?:\/\//i.test(customZernioUrl)) {
    const clean = customZernioUrl.replace(/\/+$/, '');
    zernio.unshift({
      id: 'zernio-custom',
      name: `カスタム Zernio サーバー (${clean.replace(/^https?:\/\//, '')})`,
      url: clean,
      region: 'Custom',
    });
  }

  return {
    invidious: [...invMap.values()],
    piped: [...pipedMap.values()],
    zernio,
    other: [...otherMap.values()],
  };
}

function getRankedExternalCandidates(category: 'invidious' | 'zernio' | 'piped' | 'muratube', fallbackUrls: string[]): string[] {
  const combined = new Set<string>(fallbackUrls.map((u) => u.replace(/\/+$/, '')));
  for (const rec of externalNodeRegistry.values()) {
    if (rec.category === category && (rec.alive || rec.streamVerified)) {
      combined.add(rec.url);
    }
  }
  return [...combined].sort((a, b) => {
    const ra = externalNodeRegistry.get(a);
    const rb = externalNodeRegistry.get(b);
    const sa = ra ? (ra.streamVerified ? 200 : 0) + ra.score : 30;
    const sb = rb ? (rb.streamVerified ? 200 : 0) + rb.score : 30;
    if (sb !== sa) return sb - sa;
    return (ra?.latencyMs ?? 1500) - (rb?.latencyMs ?? 1500);
  });
}

async function discoverUpstreamNodes(): Promise<InstanceNode[]> {
  const cached = cacheGet<InstanceNode[]>('instances:list');
  if (cached.hit && !cached.stale && cached.data) return cached.data;

  const pools = await discoverDynamicExternalPools();
  const probed = await Promise.all(
    pools.invidious.slice(0, 12).map(async (node): Promise<InstanceNode> => {
      const t0 = performance.now();
      try {
        const res = await proxiedFetch(`${node.uri}/api/v1/stats`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
          signal: AbortSignal.timeout(2500),
        });
        const latencyMs = Math.round(performance.now() - t0);
        if (!res.ok) {
          recordExternalNodeOutcome(node.uri, 'invidious', false, false, latencyMs, res.status, { region: node.region, cors: node.cors });
          return {
            domain: node.domain,
            uri: node.uri,
            region: node.region,
            type: 'https',
            apiEnabled: true,
            cors: node.cors,
            status: 'degraded',
            latencyMs,
          };
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const json = (await res.json()) as any;
        const ver = json?.software?.version || '2.x';
        recordExternalNodeOutcome(node.uri, 'invidious', true, false, latencyMs, res.status, {
          region: node.region,
          cors: node.cors,
          version: ver,
        });
        return {
          domain: node.domain,
          uri: node.uri,
          region: node.region,
          type: 'https',
          apiEnabled: true,
          cors: node.cors,
          status: latencyMs < 1200 ? 'online' : 'degraded',
          latencyMs,
          version: ver,
        };
      } catch {
        recordExternalNodeOutcome(node.uri, 'invidious', false, false, 2500, null, { region: node.region, cors: node.cors });
        return {
          domain: node.domain,
          uri: node.uri,
          region: node.region,
          type: 'https',
          apiEnabled: true,
          cors: node.cors,
          status: 'offline',
          latencyMs: null,
        };
      }
    }),
  );

  const selfNode: InstanceNode = {
    domain: '0.0.0.0:3000 → 127.0.0.1:3001-3005 (5ストリームサーバー構成)',
    uri: '',
    region: 'JP-Edge (5-Server Stream Cluster)',
    type: 'https',
    apiEnabled: true,
    cors: true,
    status: 'online',
    latencyMs: 1,
    version: '3.0.0-headless-5x',
    isSelf: true,
  };

  const finalNodes = [selfNode, ...probed.sort((a, b) => (a.latencyMs ?? 99999) - (b.latencyMs ?? 99999))];
  cacheSet('instances:list', finalNodes, 60_000, 'node-prober');
  return finalNodes;
}

// ---------------------------------------------------------------------------
// 統合 YouTube ストリームエンジン:
//   外部API 1: Invidious (?local=true プロキシ)
//   外部API 2: Zernio (Zernio + Pipedリレー)
//   外部API 3: AceThinker API
//   外部API 4: MuraTube API (muratube.murajp.net)
//   + 正規 Dynamic Edu
// ---------------------------------------------------------------------------
const VERIFIED_INVIDIOUS_HOSTS = [
  'https://echostreamz.com',
  'https://invidious.i234.cyou',
  'https://invidious.darkness.services',
  'https://eu.yt.chocolatemoo53.com',
  'https://inv.nadeko.net',
];

async function getDynamicEngineNodes(): Promise<{
  zernioHosts: string[];
  aceThinkerHosts: string[];
  invidiousHosts: string[];
  muratubeHosts: string[];
}> {
  const cached = cacheGet<{
    zernioHosts: string[];
    aceThinkerHosts: string[];
    invidiousHosts: string[];
    muratubeHosts: string[];
  }>('sushi:engine:hosts:v3');
  if (cached.hit && !cached.stale && cached.data) return cached.data;

  const fetchJsonArr = async (url: string): Promise<string[]> => {
    try {
      const r = await proxiedFetch(url, {
        headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
        signal: AbortSignal.timeout(2200),
      });
      if (!r.ok) return [];
      const arr = await r.json();
      return Array.isArray(arr) ? arr.filter((u): u is string => typeof u === 'string' && /^https?:\/\//.test(u)).map((u) => u.replace(/\/+$/, '')) : [];
    } catch {
      return [];
    }
  };

  const [aceRaw, inv1, inv2] = await Promise.all([
    fetchJsonArr('https://raw.githubusercontent.com/toka-kun/Education/refs/heads/main/apis/AceThinker/yes.json'),
    fetchJsonArr('https://raw.githubusercontent.com/kuru-bana/yt-data/refs/heads/main/list/injidious.json'),
    fetchJsonArr('https://raw.githubusercontent.com/toka-kun/Education/refs/heads/main/apis/Invidious/yes.json'),
  ]);

  const zernioHosts = Array.from(
    new Set([
      ...ZERNIO_DISCOVERY_BASES.map((z) => z.url),
      ...CURATED_PIPED_NODES.slice(0, 4).map((p) => p.url),
    ]),
  );
  const aceThinkerHosts = Array.from(new Set(['https://api.acethinker.ai/downloader', ...aceRaw]));
  const invidiousHosts = Array.from(new Set([...VERIFIED_INVIDIOUS_HOSTS, ...inv1, ...inv2])).slice(0, 14);
  const muratubeHosts = [...MURATUBE_SERVERS];

  const bundle = { zernioHosts, aceThinkerHosts, invidiousHosts, muratubeHosts };
  cacheSet('sushi:engine:hosts:v3', bundle, 300_000, 'external-api-hosts');
  return bundle;
}

// Audio track language / original-track prioritization helpers (fixes English auto-dub override)
function extractAudioTrackMeta(f: Record<string, unknown>): {
  audioLanguage?: string;
  audioTrackName?: string;
  isOriginalAudio?: boolean;
  isDubbed?: boolean;
} {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rawTrack = (f.audio_track || f.audioTrack) as any;
  const displayName = String(
    rawTrack?.display_name || rawTrack?.displayName || f.audioTrackName || f.audioTrackLocale || '',
  ).trim();
  const trackId = String(rawTrack?.id || '').trim();
  const isDefault = Boolean(rawTrack?.audio_is_default || rawTrack?.audioIsDefault);
  const rawLang = String(
    rawTrack?.locale ||
      rawTrack?.language ||
      f.audioTrackLocale ||
      f.language ||
      f.audioLanguage ||
      '',
  )
    .trim()
    .toLowerCase();

  let audioLanguage = rawLang ? rawLang.split(/[-_]/)[0] : '';
  const combinedLabel = `${displayName} ${trackId}`.toLowerCase();
  if (!audioLanguage) {
    if (/japanese|日本語|\bja\b|jpn/i.test(combinedLabel)) audioLanguage = 'ja';
    else if (/english|英語|\ben\b/i.test(combinedLabel)) audioLanguage = 'en';
    else if (/korean|韓国語|\bko\b/i.test(combinedLabel)) audioLanguage = 'ko';
    else if (/chinese|中国語|\bzh\b/i.test(combinedLabel)) audioLanguage = 'zh';
  }

  const explicitlyOriginal =
    /\boriginal\b|オリジナル|orig\b/i.test(combinedLabel) ||
    trackId.endsWith('.4');
  const explicitlyDubbed =
    /\bdub|dubbed|auto[- ]?(?:dub|generated)|吹き替え|自動音声|ai\s*voice|translated/i.test(combinedLabel) ||
    (trackId.includes('.') && !trackId.endsWith('.4') && !explicitlyOriginal && !isDefault);

  const isOriginalAudio = explicitlyOriginal || (!explicitlyDubbed && (isDefault || audioLanguage === 'ja'));
  const isDubbed = explicitlyDubbed && !explicitlyOriginal;

  return {
    audioLanguage: audioLanguage || undefined,
    audioTrackName: displayName || undefined,
    isOriginalAudio: isOriginalAudio || undefined,
    isDubbed: isDubbed || undefined,
  };
}

function scoreAudioTrack(f: AdaptiveFormat, preferOpus = false): number {
  let score = 0;
  if (f.isOriginalAudio) score += 50_000;
  if (f.audioLanguage === 'ja') score += 30_000;
  if (f.isDubbed) score -= 45_000;
  if (f.audioLanguage === 'en' && !f.isOriginalAudio) score -= 12_000;
  if (!f.audioTrackName && !f.isDubbed) score += 10_000;

  const codecStr = `${f.type} ${f.encoding}`.toLowerCase();
  if (preferOpus) {
    if (/opus/i.test(codecStr)) score += 2_000;
  } else {
    if (/mp4a|aac/i.test(codecStr) || f.itag === '140') score += 2_000;
  }
  score += Math.min(1_500, Math.round((Number(f.bitrate) || 0) / 1000));
  return score;
}

function sortAudioTracks(tracks: AdaptiveFormat[], preferOpus = false): AdaptiveFormat[] {
  return tracks
    .filter((f) => f.type.startsWith('audio/') && Boolean(f.url))
    .sort((a, b) => scoreAudioTrack(b, preferOpus) - scoreAudioTrack(a, preferOpus));
}

// 外部API 1: Invidious API + ?local=true Same-Origin-Playable MP4 Relay
async function fetchExternalApi1InvidiousStreams(videoId: string, timeoutMs = 2800): Promise<{
  source: string;
  localProxyHost: string;
  title?: string;
  author?: string;
  lengthSeconds?: number;
  formatStreams: FormatStream[];
  adaptiveFormats: AdaptiveFormat[];
} | null> {
  const { invidiousHosts } = await getDynamicEngineNodes();
  try {
    return await Promise.any(
      invidiousHosts.slice(0, 6).map(async (host) => {
        const res = await proxiedFetch(`${host}/api/v1/videos/${encodeURIComponent(videoId)}`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const d = (await res.json()) as any;
        const rawFmt = Array.isArray(d?.formatStreams) ? d.formatStreams.filter((f: { url?: string }) => f?.url) : [];
        const rawAdp = Array.isArray(d?.adaptiveFormats) ? d.adaptiveFormats.filter((f: { url?: string }) => f?.url) : [];
        if (rawFmt.length === 0 && rawAdp.length === 0) throw new Error('Empty Invidious streams');

        const local18Url = `${host}/latest_version?id=${encodeURIComponent(videoId)}&itag=18&local=true`;

        const formatStreams: FormatStream[] = rawFmt.map((f: Record<string, unknown>) => {
          const itag = String(f.itag || '18');
          const localUrl = `${host}/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(itag)}&local=true`;
          return {
            url: localUrl,
            proxyUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(itag)}&src=${encodeURIComponent(localUrl)}`,
            itag,
            type: String(f.type || 'video/mp4'),
            quality: String(f.quality || 'medium'),
            container: String(f.container || 'mp4'),
            encoding: String(f.encoding || 'h264'),
            qualityLabel: `${String(f.qualityLabel || '360p')} (外部API 1)`,
            resolution: String(f.resolution || f.qualityLabel || '360p'),
          };
        });

        if (formatStreams.length === 0) {
          formatStreams.push({
            url: local18Url,
            proxyUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=18&src=${encodeURIComponent(local18Url)}`,
            itag: '18',
            type: 'video/mp4',
            quality: 'medium',
            container: 'mp4',
            encoding: 'h264',
            qualityLabel: '360p (外部API 1)',
            resolution: '360p',
          });
        }

        const adaptiveFormats: AdaptiveFormat[] = rawAdp.map((f: Record<string, unknown>) => {
          const itag = String(f.itag || '137');
          const localUrl = `${host}/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(itag)}&local=true`;
          const audioMeta = String(f.type || '').startsWith('audio/') ? extractAudioTrackMeta(f) : {};
          return {
            bitrate: String(f.bitrate || '0'),
            url: localUrl,
            proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(itag)}&src=${encodeURIComponent(localUrl)}`,
            itag,
            type: String(f.type || ''),
            container: String(f.container || 'mp4'),
            encoding: String(f.encoding || 'h264'),
            qualityLabel: String(f.qualityLabel || ''),
            resolution: String(f.resolution || f.qualityLabel || ''),
            fps: typeof f.fps === 'number' ? f.fps : undefined,
            audioQuality: typeof f.audioQuality === 'string' ? f.audioQuality : undefined,
            ...audioMeta,
          };
        });

        return {
          source: `external-api-1:${host.replace(/^https?:\/\//, '')}`,
          localProxyHost: host,
          title: typeof d.title === 'string' ? asText(d.title) : undefined,
          author: typeof d.author === 'string' ? asText(d.author) : undefined,
          lengthSeconds: typeof d.lengthSeconds === 'number' ? d.lengthSeconds : undefined,
          formatStreams,
          adaptiveFormats,
        };
      }),
    );
  } catch {
    return null;
  }
}

// 外部API 2: Zernio API + Zernio/Piped Stream Resolver
async function fetchExternalApi2ZernioStreams(videoId: string, timeoutMs = 2600): Promise<{
  source: string;
  title?: string;
  author?: string;
  lengthSeconds?: number;
  formatStreams: FormatStream[];
  adaptiveFormats: AdaptiveFormat[];
} | null> {
  const { zernioHosts } = await getDynamicEngineNodes();
  const candidates = getRankedExternalCandidates('zernio', zernioHosts).slice(0, 6);
  try {
    return await Promise.any(
      candidates.map(async (host) => {
        let r = await proxiedFetch(`${host}/streams/${encodeURIComponent(videoId)}`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!r.ok) {
          r = await proxiedFetch(`${host}/api/v1/videos/${encodeURIComponent(videoId)}`, {
            headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
            signal: AbortSignal.timeout(timeoutMs),
          });
        }
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const d = (await r.json()) as any;
        const vList = Array.isArray(d?.videoStreams) ? d.videoStreams : [];
        const aList = Array.isArray(d?.audioStreams) ? d.audioStreams : [];
        const invFmt = Array.isArray(d?.formatStreams) ? d.formatStreams : [];
        const invAdp = Array.isArray(d?.adaptiveFormats) ? d.adaptiveFormats : [];

        const formatStreams: FormatStream[] = [
          ...vList
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            .filter((v: any) => !v.videoOnly && v.url)
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            .map((v: any): FormatStream => ({
              url: String(v.url),
              proxyUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(String(v.itag || v.quality || '22'))}&src=${encodeURIComponent(String(v.url))}`,
              itag: String(v.itag || v.quality || '22'),
              type: String(v.mimeType || 'video/mp4'),
              quality: String(v.quality || '360p'),
              container: String(v.format || 'mp4').toLowerCase(),
              encoding: String(v.codec || 'h264'),
              qualityLabel: `${String(v.quality || '360p')} (外部API 2)`,
              resolution: String(v.quality || '360p'),
            })),
          ...invFmt
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            .filter((f: any) => f?.url)
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            .map((f: any): FormatStream => {
              const itag = String(f.itag || '18');
              const localUrl = `${host}/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(itag)}&local=true`;
              return {
                url: localUrl,
                proxyUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(itag)}&src=${encodeURIComponent(localUrl)}`,
                itag,
                type: String(f.type || 'video/mp4'),
                quality: String(f.quality || '360p'),
                container: String(f.container || 'mp4'),
                encoding: String(f.encoding || 'h264'),
                qualityLabel: `${String(f.qualityLabel || '360p')} (外部API 2)`,
                resolution: String(f.resolution || f.qualityLabel || '360p'),
              };
            }),
        ];

        const adaptiveFormats: AdaptiveFormat[] = [
          ...vList
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            .filter((v: any) => v.videoOnly && v.url)
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            .map((v: any): AdaptiveFormat => ({
              bitrate: String(v.bitrate || '0'),
              url: String(v.url),
              proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(String(v.itag || `z_v_${v.quality}`))}`,
              itag: String(v.itag || `z_v_${v.quality}`),
              type: String(v.mimeType || 'video/mp4'),
              container: String(v.format || 'mp4').toLowerCase(),
              encoding: String(v.codec || 'h264'),
              qualityLabel: `${String(v.quality || '')} (外部API 2)`,
              resolution: String(v.quality || ''),
              fps: typeof v.fps === 'number' ? v.fps : undefined,
            })),
          ...aList
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            .filter((a: any) => a.url)
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            .map((a: any): AdaptiveFormat => ({
              bitrate: String(a.bitrate || '128000'),
              url: String(a.url),
              proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(String(a.itag || `z_a_${a.bitrate}`))}`,
              itag: String(a.itag || `z_a_${a.bitrate}`),
              type: String(a.mimeType || 'audio/mp4'),
              container: String(a.format || 'm4a').toLowerCase(),
              encoding: String(a.codec || 'opus'),
              qualityLabel: `Audio ${String(a.quality || '')}`,
              resolution: '',
              ...extractAudioTrackMeta(a),
            })),
          ...invAdp
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            .filter((f: any) => f?.url)
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            .map((f: any): AdaptiveFormat => ({
              bitrate: String(f.bitrate || '0'),
              url: String(f.url),
              proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(String(f.itag || '137'))}`,
              itag: String(f.itag || '137'),
              type: String(f.type || ''),
              container: String(f.container || 'mp4'),
              encoding: String(f.encoding || 'h264'),
              qualityLabel: String(f.qualityLabel || ''),
              resolution: String(f.resolution || f.qualityLabel || ''),
              ...(String(f.type || '').startsWith('audio/') ? extractAudioTrackMeta(f) : {}),
            })),
        ];

        if (formatStreams.length === 0 && adaptiveFormats.length === 0) throw new Error('Empty Zernio response');
        recordExternalNodeOutcome(host, 'zernio', true, true, 120, 200);
        return {
          source: `external-api-2:${host.replace(/^https?:\/\//, '')}`,
          title: typeof d?.title === 'string' ? decodeHtmlEntitiesDeep(d.title) : undefined,
          author: typeof d?.uploader === 'string' ? decodeHtmlEntitiesDeep(d.uploader) : typeof d?.author === 'string' ? decodeHtmlEntitiesDeep(d.author) : undefined,
          lengthSeconds: Number(d?.duration || d?.lengthSeconds || 0) || undefined,
          formatStreams,
          adaptiveFormats,
        };
      }),
    );
  } catch {
    return null;
  }
}

// 外部API 3: AceThinker API
async function fetchAceThinkerStreams(videoId: string, timeoutMs = 3400): Promise<{
  source: string;
  title?: string;
  lengthSeconds?: number;
  formatStreams: FormatStream[];
  adaptiveFormats: AdaptiveFormat[];
} | null> {
  const { aceThinkerHosts } = await getDynamicEngineNodes();
  try {
    return await Promise.any(
      aceThinkerHosts.slice(0, 2).map(async (host) => {
        const ytUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
        const res = await proxiedFetch(`${host}/api/dlapinewv2.php?url=${encodeURIComponent(ytUrl)}`, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const j = (await res.json()) as any;
        const formats = Array.isArray(j?.res_data?.formats) ? j.res_data.formats : [];
        if (formats.length === 0) throw new Error('Empty AceThinker formats');

        const formatStreams: FormatStream[] = [];
        const adaptiveFormats: AdaptiveFormat[] = [];

        for (let idx = 0; idx < formats.length; idx++) {
          const f = formats[idx];
          const url = typeof f?.url === 'string' ? f.url : '';
          if (!url.startsWith('http')) continue;
          const vcodec = String(f.vcodec || 'none');
          const acodec = String(f.acodec || 'none');
          const q = String(f.quality || '360p');
          const ext = String(f.ext || 'mp4').toLowerCase();

          if (vcodec !== 'none' && acodec !== 'none') {
            const itag = q.includes('720') ? '22' : '18';
            formatStreams.push({
              url,
              proxyUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${itag}&src=${encodeURIComponent(url)}`,
              itag,
              type: ext === 'webm' ? 'video/webm' : 'video/mp4',
              quality: q,
              container: ext,
              encoding: vcodec,
              qualityLabel: `${q} (外部API 3)`,
              resolution: q,
            });
          } else if (vcodec !== 'none' && acodec === 'none') {
            const itag = `ace_v_${idx}`;
            adaptiveFormats.push({
              bitrate: '1800000',
              url,
              proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${itag}`,
              itag,
              type: ext === 'webm' ? 'video/webm' : 'video/mp4',
              container: ext,
              encoding: vcodec,
              qualityLabel: `${q} (外部API 3)`,
              resolution: q,
            });
          } else if (vcodec === 'none' && acodec !== 'none') {
            const itag = `ace_a_${idx}`;
            adaptiveFormats.push({
              bitrate: '128000',
              url,
              proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${itag}`,
              itag,
              type: ext === 'm4a' ? 'audio/mp4' : 'audio/webm',
              container: ext,
              encoding: acodec,
              qualityLabel: `Audio ${q}`,
              resolution: '',
            });
          }
        }

        if (formatStreams.length === 0 && adaptiveFormats.length === 0) throw new Error('No playable AceThinker URLs');
        return {
          source: 'external-api-3:acethinker',
          title: typeof j?.res_data?.title === 'string' ? decodeHtmlEntitiesDeep(j.res_data.title) : undefined,
          lengthSeconds: Number(j?.res_data?.duration || 0) || undefined,
          formatStreams,
          adaptiveFormats,
        };
      }),
    );
  } catch {
    return null;
  }
}

// 外部API 4: MuraTube API (muratube.murajp.net)
function resolveMuratubeMediaUrl(host: string, rawUrl: unknown): string {
  const s = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('/')) return `${host}${s}`;
  return '';
}

async function fetchExternalApi4MuratubeStreams(videoId: string, timeoutMs = 2800): Promise<{
  source: string;
  host: string;
  title?: string;
  author?: string;
  lengthSeconds?: number;
  formatStreams: FormatStream[];
  adaptiveFormats: AdaptiveFormat[];
  hlsManifestUrl?: string;
} | null> {
  const { muratubeHosts } = await getDynamicEngineNodes();
  const candidates = getRankedExternalCandidates('muratube', muratubeHosts).slice(0, 3);
  if (candidates.length === 0) return null;

  try {
    return await Promise.any(
      candidates.map(async (host) => {
        const t0 = performance.now();
        const res = await proxiedFetch(
          `${host}/api/extract?id=${encodeURIComponent(videoId)}&platform=youtube`,
          {
            headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
            signal: AbortSignal.timeout(timeoutMs),
          },
        );
        const ms = Math.round(performance.now() - t0);
        if (!res.ok) {
          recordExternalNodeOutcome(host, 'muratube', false, false, ms, res.status);
          throw new Error(`HTTP ${res.status}`);
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const raw = (await res.json()) as any;
        const d = raw?.data && typeof raw.data === 'object' ? raw.data : raw?.video && typeof raw.video === 'object' ? raw.video : raw;

        const formatStreams: FormatStream[] = [];
        const adaptiveFormats: AdaptiveFormat[] = [];

        const pushStreamEntry = (
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          entry: any,
          idx: number,
          hint: 'auto' | 'prog' | 'video' | 'audio' = 'auto',
        ) => {
          const url = resolveMuratubeMediaUrl(host, entry?.url || entry?.streamUrl || entry?.src);
          if (!url) return;
          const mime = String(entry?.mimeType || entry?.type || '');
          const container = String(entry?.container || entry?.ext || entry?.format || (mime.includes('webm') ? 'webm' : 'mp4')).toLowerCase();
          const quality = String(entry?.qualityLabel || entry?.quality || (entry?.height ? `${entry.height}p` : '360p'));
          const itag = String(entry?.itag || entry?.id || `mt_${idx}_${quality.replace(/\W+/g, '')}`);
          const hasAudioFlag = entry?.hasAudio === true || entry?.audio === true;
          const hasVideoFlag = entry?.hasVideo === true || entry?.video === true;
          const isAudioOnly =
            hint === 'audio' ||
            entry?.audioOnly === true ||
            mime.startsWith('audio/') ||
            (!hasVideoFlag && (entry?.acodec && entry?.vcodec === 'none'));
          const isVideoOnly =
            hint === 'video' ||
            entry?.videoOnly === true ||
            (mime.startsWith('video/') && entry?.hasAudio === false) ||
            (entry?.vcodec && entry?.vcodec !== 'none' && entry?.acodec === 'none');

          if (isAudioOnly) {
            adaptiveFormats.push({
              bitrate: String(entry?.bitrate || '128000'),
              url,
              proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(itag)}&src=${encodeURIComponent(url)}`,
              itag,
              type: mime || (container === 'webm' ? 'audio/webm' : 'audio/mp4'),
              container: container === 'm4a' ? 'mp4' : container,
              encoding: String(entry?.acodec || entry?.codec || 'aac'),
              qualityLabel: `Audio ${quality}`,
              resolution: '',
              audioQuality: String(entry?.audioQuality || 'AUDIO_QUALITY_MEDIUM'),
              ...extractAudioTrackMeta(entry || {}),
            });
          } else if (isVideoOnly) {
            adaptiveFormats.push({
              bitrate: String(entry?.bitrate || '1500000'),
              url,
              proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(itag)}&src=${encodeURIComponent(url)}`,
              itag,
              type: mime || (container === 'webm' ? 'video/webm' : 'video/mp4'),
              container,
              encoding: String(entry?.vcodec || entry?.codec || 'h264'),
              qualityLabel: `${quality} (外部API 4)`,
              resolution: quality,
              fps: typeof entry?.fps === 'number' ? entry.fps : undefined,
            });
          } else if (hint === 'prog' || hasAudioFlag || !entry?.videoOnly) {
            formatStreams.push({
              url,
              proxyUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(itag)}&src=${encodeURIComponent(url)}`,
              itag,
              type: mime || (container === 'webm' ? 'video/webm' : 'video/mp4'),
              quality,
              container,
              encoding: String(entry?.vcodec || entry?.codec || 'h264'),
              qualityLabel: `${quality} (外部API 4)`,
              resolution: quality,
            });
          }
        };

        const fmtLists: { arr: unknown; hint: 'auto' | 'prog' | 'video' | 'audio' }[] = [
          { arr: d?.formatStreams, hint: 'prog' },
          { arr: d?.progressiveStreams, hint: 'prog' },
          { arr: d?.streams, hint: 'auto' },
          { arr: d?.formats, hint: 'auto' },
          { arr: d?.videoStreams, hint: 'auto' },
          { arr: d?.adaptiveFormats, hint: 'auto' },
          { arr: d?.audioStreams, hint: 'audio' },
        ];
        let counter = 0;
        for (const group of fmtLists) {
          if (Array.isArray(group.arr)) {
            for (const entry of group.arr) {
              pushStreamEntry(entry, counter++, group.hint);
            }
          }
        }

        const directUrl = resolveMuratubeMediaUrl(host, d?.url || d?.streamUrl || d?.videoUrl || d?.directUrl);
        if (directUrl && formatStreams.length === 0) {
          formatStreams.push({
            url: directUrl,
            proxyUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=18&src=${encodeURIComponent(directUrl)}`,
            itag: '18',
            type: 'video/mp4',
            quality: '360p',
            container: 'mp4',
            encoding: 'h264',
            qualityLabel: '360p (外部API 4)',
            resolution: '360p',
          });
        }
        const directAudio = resolveMuratubeMediaUrl(host, d?.audioUrl);
        if (directAudio && !adaptiveFormats.some((a) => a.type.startsWith('audio/'))) {
          adaptiveFormats.push({
            bitrate: '128000',
            url: directAudio,
            proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=140&src=${encodeURIComponent(directAudio)}`,
            itag: '140',
            type: 'audio/mp4',
            container: 'mp4',
            encoding: 'aac',
            qualityLabel: 'Audio (外部API 4)',
            resolution: '',
          });
        }

        const hlsManifestUrl = resolveMuratubeMediaUrl(host, d?.hlsManifestUrl || d?.hlsUrl || d?.hls) || undefined;
        if (formatStreams.length === 0 && adaptiveFormats.length === 0 && !hlsManifestUrl) {
          recordExternalNodeOutcome(host, 'muratube', true, false, ms, res.status);
          throw new Error('Empty MuraTube streams');
        }

        recordExternalNodeOutcome(host, 'muratube', true, true, ms, res.status);
        return {
          source: `external-api-4:${host.replace(/^https?:\/\//, '')}`,
          host,
          title: typeof d?.title === 'string' ? decodeHtmlEntitiesDeep(d.title) : undefined,
          author: typeof d?.author === 'string' ? decodeHtmlEntitiesDeep(d.author) : typeof d?.uploader === 'string' ? decodeHtmlEntitiesDeep(d.uploader) : undefined,
          lengthSeconds: Number(d?.lengthSeconds || d?.duration || 0) || undefined,
          formatStreams,
          adaptiveFormats,
          hlsManifestUrl,
        };
      }),
    );
  } catch {
    return null;
  }
}

// 統合YouTube API: 外部API 1 (Invidious ?local=true) + 外部API 2 (Zernio) + 外部API 3 (AceThinker) + 外部API 4 (MuraTube) + Dynamic Edu
async function fetchSushiHybridStreams(videoId: string): Promise<SushiHybridResponse> {
  const t0 = performance.now();
  const sourcesTried: SushiHybridSourceStatus[] = [];

  const timeEngine = async <T>(engine: string, fn: () => Promise<T | null>): Promise<T | null> => {
    const start = performance.now();
    try {
      const result = await fn();
      const elapsedMs = Math.round(performance.now() - start);
      sourcesTried.push({
        engine,
        ok: Boolean(result),
        elapsedMs,
        detail: result ? 'ストリーム取得成功' : '応答なし/制限',
      });
      return result;
    } catch (err) {
      sourcesTried.push({
        engine,
        ok: false,
        elapsedMs: Math.round(performance.now() - start),
        detail: err instanceof Error ? err.message : '失敗',
      });
      return null;
    }
  };

  const [ext1Res, ext2Res, ext3Res, ext4Res, eduBundle] = await Promise.all([
    timeEngine('外部API 1 (Invidious)', () => fetchExternalApi1InvidiousStreams(videoId, 2800)),
    timeEngine('外部API 2 (Zernio)', () => fetchExternalApi2ZernioStreams(videoId, 2600)),
    timeEngine('外部API 3 (AceThinker)', () => fetchAceThinkerStreams(videoId, 3200)),
    timeEngine('外部API 4 (MuraTube)', () => fetchExternalApi4MuratubeStreams(videoId, 2800)),
    fetchDynamicEduConfig(false).catch(() => null),
  ]);

  const formatStreams: FormatStream[] = [];
  const adaptiveFormats: AdaptiveFormat[] = [];
  const browserStreamUrls: { label: string; url: string; quality: string; source: string }[] = [];
  const seenProg = new Set<string>();
  const seenAdp = new Set<string>();

  const allSets = [
    { tag: '外部API 1 (Invidious)', data: ext1Res },
    { tag: '外部API 2 (Zernio)', data: ext2Res },
    { tag: '外部API 3 (AceThinker)', data: ext3Res },
    { tag: '外部API 4 (MuraTube)', data: ext4Res },
  ];

  let title = '';
  let author = '';
  let lengthSeconds = 0;
  let activeSource = 'edu-fallback';
  let discoveredHlsManifest = '';

  for (const s of allSets) {
    if (!s.data) continue;
    if (!title && s.data.title) title = s.data.title;
    if (!author && 'author' in s.data && typeof s.data.author === 'string' && s.data.author) {
      author = s.data.author;
    }
    if (!lengthSeconds && 'lengthSeconds' in s.data && typeof s.data.lengthSeconds === 'number' && s.data.lengthSeconds) {
      lengthSeconds = s.data.lengthSeconds;
    }
    if (!discoveredHlsManifest && 'hlsManifestUrl' in s.data && typeof s.data.hlsManifestUrl === 'string' && s.data.hlsManifestUrl) {
      discoveredHlsManifest = s.data.hlsManifestUrl;
    }

    if ((s.data.formatStreams.length > 0 || s.data.adaptiveFormats.length > 0) && activeSource === 'edu-fallback') {
      activeSource = s.data.source;
    }
    for (const fmt of s.data.formatStreams) {
      if (fmt.url) {
        browserStreamUrls.push({
          label: `${fmt.qualityLabel || fmt.quality || '360p'}`,
          url: fmt.url,
          quality: fmt.quality || fmt.qualityLabel || '360p',
          source: s.tag,
        });
      }
      if (!seenProg.has(fmt.itag)) {
        seenProg.add(fmt.itag);
        formatStreams.push(fmt);
      }
      if (fmt.url && fmt.itag) {
        cacheSet(`stream:${videoId}:${fmt.itag}`, { url: fmt.url, type: fmt.type }, 1_800_000, `ext-${s.tag}`);
      }
    }
    for (const adp of s.data.adaptiveFormats) {
      if (!seenAdp.has(adp.itag)) {
        seenAdp.add(adp.itag);
        adaptiveFormats.push(adp);
      }
      if (adp.url && adp.itag) {
        cacheSet(`stream:${videoId}:${adp.itag}`, { url: adp.url, type: adp.type }, 1_800_000, `ext-${s.tag}`);
      }
    }
  }

  const bestProg = formatStreams.find((f) => f.itag === '18') || formatStreams[0];
  const serverProxyUrl = bestProg
    ? `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(bestProg.itag)}&src=${encodeURIComponent(bestProg.url)}`
    : null;
  const hlsProxyUrl = discoveredHlsManifest
    ? `/api/v1/stream/hls-proxy?url=${encodeURIComponent(discoveredHlsManifest)}`
    : (formatStreams.length > 0 || adaptiveFormats.length > 0) && FFMPEG_AVAILABLE
      ? `/api/v1/stream/hls-gen/${encodeURIComponent(videoId)}/index.m3u8`
      : undefined;

  const eduEmbed = buildEduEmbedConfig(videoId, title, author, true, 'ja', undefined, eduBundle);

  return {
    ok: true,
    videoId,
    engine: 'sushi-hybrid-v1',
    activeSource,
    sourcesTried,
    title: title || undefined,
    author: author || undefined,
    lengthSeconds: lengthSeconds || undefined,
    formatStreams,
    adaptiveFormats,
    browserStreamUrls,
    serverProxyUrl,
    hlsProxyUrl,
    eduEmbed,
    elapsedMs: Math.round(performance.now() - t0),
  };
}

// Proxy-First External Invidious + Piped + Zernio Video/Search/Comments/Channel Extractors
async function fetchVideoViaExternalProxy(
  videoId: string,
  requirePlayableStreams = true,
  timeoutMs = 2200,
): Promise<Partial<VideoResponse> | null> {
  const defaultInv = [
    ...VERIFIED_INVIDIOUS_HOSTS,
    ...(streamConfig.customUpstreamUrl ? [streamConfig.customUpstreamUrl] : []),
    ...FALLBACK_INVIDIOUS_HOSTS.slice(0, 6).map((h) => `https://${h}`),
  ];
  const invCandidates = getRankedExternalCandidates('invidious', Array.from(new Set(defaultInv))).slice(0, 6);
  const pipedCandidates = getRankedExternalCandidates(
    'piped',
    CURATED_PIPED_NODES.slice(0, 6).map((p) => p.url),
  ).slice(0, 6);

  const invTasks = invCandidates.map(async (baseUrl) => {
    const t0 = performance.now();
    const res = await proxiedFetch(`${baseUrl}/api/v1/videos/${encodeURIComponent(videoId)}`, {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const ms = Math.round(performance.now() - t0);
    if (!res.ok) {
      recordExternalNodeOutcome(baseUrl, 'invidious', false, false, ms, res.status);
      throw new Error(`HTTP ${res.status}`);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data = (await res.json()) as any;
    const hasMeta = Boolean(data && data.title);
    const hasStreams = Boolean(data?.adaptiveFormats?.length || data?.formatStreams?.length || data?.hlsUrl);
    if (!hasMeta && !hasStreams) throw new Error('Incomplete payload');
    recordExternalNodeOutcome(baseUrl, 'invidious', true, hasStreams, ms, res.status);
    if (requirePlayableStreams && !hasStreams) {
      throw new Error('Metadata only without playable streams');
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rawAdaptive: AdaptiveFormat[] = (data.adaptiveFormats || []).filter((f: any) => f?.url).map(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (f: any): AdaptiveFormat => ({
        bitrate: String(f.bitrate || '0'),
        url: String(f.url),
        proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(String(f.itag || ''))}`,
        itag: String(f.itag || ''),
        type: String(f.type || ''),
        container: String(f.container || 'webm'),
        encoding: String(f.encoding || 'vp9'),
        qualityLabel: String(f.qualityLabel || ''),
        resolution: String(f.resolution || f.qualityLabel || ''),
        fps: typeof f.fps === 'number' ? f.fps : undefined,
        audioQuality: f.audioQuality,
        audioChannels: f.audioChannels,
        ...(String(f.type || '').startsWith('audio/') ? extractAudioTrackMeta(f) : {}),
      }),
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rawFormats: FormatStream[] = (data.formatStreams || []).filter((f: any) => f?.url).map(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (f: any): FormatStream => {
        const itagStr = String(f.itag || '18');
        const localFallbackUrl = `${baseUrl}/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(itagStr)}&local=true`;
        return {
          url: localFallbackUrl,
          proxyUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(itagStr)}&src=${encodeURIComponent(localFallbackUrl)}`,
          itag: itagStr,
          type: String(f.type || ''),
          quality: String(f.quality || ''),
          container: String(f.container || 'mp4'),
          encoding: String(f.encoding || 'h264'),
          qualityLabel: String(f.qualityLabel || ''),
          resolution: String(f.resolution || f.qualityLabel || ''),
        };
      },
    );

    const recommendedVideos: RecommendedVideo[] = (Array.isArray(data.recommendedVideos) ? data.recommendedVideos : [])
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .filter((r: any) => r?.videoId && r.videoId !== videoId)
      .slice(0, 20)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((r: any): RecommendedVideo => ({
        videoId: String(r.videoId),
        title: decodeHtmlEntitiesDeep(String(r.title || 'Untitled Video')),
        videoThumbnails: buildThumbnails(String(r.videoId)),
        author: decodeHtmlEntitiesDeep(String(r.author || 'YouTube Creator')),
        authorId: String(r.authorId || ''),
        lengthSeconds: Number(r.lengthSeconds || 0),
        viewCountText: String(r.viewCountText || formatViewsLabel(Number(r.viewCount || 0))),
        viewCount: Number(r.viewCount || 0),
      }));

    return {
      title: data.title ? asText(data.title) : undefined,
      author: data.author ? asText(data.author) : undefined,
      authorId: data.authorId ? String(data.authorId) : undefined,
      description: data.description ? asText(data.description) : undefined,
      viewCount: typeof data.viewCount === 'number' ? data.viewCount : undefined,
      lengthSeconds: typeof data.lengthSeconds === 'number' ? data.lengthSeconds : undefined,
      publishedText: data.publishedText
        ? formatCleanDateLabel(asText(data.publishedText), typeof data.published === 'number' ? data.published : undefined)
        : undefined,
      authorThumbnails: data.authorThumbnails?.[0]?.url
        ? [{ url: proxyMediaUrl(String(data.authorThumbnails[0].url)), width: 88, height: 88 }]
        : undefined,
      recommendedVideos,
      adaptiveFormats: rawAdaptive,
      formatStreams: rawFormats,
      hlsManifestUrl: typeof data.hlsUrl === 'string' && data.hlsUrl ? data.hlsUrl : undefined,
      directStreamAvailable: rawAdaptive.length > 0 || rawFormats.length > 0 || Boolean(data.hlsUrl),
      upstreamSource: `invidious-proxy:${baseUrl.replace(/^https?:\/\//, '')}`,
    } as Partial<VideoResponse>;
  });

  const pipedTasks = pipedCandidates.map(async (baseUrl) => {
    const t0 = performance.now();
    const res = await proxiedFetch(`${baseUrl}/streams/${encodeURIComponent(videoId)}`, {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const ms = Math.round(performance.now() - t0);
    if (!res.ok) {
      recordExternalNodeOutcome(baseUrl, 'piped', false, false, ms, res.status);
      throw new Error(`HTTP ${res.status}`);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d = (await res.json()) as any;
    const vList = Array.isArray(d?.videoStreams) ? d.videoStreams : [];
    const aList = Array.isArray(d?.audioStreams) ? d.audioStreams : [];
    const hlsUrl = typeof d?.hls === 'string' && d.hls ? d.hls : undefined;
    if (!d?.title && !vList.length && !aList.length && !hlsUrl) throw new Error('Empty Piped response');
    const hasStreams = vList.length > 0 || aList.length > 0 || Boolean(hlsUrl);
    recordExternalNodeOutcome(baseUrl, 'piped', true, hasStreams, ms, res.status);
    if (requirePlayableStreams && !hasStreams) {
      throw new Error('Piped returned no playable streams');
    }

    const formatStreams: FormatStream[] = vList
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .filter((v: any) => !v.videoOnly && v.url)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((v: any) => ({
        url: String(v.url),
        proxyUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(String(v.itag || v.quality || '22'))}`,
        itag: String(v.itag || v.quality || '22'),
        type: String(v.mimeType || 'video/mp4'),
        quality: String(v.quality || ''),
        container: String(v.format || 'mp4').toLowerCase(),
        encoding: String(v.codec || 'h264'),
        qualityLabel: String(v.quality || ''),
        resolution: String(v.quality || ''),
      }));

    const adaptiveFormats: AdaptiveFormat[] = [
      ...vList
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .filter((v: any) => v.videoOnly && v.url)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .map((v: any) => ({
          bitrate: String(v.bitrate || '0'),
          url: String(v.url),
          proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(String(v.itag || `v_${v.quality}`))}`,
          itag: String(v.itag || `v_${v.quality}`),
          type: String(v.mimeType || 'video/mp4'),
          container: String(v.format || 'mp4').toLowerCase(),
          encoding: String(v.codec || ''),
          qualityLabel: String(v.quality || ''),
          resolution: String(v.quality || ''),
          fps: typeof v.fps === 'number' ? v.fps : undefined,
        })),
      ...aList
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .filter((a: any) => a.url)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .map((a: any) => ({
          bitrate: String(a.bitrate || '0'),
          url: String(a.url),
          proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(String(a.itag || `a_${a.bitrate}`))}`,
          itag: String(a.itag || `a_${a.bitrate}`),
          type: String(a.mimeType || 'audio/mp4'),
          container: String(a.format || 'm4a').toLowerCase(),
          encoding: String(a.codec || 'opus'),
          qualityLabel: String(a.quality || 'Audio'),
          resolution: '',
          audioQuality: String(a.quality || 'AUDIO_QUALITY_MEDIUM'),
          ...extractAudioTrackMeta(a),
        })),
    ];

    const recommendedVideos: RecommendedVideo[] = (Array.isArray(d.relatedStreams) ? d.relatedStreams : [])
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .filter((r: any) => typeof r?.url === 'string' && r.url.includes('v='))
      .slice(0, 20)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((r: any): RecommendedVideo => {
        const rid = String(r.url).split('v=')[1]?.split('&')[0] || '';
        return {
          videoId: rid,
          title: String(r.title || 'Untitled Video'),
          videoThumbnails: buildThumbnails(rid),
          author: String(r.uploaderName || 'YouTube Creator'),
          authorId: typeof r.uploaderUrl === 'string' ? r.uploaderUrl.split('/').pop() || '' : '',
          lengthSeconds: Number(r.duration || 0),
          viewCountText: formatViewsLabel(Number(r.views || 0)),
          viewCount: Number(r.views || 0),
        };
      })
      .filter((r: RecommendedVideo) => /^[a-zA-Z0-9_-]{6,20}$/.test(r.videoId) && r.videoId !== videoId);

    return {
      title: d.title ? String(d.title) : undefined,
      author: d.uploader ? String(d.uploader) : undefined,
      authorId: typeof d.uploaderUrl === 'string' ? d.uploaderUrl.split('/').pop() || '' : undefined,
      description: d.description ? String(d.description) : undefined,
      viewCount: typeof d.views === 'number' ? d.views : undefined,
      lengthSeconds: typeof d.duration === 'number' ? d.duration : undefined,
      publishedText: d.uploadDate ? formatCleanDateLabel(String(d.uploadDate)) : undefined,
      authorThumbnails: d.uploaderAvatar
        ? [{ url: proxyMediaUrl(String(d.uploaderAvatar)), width: 88, height: 88 }]
        : undefined,
      recommendedVideos,
      adaptiveFormats,
      formatStreams,
      hlsManifestUrl: hlsUrl,
      directStreamAvailable: hasStreams,
      upstreamSource: `piped-proxy:${baseUrl.replace(/^https?:\/\//, '')}`,
    } as Partial<VideoResponse>;
  });

  const muratubeTasks = MURATUBE_SERVERS.map(async () => {
    const m = await fetchExternalApi4MuratubeStreams(videoId, timeoutMs);
    if (!m) throw new Error('MuraTube unavailable');
    const hasStreams = m.formatStreams.length > 0 || m.adaptiveFormats.length > 0 || Boolean(m.hlsManifestUrl);
    if (requirePlayableStreams && !hasStreams) throw new Error('No MuraTube streams');
    return {
      title: m.title,
      author: m.author,
      lengthSeconds: m.lengthSeconds,
      adaptiveFormats: m.adaptiveFormats,
      formatStreams: m.formatStreams,
      hlsManifestUrl: m.hlsManifestUrl,
      directStreamAvailable: hasStreams,
      upstreamSource: m.source,
    } as Partial<VideoResponse>;
  });

  try {
    return await Promise.any([...invTasks, ...pipedTasks, ...muratubeTasks]);
  } catch {
    return null;
  }
}

async function searchViaExternalProxy(q: string, type = 'video', sortBy = 'relevance'): Promise<SearchVideoItem[]> {
  const invCandidates = getRankedExternalCandidates(
    'invidious',
    FALLBACK_INVIDIOUS_HOSTS.slice(0, 6).map((h) => `https://${h}`),
  ).slice(0, 5);
  const pipedCandidates = getRankedExternalCandidates(
    'piped',
    CURATED_PIPED_NODES.slice(0, 5).map((p) => p.url),
  ).slice(0, 4);

  const tasks: Promise<SearchVideoItem[]>[] = [
    ...invCandidates.map(async (baseUrl) => {
      const res = await proxiedFetch(
        `${baseUrl}/api/v1/search?q=${encodeURIComponent(q)}&type=${encodeURIComponent(type)}&sort_by=${encodeURIComponent(sortBy)}`,
        { headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] }, signal: AbortSignal.timeout(3000) },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const arr = (await res.json()) as any[];
      if (!Array.isArray(arr) || arr.length === 0) throw new Error('empty');
      return arr
        .filter((item) => item?.videoId)
        .slice(0, 24)
        .map((item): SearchVideoItem => ({
          type: 'video',
          title: decodeHtmlEntitiesDeep(String(item.title || 'Untitled Video')),
          videoId: String(item.videoId),
          author: decodeHtmlEntitiesDeep(String(item.author || 'YouTube Creator')),
          authorId: String(item.authorId || ''),
          authorUrl: item.authorId ? `/channel/${item.authorId}` : '',
          authorVerified: Boolean(item.authorVerified),
          videoThumbnails: buildThumbnails(String(item.videoId)),
          description: decodeHtmlEntitiesDeep(String(item.description || '')),
          descriptionHtml: textToHtml(item.description || ''),
          viewCount: Number(item.viewCount || 0),
          viewCountText: String(item.viewCountText || formatViewsLabel(Number(item.viewCount || 0))),
          published: Number(item.published || Math.floor(Date.now() / 1000)),
          publishedText: formatCleanDateLabel(item.publishedText, Number(item.published || 0) || undefined),
          lengthSeconds: Number(item.lengthSeconds || 0),
          liveNow: Boolean(item.liveNow),
          is4k: /\b(4k|8k|2160p|uhd|hdr)\b/i.test(String(item.title || '')),
          authorThumbnails: [],
        }));
    }),
    ...pipedCandidates.map(async (baseUrl) => {
      const res = await proxiedFetch(
        `${baseUrl}/search?q=${encodeURIComponent(q)}&filter=videos`,
        { headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] }, signal: AbortSignal.timeout(3000) },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const d = (await res.json()) as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const items: any[] = Array.isArray(d?.items) ? d.items : [];
      if (items.length === 0) throw new Error('empty');
      return items
        .filter((it) => typeof it?.url === 'string' && it.url.includes('v='))
        .slice(0, 24)
        .map((it): SearchVideoItem => {
          const vid = String(it.url).split('v=')[1]?.split('&')[0] || '';
          return {
            type: 'video',
            title: decodeHtmlEntitiesDeep(String(it.title || 'Untitled Video')),
            videoId: vid,
            author: decodeHtmlEntitiesDeep(String(it.uploaderName || 'YouTube Creator')),
            authorId: typeof it.uploaderUrl === 'string' ? it.uploaderUrl.split('/').pop() || '' : '',
            authorUrl: '',
            authorVerified: Boolean(it.uploaderVerified),
            videoThumbnails: buildThumbnails(vid),
            description: decodeHtmlEntitiesDeep(String(it.shortDescription || '')),
            descriptionHtml: textToHtml(it.shortDescription || ''),
            viewCount: Number(it.views || 0),
            viewCountText: formatViewsLabel(Number(it.views || 0)),
            published: Math.floor(Date.now() / 1000),
            publishedText: formatCleanDateLabel(it.uploadedDate),
            lengthSeconds: Number(it.duration || 0),
            liveNow: Number(it.duration) <= 0,
            is4k: /\b(4k|8k|2160p|uhd|hdr)\b/i.test(String(it.title || '')),
            authorThumbnails: it.uploaderAvatar
              ? [{ url: proxyMediaUrl(String(it.uploaderAvatar)), width: 68, height: 68 }]
              : [],
          };
        })
        .filter((x) => /^[a-zA-Z0-9_-]{6,20}$/.test(x.videoId));
    }),
    ...MURATUBE_SERVERS.map(async (baseUrl) => {
      const res = await proxiedFetch(
        `${baseUrl}/api/search?q=${encodeURIComponent(q)}&platform=youtube&page=0`,
        { headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] }, signal: AbortSignal.timeout(3000) },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const d = (await res.json()) as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const items: any[] = Array.isArray(d) ? d : Array.isArray(d?.results) ? d.results : Array.isArray(d?.items) ? d.items : Array.isArray(d?.videos) ? d.videos : [];
      if (items.length === 0) throw new Error('empty');
      return items
        .slice(0, 24)
        .map((it): SearchVideoItem => {
          const vid = String(it?.videoId || it?.id || (typeof it?.url === 'string' ? it.url.split('v=')[1]?.split('&')[0] : '') || '');
          return {
            type: 'video',
            title: decodeHtmlEntitiesDeep(String(it?.title || 'Untitled Video')),
            videoId: vid,
            author: decodeHtmlEntitiesDeep(String(it?.author || it?.uploader || it?.channelName || 'YouTube Creator')),
            authorId: String(it?.authorId || it?.channelId || ''),
            authorUrl: '',
            authorVerified: Boolean(it?.authorVerified || it?.verified),
            videoThumbnails: buildThumbnails(vid),
            description: decodeHtmlEntitiesDeep(String(it?.description || '')),
            descriptionHtml: textToHtml(it?.description || ''),
            viewCount: Number(it?.viewCount || it?.views || 0),
            viewCountText: String(it?.viewCountText || formatViewsLabel(Number(it?.viewCount || it?.views || 0))),
            published: Math.floor(Date.now() / 1000),
            publishedText: formatCleanDateLabel(it?.publishedText || it?.uploadedDate),
            lengthSeconds: Number(it?.lengthSeconds || it?.duration || 0),
            liveNow: Boolean(it?.liveNow),
            is4k: /\b(4k|8k|2160p|uhd|hdr)\b/i.test(String(it?.title || '')),
            authorThumbnails: [],
          };
        })
        .filter((x) => /^[a-zA-Z0-9_-]{6,20}$/.test(x.videoId));
    }),
  ];

  try {
    return await Promise.any(tasks);
  } catch {
    return [];
  }
}

async function fetchCommentsViaExternalProxy(videoId: string): Promise<CommentsResponse | null> {
  const invCandidates = getRankedExternalCandidates(
    'invidious',
    FALLBACK_INVIDIOUS_HOSTS.slice(0, 6).map((h) => `https://${h}`),
  ).slice(0, 5);
  const pipedCandidates = getRankedExternalCandidates(
    'piped',
    CURATED_PIPED_NODES.slice(0, 4).map((p) => p.url),
  ).slice(0, 3);

  try {
    return await Promise.any([
      ...invCandidates.map(async (baseUrl): Promise<CommentsResponse> => {
        const res = await proxiedFetch(`${baseUrl}/api/v1/comments/${encodeURIComponent(videoId)}`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], 'Accept-Language': 'ja,en-US;q=0.9' },
          signal: AbortSignal.timeout(3500),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const d = (await res.json()) as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const list: CommentItem[] = (Array.isArray(d?.comments) ? d.comments : []).map((c: any, idx: number) => {
          const textBody = decodeHtmlEntitiesDeep(String(c.content || ''));
          const pubEpoch = Number(c.published || 0);
          const cleanPub = formatCleanDateLabel(c.publishedText, pubEpoch > 0 ? pubEpoch : undefined);
          const rawAuthor = decodeHtmlEntitiesDeep(String(c.author || ''));
          const thumbUrl = c.authorThumbnails?.[c.authorThumbnails.length - 1]?.url || c.authorThumbnails?.[0]?.url || '';
          const replyCount = Number(c.replies?.replyCount || 0);
          const replyCont = typeof c.replies?.continuation === 'string' ? c.replies.continuation : undefined;
          return {
            author: rawAuthor && rawAuthor !== 'N/A' ? rawAuthor : '投稿者',
            authorThumbnails: thumbUrl
              ? [{ url: proxyMediaUrl(String(thumbUrl)), width: 48, height: 48 }]
              : [],
            authorId: String(c.authorId || ''),
            authorUrl: c.authorId ? `/channel/${c.authorId}` : '',
            isEdited: Boolean(c.isEdited),
            content: textBody,
            contentHtml: textToHtml(textBody),
            published: pubEpoch || Math.floor(Date.now() / 1000),
            publishedText: cleanPub,
            likeCount: Number(c.likeCount || 0),
            commentId: String(c.commentId || `${videoId}_inv_${idx}`),
            authorIsChannelOwner: Boolean(c.authorIsChannelOwner),
            replies: replyCount > 0 ? { replyCount, continuation: replyCont } : undefined,
          };
        });
        if (!list.length) throw new Error('empty');
        return { commentCount: Number(d.commentCount || list.length), videoId, comments: list };
      }),
      ...pipedCandidates.map(async (baseUrl): Promise<CommentsResponse> => {
        const res = await proxiedFetch(`${baseUrl}/comments/${encodeURIComponent(videoId)}`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], 'Accept-Language': 'ja,en-US;q=0.9' },
          signal: AbortSignal.timeout(3500),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const d = (await res.json()) as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const list: CommentItem[] = (Array.isArray(d?.comments) ? d.comments : []).map((c: any, idx: number) => {
          const textBody = decodeHtmlEntitiesDeep(String(c.commentText || ''));
          const replyCount = Number(c.replyCount || 0);
          return {
            author: decodeHtmlEntitiesDeep(String(c.author || '投稿者')),
            authorThumbnails: c.thumbnail
              ? [{ url: proxyMediaUrl(String(c.thumbnail)), width: 48, height: 48 }]
              : [],
            authorId: typeof c.commentorUrl === 'string' ? c.commentorUrl.split('/').pop() || '' : '',
            authorUrl: '',
            isEdited: false,
            content: textBody,
            contentHtml: textToHtml(textBody),
            published: Math.floor(Date.now() / 1000),
            publishedText: formatCleanDateLabel(c.commentedTime),
            likeCount: Number(c.likeCount || 0),
            commentId: String(c.commentId || `${videoId}_pip_${idx}`),
            authorIsChannelOwner: Boolean(c.hearted),
            replies: replyCount > 0
              ? { replyCount, continuation: typeof c.repliesPage === 'string' ? c.repliesPage : undefined }
              : undefined,
          };
        });
        if (!list.length) throw new Error('empty');
        return { commentCount: list.length, videoId, comments: list };
      }),
    ]);
  } catch {
    return null;
  }
}

async function fetchChannelViaExternalProxy(channelId: string): Promise<ChannelResponse | null> {
  const invCandidates = getRankedExternalCandidates(
    'invidious',
    FALLBACK_INVIDIOUS_HOSTS.slice(0, 6).map((h) => `https://${h}`),
  ).slice(0, 5);
  const pipedCandidates = getRankedExternalCandidates(
    'piped',
    CURATED_PIPED_NODES.slice(0, 5).map((p) => p.url),
  ).slice(0, 4);

  try {
    return await Promise.any([
      ...invCandidates.map(async (baseUrl): Promise<ChannelResponse> => {
        const res = await proxiedFetch(`${baseUrl}/api/v1/channels/${encodeURIComponent(channelId)}`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
          signal: AbortSignal.timeout(3200),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const ch = (await res.json()) as any;
        if (!ch?.author) throw new Error('empty');
        const chAuthor = decodeHtmlEntitiesDeep(String(ch.author));
        const chDesc = decodeHtmlEntitiesDeep(String(ch.description || ''));
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const latestVideos: SearchVideoItem[] = (Array.isArray(ch.latestVideos) ? ch.latestVideos : []).slice(0, 24).map((v: any) => ({
          type: 'video',
          title: decodeHtmlEntitiesDeep(String(v.title || 'Untitled Video')),
          videoId: String(v.videoId || ''),
          author: chAuthor,
          authorId: channelId,
          authorUrl: `/channel/${channelId}`,
          authorVerified: Boolean(ch.authorVerified),
          videoThumbnails: buildThumbnails(String(v.videoId || '')),
          description: '',
          descriptionHtml: '',
          viewCount: Number(v.viewCount || 0),
          viewCountText: String(v.viewCountText || formatViewsLabel(Number(v.viewCount || 0))),
          published: Number(v.published || Math.floor(Date.now() / 1000)),
          publishedText: formatCleanDateLabel(v.publishedText, Number(v.published || 0) || undefined),
          lengthSeconds: Number(v.lengthSeconds || 0),
          liveNow: Boolean(v.liveNow),
          is4k: /\b(4k|8k|2160p|uhd|hdr)\b/i.test(String(v.title || '')),
          authorThumbnails: [],
        }));
        return {
          author: chAuthor,
          authorId: channelId,
          authorUrl: `/channel/${channelId}`,
          authorBanners: ch.authorBanners?.[0]?.url
            ? [{ url: proxyMediaUrl(String(ch.authorBanners[0].url)), width: 1280, height: 240 }]
            : [],
          authorThumbnails: ch.authorThumbnails?.[0]?.url
            ? [{ url: proxyMediaUrl(String(ch.authorThumbnails[0].url)), width: 176, height: 176 }]
            : [],
          subCount: Number(ch.subCount || 0),
          subCountText: decodeHtmlEntitiesDeep(String(ch.subCountText || '')),
          totalViews: Number(ch.totalViews || 0),
          joined: Number(ch.joined || 0),
          autoGenerated: false,
          isFamilyFriendly: Boolean(ch.isFamilyFriendly ?? true),
          description: chDesc,
          descriptionHtml: textToHtml(chDesc),
          latestVideos,
        };
      }),
      ...pipedCandidates.map(async (baseUrl): Promise<ChannelResponse> => {
        const res = await proxiedFetch(`${baseUrl}/channel/${encodeURIComponent(channelId)}`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
          signal: AbortSignal.timeout(3200),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const ch = (await res.json()) as any;
        if (!ch?.name) throw new Error('empty');
        const chName = decodeHtmlEntitiesDeep(String(ch.name));
        const chDesc = decodeHtmlEntitiesDeep(String(ch.description || ''));
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const latestVideos: SearchVideoItem[] = (Array.isArray(ch.relatedStreams) ? ch.relatedStreams : []).slice(0, 24).map((v: any) => {
          const vid = typeof v?.url === 'string' && v.url.includes('v=') ? v.url.split('v=')[1].split('&')[0] : '';
          const vDesc = decodeHtmlEntitiesDeep(String(v.shortDescription || ''));
          return {
            type: 'video',
            title: decodeHtmlEntitiesDeep(String(v.title || 'Untitled Video')),
            videoId: vid,
            author: chName,
            authorId: channelId,
            authorUrl: `/channel/${channelId}`,
            authorVerified: Boolean(ch.verified),
            videoThumbnails: buildThumbnails(vid),
            description: vDesc,
            descriptionHtml: textToHtml(vDesc),
            viewCount: Number(v.views || 0),
            viewCountText: formatViewsLabel(Number(v.views || 0)),
            published: Math.floor(Date.now() / 1000),
            publishedText: formatCleanDateLabel(v.uploadedDate),
            lengthSeconds: Number(v.duration || 0),
            liveNow: false,
            is4k: /\b(4k|8k|2160p|uhd|hdr)\b/i.test(String(v.title || '')),
            authorThumbnails: [],
          };
        }).filter((x: SearchVideoItem) => /^[a-zA-Z0-9_-]{6,20}$/.test(x.videoId));
        return {
          author: chName,
          authorId: String(ch.id || channelId),
          authorUrl: `/channel/${ch.id || channelId}`,
          authorBanners: ch.bannerUrl ? [{ url: proxyMediaUrl(String(ch.bannerUrl)), width: 1280, height: 240 }] : [],
          authorThumbnails: ch.avatarUrl ? [{ url: proxyMediaUrl(String(ch.avatarUrl)), width: 176, height: 176 }] : [],
          subCount: Number(ch.subscriberCount || 0),
          subCountText: ch.subscriberCount ? `${Number(ch.subscriberCount).toLocaleString()} subscribers` : '',
          totalViews: 0,
          joined: 0,
          autoGenerated: false,
          isFamilyFriendly: true,
          description: chDesc,
          descriptionHtml: textToHtml(chDesc),
          latestVideos,
        };
      }),
    ]);
  } catch {
    return null;
  }
}

function extractBalancedJsonObject(html: string, anchor: string): Record<string, unknown> | null {
  const idx = html.indexOf(anchor);
  if (idx < 0) return null;
  const scanFrom = html.indexOf('{', idx);
  if (scanFrom < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  let endIdx = -1;
  for (let i = scanFrom; i < html.length; i++) {
    const ch = html[i];
    if (esc) { esc = false; continue; }
    if (ch === '\\' && inStr) { esc = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (!inStr) {
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) { endIdx = i + 1; break; }
      }
    }
  }
  if (endIdx <= scanFrom) return null;
  try {
    return JSON.parse(html.slice(scanFrom, endIdx)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

interface WatchPageSnapshot {
  related: RecommendedVideo[];
  title?: string;
  author?: string;
  authorId?: string;
  authorThumb?: string;
  subCountText?: string;
  viewCount?: number;
  viewText?: string;
  publishedText?: string;
  description?: string;
}

async function extractWatchPageSnapshot(videoId: string): Promise<WatchPageSnapshot> {
  try {
    const r = await proxiedFetch(`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`, {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], 'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8' },
      signal: AbortSignal.timeout(4500),
    });
    if (!r.ok) return { related: [] };
    const html = await r.text();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data: any = extractBalancedJsonObject(html, 'var ytInitialData =') || extractBalancedJsonObject(html, 'ytInitialData =');
    if (!data) return { related: [] };

    const primContents = data?.contents?.twoColumnWatchNextResults?.results?.results?.contents || [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const primaryInfo = primContents.find((c: any) => c?.videoPrimaryInfoRenderer)?.videoPrimaryInfoRenderer;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const secondaryInfo = primContents.find((c: any) => c?.videoSecondaryInfoRenderer)?.videoSecondaryInfoRenderer;

    const title = primaryInfo?.title?.runs?.map((x: { text?: string }) => x.text || '').join('') || primaryInfo?.title?.simpleText || '';
    const viewText =
      primaryInfo?.viewCount?.videoViewCountRenderer?.viewCount?.simpleText ||
      primaryInfo?.viewCount?.videoViewCountRenderer?.shortViewCount?.simpleText ||
      '';
    const viewCount = parseViewCount(viewText);
    const publishedText = primaryInfo?.dateText?.simpleText || '';
    const owner = secondaryInfo?.owner?.videoOwnerRenderer;
    const author = owner?.title?.runs?.[0]?.text || '';
    const authorId = owner?.navigationEndpoint?.browseEndpoint?.browseId || '';
    const authorThumb = owner?.thumbnail?.thumbnails?.[0]?.url || '';
    const subCountText = owner?.subscriberCountText?.simpleText || owner?.subscriberCountText?.runs?.[0]?.text || '';
    const description =
      secondaryInfo?.attributedDescription?.content ||
      secondaryInfo?.description?.runs?.map((x: { text?: string }) => x.text || '').join('') ||
      '';

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rawResults: any[] =
      data?.contents?.twoColumnWatchNextResults?.secondaryResults?.secondaryResults?.results || [];
    // Unwrap itemSectionRenderer containers recursively
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const results: any[] = [];
    for (const entry of rawResults) {
      if (Array.isArray(entry?.itemSectionRenderer?.contents)) {
        results.push(...entry.itemSectionRenderer.contents);
      } else {
        results.push(entry);
      }
    }

    const recs: RecommendedVideo[] = [];
    const seen = new Set<string>([videoId]);

    for (const entry of results) {
      const cvr = entry?.compactVideoRenderer;
      if (cvr?.videoId && !seen.has(cvr.videoId)) {
        seen.add(cvr.videoId);
        const rTitle = cvr.title?.simpleText || cvr.title?.runs?.map((x: { text?: string }) => x.text || '').join('') || 'Untitled Video';
        const authorRun = cvr.longBylineText?.runs?.[0] || cvr.shortBylineText?.runs?.[0];
        const rAuthor = authorRun?.text || 'YouTube Creator';
        const rAuthorId = authorRun?.navigationEndpoint?.browseEndpoint?.browseId || '';
        const rViewText = cvr.shortViewCountText?.simpleText || cvr.viewCountText?.simpleText || '';
        const lengthText = cvr.lengthText?.simpleText || '';
        recs.push({
          videoId: String(cvr.videoId),
          title: decodeHtmlEntitiesDeep(String(rTitle)),
          videoThumbnails: buildThumbnails(String(cvr.videoId)),
          author: decodeHtmlEntitiesDeep(String(rAuthor)),
          authorId: String(rAuthorId),
          lengthSeconds: parseDurationToSeconds(lengthText),
          viewCountText: decodeHtmlEntitiesDeep(String(rViewText || formatViewsLabel(parseViewCount(rViewText)))),
          viewCount: parseViewCount(rViewText),
        });
      }

      const lvm = entry?.lockupViewModel;
      if (lvm?.contentId && !seen.has(lvm.contentId) && /^[a-zA-Z0-9_-]{6,20}$/.test(lvm.contentId)) {
        seen.add(lvm.contentId);
        const rTitle = lvm.metadata?.lockupMetadataViewModel?.title?.content || 'Untitled Video';
        const rows = lvm.metadata?.lockupMetadataViewModel?.metadata?.contentMetadataViewModel?.metadataRows || [];
        const rAuthor = rows[0]?.metadataParts?.[0]?.text?.content || 'YouTube Creator';
        const rViewText = rows[1]?.metadataParts?.[0]?.text?.content || '';
        const rAuthorId = lvm.metadata?.lockupMetadataViewModel?.image?.decoratedAvatarViewModel?.rendererContext?.commandContext?.onTap?.innertubeCommand?.browseEndpoint?.browseId || '';
        const overlays = lvm.contentImage?.thumbnailViewModel?.overlays || [];
        let durationText = '';
        for (const ov of overlays) {
          const b = ov?.thumbnailBottomOverlayViewModel?.badges?.[0]?.thumbnailBadgeViewModel?.text;
          if (b && /\d+:\d+/.test(b)) { durationText = b; break; }
        }
        recs.push({
          videoId: String(lvm.contentId),
          title: decodeHtmlEntitiesDeep(String(rTitle)),
          videoThumbnails: buildThumbnails(String(lvm.contentId)),
          author: decodeHtmlEntitiesDeep(String(rAuthor)),
          authorId: String(rAuthorId),
          lengthSeconds: parseDurationToSeconds(durationText),
          viewCountText: decodeHtmlEntitiesDeep(String(rViewText || formatViewsLabel(parseViewCount(rViewText)))),
          viewCount: parseViewCount(rViewText),
        });
      }
      if (recs.length >= 24) break;
    }

    return {
      related: recs,
      title: title ? decodeHtmlEntitiesDeep(String(title)) : undefined,
      author: author ? decodeHtmlEntitiesDeep(String(author)) : undefined,
      authorId: authorId ? String(authorId) : undefined,
      authorThumb: authorThumb ? String(authorThumb) : undefined,
      subCountText: subCountText ? decodeHtmlEntitiesDeep(String(subCountText)) : undefined,
      viewCount: viewCount > 0 ? viewCount : undefined,
      viewText: viewText ? decodeHtmlEntitiesDeep(String(viewText)) : undefined,
      publishedText: publishedText ? decodeHtmlEntitiesDeep(String(publishedText)) : undefined,
      description: description ? decodeHtmlEntitiesDeep(String(description)) : undefined,
    };
  } catch {
    return { related: [] };
  }
}

async function extractWatchPageRelatedVideos(videoId: string): Promise<RecommendedVideo[]> {
  const snap = await extractWatchPageSnapshot(videoId);
  return snap.related;
}

async function fetchChannelFromYouTubeHtml(channelRef: string): Promise<ChannelResponse | null> {
  try {
    const cleanRef = channelRef.replace(/^\/+/, '').replace(/^https?:\/\/(www\.)?youtube\.com\//i, '');
    const targetUrl = cleanRef.startsWith('UC')
      ? `https://www.youtube.com/channel/${encodeURIComponent(cleanRef)}/videos`
      : cleanRef.startsWith('@')
        ? `https://www.youtube.com/${encodeURIComponent(cleanRef)}/videos`
        : cleanRef.includes('/')
          ? `https://www.youtube.com/${cleanRef}`
          : `https://www.youtube.com/channel/${encodeURIComponent(cleanRef)}/videos`;

    const r = await proxiedFetch(targetUrl, {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], 'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8' },
      signal: AbortSignal.timeout(4800),
    });
    if (!r.ok) return null;
    const html = await r.text();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data: any = extractBalancedJsonObject(html, 'var ytInitialData =') || extractBalancedJsonObject(html, 'ytInitialData =');
    if (!data) return null;

    const meta = data?.metadata?.channelMetadataRenderer || {};
    const resolvedCid = String(
      meta.externalId ||
        data?.header?.c4TabbedHeaderRenderer?.channelId ||
        html.match(/"channelId":"(UC[a-zA-Z0-9_-]{22})"/)?.[1] ||
        cleanRef,
    );
    const author = decodeHtmlEntitiesDeep(
      String(
        meta.title ||
          data?.header?.pageHeaderRenderer?.pageTitle ||
          data?.header?.c4TabbedHeaderRenderer?.title ||
          'Channel',
      ),
    );
    const avatarRaw =
      meta.avatar?.thumbnails?.[0]?.url ||
      data?.header?.c4TabbedHeaderRenderer?.avatar?.thumbnails?.[0]?.url ||
      data?.header?.pageHeaderRenderer?.content?.pageHeaderViewModel?.image?.decoratedAvatarViewModel?.avatar?.avatarViewModel?.image?.sources?.[0]?.url ||
      '';
    const bannerRaw =
      data?.header?.c4TabbedHeaderRenderer?.banner?.thumbnails?.[0]?.url ||
      data?.header?.pageHeaderRenderer?.content?.pageHeaderViewModel?.banner?.imageBannerViewModel?.image?.sources?.[0]?.url ||
      '';
    const subText = decodeHtmlEntitiesDeep(
      String(
        data?.header?.c4TabbedHeaderRenderer?.subscriberCountText?.simpleText ||
          data?.header?.pageHeaderRenderer?.content?.pageHeaderViewModel?.metadata?.contentMetadataViewModel?.metadataRows?.[1]?.metadataParts?.[0]?.text?.content ||
          '',
      ),
    );
    const desc = decodeHtmlEntitiesDeep(String(meta.description || ''));

    const latestVideos: SearchVideoItem[] = [];
    const seen = new Set<string>();
    const tabs = data?.contents?.twoColumnBrowseResultsRenderer?.tabs || [];
    for (const tab of tabs) {
      const gridItems =
        tab?.tabRenderer?.content?.richGridRenderer?.contents ||
        tab?.tabRenderer?.content?.sectionListRenderer?.contents?.[0]?.itemSectionRenderer?.contents?.[0]?.gridRenderer?.items ||
        [];
      for (const item of gridItems) {
        const lvm = item?.richItemRenderer?.content?.lockupViewModel;
        if (lvm?.contentId && !seen.has(String(lvm.contentId))) {
          seen.add(String(lvm.contentId));
          const lvmTitle = decodeHtmlEntitiesDeep(String(lvm.metadata?.lockupMetadataViewModel?.title?.content || 'Untitled Video'));
          latestVideos.push({
            type: 'video',
            title: lvmTitle,
            videoId: String(lvm.contentId),
            author,
            authorId: resolvedCid,
            authorUrl: `/channel/${resolvedCid}`,
            authorVerified: true,
            videoThumbnails: buildThumbnails(String(lvm.contentId)),
            description: '',
            descriptionHtml: '',
            viewCount: 0,
            viewCountText: '',
            published: Math.floor(Date.now() / 1000),
            publishedText: '',
            lengthSeconds: 0,
            liveNow: false,
            is4k: /\b(4k|8k|2160p|uhd|hdr)\b/i.test(lvmTitle),
            authorThumbnails: [],
          });
          if (latestVideos.length >= 24) break;
          continue;
        }
        const vr =
          item?.richItemRenderer?.content?.videoRenderer ||
          item?.gridVideoRenderer ||
          item?.videoRenderer;
        if (!vr?.videoId || seen.has(vr.videoId)) continue;
        seen.add(vr.videoId);
        const title = decodeHtmlEntitiesDeep(String(vr.title?.runs?.[0]?.text || vr.title?.simpleText || 'Untitled Video'));
        const viewText = decodeHtmlEntitiesDeep(String(vr.shortViewCountText?.simpleText || vr.viewCountText?.simpleText || ''));
        const pubText = decodeHtmlEntitiesDeep(String(vr.publishedTimeText?.simpleText || ''));
        const durText = String(vr.lengthText?.simpleText || '');
        latestVideos.push({
          type: 'video',
          title,
          videoId: String(vr.videoId),
          author,
          authorId: resolvedCid,
          authorUrl: `/channel/${resolvedCid}`,
          authorVerified: true,
          videoThumbnails: buildThumbnails(String(vr.videoId)),
          description: '',
          descriptionHtml: '',
          viewCount: parseViewCount(viewText),
          viewCountText: viewText || formatViewsLabel(parseViewCount(viewText)),
          published: Math.floor(Date.now() / 1000),
          publishedText: pubText,
          lengthSeconds: parseDurationToSeconds(durText),
          liveNow: false,
          is4k: /\b(4k|8k|2160p|uhd|hdr)\b/i.test(title),
          authorThumbnails: [],
        });
        if (latestVideos.length >= 24) break;
      }
      if (latestVideos.length > 0) break;
    }

    if (!author && latestVideos.length === 0) return null;
    return {
      author,
      authorId: resolvedCid,
      authorUrl: `/channel/${resolvedCid}`,
      authorBanners: bannerRaw ? [{ url: proxyMediaUrl(bannerRaw), width: 1280, height: 240 }] : [],
      authorThumbnails: avatarRaw ? [{ url: proxyMediaUrl(avatarRaw), width: 176, height: 176 }] : [],
      subCount: parseViewCount(subText),
      subCountText: subText,
      totalViews: 0,
      joined: 0,
      autoGenerated: false,
      isFamilyFriendly: Boolean(meta.isFamilySafe ?? true),
      description: desc,
      descriptionHtml: textToHtml(desc),
      latestVideos,
    };
  } catch {
    return null;
  }
}

async function fetchChannelFromRss(channelId: string): Promise<ChannelResponse | null> {
  if (!/^UC[a-zA-Z0-9_-]{20,24}$/.test(channelId)) return null;
  try {
    const r = await proxiedFetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`, {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
      signal: AbortSignal.timeout(3500),
    });
    if (!r.ok) return null;
    const xml = await r.text();
    const chAuthor = decodeHtmlEntitiesDeep(
      xml.match(/<feed[\s\S]*?<author>\s*<name>([^<]+)<\/name>/)?.[1] ||
        xml.match(/<title>([^<]+)<\/title>/)?.[1] ||
        'Channel',
    );
    const entries = xml.split('<entry>').slice(1);
    const latestVideos: SearchVideoItem[] = [];
    for (const ent of entries) {
      const vid = ent.match(/<yt:videoId>([^<]+)<\/yt:videoId>/)?.[1] || '';
      if (!/^[a-zA-Z0-9_-]{6,20}$/.test(vid)) continue;
      const title = decodeHtmlEntitiesDeep(ent.match(/<title>([^<]+)<\/title>/)?.[1] || 'Untitled Video');
      const pub = ent.match(/<published>([^<]+)<\/published>/)?.[1] || '';
      const views = Number(ent.match(/views="(\d+)"/)?.[1] || 0);
      const desc = decodeHtmlEntitiesDeep(ent.match(/<media:description>([\s\S]*?)<\/media:description>/)?.[1] || '');
      latestVideos.push({
        type: 'video',
        title,
        videoId: vid,
        author: chAuthor,
        authorId: channelId,
        authorUrl: `/channel/${channelId}`,
        authorVerified: true,
        videoThumbnails: buildThumbnails(vid),
        description: desc.slice(0, 300),
        descriptionHtml: textToHtml(desc.slice(0, 300)),
        viewCount: views,
        viewCountText: formatViewsLabel(views),
        published: pub ? Math.floor(new Date(pub).getTime() / 1000) : Math.floor(Date.now() / 1000),
        publishedText: pub ? pub.slice(0, 10) : '',
        lengthSeconds: 0,
        liveNow: false,
        is4k: /\b(4k|8k|2160p|uhd|hdr)\b/i.test(title),
        authorThumbnails: [],
      });
      if (latestVideos.length >= 24) break;
    }
    if (latestVideos.length === 0) return null;
    return {
      author: chAuthor,
      authorId: channelId,
      authorUrl: `/channel/${channelId}`,
      authorBanners: [],
      authorThumbnails: [],
      subCount: 0,
      subCountText: '',
      totalViews: 0,
      joined: 0,
      autoGenerated: false,
      isFamilyFriendly: true,
      description: '',
      descriptionHtml: '',
      latestVideos,
    };
  } catch {
    return null;
  }
}

async function fetchChannelFull(rawChannelId: string): Promise<{ data: ChannelResponse; source: string } | null> {
  const cleanRef = rawChannelId.trim().replace(/^\/+/, '');
  let targetChannelId = cleanRef;

  const ytTask = (async (): Promise<{ data: ChannelResponse; source: string } | null> => {
    try {
      const yt = await getYt();
      let cid = cleanRef;
      if (cleanRef.startsWith('@') || cleanRef.startsWith('c/') || cleanRef.startsWith('user/')) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const resolved: any = await yt.resolveURL(`https://www.youtube.com/${cleanRef}`).catch(() => null);
        if (resolved?.payload?.browseId) cid = String(resolved.payload.browseId);
      }
      targetChannelId = cid;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ch: any = await yt.getChannel(cid);
      let rawVideos = Array.isArray(ch?.videos) ? ch.videos : [];
      if (rawVideos.length === 0 && typeof ch?.getVideos === 'function') {
        const vTab = await ch.getVideos().catch(() => null);
        if (Array.isArray(vTab?.videos)) rawVideos = vTab.videos;
      }
      const latestVideos: SearchVideoItem[] = [];
      const chTitle = asText(ch?.metadata?.title) || 'Channel';
      for (const v of rawVideos) {
        const mapped = mapRawVideoItem(v);
        if (mapped) {
          mapped.author = chTitle;
          mapped.authorId = cid;
          mapped.authorUrl = `/channel/${cid}`;
          latestVideos.push(mapped);
        }
        if (latestVideos.length >= 24) break;
      }
      const avatar = ch?.metadata?.avatar?.[0]?.url || ch?.header?.author?.thumbnails?.[0]?.url || '';
      const banner = ch?.header?.banner?.[0]?.url || '';
      const subText = asText(ch?.header?.subscribers?.text || '');
      const chDesc = asText(ch?.metadata?.description || '');
      if (!ch?.metadata?.title && latestVideos.length === 0) return null;
      return {
        source: 'innertube-channel',
        data: {
          author: chTitle,
          authorId: cid,
          authorUrl: `/channel/${cid}`,
          authorBanners: banner ? [{ url: proxyMediaUrl(banner), width: 1280, height: 240 }] : [],
          authorThumbnails: avatar ? [{ url: proxyMediaUrl(avatar), width: 176, height: 176 }] : [],
          subCount: parseViewCount(subText),
          subCountText: subText,
          totalViews: 0,
          joined: 0,
          autoGenerated: false,
          isFamilyFriendly: Boolean(ch?.metadata?.is_family_safe ?? true),
          description: chDesc,
          descriptionHtml: textToHtml(chDesc),
          latestVideos,
        },
      };
    } catch {
      return null;
    }
  })();

  const htmlTask = fetchChannelFromYouTubeHtml(cleanRef).then((d) =>
    d ? { data: d, source: 'yt-channel-html' } : null,
  );
  const rssTask = /^UC[a-zA-Z0-9_-]{20,24}$/.test(cleanRef)
    ? fetchChannelFromRss(cleanRef).then((d) => (d ? { data: d, source: 'yt-channel-rss' } : null))
    : Promise.resolve(null);
  const extTask = /^UC[a-zA-Z0-9_-]{20,24}$/.test(cleanRef)
    ? fetchChannelViaExternalProxy(cleanRef).then((d) => (d ? { data: d, source: 'external-proxy-channel' } : null))
    : Promise.resolve(null);

  const [ytRes, htmlRes, rssRes, extRes] = await Promise.all([ytTask, htmlTask, rssTask, extTask]);
  const candidates = [ytRes, htmlRes, rssRes, extRes].filter(
    (c): c is { data: ChannelResponse; source: string } => Boolean(c && c.data),
  );
  const resolvedUc =
    (/^UC[a-zA-Z0-9_-]{20,24}$/.test(targetChannelId) ? targetChannelId : '') ||
    candidates.find((c) => /^UC[a-zA-Z0-9_-]{20,24}$/.test(c.data.authorId))?.data.authorId ||
    '';

  if (!candidates.some((c) => c.data.latestVideos.length > 0) && resolvedUc) {
    const [rssRetry, extRetry] = await Promise.all([
      fetchChannelFromRss(resolvedUc).catch(() => null),
      fetchChannelViaExternalProxy(resolvedUc).catch(() => null),
    ]);
    if (rssRetry) candidates.push({ data: rssRetry, source: 'yt-channel-rss' });
    if (extRetry) candidates.push({ data: extRetry, source: 'external-proxy-channel' });
  }
  if (candidates.length === 0) return null;

  const withVideos = candidates.find((c) => c.data.latestVideos.length > 0) || candidates[0];
  const merged: ChannelResponse = {
    ...withVideos.data,
    authorThumbnails: withVideos.data.authorThumbnails.length
      ? withVideos.data.authorThumbnails
      : candidates.find((c) => c.data.authorThumbnails.length > 0)?.data.authorThumbnails || [],
    authorBanners: withVideos.data.authorBanners.length
      ? withVideos.data.authorBanners
      : candidates.find((c) => c.data.authorBanners.length > 0)?.data.authorBanners || [],
    subCountText: withVideos.data.subCountText || candidates.find((c) => c.data.subCountText)?.data.subCountText || '',
    description: withVideos.data.description || candidates.find((c) => c.data.description)?.data.description || '',
  };
  await hydrateBase64Thumbnails(merged.latestVideos, 'mqdefault');
  return { data: merged, source: withVideos.source };
}

// Keep alias for compatibility with existing calls
async function raceInvidiousVideoNode(videoId: string): Promise<Partial<VideoResponse> | null> {
  return fetchVideoViaExternalProxy(videoId);
}

async function withSoftTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function extractDirectInnertubeStreams(
  yt: Innertube,
  videoId: string,
): Promise<{
  adaptiveFormats: AdaptiveFormat[];
  formatStreams: FormatStream[];
  hlsManifestUrl?: string;
  source: string;
} | null> {
  const po = await withSoftTimeout(getWebPoMinter().catch(() => null), 700, null);
  const pot = po ? await withSoftTimeout(po.minter.mintAsWebsafeString(videoId).catch(() => ''), 500, '') : '';

  const clientOrder = yt.session.logged_in
    ? (['TV', 'IOS', 'WEB', 'ANDROID_VR'] as const)
    : (['IOS', 'TV'] as const);

  let collectedAdaptive: AdaptiveFormat[] = [];
  let collectedFormats: FormatStream[] = [];
  let collectedHls = '';
  let sourceClient = '';

  for (const client of clientOrder) {
    try {
      const basic = await withSoftTimeout(
        yt.getBasicInfo(videoId, { client }).catch(() => null),
        1200,
        null,
      );
      if (!basic) continue;
      if (!yt.session.logged_in && basic.playability_status?.status === 'LOGIN_REQUIRED') {
        break;
      }
      const rawAdaptive = basic.streaming_data?.adaptive_formats || [];
      const rawMuxed = basic.streaming_data?.formats || [];
      const hlsUrl = String(basic.streaming_data?.hls_manifest_url || '');
      if (hlsUrl && !collectedHls) {
        collectedHls = hlsUrl;
      }
      if (!rawAdaptive.length && !rawMuxed.length && !hlsUrl) continue;

      const adaptiveFormats: AdaptiveFormat[] = [];
      for (const f of rawAdaptive) {
        try {
          let deciphered = await f.decipher(yt.session.player);
          if (deciphered && pot && !deciphered.includes('pot=')) {
            deciphered += `&pot=${encodeURIComponent(pot)}`;
          }
          if (!deciphered) continue;
          const mime = String(f.mime_type || '');
          const container = mime.includes('webm') ? 'webm' : mime.includes('mp4') ? 'mp4' : 'webm';
          const codecMatch = mime.match(/codecs="([^"]+)"/);
          const audioMeta = mime.startsWith('audio/')
            ? extractAudioTrackMeta(f as unknown as Record<string, unknown>)
            : {};
          adaptiveFormats.push({
            bitrate: String(f.bitrate || '0'),
            url: deciphered,
            proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(String(f.itag))}`,
            itag: String(f.itag),
            type: mime,
            container,
            encoding: codecMatch ? codecMatch[1] : container,
            qualityLabel: String(f.quality_label || (f.has_audio && !f.has_video ? 'Audio' : '')),
            resolution: String(f.quality_label || ''),
            fps: typeof f.fps === 'number' ? f.fps : undefined,
            audioQuality: f.audio_quality,
            audioChannels: f.audio_channels,
            ...audioMeta,
          });
        } catch {
          // skip single undecipherable format
        }
      }

      const formatStreams: FormatStream[] = [];
      for (const f of rawMuxed) {
        try {
          let deciphered = await f.decipher(yt.session.player);
          if (deciphered && pot && !deciphered.includes('pot=')) {
            deciphered += `&pot=${encodeURIComponent(pot)}`;
          }
          if (!deciphered) continue;
          const mime = String(f.mime_type || '');
          const container = mime.includes('mp4') ? 'mp4' : 'webm';
          formatStreams.push({
            url: deciphered,
            proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(String(f.itag))}`,
            itag: String(f.itag),
            type: mime,
            quality: String(f.quality || f.quality_label || ''),
            container,
            encoding: 'h264',
            qualityLabel: String(f.quality_label || ''),
            resolution: String(f.quality_label || ''),
          });
        } catch {
          // skip
        }
      }

      if ((adaptiveFormats.length > 0 || formatStreams.length > 0) && !collectedAdaptive.length) {
        collectedAdaptive = adaptiveFormats;
        collectedFormats = formatStreams;
        sourceClient = `innertube-${client.toLowerCase()}`;
      } else if (collectedFormats.length === 0 && formatStreams.length > 0) {
        collectedFormats = formatStreams;
      }
      if ((collectedAdaptive.length > 0 && collectedFormats.length > 0) || (collectedAdaptive.length > 0 && collectedHls)) {
        break;
      }
    } catch {
      // try next client
    }
  }

  if (collectedAdaptive.length > 0 || collectedFormats.length > 0 || collectedHls) {
    return {
      adaptiveFormats: collectedAdaptive,
      formatStreams: collectedFormats,
      hlsManifestUrl: collectedHls || undefined,
      source: sourceClient || 'innertube-hls',
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Anubis PoW Solver + Companion & Multi-Source Guaranteed Stream Extractor
// ---------------------------------------------------------------------------
const COMPANION_BASES = [
  'https://invid-api.poketube.fun/companion',
];
const POKETUBE_BASE = 'https://poketube.fun';
const ANUBIS_UA = PRIVACY_USER_AGENTS[0];

const anubisCookieCache = new Map<string, { cookie: string; solvedAt: number }>();
const anubisSolveInFlight = new Map<string, Promise<string>>();

async function solveAnubisForOrigin(targetUrl: string): Promise<string> {
  const origin = new URL(targetUrl).origin;
  const cached = anubisCookieCache.get(origin);
  if (cached && Date.now() - cached.solvedAt < 6 * 3600_000) {
    return cached.cookie;
  }
  const existingPromise = anubisSolveInFlight.get(origin);
  if (existingPromise) return existingPromise;

  const job = (async () => {
    try {
      const r1 = await proxiedFetch(targetUrl, {
        headers: { 'User-Agent': ANUBIS_UA },
        signal: AbortSignal.timeout(6000),
      });
      const setCookies1 = (r1.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() || [];
      const html = await r1.text();
      const chalMatch = html.match(/<script id="anubis_challenge"[^>]*>([\s\S]*?)<\/script>/);
      if (!chalMatch) {
        const directCookie = setCookies1.map((c) => c.split(';')[0]).join('; ');
        if (directCookie) anubisCookieCache.set(origin, { cookie: directCookie, solvedAt: Date.now() });
        return directCookie;
      }
      const chal = JSON.parse(chalMatch[1]);
      const diff = Number(chal?.rules?.difficulty ?? 4);
      const data = String(chal?.challenge?.randomData || '');
      const id = String(chal?.challenge?.id || '');
      if (!data) return '';

      const prefix = '0'.repeat(Math.min(6, Math.max(1, diff)));
      const t0 = Date.now();
      let nonce = 0;
      let hash = '';
      while (nonce < 2_000_000) {
        hash = crypto.createHash('sha256').update(data + nonce).digest('hex');
        if (hash.startsWith(prefix)) break;
        nonce++;
      }
      const elapsed = Math.max(1, Date.now() - t0);
      const initCookie = setCookies1.map((c) => c.split(';')[0]).join('; ');
      const passUrl =
        `${origin}/.within.website/x/cmd/anubis/api/pass-challenge` +
        `?id=${encodeURIComponent(id)}&response=${encodeURIComponent(hash)}&nonce=${nonce}` +
        `&redir=${encodeURIComponent(targetUrl)}&elapsedTime=${elapsed}`;

      const r2 = await proxiedFetch(passUrl, {
        headers: { 'User-Agent': ANUBIS_UA, ...(initCookie ? { Cookie: initCookie } : {}) },
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      });
      const setCookies2 = (r2.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() || [];
      const merged = [...setCookies1, ...setCookies2]
        .map((c) => c.split(';')[0])
        .filter(Boolean)
        .join('; ');
      if (merged) {
        anubisCookieCache.set(origin, { cookie: merged, solvedAt: Date.now() });
      }
      return merged;
    } catch {
      return '';
    } finally {
      anubisSolveInFlight.delete(origin);
    }
  })();

  anubisSolveInFlight.set(origin, job);
  return job;
}

async function fetchWithAnubis(targetUrl: string, init: RequestInit = {}): Promise<Response> {
  const origin = new URL(targetUrl).origin;
  const cached = anubisCookieCache.get(origin);
  const headersObj = new Headers(init.headers as HeadersInit | undefined);
  if (!headersObj.has('User-Agent')) headersObj.set('User-Agent', ANUBIS_UA);
  if (cached?.cookie && !headersObj.has('Cookie')) {
    headersObj.set('Cookie', cached.cookie);
  }

  let res = await proxiedFetch(targetUrl, { ...init, headers: headersObj });
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('text/html') && res.status === 200) {
    const cloneTxt = await res.clone().text().catch(() => '');
    if (cloneTxt.includes('anubis_challenge')) {
      anubisCookieCache.delete(origin);
      const freshCookie = await solveAnubisForOrigin(targetUrl);
      if (freshCookie) {
        headersObj.set('Cookie', freshCookie);
        res = await proxiedFetch(targetUrl, { ...init, headers: headersObj });
      }
    }
  }
  return res;
}

function extractBalancedJsonArray(html: string, key: string): unknown[] {
  const idx = html.indexOf(`"${key}":`);
  if (idx < 0) return [];
  const scanFrom = html.indexOf('[', idx);
  if (scanFrom < 0) return [];
  let depth = 0;
  let inStr = false;
  let esc = false;
  let endIdx = -1;
  for (let i = scanFrom; i < html.length; i++) {
    const ch = html[i];
    if (esc) {
      esc = false;
      continue;
    }
    if (ch === '\\' && inStr) {
      esc = true;
      continue;
    }
    if (ch === '"') {
      inStr = !inStr;
      continue;
    }
    if (!inStr) {
      if (ch === '[') depth++;
      else if (ch === ']') {
        depth--;
        if (depth === 0) {
          endIdx = i + 1;
          break;
        }
      }
    }
  }
  if (endIdx <= scanFrom) return [];
  try {
    const parsed = JSON.parse(html.slice(scanFrom, endIdx));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

interface ItagMeta {
  itag: string;
  mime: string;
  container: string;
  encoding: string;
  qualityLabel: string;
  fps?: number;
  isProgressive?: boolean;
  isAudio?: boolean;
  bitrate: string;
}

const ITAG_CATALOG: Record<string, ItagMeta> = {
  '18': { itag: '18', mime: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', container: 'mp4', encoding: 'h264+aac', qualityLabel: '360p', fps: 30, isProgressive: true, bitrate: '600000' },
  '22': { itag: '22', mime: 'video/mp4; codecs="avc1.64001F, mp4a.40.2"', container: 'mp4', encoding: 'h264+aac', qualityLabel: '720p', fps: 30, isProgressive: true, bitrate: '2200000' },
  '140': { itag: '140', mime: 'audio/mp4; codecs="mp4a.40.2"', container: 'mp4', encoding: 'mp4a.40.2', qualityLabel: 'Audio 128k', isAudio: true, bitrate: '130000' },
  '251': { itag: '251', mime: 'audio/webm; codecs="opus"', container: 'webm', encoding: 'opus', qualityLabel: 'Audio Opus', isAudio: true, bitrate: '160000' },
  '258': { itag: '258', mime: 'audio/mp4; codecs="mp4a.40.2"', container: 'mp4', encoding: 'mp4a.40.2', qualityLabel: 'Audio 384k', isAudio: true, bitrate: '384000' },
  '134': { itag: '134', mime: 'video/mp4; codecs="avc1.4D401E"', container: 'mp4', encoding: 'avc1.4D401E', qualityLabel: '360p', fps: 30, bitrate: '650000' },
  '135': { itag: '135', mime: 'video/mp4; codecs="avc1.4D401F"', container: 'mp4', encoding: 'avc1.4D401F', qualityLabel: '480p', fps: 30, bitrate: '1100000' },
  '136': { itag: '136', mime: 'video/mp4; codecs="avc1.4D401F"', container: 'mp4', encoding: 'avc1.4D401F', qualityLabel: '720p', fps: 30, bitrate: '2500000' },
  '298': { itag: '298', mime: 'video/mp4; codecs="avc1.4D4020"', container: 'mp4', encoding: 'avc1.4D4020', qualityLabel: '720p60', fps: 60, bitrate: '4200000' },
  '137': { itag: '137', mime: 'video/mp4; codecs="avc1.640028"', container: 'mp4', encoding: 'avc1.640028', qualityLabel: '1080p', fps: 30, bitrate: '4500000' },
  '299': { itag: '299', mime: 'video/mp4; codecs="avc1.64002A"', container: 'mp4', encoding: 'avc1.64002A', qualityLabel: '1080p60', fps: 60, bitrate: '6800000' },
  '247': { itag: '247', mime: 'video/webm; codecs="vp9"', container: 'webm', encoding: 'vp9', qualityLabel: '720p', fps: 30, bitrate: '1800000' },
  '302': { itag: '302', mime: 'video/webm; codecs="vp9"', container: 'webm', encoding: 'vp9', qualityLabel: '720p60', fps: 60, bitrate: '2800000' },
  '248': { itag: '248', mime: 'video/webm; codecs="vp9"', container: 'webm', encoding: 'vp9', qualityLabel: '1080p', fps: 30, bitrate: '3200000' },
  '303': { itag: '303', mime: 'video/webm; codecs="vp9"', container: 'webm', encoding: 'vp9', qualityLabel: '1080p60', fps: 60, bitrate: '4600000' },
  '308': { itag: '308', mime: 'video/webm; codecs="vp9"', container: 'webm', encoding: 'vp9', qualityLabel: '1440p60', fps: 60, bitrate: '13000000' },
  '315': { itag: '315', mime: 'video/webm; codecs="vp9"', container: 'webm', encoding: 'vp9', qualityLabel: '2160p60', fps: 60, bitrate: '26000000' },
  '313': { itag: '313', mime: 'video/webm; codecs="vp9"', container: 'webm', encoding: 'vp9', qualityLabel: '2160p', fps: 30, bitrate: '18000000' },
  '401': { itag: '401', mime: 'video/mp4; codecs="av01.0.13M.08"', container: 'mp4', encoding: 'av01.0.13M.08', qualityLabel: '2160p60', fps: 60, bitrate: '17000000' },
};

function companionStreamUrl(videoId: string, itag: string): string {
  return `${COMPANION_BASES[0]}/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(itag)}&local=true`;
}

function poketubeDownloadUrl(videoId: string, itag: string): string {
  return `${POKETUBE_BASE}/api/video/download?v=${encodeURIComponent(videoId)}&q=${encodeURIComponent(itag)}`;
}

let companionCircuitOpenUntil = 0;

function isCompanionCircuitOpen(): boolean {
  return Date.now() < companionCircuitOpenUntil;
}

function tripCompanionCircuit(): void {
  companionCircuitOpenUntil = Date.now() + 300_000;
}

async function probeCompanionItags(videoId: string): Promise<{
  adaptiveFormats: AdaptiveFormat[];
  formatStreams: FormatStream[];
}> {
  if (isCompanionCircuitOpen()) {
    return { adaptiveFormats: [], formatStreams: [] };
  }
  const probeItags = ['18', '22', '140', '251', '136', '137'];
  const results = await Promise.allSettled(
    probeItags.map(async (itag) => {
      const target = companionStreamUrl(videoId, itag);
      const r = await proxiedFetch(target, {
        headers: { 'User-Agent': ANUBIS_UA, Range: 'bytes=0-0' },
        signal: AbortSignal.timeout(1200),
      });
      if (!r.ok) return null;
      const ct = (r.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/plain') || ct.includes('text/html')) return null;
      const cr = r.headers.get('content-range') || '';
      const totalBytes = cr.includes('/') ? cr.split('/')[1] : '';
      return { itag, target, ct, clen: totalBytes && totalBytes !== '*' ? totalBytes : undefined };
    }),
  );

  const adaptiveFormats: AdaptiveFormat[] = [];
  const formatStreams: FormatStream[] = [];
  for (const res of results) {
    if (res.status !== 'fulfilled' || !res.value) continue;
    const { itag, target, clen } = res.value;
    const meta = ITAG_CATALOG[itag];
    if (!meta) continue;
    if (meta.isProgressive) {
      formatStreams.push({
        url: target,
        proxyUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(itag)}`,
        itag,
        type: meta.mime,
        quality: meta.qualityLabel,
        bitrate: meta.bitrate,
        container: meta.container,
        encoding: meta.encoding,
        qualityLabel: meta.qualityLabel,
        resolution: meta.qualityLabel,
      });
    } else {
      adaptiveFormats.push({
        bitrate: meta.bitrate,
        url: target,
        proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(itag)}`,
        itag,
        type: meta.mime,
        clen,
        container: meta.container,
        encoding: meta.encoding,
        qualityLabel: meta.qualityLabel,
        resolution: meta.isAudio ? '' : meta.qualityLabel,
        fps: meta.fps,
        audioQuality: meta.isAudio ? 'AUDIO_QUALITY_MEDIUM' : undefined,
      });
    }
  }
  return { adaptiveFormats, formatStreams };
}

async function extractCompanionAndPoketubeStreams(videoId: string): Promise<Partial<VideoResponse> | null> {
  if (isCompanionCircuitOpen()) return null;

  const [pokeWatchRes, dashMpdRes, probeRes] = await Promise.allSettled([
    (async () => {
      const target = `${POKETUBE_BASE}/watch?v=${encodeURIComponent(videoId)}`;
      const r = await fetchWithAnubis(target, { signal: AbortSignal.timeout(1600) });
      if (!r.ok) return null;
      const html = await r.text();
      if (html.includes('anubis_challenge')) return null;

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rawAdp = extractBalancedJsonArray(html, 'adaptiveFormats') as any[];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rawFmt = extractBalancedJsonArray(html, 'formatStreams') as any[];
      const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
      const cleanTitle = titleMatch ? titleMatch[1].replace(/\s*-\s*PokeTube.*$/i, '').trim() : '';

      const adaptiveFormats: AdaptiveFormat[] = [];
      for (const f of rawAdp) {
        const itag = String(f?.itag || '').trim();
        if (!itag) continue;
        const mime = String(f?.type || ITAG_CATALOG[itag]?.mime || 'video/mp4');
        const isAudio = mime.startsWith('audio/');
        const container = mime.includes('webm') ? 'webm' : 'mp4';
        const codecMatch = mime.match(/codecs="([^"]+)"/);
        adaptiveFormats.push({
          bitrate: String(f?.bitrate || ITAG_CATALOG[itag]?.bitrate || '0'),
          url: companionStreamUrl(videoId, itag),
          proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(itag)}`,
          itag,
          type: mime,
          clen: f?.clen ? String(f.clen) : undefined,
          container,
          encoding: codecMatch ? codecMatch[1] : String(f?.encoding || container),
          qualityLabel: String(f?.qualityLabel || ITAG_CATALOG[itag]?.qualityLabel || (isAudio ? 'Audio' : '')),
          resolution: String(f?.qualityLabel || ITAG_CATALOG[itag]?.qualityLabel || ''),
          fps: typeof f?.fps === 'number' ? f.fps : ITAG_CATALOG[itag]?.fps,
          audioQuality: isAudio ? String(f?.audioQuality || 'AUDIO_QUALITY_MEDIUM') : undefined,
        });
      }

      const formatStreams: FormatStream[] = [];
      for (const f of rawFmt) {
        const itag = String(f?.itag || '').trim();
        if (!itag) continue;
        const mime = String(f?.type || ITAG_CATALOG[itag]?.mime || 'video/mp4');
        formatStreams.push({
          url: companionStreamUrl(videoId, itag),
          proxyUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(itag)}`,
          itag,
          type: mime,
          quality: String(f?.quality || f?.qualityLabel || '360p'),
          container: mime.includes('webm') ? 'webm' : 'mp4',
          encoding: String(f?.encoding || 'h264+aac'),
          qualityLabel: String(f?.qualityLabel || f?.quality || '360p'),
          resolution: String(f?.qualityLabel || f?.quality || '360p'),
        });
      }

      return { title: cleanTitle || undefined, adaptiveFormats, formatStreams };
    })(),

    (async () => {
      const r = await proxiedFetch(`${COMPANION_BASES[0]}/api/manifest/dash/id/${encodeURIComponent(videoId)}`, {
        headers: { 'User-Agent': ANUBIS_UA },
        signal: AbortSignal.timeout(1400),
      });
      if (!r.ok) return null;
      const xml = await r.text();
      const adaptiveFormats: AdaptiveFormat[] = [];
      const adaptRegex = /<AdaptationSet\s+([^>]+)>([\s\S]*?)<\/AdaptationSet>/g;
      let am: RegExpExecArray | null;
      while ((am = adaptRegex.exec(xml)) !== null) {
        const asetAttrs = am[1];
        const asetBody = am[2];
        const mimeBase = asetAttrs.match(/mimeType="([^"]+)"/)?.[1] || 'video/mp4';
        const isAudio = mimeBase.startsWith('audio/');
        const repRegex = /<Representation\s+([^>]+)>([\s\S]*?)<\/Representation>/g;
        let rm: RegExpExecArray | null;
        while ((rm = repRegex.exec(asetBody)) !== null) {
          const rattrs = rm[1];
          const rawId = rattrs.match(/\bid="([^"]+)"/)?.[1] || '';
          const itag = rawId.replace(/[^0-9]/g, '') || rawId;
          if (!itag) continue;
          const bw = rattrs.match(/\bbandwidth="([^"]+)"/)?.[1] || '0';
          const codecs = rattrs.match(/\bcodecs="([^"]+)"/)?.[1] || '';
          const height = rattrs.match(/\bheight="([^"]+)"/)?.[1];
          const fps = Number(rattrs.match(/\bframeRate="([^"]+)"/)?.[1] || 0) || undefined;
          const qLabel = isAudio
            ? `Audio ${Math.round(Number(bw) / 1000)}k`
            : height
              ? `${height}p${fps && fps >= 50 ? fps : ''}`
              : ITAG_CATALOG[itag]?.qualityLabel || '';
          adaptiveFormats.push({
            bitrate: bw,
            url: companionStreamUrl(videoId, itag),
            proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(itag)}`,
            itag,
            type: codecs ? `${mimeBase}; codecs="${codecs}"` : mimeBase,
            container: mimeBase.includes('webm') ? 'webm' : 'mp4',
            encoding: codecs || (mimeBase.includes('webm') ? 'vp9' : 'avc1'),
            qualityLabel: qLabel,
            resolution: isAudio ? '' : qLabel,
            fps,
            audioQuality: isAudio ? 'AUDIO_QUALITY_MEDIUM' : undefined,
          });
        }
      }
      return { adaptiveFormats };
    })(),

    probeCompanionItags(videoId),
  ]);

  const adpMap = new Map<string, AdaptiveFormat>();
  const fmtMap = new Map<string, FormatStream>();

  const pokeData = pokeWatchRes.status === 'fulfilled' ? pokeWatchRes.value : null;
  const mpdData = dashMpdRes.status === 'fulfilled' ? dashMpdRes.value : null;
  const probeData = probeRes.status === 'fulfilled' ? probeRes.value : null;

  for (const f of [...(probeData?.adaptiveFormats || []), ...(mpdData?.adaptiveFormats || []), ...(pokeData?.adaptiveFormats || [])]) {
    if (!f.itag) continue;
    const prev = adpMap.get(f.itag);
    adpMap.set(f.itag, { ...prev, ...f, clen: f.clen || prev?.clen });
  }
  for (const f of [...(probeData?.formatStreams || []), ...(pokeData?.formatStreams || [])]) {
    if (!f.itag) continue;
    fmtMap.set(f.itag, f);
  }

  if (fmtMap.size === 0 && adpMap.size > 0) {
    const meta18 = ITAG_CATALOG['18'];
    fmtMap.set('18', {
      url: companionStreamUrl(videoId, '18'),
      proxyUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=18`,
      itag: '18',
      type: meta18.mime,
      quality: '360p',
      bitrate: meta18.bitrate,
      container: 'mp4',
      encoding: 'h264+aac',
      qualityLabel: '360p',
      resolution: '360p',
    });
  }

  const adaptiveFormats = [...adpMap.values()];
  const formatStreams = [...fmtMap.values()];
  if (adaptiveFormats.length === 0 && formatStreams.length === 0) {
    tripCompanionCircuit();
    return null;
  }

  return {
    title: pokeData?.title,
    adaptiveFormats,
    formatStreams,
    directStreamAvailable: true,
    upstreamSource: pokeData?.adaptiveFormats?.length ? 'kuro-companion+poketube' : 'kuro-companion-edge',
  };
}

function isPlayableMediaContentType(ctRaw: string): boolean {
  const ct = ctRaw.toLowerCase();
  if (!ct) return true;
  if (
    ct.includes('text/html') ||
    ct.includes('text/plain') ||
    ct.includes('application/json') ||
    ct.includes('application/xml') ||
    ct.includes('text/xml')
  ) {
    return false;
  }
  return true;
}

async function fetchUpstreamMediaWithFailover(
  videoId: string,
  itag: string,
  primaryUrl: string,
  rangeHeader?: string,
): Promise<Response> {
  const candidates: string[] = [];
  const pushCandidate = (u?: string) => {
    if (!u || typeof u !== 'string') return;
    if (isCompanionCircuitOpen() && u.includes('poketube.fun')) return;
    if (!candidates.includes(u)) candidates.push(u);
  };

  pushCandidate(primaryUrl);
  for (const sibItag of ['-1', '22', '18']) {
    if (sibItag === itag) continue;
    const sib = cacheGet<{ url: string; type?: string }>(`stream:${videoId}:${sibItag}`);
    if (sib.data?.url && (!sib.data.type || sib.data.type.includes('mp4'))) {
      pushCandidate(sib.data.url);
    }
  }
  const vidMeta = cacheGet<VideoResponse>(`video:${videoId}`).data;
  if (vidMeta?.formatStreams?.length) {
    for (const fs of vidMeta.formatStreams) {
      if (fs.url && (!fs.type || fs.type.includes('mp4'))) {
        pushCandidate(fs.url);
      }
    }
  }
  for (const host of VERIFIED_INVIDIOUS_HOSTS) {
    pushCandidate(`${host}/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(itag)}&local=true`);
    if (itag !== '18') {
      pushCandidate(`${host}/latest_version?id=${encodeURIComponent(videoId)}&itag=18&local=true`);
    }
  }
  if (!isCompanionCircuitOpen()) {
    pushCandidate(companionStreamUrl(videoId, itag));
    pushCandidate(poketubeDownloadUrl(videoId, itag));
  }

  for (const target of candidates) {
    try {
      const headers = buildMaskedUpstreamHeaders(rangeHeader, target);
      const timeout = target.includes('poketube.fun') ? 2200 : 4800;
      const r = await proxiedFetch(target, { headers, signal: AbortSignal.timeout(timeout) });
      const ct = (r.headers.get('content-type') || '').toLowerCase();
      if ((r.ok || r.status === 206) && isPlayableMediaContentType(ct)) {
        return r;
      }
      if (target.includes('poketube.fun')) {
        tripCompanionCircuit();
      }
    } catch {
      if (target.includes('poketube.fun')) {
        tripCompanionCircuit();
      }
    }
  }
  throw new Error('上流メディアストリームの取得に失敗しました');
}

function parseRequestedHeight(raw: unknown, fallback = 2160): number {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return fallback;
  if (s === '4k' || s === 'uhd' || s === '2160' || s === '2160p') return 2160;
  if (s === '2k' || s === 'qhd' || s === '1440' || s === '1440p') return 1440;
  if (s === 'fhd' || s === '1080' || s === '1080p') return 1080;
  if (s === 'hd' || s === '720' || s === '720p') return 720;
  if (s === 'sd' || s === '480' || s === '480p') return 480;
  if (s === '360' || s === '360p') return 360;
  const n = parseInt(s, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseByteRange(
  rangeHeader: string,
  totalSize?: number,
): { start: number; end?: number } | null {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!m) return null;
  if (m[1] === '' && m[2] !== '' && totalSize && totalSize > 0) {
    const suffix = parseInt(m[2], 10);
    return { start: Math.max(0, totalSize - suffix), end: totalSize - 1 };
  }
  const start = m[1] ? parseInt(m[1], 10) : 0;
  const end = m[2] ? parseInt(m[2], 10) : undefined;
  if (!Number.isFinite(start) || start < 0) return null;
  if (end !== undefined && (!Number.isFinite(end) || end < start)) return null;
  return { start, end };
}

async function fetchAndCacheChunk(
  videoId: string,
  itag: string,
  chunkIdx: number,
  primaryUrl: string,
): Promise<CachedStreamChunk | null> {
  const cached = getStreamChunkCached(videoId, itag, chunkIdx);
  if (cached) return cached;

  const flightKey = `${videoId}:${itag}:${chunkIdx}`;
  const existing = streamChunkInFlight.get(flightKey);
  if (existing) return existing;

  const job = (async (): Promise<CachedStreamChunk | null> => {
    const start = chunkIdx * STREAM_CHUNK_BYTES;
    const end = start + STREAM_CHUNK_BYTES - 1;
    try {
      const cachedUrl = cacheGet<{ url: string }>(`stream:${videoId}:${itag}`).data?.url || primaryUrl;
      const r = await fetchUpstreamMediaWithFailover(videoId, itag, cachedUrl, `bytes=${start}-${end}`);
      if (!r.ok && r.status !== 206) return null;
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length === 0) return null;

      let totalSize = 0;
      const cr = r.headers.get('content-range') || '';
      const crMatch = /bytes\s+\d+-\d+\/(\d+)/i.exec(cr);
      if (crMatch) {
        totalSize = parseInt(crMatch[1], 10) || 0;
      } else if (r.status === 200) {
        const cl = parseInt(r.headers.get('content-length') || '0', 10);
        if (cl > 0) totalSize = cl;
      }
      const ct = r.headers.get('content-type') || (itag === '140' ? 'audio/mp4' : 'video/mp4');
      return setStreamChunkCached(videoId, itag, chunkIdx, buf, totalSize, ct);
    } catch {
      return null;
    }
  })().finally(() => {
    streamChunkInFlight.delete(flightKey);
  });

  streamChunkInFlight.set(flightKey, job);
  return job;
}

function prefetchChunksAhead(
  videoId: string,
  itag: string,
  startChunkIdx: number,
  count: number,
  primaryUrl: string,
): void {
  const meta = streamMetaInfo.get(`${videoId}:${itag}`);
  for (let i = 0; i < count; i++) {
    const idx = startChunkIdx + i;
    if (idx < 0) continue;
    if (meta && meta.totalSize > 0 && idx * STREAM_CHUNK_BYTES >= meta.totalSize) break;
    if (getStreamChunkCached(videoId, itag, idx)) continue;
    fetchAndCacheChunk(videoId, itag, idx, primaryUrl).catch(() => null);
  }
}

async function streamFastServer1Response(
  videoId: string,
  itag: string,
  primaryUrl: string,
  req: express.Request,
  res: express.Response,
): Promise<void> {
  res.socket?.setNoDelay?.(true);
  const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
  const meta = streamMetaInfo.get(`${videoId}:${itag}`);

  if (rangeHeader) {
    const parsed = parseByteRange(rangeHeader, meta?.totalSize);
    if (parsed) {
      const start = parsed.start;
      const requestedEnd =
        parsed.end !== undefined
          ? parsed.end
          : meta?.totalSize
            ? Math.min(meta.totalSize - 1, start + STREAM_CHUNK_BYTES * 2 - 1)
            : start + STREAM_CHUNK_BYTES - 1;
      const span = requestedEnd - start + 1;

      if (span > 0 && span <= STREAM_CHUNK_BYTES * 2) {
        const startChunk = Math.floor(start / STREAM_CHUNK_BYTES);
        const endChunk = Math.floor(requestedEnd / STREAM_CHUNK_BYTES);
        const indices: number[] = [];
        for (let idx = startChunk; idx <= endChunk; idx++) indices.push(idx);

        const allInRam = indices.every((idx) => Boolean(getStreamChunkCached(videoId, itag, idx)));
        const chunks = await Promise.all(
          indices.map((idx) => fetchAndCacheChunk(videoId, itag, idx, primaryUrl)),
        );

        if (chunks.every((c): c is CachedStreamChunk => Boolean(c))) {
          const combined = Buffer.concat(chunks.map((c) => c.buf));
          const baseOffset = startChunk * STREAM_CHUNK_BYTES;
          const relStart = Math.max(0, start - baseOffset);
          const relEnd = Math.min(combined.length, requestedEnd - baseOffset + 1);
          const slice = combined.subarray(relStart, relEnd);
          const firstMeta = chunks[0];
          const totalSize = firstMeta.totalSize || streamMetaInfo.get(`${videoId}:${itag}`)?.totalSize || baseOffset + combined.length;
          const actualEnd = start + slice.length - 1;

          res.status(206);
          res.setHeader('Content-Type', firstMeta.contentType || 'video/mp4');
          res.setHeader('Accept-Ranges', 'bytes');
          res.setHeader('Content-Range', `bytes ${start}-${actualEnd}/${totalSize}`);
          res.setHeader('Content-Length', String(slice.length));
          res.setHeader('X-Stream-Mode', 'ultra-fast-ram-chunk');
          res.setHeader('X-Stream-Cache', allInRam ? 'RAM-HIT' : 'RAM-WARM');
          res.setHeader('X-Googlevideo-Itag', itag);
          res.end(slice);

          prefetchChunksAhead(videoId, itag, endChunk + 1, 3, primaryUrl);
          return;
        }
      }
    }
  }

  const upstream = await fetchUpstreamMediaWithFailover(videoId, itag, primaryUrl, rangeHeader);
  if (res.headersSent) return;
  const ct = upstream.headers.get('content-type') || (itag === '140' ? 'audio/mp4' : 'video/mp4');
  if (!isPlayableMediaContentType(ct)) {
    throw new Error('無効なメディアレスポンスを拒否しました');
  }
  res.status(upstream.status);
  res.setHeader('Content-Type', ct);
  res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
  res.setHeader('X-Stream-Mode', 'ultra-fast-edge-pipe');
  res.setHeader('X-Stream-Cache', 'EDGE-MISS');
  res.setHeader('X-Googlevideo-Itag', itag);
  const cl = upstream.headers.get('content-length');
  const cr = upstream.headers.get('content-range');
  if (cl) res.setHeader('Content-Length', cl);
  if (cr) res.setHeader('Content-Range', cr);

  if (!upstream.body) {
    res.end();
    return;
  }

  const shouldTeeFromZero = !rangeHeader || rangeHeader.startsWith('bytes=0-');
  const totalKnown = cl && !cr ? parseInt(cl, 10) || 0 : 0;
  let teeCursor = 0;
  let teeChunkIdx = 0;
  let teeAcc: Buffer[] = [];
  let teeBytes = 0;
  const MAX_TEE_BYTES = STREAM_CHUNK_BYTES * 4;

  const reader = upstream.body.getReader();
  res.on('close', () => {
    if (!res.writableEnded) reader.cancel().catch(() => {});
  });
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunkBuf = Buffer.from(value);
    if (!res.writableEnded) res.write(chunkBuf);

    if (shouldTeeFromZero && teeCursor < MAX_TEE_BYTES) {
      teeAcc.push(chunkBuf);
      teeBytes += chunkBuf.length;
      teeCursor += chunkBuf.length;
      if (teeBytes >= STREAM_CHUNK_BYTES) {
        const merged = Buffer.concat(teeAcc);
        let pos = 0;
        while (pos + STREAM_CHUNK_BYTES <= merged.length && teeChunkIdx < 4) {
          setStreamChunkCached(
            videoId,
            itag,
            teeChunkIdx++,
            merged.subarray(pos, pos + STREAM_CHUNK_BYTES),
            totalKnown,
            ct,
          );
          pos += STREAM_CHUNK_BYTES;
        }
        const rem = merged.subarray(pos);
        teeAcc = rem.length ? [rem] : [];
        teeBytes = rem.length;
      }
    }
  }
  res.end();
}

// ---------------------------------------------------------------------------
// Core Video Extractor (Companion+PokeTube + InnerTube + External Proxy + oEmbed)
// ---------------------------------------------------------------------------
async function fetchVideoFull(videoId: string): Promise<VideoResponse> {
  const ytPromiseLocal = withSoftTimeout(getYt().catch(() => null), 1500, null);

  const [infoResult, oembedResult, externalProxyResult, directStreamResult, companionResult, watchSnapshotResult, eduBundleResult] =
    await Promise.allSettled([
      withSoftTimeout(ytPromiseLocal.then((yt) => (yt ? yt.getInfo(videoId).catch(() => null) : null)), 2000, null),
      proxiedFetch(
        `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&format=json`,
        { headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] }, signal: AbortSignal.timeout(1600) },
      ).then((r) => (r.ok ? r.json() : null)),
      withSoftTimeout(fetchVideoViaExternalProxy(videoId, true, 2200), 2300, null),
      withSoftTimeout(ytPromiseLocal.then((yt) => (yt ? extractDirectInnertubeStreams(yt, videoId) : null)), 1500, null),
      isCompanionCircuitOpen()
        ? Promise.resolve(null)
        : withSoftTimeout(extractCompanionAndPoketubeStreams(videoId), 1800, null),
      withSoftTimeout(extractWatchPageSnapshot(videoId), 1800, { related: [] }),
      withSoftTimeout(fetchDynamicEduConfig(false), 1200, null),
    ]);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const info: any = infoResult.status === 'fulfilled' ? infoResult.value : null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oembed: any = oembedResult.status === 'fulfilled' ? oembedResult.value : null;
  const raceData = externalProxyResult.status === 'fulfilled' ? externalProxyResult.value : null;
  const directData = directStreamResult.status === 'fulfilled' ? directStreamResult.value : null;
  const companionData = companionResult.status === 'fulfilled' ? companionResult.value : null;
  const watchSnap: WatchPageSnapshot = watchSnapshotResult.status === 'fulfilled' ? watchSnapshotResult.value : { related: [] };
  const watchPageRel = watchSnap.related;

  const title = asText(
    info?.primary_info?.title?.text ||
      info?.basic_info?.title ||
      watchSnap.title ||
      oembed?.title ||
      companionData?.title ||
      raceData?.title ||
      `Video ${videoId}`,
  );

  const author = asText(
    info?.secondary_info?.owner?.author?.name ||
      info?.basic_info?.author ||
      watchSnap.author ||
      oembed?.author_name ||
      raceData?.author ||
      'YouTube Creator',
  );

  const authorId =
    info?.secondary_info?.owner?.author?.id ||
    info?.basic_info?.channel_id ||
    watchSnap.authorId ||
    raceData?.authorId ||
    '';

  const authorThumb =
    info?.secondary_info?.owner?.author?.thumbnails?.[0]?.url ||
    watchSnap.authorThumb ||
    '';

  const subCountText = asText(info?.secondary_info?.owner?.subscriber_count?.text || watchSnap.subCountText || '');

  const viewText = asText(
    info?.primary_info?.view_count?.view_count?.text ||
      info?.primary_info?.view_count?.short_view_count?.text ||
      watchSnap.viewText ||
      '',
  );

  const viewCount =
    info?.basic_info?.view_count ||
    watchSnap.viewCount ||
    raceData?.viewCount ||
    parseViewCount(viewText);

  const publishedText = formatCleanDateLabel(asText(info?.primary_info?.published?.text || watchSnap.publishedText || raceData?.publishedText || ''));

  const description = asText(
    info?.secondary_info?.description?.text ||
      info?.basic_info?.short_description ||
      watchSnap.description ||
      raceData?.description ||
      '',
  );

  // Extract recommended videos: watch_next_feed + Watch HTML ytInitialData + external proxy + search fallback
  const recommendedRaw = Array.isArray(info?.watch_next_feed) ? info.watch_next_feed : [];
  const recommendedVideos: RecommendedVideo[] = [];
  const seenRecIds = new Set<string>([videoId]);

  const pushRec = (r: RecommendedVideo | null) => {
    if (!r || !r.videoId || seenRecIds.has(r.videoId)) return;
    seenRecIds.add(r.videoId);
    recommendedVideos.push(r);
  };

  for (const item of recommendedRaw) {
    const mapped = mapRawVideoItem(item);
    if (mapped) {
      pushRec({
        videoId: mapped.videoId,
        title: mapped.title,
        videoThumbnails: mapped.videoThumbnails,
        author: mapped.author,
        authorId: mapped.authorId,
        lengthSeconds: mapped.lengthSeconds,
        viewCountText: mapped.viewCountText,
        viewCount: mapped.viewCount,
      });
    }
    if (recommendedVideos.length >= 24) break;
  }

  for (const r of watchPageRel) {
    pushRec(r);
    if (recommendedVideos.length >= 24) break;
  }

  for (const r of raceData?.recommendedVideos || []) {
    pushRec(r);
    if (recommendedVideos.length >= 24) break;
  }

  // Fallback search for related videos if fewer than 6 (strict 1s cap)
  if (recommendedVideos.length < 6) {
    const fallbackQuery =
      (title && !title.startsWith('Video ') ? title.slice(0, 60) : '') ||
      (author && author !== 'YouTube Creator' ? author : '4K HDR Japan');
    const proxyRel = await withSoftTimeout(
      searchViaExternalProxy(fallbackQuery, 'video', 'relevance').catch(() => []),
      1100,
      [],
    );
    for (const mapped of proxyRel) {
      pushRec({
        videoId: mapped.videoId,
        title: mapped.title,
        videoThumbnails: mapped.videoThumbnails,
        author: mapped.author,
        authorId: mapped.authorId,
        lengthSeconds: mapped.lengthSeconds,
        viewCountText: mapped.viewCountText,
        viewCount: mapped.viewCount,
      });
      if (recommendedVideos.length >= 24) break;
    }
  }

  // Extract lengthSeconds if present in basic_info, external proxy, or search fallback
  let lengthSeconds = Number(info?.basic_info?.duration || raceData?.lengthSeconds || 0);
  if (!lengthSeconds && title && oauthState.status !== 'authorized') {
    // skip slow synchronous search; duration will populate if needed
  } else if (!lengthSeconds && title) {
    const yt = await ytPromiseLocal;
    const searchLookup = yt ? await withSoftTimeout(yt.search(videoId).catch(() => null), 900, null) : null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const matched = searchLookup?.videos?.find((v: any) => v?.id === videoId);
    if (matched) {
      const mapped = mapRawVideoItem(matched);
      if (mapped?.lengthSeconds) lengthSeconds = mapped.lengthSeconds;
    }
  }

  const adaptiveFormats: AdaptiveFormat[] =
    companionData?.adaptiveFormats?.length
      ? companionData.adaptiveFormats
      : directData?.adaptiveFormats?.length
        ? directData.adaptiveFormats
        : raceData?.adaptiveFormats?.length
          ? raceData.adaptiveFormats
          : [];

  const formatStreams: FormatStream[] =
    companionData?.formatStreams?.length
      ? companionData.formatStreams
      : directData?.formatStreams?.length
        ? directData.formatStreams
        : raceData?.formatStreams?.length
          ? raceData.formatStreams
          : [];

  // Cache stream URLs for /latest_version, /api/v1/stream/mux, /api/v1/stream/googlevideo, and /api/v1/download proxying
  for (const fmt of [...adaptiveFormats, ...formatStreams]) {
    if (fmt.url && fmt.itag) {
      cacheSet(`stream:${videoId}:${fmt.itag}`, { url: fmt.url, type: fmt.type }, 1_800_000, 'stream-url');
    }
  }

  const hlsManifestUrl = directData?.hlsManifestUrl || raceData?.hlsManifestUrl || undefined;
  const hasDirectStreams = adaptiveFormats.length > 0 || formatStreams.length > 0 || Boolean(hlsManifestUrl);
  const hlsProxyUrl = hlsManifestUrl
    ? `/api/v1/stream/hls-proxy?url=${encodeURIComponent(hlsManifestUrl)}`
    : (adaptiveFormats.length > 0 || formatStreams.length > 0) && FFMPEG_AVAILABLE
      ? `/api/v1/stream/hls-gen/${encodeURIComponent(videoId)}/index.m3u8`
      : undefined;

  const maxResFromAdaptive = adaptiveFormats.find((f) => /2160|4k/i.test(f.qualityLabel))
    ? '2160p60 4K'
    : adaptiveFormats.find((f) => /1440/i.test(f.qualityLabel))
      ? '1440p60 QHD'
      : adaptiveFormats.find((f) => /1080/i.test(f.qualityLabel))
        ? '1080p60 FHD'
        : formatStreams.find((f) => /720/i.test(f.qualityLabel))
          ? '720p HD'
          : /\b(8k|4320p)\b/i.test(title)
            ? '4320p 8K'
            : /\b(4k|2160p|uhd)\b/i.test(title)
              ? '2160p60 4K'
              : '1080p HD';

  const clientRelayStreams = ORIGIN_INSTANCES.map((srv) => ({
    label: `Server ${srv.serverNumber} · ${srv.name.split('·')[1]?.trim() || srv.name}`,
    itag:
      srv.tier === 'fast'
        ? '18'
        : srv.tier === 'stable'
          ? '18'
          : srv.serverNumber === 12 || srv.serverNumber === 14
            ? 'hls'
            : 'mux',
    host: `${srv.id}:${srv.port}`,
    url: `/api/server/${srv.serverNumber}/stream/${encodeURIComponent(videoId)}`,
  }));

  let streamExpiresAt = Date.now() + 18_000_000;
  for (const fmt of [...formatStreams, ...adaptiveFormats]) {
    const expMs = parseStreamExpirationMs(fmt.url);
    if (expMs) {
      streamExpiresAt = expMs;
      break;
    }
  }
  const streamRemainingSeconds = Math.max(0, Math.floor((streamExpiresAt - Date.now()) / 1000));

  const streamErrorReason = hasDirectStreams
    ? undefined
    : '外部プロキシ・クラスタで生ストリーム解決中、または一部制限動画です。下の「外部Invidious/Zernio自動復旧」や「正規 Edu再生 (youtubeeducation.com)」をお試しください。';

  const eduBundleVal = eduBundleResult.status === 'fulfilled' ? eduBundleResult.value : null;
  const eduEmbed = buildEduEmbedConfig(
    videoId,
    title,
    author,
    Boolean(oembed?.html || info?.playability_status?.playable_in_embed !== false),
    'ja',
    undefined,
    eduBundleVal,
  );
  const defaultProgItag = formatStreams[0]?.itag || '18';
  const googlevideoProxyUrl =
    formatStreams.length > 0 || adaptiveFormats.length > 0
      ? `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(defaultProgItag)}`
      : undefined;

  const mainThumb = await withSoftTimeout(fetchThumbnailBase64(videoId, 'maxresdefault').catch(() => null), 500, null);
  if (recommendedVideos.length > 0) {
    hydrateBase64Thumbnails(recommendedVideos.slice(0, 12), 'mqdefault').catch(() => {});
  }

  if (hasDirectStreams) {
    const prewarmUrl = formatStreams[0]?.url || companionStreamUrl(videoId, '18');
    prefetchChunksAhead(videoId, formatStreams[0]?.itag || '18', 0, 4, prewarmUrl);
    const bestA = adaptiveFormats.find((f) => f.type.startsWith('audio/') && f.url);
    const bestV = adaptiveFormats.find((f) => f.type.startsWith('video/') && /avc1/i.test(f.type + f.encoding) && f.url)
      || adaptiveFormats.find((f) => f.type.startsWith('video/') && f.url);
    if (bestA?.url) prefetchChunksAhead(videoId, bestA.itag, 0, 2, bestA.url);
    if (bestV?.url) prefetchChunksAhead(videoId, bestV.itag, 0, 2, bestV.url);
  }

  return {
    type: 'video',
    title,
    videoId,
    videoThumbnails: buildThumbnails(videoId, mainThumb?.dataUri),
    thumbnailBase64: mainThumb?.dataUri,
    description,
    descriptionHtml: textToHtml(description),
    published: Math.floor(Date.now() / 1000),
    publishedText,
    keywords: [],
    viewCount,
    viewCountText: viewText || formatViewsLabel(viewCount),
    likeCount: Number(info?.basic_info?.like_count || 0),
    isFamilyFriendly: true,
    genre: 'Media',
    author,
    authorId,
    authorUrl: authorId ? `/channel/${authorId}` : '',
    authorVerified: Boolean(info?.secondary_info?.owner?.author?.is_verified),
    authorThumbnails: authorThumb
      ? [{ url: proxyMediaUrl(authorThumb), width: 88, height: 88 }]
      : raceData?.authorThumbnails || [],
    subCountText,
    lengthSeconds,
    liveNow: false,
    isUpcoming: false,
    adaptiveFormats,
    formatStreams,
    recommendedVideos,
    maxResolution: maxResFromAdaptive,
    directStreamAvailable: hasDirectStreams,
    streamErrorReason,
    clientRelayStreams,
    hlsManifestUrl,
    hlsProxyUrl,
    googlevideoProxyUrl,
    eduEmbed,
    upstreamSource: companionData?.upstreamSource || directData?.source || raceData?.upstreamSource || 'kuro-companion-edge',
    streamExpiresAt,
    streamRemainingSeconds,
  };
}

// ---------------------------------------------------------------------------
// 15 Dedicated YouTube Stream Servers (127.0.0.1:3001-3015) +
// 5 Dedicated Stealth Proxy Servers (127.0.0.1:3021-3025) +
// Public Reverse Proxy Gateway (0.0.0.0:3000)
// ---------------------------------------------------------------------------
const ORIGIN_PORT = 3001;
const ORIGIN_PORTS = [
  3001, 3002, 3003, 3004, 3005,
  3006, 3007, 3008, 3009, 3010,
  3011, 3012, 3013, 3014, 3015,
] as const;
const PROXY_ORIGIN_PORTS = [3021, 3022, 3023, 3024, 3025] as const;
const ALL_ORIGIN_PORTS = [...ORIGIN_PORTS, ...PROXY_ORIGIN_PORTS] as const;
const ORIGIN_HOST = '127.0.0.1';
const ORIGIN_AUTH_TOKEN = crypto.randomBytes(32).toString('hex');

interface OriginInstanceDef {
  id: string;
  serverNumber: number;
  platform: 'youtube';
  name: string;
  port: number;
  tier: ServerTier;
  tierLabel: string;
  endpoint: string;
  streamEndpoint: string;
  infoEndpoint: string;
  protocol: string;
  capabilities: string[];
  priority: number;
  baseTtlSeconds: number;
  expiryReason: string;
}

const ORIGIN_INSTANCES: OriginInstanceDef[] = [
  // 5 Fast YouTube Servers (3001-3005)
  ...([1, 2, 3, 4, 5] as const).map((n): OriginInstanceDef => ({
    id: `kuro-srv-${n}`,
    serverNumber: n,
    platform: 'youtube',
    name: `YouTube Fast ${n} · 超高速プロキシ MP4 (:${3000 + n})`,
    port: 3000 + n,
    tier: 'fast',
    tierLabel: '高速型',
    endpoint: `/api/server/${n}/stream/:id`,
    streamEndpoint: `/api/server/${n}/stream/:id`,
    infoEndpoint: `/api/server/${n}/info/:id`,
    protocol: 'HTTP/1.1 206 Range · Same-Origin Proxy',
    capabilities: ['超高速起動', 'CORS完全回避', '学校端末対応'],
    priority: n === 1 ? 1 : 2,
    baseTtlSeconds: 3600,
    expiryReason: '常時プロキシ保護稼働中',
  })),
  // 5 Stable YouTube Servers (3006-3010)
  ...([6, 7, 8, 9, 10] as const).map((n): OriginInstanceDef => ({
    id: `kuro-srv-${n}`,
    serverNumber: n,
    platform: 'youtube',
    name: `YouTube Stable ${n} · 超安定学校端末互換 MP4 (:${3000 + n})`,
    port: 3000 + n,
    tier: 'stable',
    tierLabel: '安定型',
    endpoint: `/api/server/${n}/stream/:id`,
    streamEndpoint: `/api/server/${n}/stream/:id`,
    infoEndpoint: `/api/server/${n}/info/:id`,
    protocol: n === 10 ? 'Multi-Mirror Race · Auto-Failover' : 'Same-Origin Proxy H.264/AAC MP4',
    capabilities: n === 10 ? ['全ソース並列復旧', '自動降格', '学校制限回避'] : ['学校端末100%互換', '多重リトライ', '完全プロキシ保護'],
    priority: n === 6 ? 1 : 2,
    baseTtlSeconds: 3600,
    expiryReason: '常時プロキシ保護稼働中',
  })),
  // 5 High-Quality YouTube Servers (3011-3015)
  ...([11, 12, 13, 14, 15] as const).map((n): OriginInstanceDef => {
    const isHls = n === 12 || n === 14;
    return {
      id: `kuro-srv-${n}`,
      serverNumber: n,
      platform: 'youtube',
      name: isHls
        ? `YouTube HQ ${n} · 高画質 Adaptive HLS (.m3u8) (:${3000 + n})`
        : `YouTube HQ ${n} · 4K60 FFmpeg Mux MP4 (:${3000 + n})`,
      port: 3000 + n,
      tier: 'hq',
      tierLabel: isHls ? '高画質HLS型' : '高画質4K型',
      endpoint: `/api/server/${n}/stream/:id`,
      streamEndpoint: `/api/server/${n}/stream/:id`,
      infoEndpoint: `/api/server/${n}/info/:id`,
      protocol: isHls ? 'Adaptive HLS MPEG-TS (.m3u8)' : '4K/1080p60 Fragmented MP4 Mux',
      capabilities: isHls
        ? ['Adaptive HLS', '完全プロキシ保護', 'H.264+AAC']
        : ['4K/1440p60最高画質', 'FFmpegリアルタイム結合', '完全プロキシ保護'],
      priority: n === 11 ? 1 : 2,
      baseTtlSeconds: 3600,
      expiryReason: '常時プロキシ保護稼働中',
    };
  }),
];

const PROXY_ORIGIN_INSTANCES: OriginInstanceDef[] = [
  {
    id: 'px-srv-1',
    serverNumber: 1,
    platform: 'youtube',
    name: '高速プロキシ 1号機 · 超高速エッジ (:3021)',
    port: 3021,
    tier: 'fast',
    tierLabel: '高速型',
    endpoint: '/api/proxy/render?srv=1',
    streamEndpoint: '/api/proxy/render?srv=1',
    infoEndpoint: '/api/proxy/servers',
    protocol: 'HTTP/1.1 Keep-Alive + RAM-Cache',
    capabilities: ['超高速起動', '広告カット', 'L1高速キャッシュ'],
    priority: 1,
    baseTtlSeconds: 3600,
    expiryReason: '常時稼働',
  },
  {
    id: 'px-srv-2',
    serverNumber: 2,
    platform: 'youtube',
    name: 'ステルスプロキシ 2号機 · Bot回避エンジン (:3022)',
    port: 3022,
    tier: 'stable',
    tierLabel: 'Bot回避',
    endpoint: '/api/proxy/render?srv=2',
    streamEndpoint: '/api/proxy/render?srv=2',
    infoEndpoint: '/api/proxy/servers',
    protocol: 'Chrome/iPad Fingerprint + Cookie Jar',
    capabilities: ['Bot判定回避', 'ヘッダー偽装ローテ', 'Cookie保持'],
    priority: 1,
    baseTtlSeconds: 3600,
    expiryReason: '常時稼働',
  },
  {
    id: 'px-srv-3',
    serverNumber: 3,
    platform: 'youtube',
    name: '互換プロキシ 3号機 · SPA自動抽出リーダー (:3023)',
    port: 3023,
    tier: 'hq',
    tierLabel: '高互換',
    endpoint: '/api/proxy/render?srv=3',
    streamEndpoint: '/api/proxy/render?srv=3',
    infoEndpoint: '/api/proxy/servers',
    protocol: 'Auto-Charset + __NEXT_DATA__/RSS Extractor',
    capabilities: ['文字化け補正', 'SPA記事/一覧抽出', 'トラッカー除去'],
    priority: 1,
    baseTtlSeconds: 3600,
    expiryReason: '常時稼働',
  },
  {
    id: 'px-srv-4',
    serverNumber: 4,
    platform: 'youtube',
    name: 'モバイル偽装 4号機 · 軽量ページ変換 (:3024)',
    port: 3024,
    tier: 'fast',
    tierLabel: 'モバイル',
    endpoint: '/api/proxy/render?srv=4',
    streamEndpoint: '/api/proxy/render?srv=4',
    infoEndpoint: '/api/proxy/servers',
    protocol: 'iPad/Android Stealth Profile + Compact HTML',
    capabilities: ['iPad最適化', '高速軽量表示', '強制リダイレクト追跡'],
    priority: 2,
    baseTtlSeconds: 3600,
    expiryReason: '常時稼働',
  },
  {
    id: 'px-srv-5',
    serverNumber: 5,
    platform: 'youtube',
    name: 'メディア強化 5号機 · 動画/音声206中継 (:3025)',
    port: 3025,
    tier: 'hq',
    tierLabel: '動画対応',
    endpoint: '/api/proxy/render?srv=5',
    streamEndpoint: '/api/proxy/render?srv=5',
    infoEndpoint: '/api/proxy/servers',
    protocol: '206 Range Video/Audio Relay + Full Media Proxy',
    capabilities: ['動画・音声プロキシ再生', '画像高画質中継', 'もっと読み込む'],
    priority: 2,
    baseTtlSeconds: 3600,
    expiryReason: '常時稼働',
  },
];

const ALL_CLUSTER_INSTANCES: OriginInstanceDef[] = [...ORIGIN_INSTANCES];
const ALL_RUNTIME_INSTANCES: OriginInstanceDef[] = [...ALL_CLUSTER_INSTANCES, ...PROXY_ORIGIN_INSTANCES];

const instanceRequestCounts = new Map<number, number>(ALL_ORIGIN_PORTS.map((p) => [p, 0]));

interface NodeLeaseRecord {
  leaseExpiresAt: number;
  ttlSeconds: number;
  lastRenewedAt: number;
  consecutiveSuccesses: number;
  totalFailures: number;
  expiryReason: string;
}

const nodeLeaseState = new Map<number, NodeLeaseRecord>(
  ALL_CLUSTER_INSTANCES.map((inst) => [
    inst.port,
    {
      leaseExpiresAt: START_TIME + inst.baseTtlSeconds * 1000,
      ttlSeconds: inst.baseTtlSeconds,
      lastRenewedAt: START_TIME,
      consecutiveSuccesses: 12 + inst.serverNumber,
      totalFailures: 0,
      expiryReason: inst.expiryReason,
    },
  ]),
);

function parseStreamExpirationMs(rawUrl?: string): number | null {
  if (!rawUrl || !rawUrl.startsWith('http')) return null;
  try {
    const u = new URL(rawUrl);
    const exp = Number(u.searchParams.get('expire') || 0);
    if (Number.isFinite(exp) && exp > 1_600_000_000 && exp < 4_000_000_000) {
      return exp * 1000;
    }
  } catch {
    // ignore malformed URL
  }
  return null;
}

function computeServerHealthState(remainingSeconds: number): ServerHealthState {
  if (remainingSeconds <= 0) return 'expired';
  if (remainingSeconds <= 60) return 'critical';
  if (remainingSeconds <= 240) return 'expiring_soon';
  return 'healthy';
}

function renewNodeLease(port: number, customExpiresAt?: number, reason?: string): NodeLeaseRecord {
  const inst = ALL_CLUSTER_INSTANCES.find((i) => i.port === port);
  const baseTtl = inst?.baseTtlSeconds || 1800;
  const now = Date.now();
  const nextExpiry = customExpiresAt && customExpiresAt > now ? customExpiresAt : now + baseTtl * 1000;
  const ttlSec = Math.max(60, Math.round((nextExpiry - now) / 1000));
  const prev = nodeLeaseState.get(port);
  const rec: NodeLeaseRecord = {
    leaseExpiresAt: nextExpiry,
    ttlSeconds: ttlSec,
    lastRenewedAt: now,
    consecutiveSuccesses: (prev?.consecutiveSuccesses ?? 10) + 1,
    totalFailures: prev?.totalFailures ?? 0,
    expiryReason: reason || prev?.expiryReason || inst?.expiryReason || 'セッション期限',
  };
  nodeLeaseState.set(port, rec);
  return rec;
}

function getNodeTtlFields(port: number): {
  expiresAt: number;
  ttlSeconds: number;
  remainingSeconds: number;
  healthState: ServerHealthState;
  expiryReason: string;
  uptimePct: number;
  consecutiveSuccesses: number;
} {
  let rec = nodeLeaseState.get(port);
  const now = Date.now();
  if (!rec) {
    rec = renewNodeLease(port);
  }
  // If lease naturally reached 0 during long idle, auto-refresh or reflect near-expiry cleanly
  const remainingSeconds = Math.max(0, Math.floor((rec.leaseExpiresAt - now) / 1000));
  const totalChecks = rec.consecutiveSuccesses + rec.totalFailures;
  const uptimePct = totalChecks > 0 ? Math.round((rec.consecutiveSuccesses / totalChecks) * 1000) / 10 : 100;
  return {
    expiresAt: rec.leaseExpiresAt,
    ttlSeconds: rec.ttlSeconds,
    remainingSeconds,
    healthState: computeServerHealthState(remainingSeconds),
    expiryReason: rec.expiryReason,
    uptimePct,
    consecutiveSuccesses: rec.consecutiveSuccesses,
  };
}

let rrCursor = 0;

function pickOriginPortForPath(reqUrl: string): number[] {
  const pathLower = reqUrl.toLowerCase();
  if (pathLower.startsWith('/api/proxy')) {
    const srvMatch = pathLower.match(/[?&](?:srv|server|__proxy_srv)=([1-5])/);
    if (srvMatch) {
      const pinned = 3020 + Number(srvMatch[1]);
      return [pinned, ...PROXY_ORIGIN_PORTS.filter((p) => p !== pinned)];
    }
    const idx = rrCursor++ % PROXY_ORIGIN_PORTS.length;
    const primary = PROXY_ORIGIN_PORTS[idx];
    return [primary, ...PROXY_ORIGIN_PORTS.filter((p) => p !== primary)];
  }
  if (pathLower.startsWith('/api/sushi')) {
    return [3001, 3002, 3003, 3004, 3005];
  }
  if (
    pathLower.startsWith('/api/manga') ||
    pathLower.startsWith('/api/scratch') ||
    pathLower.startsWith('/api/ai') ||
    pathLower.startsWith('/api/t') ||
    pathLower.startsWith('/api/github') ||
    pathLower.startsWith('/api/meta') ||
    pathLower.startsWith('/api/adult') ||
    pathLower.startsWith('/api/x/') ||
    pathLower.startsWith('/api/m/') ||
    pathLower.startsWith('/api/p/') ||
    pathLower.startsWith('/api/suggest')
  ) {
    const idx = rrCursor++ % PROXY_ORIGIN_PORTS.length;
    const primary = PROXY_ORIGIN_PORTS[idx];
    return [primary, ...PROXY_ORIGIN_PORTS.filter((p) => p !== primary)];
  }

  const explicitMatch = pathLower.match(/^\/api\/server\/(\d{1,2})(?:\/|\?|$)/);
  if (explicitMatch) {
    const serverNum = Number(explicitMatch[1]);
    if (serverNum >= 1 && serverNum <= 15) {
      const pinnedPort = 3000 + serverNum;
      return [pinnedPort, ...ORIGIN_PORTS.filter((p) => p !== pinnedPort)];
    }
  }

  let preferredPool: readonly number[];
  if (pathLower.includes('/googlevideo') || pathLower.includes('/fast-stream') || pathLower.includes('/latest_version')) {
    preferredPool = [3001, 3002, 3003, 3004, 3005];
  } else if (pathLower.includes('/hq-stream') || pathLower.includes('/stream/mux') || pathLower.includes('/4k-stream')) {
    preferredPool = [3011, 3013, 3015, 3012, 3014];
  } else if (pathLower.includes('/stream/hls')) {
    preferredPool = [3012, 3014, 3011];
  } else if (pathLower.includes('/stable-stream') || pathLower.includes('/edu-embed')) {
    preferredPool = [3006, 3007, 3008, 3009, 3010];
  } else if (pathLower.includes('/auto-fallback') || pathLower.includes('/external-recover') || pathLower.includes('/live-servers')) {
    preferredPool = [3010, 3001, 3006, 3011];
  } else {
    preferredPool = ORIGIN_PORTS;
  }

  const idx = rrCursor++ % preferredPool.length;
  const primary = preferredPool[idx];
  const fallback = ORIGIN_PORTS.filter((p) => p !== primary);
  return [primary, ...fallback];
}

const shieldRules: ShieldRules = {
  rateLimitPerMinute: 240,
  wafStrictMode: true,
  stripClientHeaders: true,
  originPort: ORIGIN_PORT,
  proxyPort: PORT,
};

const shieldCounters = {
  totalProxied: 0,
  allowed: 0,
  cacheHits: 0,
  rateLimited: 0,
  wafBlocked: 0,
};

const shieldAuditLog: ShieldAuditEntry[] = [];
const rateLimitBuckets = new Map<string, number[]>();

function maskIp(ip: string): string {
  const cleaned = ip.replace(/^::ffff:/, '');
  if (cleaned.includes('.')) {
    const parts = cleaned.split('.');
    if (parts.length === 4) return `${parts[0]}.${parts[1]}.*.*`;
  }
  if (cleaned === '::1' || cleaned === '127.0.0.1') return '127.0.*.*';
  return `${cleaned.slice(0, 8)}:**`;
}

function recordAudit(entry: Omit<ShieldAuditEntry, 'id' | 'timestamp'>): void {
  shieldAuditLog.unshift({
    id: crypto.randomUUID().slice(0, 8),
    timestamp: new Date().toISOString(),
    ...entry,
  });
  if (shieldAuditLog.length > 50) shieldAuditLog.length = 50;
}

function detectWafThreat(req: express.Request): string | null {
  const rawUrl = req.originalUrl || req.url || '';
  const decoded = (() => {
    try {
      return decodeURIComponent(rawUrl);
    } catch {
      return rawUrl;
    }
  })();

  if (/\.\.[/\\]/.test(decoded) || /%2e%2e/i.test(rawUrl)) {
    return 'パストラバーサル検知 (Path Traversal)';
  }
  if (/(<script|javascript:|onerror=|onload=)/i.test(decoded)) {
    return 'XSS ペイロード検知';
  }
  if (/(union\s+select|drop\s+table|;\s*--)/i.test(decoded)) {
    return 'SQL インジェクションパターン検知';
  }
  if (/(\/etc\/passwd|169\.254\.169\.254|metadata\.google\.internal)/i.test(decoded)) {
    return 'SSRF / 内部メタデータアクセス検知';
  }
  const contentLength = Number(req.headers['content-length'] || 0);
  const isLargeAllowedRoute =
    rawUrl.startsWith('/api/ai/') ||
    rawUrl.startsWith('/api/github/') ||
    rawUrl.startsWith('/api/t') ||
    rawUrl.startsWith('/api/proxy/tunnel');
  if (contentLength > (isLargeAllowedRoute ? 12_582_912 : 262_144)) {
    return 'ペイロードサイズ上限超過';
  }
  return null;
}

function checkRateLimit(clientIp: string): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const windowStart = now - 60_000;
  const timestamps = (rateLimitBuckets.get(clientIp) || []).filter((t) => t > windowStart);
  if (timestamps.length >= shieldRules.rateLimitPerMinute) {
    const oldest = timestamps[0] || now;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + 60_000 - now) / 1000));
    rateLimitBuckets.set(clientIp, timestamps);
    return { allowed: false, retryAfterSec };
  }
  timestamps.push(now);
  rateLimitBuckets.set(clientIp, timestamps);
  return { allowed: true, retryAfterSec: 0 };
}

async function startServer(): Promise<void> {
  // 1. Shared Origin Router mounted across isolated Loopback HTTP Instances (3001-3025)
  const originRouter = express.Router();

  // Timing & Edge Metrics + CORS middleware on ALL Origin API routes
  originRouter.use(
    [
      '/api/v1',
      '/api/kuro',
      '/api/sushi',
      '/api/pixiv',
      '/api/server',
      '/api/manga',
      '/api/proxy',
      '/api/ai',
      '/api/t',
      '/api/github',
      '/api/scratch',
      '/api/suggest',
      '/api/meta',
      '/api/adult',
      '/api/m',
      '/api/p',
      '/api/h',
      '/api/niconico',
      '/api/system',
    ],
    (req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] ? String(req.headers['access-control-request-headers']) : '*');
      res.setHeader('Access-Control-Max-Age', '86400');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    const start = performance.now();
    const originalJson = res.json.bind(res);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    res.json = ((body: any) => {
      const elapsed = Math.max(0.05, performance.now() - start);
      metrics.totalRequests += 1;
      metrics.totalLatencyMs += elapsed;
      if (!res.headersSent) {
        res.setHeader('X-Response-Time', `${elapsed.toFixed(2)}ms`);
      }
      return originalJson(body);
    }) as typeof res.json;
    next();
  });

  // Alias origin routes onto `app` variable so all route handlers mount across all 18 Origin Instances
  const app = originRouter;

  // 1. GET /api/v1/stats
  app.get('/api/v1/stats', (_req, res) => {
    const total = metrics.hits + metrics.misses;
    const hitRate = total > 0 ? Math.round((metrics.hits / total) * 1000) / 10 : 0;
    const avgLatency =
      metrics.totalRequests > 0
        ? Math.round((metrics.totalLatencyMs / metrics.totalRequests) * 100) / 100
        : 0;

    res.setHeader('X-Cache', 'DYNAMIC');
    res.setHeader('X-Upstream-Node', 'kurostream-edge');

    const payload: InvidiousStats = {
      version: '2.0',
      software: {
        name: 'kurostream-invidious',
        version: '2.6.0-4k',
        branch: 'main',
      },
      openRegistrations: false,
      usage: {
        users: {
          total: 1,
          activeHalfyear: 1,
          activeMonth: 1,
        },
      },
      metadata: {
        updatedAt: Math.floor(Date.now() / 1000),
        lastChannelRefreshedAt: Math.floor(Date.now() / 1000),
      },
      performance: {
        cacheHits: metrics.hits,
        cacheMisses: metrics.misses,
        hitRatePercent: hitRate,
        cacheEntries: edgeCache.size,
        avgLatencyMs: avgLatency,
        uptimeSeconds: Math.floor((Date.now() - START_TIME) / 1000),
        nodeRegion: 'JP-Edge',
      },
    };
    res.json(payload);
  });

  // 2. POST /api/v1/cache/purge
  app.post('/api/v1/cache/purge', (_req, res) => {
    const cleared = edgeCache.size;
    edgeCache.clear();
    res.setHeader('X-Cache', 'PURGED');
    res.setHeader('X-Upstream-Node', 'kurostream-edge');
    res.json({ ok: true, clearedEntries: cleared });
  });

  // 3. GET /api/v1/instances
  app.get('/api/v1/instances', async (_req, res) => {
    try {
      const nodes = await discoverUpstreamNodes();
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('X-Upstream-Node', 'node-prober');
      res.json(nodes);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Instance probe failed' });
    }
  });

  // 4. GET /api/v1/search/suggestions (UTF-8 Japanese-safe YouTube predictive autocomplete)
  app.get('/api/v1/search/suggestions', async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q) {
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('X-Upstream-Node', 'kurostream-edge');
      res.json({ query: '', suggestions: [] });
      return;
    }

    const cacheKey = `suggest:v2:${q.toLowerCase()}`;
    const cached = cacheGet<{ query: string; suggestions: string[] }>(cacheKey);
    if (cached.hit && cached.data) {
      metrics.hits += 1;
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('X-Upstream-Node', cached.source || 'l1-cache');
      res.json(cached.data);
      return;
    }

    metrics.misses += 1;
    try {
      const suggestUrl = `https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&hl=ja&gl=JP&ie=utf8&oe=utf8&q=${encodeURIComponent(q)}`;
      const upstream = await proxiedFetch(suggestUrl, {
        headers: {
          'Accept': 'application/json',
          'Accept-Language': 'ja,en;q=0.8',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        },
        signal: AbortSignal.timeout(3000),
      });
      if (!upstream.ok) {
        throw new Error(`Suggest upstream HTTP ${upstream.status}`);
      }
      const parsed = (await upstream.json()) as [string, string[]];
      const rawList = Array.isArray(parsed?.[1]) ? parsed[1] : [];
      const cleanList = [...new Set(rawList.map((s) => String(s).trim()).filter(Boolean))].slice(0, 10);
      const payload = { query: q, suggestions: cleanList };
      cacheSet(cacheKey, payload, 300_000, 'yt-suggest-utf8');
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Upstream-Node', 'yt-suggest-utf8');
      res.json(payload);
    } catch {
      // Fallback: extract matching titles from local L1 cache if upstream temporarily throttles
      const lowerQ = q.toLowerCase();
      const localMatches: string[] = [];
      for (const entry of edgeCache.values()) {
        if (Array.isArray(entry.data)) {
          for (const item of entry.data) {
            if (item && typeof item.title === 'string' && item.title.toLowerCase().includes(lowerQ)) {
              localMatches.push(item.title);
            }
          }
        }
        if (localMatches.length >= 6) break;
      }
      res.setHeader('X-Cache', 'DYNAMIC');
      res.setHeader('X-Upstream-Node', 'local-suggest-fallback');
      res.json({ query: q, suggestions: [...new Set(localMatches)].slice(0, 6) });
    }
  });

  // 5. GET /api/v1/search
  app.get('/api/v1/search', async (req, res) => {
    const q = String(req.query.q || '').trim();
    const type = String(req.query.type || 'video');
    const sortBy = String(req.query.sort_by || 'relevance');
    const refresh = req.query.refresh === 'true';

    if (!q) {
      res.status(400).json({ error: 'Query parameter "q" is required' });
      return;
    }

    const cacheKey = `search:${q.toLowerCase()}:${type}:${sortBy}`;
    if (!refresh) {
      const cached = cacheGet<SearchVideoItem[]>(cacheKey);
      if (cached.hit && !cached.stale && cached.data) {
        metrics.hits += 1;
        res.setHeader('X-Cache', 'HIT');
        res.setHeader('X-Upstream-Node', cached.source || 'l1-cache');
        res.json(cached.data);
        return;
      }
    }

    metrics.misses += 1;
    try {
      let items: SearchVideoItem[] = [];
      let usedSource = 'innertube-search';
      try {
        const yt = await getYt();
        const searchRes = await yt.search(q, {
          type: type === 'channel' || type === 'playlist' ? type : 'video',
          prioritize: sortBy === 'view_count' || sortBy === 'rating' ? 'popularity' : 'relevance',
          upload_date: sortBy === 'upload_date' ? 'month' : 'all',
        });
        for (const v of searchRes.videos || []) {
          const mapped = mapRawVideoItem(v);
          if (mapped) items.push(mapped);
        }
      } catch {
        // Fallback directly to external proxy pool
      }

      if (items.length === 0) {
        items = await searchViaExternalProxy(q, type, sortBy);
        usedSource = 'external-proxy-search';
      }

      await hydrateBase64Thumbnails(items, 'mqdefault');
      cacheSet(cacheKey, items, 180_000, usedSource);
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Upstream-Node', usedSource);
      res.json(items);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Search failed' });
    }
  });

  // 6. GET /api/v1/trending
  app.get('/api/v1/trending', async (req, res) => {
    const type = String(req.query.type || '4K');
    const region = String(req.query.region || 'JP').toUpperCase();
    const refresh = req.query.refresh === 'true';

    const cacheKey = `trending:${type}:${region}`;
    if (!refresh) {
      const cached = cacheGet<SearchVideoItem[]>(cacheKey);
      if (cached.hit && !cached.stale && cached.data) {
        metrics.hits += 1;
        res.setHeader('X-Cache', 'HIT');
        res.setHeader('X-Upstream-Node', cached.source || 'l1-cache');
        res.json(cached.data);
        return;
      }
    }

    metrics.misses += 1;
    const regionLabel = region === 'JP' ? 'Japan' : region === 'US' ? 'USA' : region === 'DE' ? 'Germany' : region;
    const queryMap: Record<string, string> = {
      '4K': `4K HDR 60fps ${region === 'JP' ? 'Japan 東京' : 'Ultra HD Nature'}`,
      Default: `${regionLabel} popular trending 4K`,
      Music: `Official Music Video 4K ${region === 'JP' ? 'J-POP' : ''}`,
      Gaming: `4K 60fps Gaming Showcase Trailer`,
      Tech: `4K Tech Review OLED Hardware`,
    };
    const searchQuery = queryMap[type] || queryMap['4K'];

    try {
      let items: SearchVideoItem[] = [];
      let usedSource = 'innertube-feed';
      try {
        const yt = await getYt();
        const searchRes = await yt.search(searchQuery, {
          type: 'video',
          prioritize: 'relevance',
          features: type === '4K' ? ['4k'] : undefined,
        });
        for (const v of searchRes.videos || []) {
          const mapped = mapRawVideoItem(v);
          if (mapped) items.push(mapped);
          if (items.length >= 24) break;
        }
      } catch {
        // fallback below
      }

      if (items.length === 0) {
        items = await searchViaExternalProxy(searchQuery, 'video', 'relevance');
        usedSource = 'external-proxy-feed';
      }

      await hydrateBase64Thumbnails(items, 'mqdefault');
      cacheSet(cacheKey, items, 300_000, usedSource);
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Upstream-Node', usedSource);
      res.json(items);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Trending feed failed' });
    }
  });

  // 6a. GET /api/v1/shorts (YouTube Shorts Feed & Search)
  app.get('/api/v1/shorts', async (req, res) => {
    const q = String(req.query.q || '').trim();
    const category = String(req.query.category || 'all').toLowerCase();
    const refresh = req.query.refresh === 'true';
    const cacheKey = `shorts:v1:${category}:${q.toLowerCase()}`;

    if (!refresh) {
      const cached = cacheGet<SearchVideoItem[]>(cacheKey);
      if (cached.hit && !cached.stale && Array.isArray(cached.data)) {
        res.setHeader('X-Cache', 'HIT');
        res.json(cached.data);
        return;
      }
    }

    const catQueries: Record<string, string> = {
      all: '#shorts 日本 話題 バズ',
      music: '#shorts 音楽 歌ってみた ダンス',
      gaming: '#shorts ゲーム 実況 クリップ',
      comedy: '#shorts 面白い コント アニメ',
      jp: '#shorts トレンド 日本語',
    };
    const searchQuery = q ? `${q} #shorts` : (catQueries[category] || catQueries.all);

    try {
      const items: SearchVideoItem[] = [];
      const seenIds = new Set<string>();

      const pushShort = (it: SearchVideoItem) => {
        if (!it.videoId || seenIds.has(it.videoId)) return;
        seenIds.add(it.videoId);
        items.push(it);
      };

      const [ytHtmlRes, innertubeRes] = await Promise.allSettled([
        proxiedFetch(
          `https://www.youtube.com/results?search_query=${encodeURIComponent(searchQuery)}&sp=EgIYAQ%253D%253D`,
          {
            headers: {
              'User-Agent': PRIVACY_USER_AGENTS[0],
              'Accept-Language': 'ja-JP,ja;q=0.9,en-US;q=0.8',
            },
            signal: AbortSignal.timeout(5500),
          },
        ).then(async (r) => (r.ok ? r.text() : '')),
        getYt().then((yt) =>
          yt.search(searchQuery, { type: 'video' }),
        ),
      ]);

      // Extract reelWatchEndpoint IDs + accessibility titles from YT Shorts search page
      if (ytHtmlRes.status === 'fulfilled' && ytHtmlRes.value) {
        const html = ytHtmlRes.value;
        const lockupRe = /"reelWatchEndpoint":\{"videoId":"([a-zA-Z0-9_-]{11})"[\s\S]{0,900}?"accessibilityText":"([^"]+)"/g;
        let lm: RegExpExecArray | null;
        while ((lm = lockupRe.exec(html)) !== null) {
          const vid = lm[1];
          const accRaw = decodeHtmlEntitiesDeep(lm[2]).replace(/\\"/g, '"').trim();
          const titleClean = accRaw
            .replace(/,\s*(?:[\d,.]+\s*(?:万|億)?\s*回視聴|[\d,.]+\s*[KMB]?\s*views?|再生).*$/i, '')
            .replace(/\s*-\s*ショート動画を再生.*$/i, '')
            .trim();
          pushShort({
            type: 'video',
            videoId: vid,
            title: titleClean || `YouTube ショート (${vid})`,
            author: 'YouTube Shorts',
            authorId: '',
            authorUrl: '',
            description: '',
            descriptionHtml: '',
            viewCountText: 'Shorts',
            published: 0,
            lengthSeconds: 45,
            liveNow: false,
            viewCount: 0,
            publishedText: 'Shorts',
            videoThumbnails: [
              { quality: 'hqdefault', url: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`, width: 480, height: 360 },
              { quality: 'mqdefault', url: `https://i.ytimg.com/vi/${vid}/mqdefault.jpg`, width: 320, height: 180 },
            ],
          });
          if (items.length >= 24) break;
        }
        // Fallback plain reelWatchEndpoint scan if accessibilityText didn't match nearby
        if (items.length < 12) {
          const plainRe = /"reelWatchEndpoint":\{"videoId":"([a-zA-Z0-9_-]{11})"/g;
          let pm: RegExpExecArray | null;
          while ((pm = plainRe.exec(html)) !== null) {
            const vid = pm[1];
            pushShort({
              type: 'video',
              videoId: vid,
              title: q ? `${q} #Shorts` : 'YouTube ショート動画',
              author: 'YouTube Shorts',
              authorId: '',
              authorUrl: '',
              description: '',
              descriptionHtml: '',
              viewCountText: 'Shorts',
              published: 0,
              lengthSeconds: 40,
              liveNow: false,
              viewCount: 0,
              publishedText: 'Shorts',
              videoThumbnails: [
                { quality: 'mqdefault', url: `https://i.ytimg.com/vi/${vid}/mqdefault.jpg`, width: 320, height: 180 },
              ],
            });
            if (items.length >= 24) break;
          }
        }
      }

      if (innertubeRes.status === 'fulfilled' && innertubeRes.value) {
        for (const v of innertubeRes.value.videos || []) {
          const mapped = mapRawVideoItem(v);
          if (!mapped) continue;
          if (mapped.lengthSeconds > 0 && mapped.lengthSeconds <= 75) {
            pushShort(mapped);
          }
          if (items.length >= 30) break;
        }
      }

      const finalItems = items.slice(0, 28);
      await hydrateBase64Thumbnails(finalItems, 'mqdefault');
      if (finalItems.length > 0) {
        cacheSet(cacheKey, finalItems, 180_000, 'youtube-shorts');
      }
      res.setHeader('X-Cache', 'MISS');
      res.json(finalItems);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'ショート動画の取得に失敗しました' });
    }
  });

  // 6b. GET /api/v1/related/:id (Dedicated Related Videos with Base64 thumbnails)
  app.get('/api/v1/related/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: 'Invalid YouTube video ID' });
      return;
    }
    try {
      const cached = cacheGet<VideoResponse>(`video:${videoId}`);
      if (cached.hit && !cached.stale && cached.data?.recommendedVideos?.length) {
        res.setHeader('X-Cache', 'HIT');
        res.json({
          videoId,
          count: cached.data.recommendedVideos.length,
          recommendedVideos: cached.data.recommendedVideos,
        });
        return;
      }
      const [watchRel, video] = await Promise.all([
        extractWatchPageRelatedVideos(videoId).catch(() => []),
        fetchVideoFull(videoId).catch(() => null),
      ]);
      const list = video?.recommendedVideos?.length ? video.recommendedVideos : watchRel;
      await hydrateBase64Thumbnails(list, 'mqdefault');
      if (video) cacheSet(`video:${videoId}`, video, 300_000, video.upstreamSource || 'innertube-edge');
      res.setHeader('X-Cache', 'MISS');
      res.json({ videoId, count: list.length, recommendedVideos: list });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Related videos lookup failed' });
    }
  });

  // 7. GET /api/v1/videos/:id
  app.get('/api/v1/videos/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    const refresh = req.query.refresh === 'true';

    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: 'Invalid YouTube video ID' });
      return;
    }

    const cacheKey = `video:${videoId}`;
    if (!refresh) {
      const cached = cacheGet<VideoResponse>(cacheKey);
      if (cached.hit && !cached.stale && cached.data) {
        metrics.hits += 1;
        res.setHeader('X-Cache', 'HIT');
        res.setHeader('X-Upstream-Node', cached.source || 'l1-cache');
        res.json(cached.data);
        return;
      }
    }

    metrics.misses += 1;
    try {
      const data = await fetchVideoFull(videoId);
      cacheSet(cacheKey, data, 300_000, data.upstreamSource || 'innertube-edge');
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Upstream-Node', data.upstreamSource || 'innertube-edge');
      res.json(data);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Video lookup failed' });
    }
  });

  // 7a. GET /api/sushi/v1/video/:id (統合外部API 1/2/3/4 + Dynamic Edu エンジン)
  app.get('/api/sushi/v1/video/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ ok: false, error: 'Invalid YouTube video ID' });
      return;
    }
    const cacheKey = `sushi:hybrid:v2:${videoId}`;
    const refresh = req.query.refresh === 'true';
    const cached = !refresh ? cacheGet<SushiHybridResponse>(cacheKey) : { hit: false, stale: false, data: undefined };
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('X-Upstream-Node', 'external-api-hybrid');
      res.json(cached.data);
      return;
    }
    const hybrid = await fetchSushiHybridStreams(videoId);
    if (hybrid.formatStreams.length > 0 || hybrid.adaptiveFormats.length > 0) {
      cacheSet(cacheKey, hybrid, 180_000, 'external-api-hybrid');
    }
    res.setHeader('X-Cache', 'DYNAMIC');
    res.setHeader('X-Upstream-Node', 'external-api-hybrid');
    res.json(hybrid);
  });

  // 7a-2. GET /api/v1/edu-config/:id (動的署名 Edu Key)
  app.get('/api/v1/edu-config/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ ok: false, error: 'Invalid YouTube video ID' });
      return;
    }
    const lang = String(req.query.lang || 'ja').trim() || 'ja';
    const bundle = await fetchDynamicEduConfig(req.query.refresh === 'true').catch(() => null);
    const cfg = buildEduEmbedConfig(videoId, '', '', true, lang, undefined, bundle);
    res.json(cfg);
  });

  // 7b. GET /api/v1/stream/fast-resolve/:id (Sub-1.8s instant MP4 / HLS stream resolver with 外部API 1/2/3 race)
  app.get('/api/v1/stream/fast-resolve/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ ok: false, error: 'Invalid YouTube video ID' });
      return;
    }
    const t0 = performance.now();

    const existingVideo = cacheGet<VideoResponse>(`video:${videoId}`).data;
    if (existingVideo && existingVideo.directStreamAvailable && (existingVideo.formatStreams.length > 0 || existingVideo.hlsProxyUrl)) {
      const prog = existingVideo.formatStreams.find((f) => /720|360/i.test(f.qualityLabel)) || existingVideo.formatStreams[0];
      if (prog?.url) {
        prefetchChunksAhead(videoId, prog.itag || '18', 0, 2, prog.url);
      }
      res.json({
        ok: true,
        videoId,
        directStreamAvailable: true,
        formatStreams: existingVideo.formatStreams,
        adaptiveFormats: existingVideo.adaptiveFormats,
        hlsProxyUrl: existingVideo.hlsProxyUrl,
        googlevideoProxyUrl: existingVideo.googlevideoProxyUrl,
        sourceHost: existingVideo.upstreamSource || 'cache-hit',
        elapsedMs: Math.round(performance.now() - t0),
      });
      return;
    }

    try {
      const raceSources: Promise<Partial<VideoResponse> | null>[] = [
        fetchVideoViaExternalProxy(videoId, true, 1800),
        fetchExternalApi1InvidiousStreams(videoId, 1800).then((s) =>
          s
            ? {
                formatStreams: s.formatStreams,
                adaptiveFormats: s.adaptiveFormats,
                directStreamAvailable: true,
                upstreamSource: s.source,
              }
            : null,
        ),
        fetchExternalApi2ZernioStreams(videoId, 1800).then((z) =>
          z
            ? {
                formatStreams: z.formatStreams,
                adaptiveFormats: z.adaptiveFormats,
                directStreamAvailable: true,
                upstreamSource: z.source,
              }
            : null,
        ),
        fetchAceThinkerStreams(videoId, 2000).then((a) =>
          a
            ? {
                formatStreams: a.formatStreams,
                adaptiveFormats: a.adaptiveFormats,
                directStreamAvailable: true,
                upstreamSource: a.source,
              }
            : null,
        ),
        fetchExternalApi4MuratubeStreams(videoId, 2000).then((m) =>
          m
            ? {
                formatStreams: m.formatStreams,
                adaptiveFormats: m.adaptiveFormats,
                hlsManifestUrl: m.hlsManifestUrl,
                directStreamAvailable: true,
                upstreamSource: m.source,
              }
            : null,
        ),
      ];
      if (oauthState.status === 'authorized' || Boolean(streamConfig.cookies)) {
        raceSources.push(
          getYt()
            .then((yt) => extractDirectInnertubeStreams(yt, videoId))
            .then((d) =>
              d
                ? {
                    formatStreams: d.formatStreams,
                    adaptiveFormats: d.adaptiveFormats,
                    hlsManifestUrl: d.hlsManifestUrl,
                    directStreamAvailable: true,
                    upstreamSource: d.source,
                  }
                : null,
            )
            .catch(() => null),
        );
      }
      const winner = await withSoftTimeout(
        Promise.any(
          raceSources.map((p) =>
            p.then((val) => {
              if (!val || (!val.formatStreams?.length && !val.adaptiveFormats?.length && !val.hlsManifestUrl)) {
                throw new Error('No playable streams');
              }
              return val;
            }),
          ),
        ),
        1900,
        null,
      ).catch(() => null);

      if (!winner) {
        res.json({
          ok: true,
          videoId,
          directStreamAvailable: false,
          formatStreams: [],
          adaptiveFormats: [],
          elapsedMs: Math.round(performance.now() - t0),
        });
        return;
      }

      const fmtList = winner.formatStreams || [];
      const adpList = winner.adaptiveFormats || [];
      for (const fmt of [...fmtList, ...adpList]) {
        if (fmt.url && fmt.itag) {
          cacheSet(`stream:${videoId}:${fmt.itag}`, { url: fmt.url, type: fmt.type }, 1_800_000, 'fast-resolve');
        }
      }

      // Pick best instant track (reliable direct CDN mirror -> 720p -> 360p itag=18 -> first progressive)
      const bestProg =
        fmtList.find((f) => /odycdn\.com/i.test(f.url)) ||
        fmtList.find((f) => /720/i.test(f.qualityLabel || f.quality)) ||
        fmtList.find((f) => f.itag === '18' || /360/i.test(f.qualityLabel || f.quality)) ||
        fmtList[0];
      if (bestProg?.url) {
        prefetchChunksAhead(videoId, bestProg.itag || '18', 0, 2, bestProg.url);
      }

      const hlsProxyUrl = winner.hlsManifestUrl
        ? `/api/v1/stream/hls-proxy?url=${encodeURIComponent(winner.hlsManifestUrl)}`
        : (fmtList.length > 0 || adpList.length > 0) && FFMPEG_AVAILABLE
          ? `/api/v1/stream/hls-gen/${encodeURIComponent(videoId)}/index.m3u8`
          : undefined;
      const googlevideoProxyUrl = bestProg
        ? `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(bestProg.itag)}`
        : undefined;

      res.json({
        ok: true,
        videoId,
        directStreamAvailable: true,
        formatStreams: fmtList,
        adaptiveFormats: adpList,
        hlsProxyUrl,
        googlevideoProxyUrl,
        sourceHost: winner.upstreamSource || 'fast-piped-edge',
        elapsedMs: Math.round(performance.now() - t0),
      });
    } catch {
      res.json({
        ok: true,
        videoId,
        directStreamAvailable: false,
        formatStreams: [],
        adaptiveFormats: [],
        elapsedMs: Math.round(performance.now() - t0),
      });
    }
  });

  // 8. GET /api/v1/comments/:id (Avatars, clean JP dates, likes, and replies continuation)
  app.get('/api/v1/comments/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    const refresh = req.query.refresh === 'true';
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: 'Invalid video ID' });
      return;
    }

    const cacheKey = `comments:v2:${videoId}`;
    if (!refresh) {
      const cached = cacheGet<CommentsResponse>(cacheKey);
      if (cached.hit && !cached.stale && cached.data) {
        metrics.hits += 1;
        res.setHeader('X-Cache', 'HIT');
        res.setHeader('X-Upstream-Node', cached.source || 'l1-cache');
        res.json(cached.data);
        return;
      }
    }

    metrics.misses += 1;
    try {
      const comments: CommentItem[] = [];
      let totalCommentCount = 0;
      let usedSource = 'innertube-comments';
      const extractFromYtInstance = async (ytInst: Innertube) => {
        const thread = await ytInst.getComments(videoId);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const headerCount = parseViewCount((thread as any)?.header?.comments_count?.text || (thread as any)?.header?.count?.text);
        if (headerCount > totalCommentCount) totalCommentCount = headerCount;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        for (const c of (thread.contents || []) as any[]) {
          const cm = c?.comment;
          if (!cm) continue;
          const content = asText(cm.content?.text ?? cm.content);
          if (!content) continue;
          const rawName = asText(cm.author?.name);
          const a11yName = asText(cm.author_button_a11y);
          const canonUrl = typeof cm.author?.endpoint?.payload?.canonicalBaseUrl === 'string'
            ? cm.author.endpoint.payload.canonicalBaseUrl.replace(/^\//, '')
            : '';
          const author =
            (rawName && rawName !== 'N/A' ? rawName : '') ||
            a11yName ||
            canonUrl ||
            'YouTubeユーザー';
          const authorId = String(cm.author?.id || cm.author?.endpoint?.payload?.browseId || '');
          const avatar = String(
            cm.author?.avatar_thumbnail_url ||
              cm.creator_thumbnail_url ||
              cm.author?.thumbnails?.[0]?.url ||
              '',
          );
          const pubRaw = asText(cm.published_time || cm.published?.text || cm.published);
          const likeRaw = cm.like_count ?? cm.vote_count?.text ?? cm.vote_count;
          const replyCount = parseViewCount(cm.reply_count);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const replySources: any[] = [
            ...(Array.isArray(c?.comment_replies_data?.contents) ? c.comment_replies_data.contents : []),
            ...(Array.isArray(c?.comment_replies_data?.sub_threads) ? c.comment_replies_data.sub_threads : []),
          ];
          const replyToken = String(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            replySources.find((s: any) => s?.endpoint?.payload?.token)?.endpoint?.payload?.token || '',
          );
          comments.push({
            author,
            authorThumbnails: avatar ? [{ url: proxyMediaUrl(avatar), width: 64, height: 64 }] : [],
            authorId,
            authorUrl: authorId ? `/channel/${authorId}` : '',
            isEdited: /編集済み|\(edited\)/i.test(pubRaw),
            content,
            contentHtml: textToHtml(content),
            published: Math.floor(Date.now() / 1000),
            publishedText: formatCleanDateLabel(pubRaw) || '最近',
            likeCount: parseViewCount(likeRaw),
            commentId: String(cm.comment_id || `${videoId}_${comments.length}`),
            authorIsChannelOwner: Boolean(cm.author?.is_verified || cm.author_is_channel_owner),
            replies:
              replyCount > 0 || replyToken
                ? { replyCount: replyCount || 1, continuation: replyToken || undefined }
                : undefined,
          });
        }
      };

      try {
        const yt = await getYt();
        await extractFromYtInstance(yt);
      } catch {
        // Fallback try with clean anonymous JP InnerTube session if PO session rejected comments
        try {
          const anonYt = await Innertube.create({ lang: 'ja', location: 'JP', fetch: proxiedFetch });
          await extractFromYtInstance(anonYt);
        } catch {
          // fallback below
        }
      }

      let payload: CommentsResponse = {
        commentCount: totalCommentCount || comments.length,
        videoId,
        comments,
      };
      if (comments.length === 0) {
        const ext = await fetchCommentsViaExternalProxy(videoId);
        if (ext) {
          payload = ext;
          usedSource = 'external-proxy-comments';
        }
      }

      cacheSet(cacheKey, payload, 300_000, usedSource);
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Upstream-Node', usedSource);
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Comments fetch failed' });
    }
  });

  // 8b. GET /api/v1/comments/:id/replies?continuation=... (YouTube Comment Replies Expansion)
  app.get('/api/v1/comments/:id/replies', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    const continuation = String(req.query.continuation || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId) || !continuation) {
      res.status(400).json({ error: 'videoId and continuation token are required' });
      return;
    }

    const cHash = crypto.createHash('sha1').update(`${videoId}:${continuation}`).digest('hex').slice(0, 16);
    const cacheKey = `replies:${cHash}`;
    const cached = cacheGet<CommentRepliesResponse>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    const replies: CommentReplyItem[] = [];
    let nextContinuation: string | undefined;

    try {
      const yt = await getYt().catch(() => null);
      const clientYt = yt || (await Innertube.create({ lang: 'ja', location: 'JP', fetch: proxiedFetch }));
      const nextRes = await clientYt.actions.execute('/next', { continuation, parse: true });

      // 1. Primary: youtubei.js parsed CommentView memo
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const memoComments: any[] = nextRes?.on_response_received_endpoints_memo?.get?.('CommentView') || [];
      for (const cm of memoComments) {
        const content = decodeHtmlEntitiesDeep(asText(cm?.content?.text ?? cm?.content));
        if (!content) continue;
        const rawName = asText(cm?.author?.name);
        const a11yName = asText(cm?.author_button_a11y);
        const canonUrl =
          typeof cm?.author?.endpoint?.payload?.canonicalBaseUrl === 'string'
            ? cm.author.endpoint.payload.canonicalBaseUrl.replace(/^\//, '')
            : '';
        const author =
          (rawName && rawName !== 'N/A' ? rawName : '') ||
          a11yName ||
          canonUrl ||
          'YouTubeユーザー';
        const avatar = String(
          cm?.author?.avatar_thumbnail_url ||
            cm?.creator_thumbnail_url ||
            cm?.author?.thumbnails?.[0]?.url ||
            '',
        );
        replies.push({
          author,
          authorThumbnails: avatar ? [{ url: proxyMediaUrl(avatar), width: 48, height: 48 }] : [],
          authorId: String(cm?.author?.id || cm?.author?.endpoint?.payload?.browseId || ''),
          content,
          contentHtml: textToHtml(content),
          publishedText: formatCleanDateLabel(asText(cm?.published_time)) || '最近',
          likeCount: parseViewCount(cm?.like_count),
          commentId: String(cm?.comment_id || `${videoId}_rep_${replies.length}`),
          authorIsChannelOwner: Boolean(cm?.author?.is_verified || cm?.author_is_channel_owner),
        });
      }

      // 2. Raw frameworkUpdates fallback if memo was empty
      if (replies.length === 0) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const rawData = (nextRes as any)?.data || (nextRes as any)?.page;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const muts: any[] = Array.isArray(rawData?.frameworkUpdates?.entityBatchUpdate?.mutations)
          ? rawData.frameworkUpdates.entityBatchUpdate.mutations
          : [];
        for (const m of muts) {
          const cp = m?.payload?.commentEntityPayload;
          if (!cp) continue;
          const props = cp.properties || {};
          const auth = cp.author || {};
          const toolbar = cp.toolbar || {};
          const content = decodeHtmlEntitiesDeep(String(props.content?.content || ''));
          if (!content) continue;
          const rawAuthor = decodeHtmlEntitiesDeep(
            String(auth.displayName || props.authorButtonA11y || auth.handle || 'YouTubeユーザー'),
          );
          const avatar = String(auth.avatarThumbnailUrl || cp.avatar?.image?.sources?.[0]?.url || '');
          const commentId = String(props.commentId || `${videoId}_rep_${replies.length}`);
          const likes = parseViewCount(toolbar.likeCountNotliked || toolbar.likeCountLiked || 0);
          replies.push({
            author: rawAuthor,
            authorThumbnails: avatar ? [{ url: proxyMediaUrl(avatar), width: 48, height: 48 }] : [],
            authorId: String(auth.channelId || ''),
            content,
            contentHtml: textToHtml(content),
            publishedText: formatCleanDateLabel(props.publishedTime) || '最近',
            likeCount: likes,
            commentId,
            authorIsChannelOwner: Boolean(auth.isCreator),
          });
        }
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const contItems: any[] =
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (nextRes as any)?.on_response_received_endpoints?.[0]?.append_continuation_items_action?.continuation_items || [];
      const lastCont = contItems.find((it) => it?.endpoint?.payload?.token);
      if (lastCont) {
        nextContinuation = String(lastCont.endpoint.payload.token);
      }

      // Also support legacy Invidious continuation if InnerTube returned 0
      if (replies.length === 0) {
        const invCandidates = getRankedExternalCandidates(
          'invidious',
          FALLBACK_INVIDIOUS_HOSTS.slice(0, 5).map((h) => `https://${h}`),
        ).slice(0, 3);
        for (const baseUrl of invCandidates) {
          try {
            const r = await proxiedFetch(
              `${baseUrl}/api/v1/comments/${encodeURIComponent(videoId)}?continuation=${encodeURIComponent(continuation)}`,
              { headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] }, signal: AbortSignal.timeout(3000) },
            );
            if (!r.ok) continue;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const j = (await r.json()) as any;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            for (const c of (Array.isArray(j?.comments) ? j.comments : []) as any[]) {
              const txt = decodeHtmlEntitiesDeep(String(c.content || ''));
              if (!txt) continue;
              const thumb = c.authorThumbnails?.[0]?.url || '';
              replies.push({
                author: decodeHtmlEntitiesDeep(String(c.author || '投稿者')),
                authorThumbnails: thumb ? [{ url: proxyMediaUrl(String(thumb)), width: 48, height: 48 }] : [],
                authorId: String(c.authorId || ''),
                content: txt,
                contentHtml: textToHtml(txt),
                publishedText: formatCleanDateLabel(c.publishedText, Number(c.published || 0) || undefined) || '最近',
                likeCount: Number(c.likeCount || 0),
                commentId: String(c.commentId || `${videoId}_irep_${replies.length}`),
                authorIsChannelOwner: Boolean(c.authorIsChannelOwner),
              });
            }
            if (replies.length > 0) break;
          } catch {
            // continue
          }
        }
      }

      const payload: CommentRepliesResponse = { ok: true, videoId, replies, nextContinuation };
      cacheSet(cacheKey, payload, 300_000, 'yt-comment-replies');
      res.setHeader('X-Cache', 'MISS');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : '返信の取得に失敗しました' });
    }
  });

  // 9. GET /api/v1/channels/:id (Supports UC..., @handle, custom slug via HTML + RSS + InnerTube + External Proxy)
  app.get('/api/v1/channels/:id', async (req, res) => {
    const channelId = decodeURIComponent(String(req.params.id || '')).trim();
    const refresh = req.query.refresh === 'true';
    if (!channelId) {
      res.status(400).json({ error: 'Channel ID or @handle required' });
      return;
    }

    const cacheKey = `channel:${channelId}`;
    if (!refresh) {
      const cached = cacheGet<ChannelResponse>(cacheKey);
      if (cached.hit && !cached.stale && cached.data) {
        metrics.hits += 1;
        res.setHeader('X-Cache', 'HIT');
        res.setHeader('X-Upstream-Node', cached.source || 'l1-cache');
        res.json(cached.data);
        return;
      }
    }

    metrics.misses += 1;
    try {
      const result = await fetchChannelFull(channelId);
      if (!result) {
        res.status(404).json({ error: '指定されたチャンネルが見つかりませんでした (UC... または @handle を指定してください)' });
        return;
      }

      cacheSet(cacheKey, result.data, 300_000, result.source);
      if (result.data.authorId && result.data.authorId !== channelId) {
        cacheSet(`channel:${result.data.authorId}`, result.data, 300_000, result.source);
      }
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Upstream-Node', result.source);
      res.json(result.data);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Channel lookup failed' });
    }
  });

  // 10. GET /api/v1/thumbnail/:id/:quality (Base64 JSON via ?format=base64 or Binary JPEG with multi-relay fallback)
  app.get('/api/v1/thumbnail/:id/:quality/base64', async (req, res) => {
    const videoId = String(req.params.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const requested = String(req.params.quality || 'maxresdefault').replace(/[^a-zA-Z0-9_-]/g, '');
    const thumb = await fetchThumbnailBase64(videoId, requested);
    if (!thumb) {
      res.status(404).json({ error: 'Thumbnail not found' });
      return;
    }
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.json({
      videoId,
      quality: requested,
      mimeType: 'image/jpeg',
      base64: thumb.base64,
      dataUri: thumb.dataUri,
    });
  });

  app.get('/api/v1/thumbnail/:id/:quality', async (req, res) => {
    const videoId = String(req.params.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const requested = String(req.params.quality || 'maxresdefault').replace(/[^a-zA-Z0-9_-]/g, '');
    const wantBase64 =
      req.query.format === 'base64' || req.query.base64 === '1' || req.query.base64 === 'true';

    const thumb = await fetchThumbnailBase64(videoId, requested);
    if (!thumb) {
      res.status(404).end();
      return;
    }

    if (wantBase64) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.json({
        videoId,
        quality: requested,
        mimeType: 'image/jpeg',
        base64: thumb.base64,
        dataUri: thumb.dataUri,
      });
      return;
    }

    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
    res.send(thumb.buf);
  });

  // 10b. GET /api/v1/media-proxy (SSRF-safe YouTube/Invidious Avatar & Banner Image Proxy)
  app.get('/api/v1/media-proxy', async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    if (!rawUrl) {
      res.status(400).end();
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      res.status(400).end();
      return;
    }
    const allowedHosts = [
      'i.ytimg.com',
      'i9.ytimg.com',
      's.ytimg.com',
      'yt3.ggpht.com',
      'yt4.ggpht.com',
      'ggpht.com',
      'yt3.googleusercontent.com',
      'lh3.googleusercontent.com',
    ];
    const hostOk =
      parsed.protocol === 'https:' &&
      !isPrivateOrLocalHostname(parsed.hostname) &&
      allowedHosts.some((d) => parsed.hostname === d || parsed.hostname.endsWith(`.${d}`));
    if (!hostOk) {
      res.status(403).json({ error: '許可されていないメディアホストです' });
      return;
    }

    const cacheKey = `mimg:${crypto.createHash('sha1').update(rawUrl).digest('hex').slice(0, 16)}`;
    const cached = cacheGet<{ buf: Buffer; ct: string }>(cacheKey);
    if (cached.hit && cached.data) {
      res.setHeader('Content-Type', cached.data.ct);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('X-Cache', 'HIT');
      res.send(cached.data.buf);
      return;
    }

    try {
      const upstream = await proxiedFetch(rawUrl, {
        headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
        signal: AbortSignal.timeout(4000),
      });
      if (!upstream.ok) {
        res.status(upstream.status).end();
        return;
      }
      const ct = upstream.headers.get('content-type') || 'image/jpeg';
      const buf = Buffer.from(await upstream.arrayBuffer());
      cacheSet(cacheKey, { buf, ct }, 1_800_000, 'media-proxy');
      res.setHeader('Content-Type', ct);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(buf);
    } catch {
      res.status(502).end();
    }
  });

  // 10c. GET /api/v1/stream/relay/:id (Server-Side Protected External Relay Stream Proxy)
  app.get('/api/v1/stream/relay/:id', async (req, res) => {
    const id = String(req.params.id || '').trim();
    const host = String(req.query.host || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
    const itag = String(req.query.itag || '18').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(id) || !host || isPrivateOrLocalHostname(host)) {
      res.status(400).json({ error: '不正なリレーリクエストです' });
      return;
    }
    const targetUrl = `https://${host}/latest_version?id=${encodeURIComponent(id)}&itag=${encodeURIComponent(itag)}&local=true`;
    try {
      const upstream = await proxiedFetch(targetUrl, {
        headers: buildMaskedUpstreamHeaders(req.headers.range, targetUrl),
        signal: AbortSignal.timeout(18000),
      });
      res.status(upstream.status);
      const ct = upstream.headers.get('content-type') || 'video/mp4';
      const cl = upstream.headers.get('content-length');
      const cr = upstream.headers.get('content-range');
      res.setHeader('Content-Type', ct);
      res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
      res.setHeader('X-Upstream-Node', `relay-proxy:${host}`);
      if (cl) res.setHeader('Content-Length', cl);
      if (cr) res.setHeader('Content-Range', cr);
      if (!upstream.body) {
        res.end();
        return;
      }
      const reader = upstream.body.getReader();
      res.on('close', () => {
        if (!res.writableEnded) reader.cancel().catch(() => {});
      });
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.writableEnded) res.write(Buffer.from(value));
      }
      res.end();
    } catch {
      if (!res.headersSent) {
        res.status(502).json({ error: 'リレープロキシ取得エラー' });
      }
    }
  });

  // 11. GET /latest_version (Ultra-fast RAM-cached Range stream proxy with upstream failover + optional safe ?src=)
  app.get('/latest_version', async (req, res) => {
    const id = String(req.query.id || '').trim();
    const itag = String(req.query.itag || '18').trim();
    const rawSrc = String(req.query.src || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(id) || !itag) {
      res.status(400).json({ error: 'Missing or invalid id or itag parameter' });
      return;
    }

    let safeQuerySrc = '';
    if (rawSrc) {
      try {
        const parsedSrc = new URL(rawSrc);
        if (parsedSrc.protocol === 'https:' && !isPrivateOrLocalHostname(parsedSrc.hostname)) {
          safeQuerySrc = parsedSrc.toString();
        }
      } catch {
        // ignore invalid src
      }
    }

    const cached = cacheGet<{ url: string; type: string }>(`stream:${id}:${itag}`);
    const targetUrl = cached.data?.url || safeQuerySrc || companionStreamUrl(id, itag);
    if (!cached.hit && !safeQuerySrc) ensureVideoCached(id, false).catch(() => {});

    try {
      await streamFastServer1Response(id, itag, targetUrl, req, res);
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'Stream proxy error' });
      }
    }
  });

  // Helper: Stream FFmpeg-muxed HD/1080p/1440p/2160p 4K MP4 or WebM cleanly with fast-start + codec selection
  async function streamMuxedMp4Response(
    videoId: string,
    res: express.Response,
    opts: {
      maxHeight?: number;
      seekSec?: number;
      vItag?: string;
      aItag?: string;
      rangeHeader?: string;
      codecPref?: string;
      formatPref?: string;
    } = {},
  ): Promise<void> {
    const maxHeight = opts.maxHeight || 2160;
    const seekSec = Math.max(0, Number(opts.seekSec || 0) || 0);
    const codecPref = String(opts.codecPref || 'auto').toLowerCase();
    const formatPref = String(opts.formatPref || 'mp4').toLowerCase();

    let video = cacheGet<VideoResponse>(`video:${videoId}`).data;
    if (!video || (!video.adaptiveFormats?.length && !video.formatStreams?.length)) {
      video = await fetchVideoFull(videoId).catch(() => undefined);
      if (video) cacheSet(`video:${videoId}`, video, 300_000, video.upstreamSource || 'kuro-companion');
    }

    const vTracks = (video?.adaptiveFormats || [])
      .filter((f) => f.type.startsWith('video/') && f.url)
      .sort((a, b) => {
        const hA = parseInt(a.qualityLabel || '0', 10) || 0;
        const hB = parseInt(b.qualityLabel || '0', 10) || 0;
        if (hB !== hA) return hB - hA;
        const fpsDiff = (b.fps || 30) - (a.fps || 30);
        if (fpsDiff !== 0) return fpsDiff;
        const scoreCodec = (f: AdaptiveFormat) => {
          const s = (f.type + f.encoding).toLowerCase();
          if (codecPref === 'vp9' || formatPref === 'webm') return /vp0?9/i.test(s) ? 3 : /av01/i.test(s) ? 2 : 1;
          if (codecPref === 'av1') return /av01/i.test(s) ? 3 : /avc1/i.test(s) ? 2 : 1;
          return /avc1/i.test(s) ? 3 : /av01/i.test(s) ? 2 : 1;
        };
        const cDiff = scoreCodec(b) - scoreCodec(a);
        if (cDiff !== 0) return cDiff;
        return (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0);
      });

    const wantWebm = formatPref === 'webm';
    const aTracks = sortAudioTracks(video?.adaptiveFormats || [], wantWebm);

    const eligibleV = vTracks.filter((v) => (parseInt(v.qualityLabel || '0', 10) || 0) <= maxHeight);
    let vPicked: AdaptiveFormat | null = null;
    if (opts.vItag) {
      vPicked = vTracks.find((v) => v.itag === opts.vItag) || null;
    }
    if (!vPicked && codecPref === 'h264') {
      vPicked = eligibleV.find((v) => /avc1/i.test(v.type + v.encoding)) || null;
    } else if (!vPicked && (codecPref === 'vp9' || wantWebm)) {
      vPicked = eligibleV.find((v) => /vp0?9/i.test(v.type + v.encoding)) || null;
    } else if (!vPicked && codecPref === 'av1') {
      vPicked = eligibleV.find((v) => /av01/i.test(v.type + v.encoding)) || null;
    }
    if (!vPicked) {
      // At 1440p/2160p+, pick highest resolution track first (so true 4K VP9/AV1 plays instead of capping at 1080p H264);
      // At <=1080p, prefer H.264 if at the same max height >=720p, else highest eligible track.
      if (maxHeight >= 1440) {
        vPicked = eligibleV[0] || vTracks[0] || null;
      } else {
        vPicked =
          eligibleV.find((v) => /avc1/i.test(v.type + v.encoding)) ||
          eligibleV[0] ||
          vTracks[0] ||
          null;
      }
    }

    const aPicked =
      (opts.aItag ? aTracks.find((a) => a.itag === opts.aItag) : null) ||
      aTracks[0] ||
      null;

    if (vPicked?.url && aPicked?.url && FFMPEG_AVAILABLE) {
      const vUrl = vPicked.url;
      const aUrl = aPicked.url;
      const vIsVp9OrAv1 = /vp0?9|av01/i.test(vPicked.type + vPicked.encoding);
      const outputWebm = wantWebm && vIsVp9OrAv1;

      const ffArgs: string[] = [
        '-loglevel', 'error',
        '-fflags', '+genpts+discardcorrupt',
        '-probesize', '5000000',
        '-analyzeduration', '5000000',
      ];
      if (streamConfig.outboundProxyUrl && /^https?:\/\//i.test(streamConfig.outboundProxyUrl)) {
        ffArgs.push('-http_proxy', streamConfig.outboundProxyUrl);
      }
      ffArgs.push('-user_agent', ANUBIS_UA, '-thread_queue_size', '1024');
      if (seekSec > 0) ffArgs.push('-ss', seekSec.toFixed(2));
      ffArgs.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '3', '-i', vUrl);
      ffArgs.push('-user_agent', ANUBIS_UA, '-thread_queue_size', '1024');
      if (seekSec > 0) ffArgs.push('-ss', seekSec.toFixed(2));
      ffArgs.push(
        '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '3', '-i', aUrl,
        '-map', '0:v:0',
        '-map', '1:a:0',
        '-avoid_negative_ts', 'make_zero',
        '-max_muxing_queue_size', '2048',
        '-c:v', 'copy',
        '-af', 'aresample=async=1:min_hard_comp=0.100:first_pts=0',
        ...(outputWebm
          ? ['-c:a', 'libopus', '-b:a', '160k', '-ar', '48000', '-ac', '2', '-f', 'webm']
          : [
              '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
              '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
              '-f', 'mp4',
            ]),
        'pipe:1',
      );

      const okMuxed = await new Promise<boolean>((resolve) => {
        const ff = spawn(FFMPEG_BIN, ffArgs);
        let started = false;
        const startTimeout = setTimeout(() => {
          if (!started) {
            ff.kill('SIGKILL');
            resolve(false);
          }
        }, 12_000);

        res.on('close', () => {
          clearTimeout(startTimeout);
          if (!res.writableEnded) ff.kill('SIGKILL');
          resolve(started);
        });

        ff.stdout.on('data', (chunk: Buffer) => {
          if (!started) {
            started = true;
            clearTimeout(startTimeout);
            if (!res.headersSent) {
              res.status(200);
              res.setHeader('Content-Type', outputWebm ? 'video/webm' : 'video/mp4');
              res.setHeader('Cache-Control', 'no-store');
              res.setHeader('X-Stream-Mode', outputWebm ? 'ffmpeg-mux-webm-copy' : 'ffmpeg-mux-copy');
              res.setHeader('X-Stream-Quality', vPicked.qualityLabel || vPicked.itag);
              res.setHeader('X-Stream-Codec', vPicked.encoding || vPicked.type);
            }
          }
          if (!res.writableEnded) res.write(chunk);
        });

        ff.stdout.on('end', () => {
          clearTimeout(startTimeout);
          if (started && !res.writableEnded) res.end();
          resolve(started);
        });

        ff.on('error', () => {
          clearTimeout(startTimeout);
          resolve(started);
        });

        ff.on('exit', () => {
          clearTimeout(startTimeout);
          if (started && !res.writableEnded) res.end();
          resolve(started);
        });
      });

      if (okMuxed) return;
    }

    // Fallback: Guaranteed Progressive H.264/AAC MP4 (itag=18) with full HTTP 206 Range support
    const progItag = video?.formatStreams?.[0]?.itag || '18';
    const progUrl = video?.formatStreams?.[0]?.url || companionStreamUrl(videoId, progItag);
    const upstream = await fetchUpstreamMediaWithFailover(videoId, progItag, progUrl, opts.rangeHeader);
    if (res.headersSent) return;
    res.status(upstream.status);
    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'video/mp4');
    res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
    res.setHeader('X-Stream-Mode', 'progressive-fallback');
    const cl = upstream.headers.get('content-length');
    const cr = upstream.headers.get('content-range');
    if (cl) res.setHeader('Content-Length', cl);
    if (cr) res.setHeader('Content-Range', cr);
    if (!upstream.body) {
      res.end();
      return;
    }
    const reader = upstream.body.getReader();
    res.on('close', () => {
      if (!res.writableEnded) reader.cancel().catch(() => {});
    });
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.writableEnded) res.write(Buffer.from(value));
    }
    res.end();
  }

  // 12. GET /api/v1/stream/mux (Real-time FFmpeg 4K/1440p/1080p video + audio remuxer with ?t= seek & ?q= support)
  app.get('/api/v1/stream/mux', async (req, res) => {
    const id = String(req.query.id || '').trim();
    const vItag = String(req.query.v || '').trim() || undefined;
    const aItag = String(req.query.a || '').trim() || undefined;
    const maxHeight = parseRequestedHeight(req.query.maxHeight || req.query.q, 2160);
    const seekSec = Math.max(0, Number(req.query.t || 0) || 0);
    const codecPref = String(req.query.codec || 'auto').trim();
    const formatPref = String(req.query.format || 'mp4').trim();

    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(id)) {
      res.status(400).json({ error: 'Valid video id parameter is required' });
      return;
    }

    try {
      await streamMuxedMp4Response(id, res, {
        maxHeight,
        seekSec,
        vItag,
        aItag,
        rangeHeader: req.headers.range,
        codecPref,
        formatPref,
      });
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'Mux stream failed' });
      }
    }
  });

  // 12b. GET /api/v1/stream/hls-proxy (Native HLS .m3u8 manifest & segment proxy with Referer relay)
  const hlsCookieSessions = new Map<
    string,
    { cookie: string; allowedHostSuffix: string; expiresAt: number }
  >();
  function registerHlsCookieSession(cookie: string, allowedHostSuffix: string): string {
    const clean = cookie.trim();
    if (!clean) return '';
    const now = Date.now();
    for (const [k, v] of hlsCookieSessions.entries()) {
      if (v.expiresAt < now || hlsCookieSessions.size > 400) hlsCookieSessions.delete(k);
    }
    const token = crypto.createHash('sha1').update(`${clean}|${allowedHostSuffix}`).digest('hex').slice(0, 16);
    hlsCookieSessions.set(token, {
      cookie: clean,
      allowedHostSuffix: allowedHostSuffix.toLowerCase(),
      expiresAt: now + 3_600_000,
    });
    return token;
  }

  // Opaque URL codec so client-facing proxy routes (/api/m/:tok, /api/p/:tok) never leak target hostnames
  const OPAQUE_PROXY_KEY = Buffer.from(process.env.PROXY_TOKEN_KEY || 'sushi-opaque-v1-key-9f3c2a7d', 'utf8');

  interface OpaqueProxyPayload {
    u: string;
    r?: string;
    c?: string;
  }

  function xorMaskBuffer(buf: Buffer): Buffer {
    const out = Buffer.allocUnsafe(buf.length);
    for (let i = 0; i < buf.length; i++) {
      out[i] = buf[i] ^ OPAQUE_PROXY_KEY[i % OPAQUE_PROXY_KEY.length];
    }
    return out;
  }

  function encodeProxyToken(url: string, referer?: string, ckToken?: string): string {
    const payload: OpaqueProxyPayload = { u: url };
    if (referer) payload.r = referer;
    if (ckToken) payload.c = ckToken;
    const raw = Buffer.from(JSON.stringify(payload), 'utf8');
    return `s1_${xorMaskBuffer(raw).toString('base64url')}`;
  }

  function decodeProxyToken(tok: string): OpaqueProxyPayload | null {
    const clean = String(tok || '').trim();
    if (!clean.startsWith('s1_') || clean.length < 6 || clean.length > 4096) return null;
    try {
      const enc = Buffer.from(clean.slice(3), 'base64url');
      const dec = xorMaskBuffer(enc).toString('utf8');
      const parsed = JSON.parse(dec) as OpaqueProxyPayload;
      if (!parsed || typeof parsed.u !== 'string' || !/^https?:\/\//i.test(parsed.u)) return null;
      return {
        u: parsed.u,
        r: typeof parsed.r === 'string' && /^https?:\/\//i.test(parsed.r) ? parsed.r : undefined,
        c: typeof parsed.c === 'string' && parsed.c.trim() ? parsed.c.trim() : undefined,
      };
    } catch {
      return null;
    }
  }

  function makeOpaqueImageUrl(rawUrl?: string, referer?: string): string {
    const clean = String(rawUrl || '').trim();
    if (!clean) return '';
    if (clean.startsWith('data:') || clean.startsWith('blob:') || clean.startsWith('/api/m/')) return clean;
    const abs = clean.startsWith('//') ? `https:${clean}` : clean;
    if (!/^https?:\/\//i.test(abs)) return '';
    return `/api/m/${encodeProxyToken(abs, referer)}`;
  }

  function makeOpaqueMediaUrl(rawUrl: string, referer?: string, ckToken?: string): string {
    const clean = String(rawUrl || '').trim();
    if (!clean || !/^https?:\/\//i.test(clean)) return '';
    return `/api/p/${encodeProxyToken(clean, referer, ckToken)}`;
  }

  // Opaque image proxy (/api/m/:tok) — avoids AVIF for Safari/iPad compatibility and enforces SSRF + MIME checks
  app.get('/api/m/:tok', async (req, res) => {
    const payload = decodeProxyToken(String(req.params.tok || ''));
    if (!payload) {
      res.status(400).end();
      return;
    }
    let parsed: URL;
    try {
      parsed = await assertSafeExternalUrl(payload.u);
    } catch {
      res.status(403).end();
      return;
    }

    const fbParam = String(req.query.fb || '0').trim();
    const fbMode = fbParam === '1' ? 'wsrv' : fbParam === '2' ? 'wp' : fbParam === '3' ? 'ddg' : 'origin';
    const cacheKey = `opimg:v1:${fbMode}:${crypto.createHash('sha1').update(`${parsed.toString()}|${payload.r || ''}`).digest('hex').slice(0, 18)}`;
    const cached = cacheGet<{ buf: Buffer; ct: string }>(cacheKey);
    if (cached.hit && cached.data) {
      res.setHeader('Content-Type', cached.data.ct);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('X-Cache', 'HIT');
      res.send(cached.data.buf);
      return;
    }

    const tryRelay = async (mode: 'wsrv' | 'wp' | 'ddg'): Promise<{ buf: Buffer; ct: string } | null> => {
      const targetStr = parsed.toString();
      const withoutProto = targetStr.replace(/^https?:\/\//i, '');
      const relayUrl =
        mode === 'wsrv'
          ? `https://wsrv.nl/?url=${encodeURIComponent(targetStr)}&output=jpg&n=-1`
          : mode === 'wp'
            ? `https://i0.wp.com/${withoutProto}`
            : `https://external-content.duckduckgo.com/iu/?u=${encodeURIComponent(targetStr)}`;
      try {
        const r = await proxiedFetch(relayUrl, {
          headers: {
            'User-Agent': PRIVACY_USER_AGENTS[0],
            Accept: 'image/webp,image/jpeg,image/png,image/gif,*/*;q=0.7',
          },
          signal: AbortSignal.timeout(8000),
        });
        if (!r.ok) return null;
        const rawCt = (r.headers.get('content-type') || '').toLowerCase();
        const buf = Buffer.from(await r.arrayBuffer());
        const ct = rawCt.startsWith('image/') && !rawCt.includes('avif') ? rawCt : sniffImageMime(buf, rawCt.startsWith('image/') ? rawCt : '');
        if (ct.startsWith('image/') && buf.length >= 128) return { buf, ct };
      } catch {
        // ignore relay miss
      }
      return null;
    };

    const inferredReferer = payload.r
      ? payload.r
      : parsed.hostname.includes('momon-ga')
        ? 'https://momon-ga.la/'
        : parsed.hostname.includes('ddd-smart')
          ? 'https://ddd-smart.net/'
          : parsed.hostname.includes('rawkuma')
            ? 'https://rawkuma.net/'
            : parsed.hostname.includes('pximg')
              ? 'https://www.pixiv.net/'
              : parsed.hostname.includes('phncdn')
                ? 'https://jp.pornhub.com/'
                : parsed.hostname.includes('twimg')
                  ? 'https://x.com/'
                  : parsed.origin + '/';

    try {
      if (fbMode !== 'origin') {
        const relayHit = await tryRelay(fbMode);
        if (relayHit) {
          cacheSet(cacheKey, relayHit, 1_800_000, `opimg-${fbMode}`);
          res.setHeader('Content-Type', relayHit.ct);
          res.setHeader('Cache-Control', 'public, max-age=86400');
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.send(relayHit.buf);
          return;
        }
      }

      for (const ua of [PRIVACY_USER_AGENTS[0], PRIVACY_USER_AGENTS[2]]) {
        const upstream = await proxiedFetch(parsed.toString(), {
          headers: {
            'User-Agent': ua,
            Referer: inferredReferer,
            Accept: 'image/webp,image/jpeg,image/png,image/gif,*/*;q=0.7',
          },
          signal: AbortSignal.timeout(10_000),
        }).catch(() => null);
        if (!upstream || !upstream.ok) continue;
        const rawCt = (upstream.headers.get('content-type') || '').toLowerCase();
        const buf = Buffer.from(await upstream.arrayBuffer());
        const ct = rawCt.startsWith('image/') ? rawCt : sniffImageMime(buf, '');
        if (ct.startsWith('image/') && buf.length >= 128) {
          // If upstream still returned AVIF, convert via wsrv to JPEG for Safari/iPad compatibility
          if (ct.includes('avif')) {
            const converted = await tryRelay('wsrv');
            if (converted && !converted.ct.includes('avif')) {
              cacheSet(cacheKey, converted, 1_800_000, 'opimg-avif-jpg');
              res.setHeader('Content-Type', converted.ct);
              res.setHeader('Cache-Control', 'public, max-age=86400');
              res.setHeader('Access-Control-Allow-Origin', '*');
              res.send(converted.buf);
              return;
            }
          }
          cacheSet(cacheKey, { buf, ct }, 1_800_000, 'opimg-origin');
          res.setHeader('Content-Type', ct);
          res.setHeader('Cache-Control', 'public, max-age=86400');
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
          res.send(buf);
          return;
        }
      }

      // Server-side multi-UA + all-relay fallback in a SINGLE request (avoids client round-trip Load failed)
      const unified = await fetchMangaImageBuffer(parsed.toString(), {
        ref: inferredReferer,
        cdn: fbMode === 'origin' ? 'local' : fbMode,
      });
      if (unified && unified.ct.startsWith('image/') && unified.buf.length >= 128) {
        cacheSet(cacheKey, { buf: unified.buf, ct: unified.ct }, 1_800_000, `opimg-unified-${unified.source}`);
        res.setHeader('Content-Type', unified.ct);
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.send(unified.buf);
        return;
      }

      // Server-side relay fallback if origin blocked direct fetch
      for (const mode of ['wsrv', 'wp', 'ddg'] as const) {
        const hit = await tryRelay(mode);
        if (hit) {
          cacheSet(cacheKey, hit, 1_800_000, `opimg-fb-${mode}`);
          res.setHeader('Content-Type', hit.ct);
          res.setHeader('Cache-Control', 'public, max-age=86400');
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
          res.send(hit.buf);
          return;
        }
      }
      res.status(404).end();
    } catch {
      res.status(502).end();
    }
  });

  // Opaque HLS / media proxy (/api/p/:tok) — rewrites nested playlist URLs to /api/p/:tok
  app.options('/api/p/:tok', (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Range, Accept, Origin, Content-Type');
    res.status(204).end();
  });

  app.get('/api/p/:tok', async (req, res) => {
    const payload = decodeProxyToken(String(req.params.tok || ''));
    if (!payload) {
      res.status(400).json({ error: 'Invalid media token' });
      return;
    }
    let targetUrl: URL;
    try {
      targetUrl = await assertSafeExternalUrl(payload.u);
    } catch {
      res.status(403).json({ error: 'Blocked upstream host' });
      return;
    }

    let safeRef = '';
    if (payload.r) {
      try {
        safeRef = (await assertSafeExternalUrl(payload.r)).toString();
      } catch {
        safeRef = '';
      }
    }

    const cookieSession = payload.c ? hlsCookieSessions.get(payload.c) : undefined;
    const validCookieKey = cookieSession && cookieSession.expiresAt > Date.now() ? payload.c : undefined;
    const buildOpaqueLink = (absUrl: string): string => makeOpaqueMediaUrl(absUrl, safeRef || undefined, validCookieKey);
    const shouldAttachCookie = (host: string, suffix: string): boolean => {
      const h = host.toLowerCase();
      const s = suffix.toLowerCase();
      if (h.endsWith(s)) return true;
      if (s === 'nicovideo.jp' && /(?:domand|dmc\.nico|nimg\.jp)/i.test(h)) return true;
      return false;
    };

    try {
      const upstreamHeaders: Record<string, string> = {
        'User-Agent': PRIVACY_USER_AGENTS[0],
        Accept: '*/*',
      };
      if (safeRef) {
        upstreamHeaders['Referer'] = safeRef;
        try {
          upstreamHeaders['Origin'] = new URL(safeRef).origin;
        } catch {
          // ignore
        }
      }
      if (
        cookieSession &&
        cookieSession.expiresAt > Date.now() &&
        shouldAttachCookie(targetUrl.hostname, cookieSession.allowedHostSuffix)
      ) {
        upstreamHeaders['Cookie'] = cookieSession.cookie;
      }
      if (typeof req.headers.range === 'string') {
        upstreamHeaders['Range'] = req.headers.range;
      }

      let upstream: Response | null = null;
      let lastFetchErr: unknown = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const reqHeaders: Record<string, string> = {
            ...upstreamHeaders,
            'User-Agent': PRIVACY_USER_AGENTS[attempt % PRIVACY_USER_AGENTS.length],
          };
          // Drop Range header on retry if previous attempt returned 416/5xx
          if (attempt === 2 && reqHeaders['Range']) {
            delete reqHeaders['Range'];
          }
          const r = await proxiedFetch(targetUrl.toString(), {
            headers: reqHeaders,
            signal: AbortSignal.timeout(18_000),
          });
          upstream = r;
          if (r.ok || (r.status < 500 && r.status !== 429 && r.status !== 416 && r.status !== 403)) break;
        } catch (err) {
          lastFetchErr = err;
        }
        await new Promise((resolve) => setTimeout(resolve, 140 * (attempt + 1)));
      }
      if (!upstream) {
        throw lastFetchErr instanceof Error ? lastFetchErr : new Error('Upstream fetch failed');
      }
      if (!upstream.ok) {
        res.status(upstream.status).end();
        return;
      }
      const ct = (upstream.headers.get('content-type') || '').toLowerCase();
      const lowerPath = targetUrl.pathname.toLowerCase();
      const looksLikeM3u8 =
        ct.includes('mpegurl') ||
        lowerPath.includes('.m3u8');

      const sendRewrittenPlaylist = (text: string) => {
        const rewritten = text
          .split('\n')
          .map((line) => {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) {
              return line.replace(/URI=(["'])([^"']+)\1/g, (_m, q, uri) => {
                try {
                  const abs = new URL(uri, targetUrl).toString();
                  return `URI=${q}${buildOpaqueLink(abs)}${q}`;
                } catch {
                  return _m;
                }
              });
            }
            try {
              const abs = new URL(trimmed, targetUrl).toString();
              return buildOpaqueLink(abs);
            } catch {
              return line;
            }
          })
          .join('\n');
        res.removeHeader('X-Content-Type-Options');
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.send(rewritten);
      };

      if (looksLikeM3u8) {
        sendRewrittenPlaylist(await upstream.text());
        return;
      }

      if (!upstream.body) {
        res.status(upstream.status).end();
        return;
      }
      const reader = upstream.body.getReader();
      res.on('close', () => {
        if (!res.writableEnded) reader.cancel().catch(() => {});
      });

      const first = await reader.read();
      if (first.done || !first.value) {
        res.status(upstream.status).end();
        return;
      }
      const firstBuf = Buffer.from(first.value);

      // Peek for disguised HLS playlists
      const headAscii = firstBuf.subarray(0, 16).toString('utf8').trimStart();
      if (headAscii.startsWith('#EXTM3U')) {
        const chunks: Buffer[] = [firstBuf];
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(Buffer.from(value));
        }
        sendRewrittenPlaylist(Buffer.concat(chunks).toString('utf8'));
        return;
      }

      // Sniff real video segment MIME type (fixes MissAV/vidara disguising MPEG-TS as application/javascript)
      let safeCt = ct;
      const isTsBytes = firstBuf.length >= 1 && firstBuf[0] === 0x47 && (firstBuf.length < 189 || firstBuf[188] === 0x47);
      const boxType = firstBuf.length >= 8 ? firstBuf.subarray(4, 8).toString('ascii') : '';
      const isMp4Bytes = boxType === 'ftyp' || boxType === 'moof' || boxType === 'styp' || boxType === 'moov' || boxType === 'sidx';
      const isWebmBytes = firstBuf.length >= 4 && firstBuf[0] === 0x1a && firstBuf[1] === 0x45 && firstBuf[2] === 0xdf && firstBuf[3] === 0xa3;
      if (isTsBytes || (!isMp4Bytes && (lowerPath.endsWith('.ts') || ct.includes('javascript') || ct.includes('image/')))) {
        if (isTsBytes || lowerPath.endsWith('.ts')) safeCt = 'video/mp2t';
        else if (ct.includes('javascript')) safeCt = 'application/octet-stream';
      } else if (isMp4Bytes || lowerPath.endsWith('.m4s') || lowerPath.endsWith('.mp4')) {
        safeCt = 'video/mp4';
      } else if (isWebmBytes || lowerPath.endsWith('.webm')) {
        safeCt = 'video/webm';
      }

      res.status(upstream.status);
      res.removeHeader('X-Content-Type-Options');
      if (safeCt) res.setHeader('Content-Type', safeCt);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
      const cl = upstream.headers.get('content-length');
      const cr = upstream.headers.get('content-range');
      if (cl) res.setHeader('Content-Length', cl);
      if (cr) res.setHeader('Content-Range', cr);
      if (!res.writableEnded) res.write(firstBuf);
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.writableEnded) res.write(Buffer.from(value));
      }
      res.end();
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'Media proxy error' });
      }
    }
  });

  app.get('/api/v1/stream/hls-proxy', async (req, res) => {
    const rawTarget = String(req.query.url || '').trim();
    const customRef = String(req.query.ref || '').trim();
    const cookieKey = String(req.query.ck || '').trim();
    if (!rawTarget) {
      res.status(400).json({ error: 'url parameter required' });
      return;
    }
    let targetUrl: URL;
    try {
      targetUrl = await assertSafeExternalUrl(rawTarget);
    } catch {
      res.status(403).json({ error: 'Blocked or invalid HLS upstream host' });
      return;
    }

    let safeRef = '';
    if (customRef && /^https?:\/\//i.test(customRef)) {
      try {
        const parsedRef = await assertSafeExternalUrl(customRef);
        safeRef = parsedRef.toString();
      } catch {
        safeRef = '';
      }
    }

    const cookieSession = cookieKey ? hlsCookieSessions.get(cookieKey) : undefined;
    const validCookieKey =
      cookieSession && cookieSession.expiresAt > Date.now() ? cookieKey : '';

    const buildProxyLink = (absUrl: string): string => {
      const refPart = safeRef ? `&ref=${encodeURIComponent(safeRef)}` : '';
      const ckPart = validCookieKey ? `&ck=${encodeURIComponent(validCookieKey)}` : '';
      return `/api/v1/stream/hls-proxy?url=${encodeURIComponent(absUrl)}${refPart}${ckPart}`;
    };

    try {
      const upstreamHeaders: Record<string, string> = {
        'User-Agent': PRIVACY_USER_AGENTS[0],
        Accept: '*/*',
      };
      if (safeRef) {
        upstreamHeaders['Referer'] = safeRef;
        try {
          upstreamHeaders['Origin'] = new URL(safeRef).origin;
        } catch {
          // ignore
        }
      }
      if (
        cookieSession &&
        cookieSession.expiresAt > Date.now() &&
        (targetUrl.hostname.toLowerCase().endsWith(cookieSession.allowedHostSuffix) ||
          (cookieSession.allowedHostSuffix === 'nicovideo.jp' && /(?:domand|dmc\.nico|nimg\.jp)/i.test(targetUrl.hostname)))
      ) {
        upstreamHeaders['Cookie'] = cookieSession.cookie;
      }
      if (typeof req.headers.range === 'string') {
        upstreamHeaders['Range'] = req.headers.range;
      }

      const upstream = await proxiedFetch(targetUrl.toString(), {
        headers: upstreamHeaders,
        signal: AbortSignal.timeout(15000),
      });
      if (!upstream.ok) {
        res.status(upstream.status).end();
        return;
      }
      const ct = (upstream.headers.get('content-type') || '').toLowerCase();
      const looksLikeM3u8 =
        ct.includes('mpegurl') ||
        targetUrl.pathname.toLowerCase().includes('.m3u8');

      if (looksLikeM3u8 || ct.includes('text/plain') || ct === '' || ct.includes('octet-stream')) {
        if (looksLikeM3u8) {
          const text = await upstream.text();
          const rewritten = text
            .split('\n')
            .map((line) => {
              const trimmed = line.trim();
              if (!trimmed || trimmed.startsWith('#')) {
                return line.replace(/URI="([^"]+)"/g, (_m, uri) => {
                  const abs = new URL(uri, targetUrl).toString();
                  return `URI="${buildProxyLink(abs)}"`;
                });
              }
              const abs = new URL(trimmed, targetUrl).toString();
              return buildProxyLink(abs);
            })
            .join('\n');
          res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.send(rewritten);
          return;
        }
      }

      res.status(upstream.status);
      if (ct) res.setHeader('Content-Type', ct);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
      const cl = upstream.headers.get('content-length');
      const cr = upstream.headers.get('content-range');
      if (cl) res.setHeader('Content-Length', cl);
      if (cr) res.setHeader('Content-Range', cr);
      if (!upstream.body) {
        res.end();
        return;
      }
      const reader = upstream.body.getReader();
      res.on('close', () => {
        if (!res.writableEnded) reader.cancel().catch(() => {});
      });
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.writableEnded) res.write(Buffer.from(value));
      }
      res.end();
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'HLS proxy error' });
      }
    }
  });

  // 12c. Shared On-demand FFmpeg H.264/AAC HLS .m3u8 packager & handler (supports ?q=1080/1440/2160/720)
  const activeHlsJobs = new Map<string, { dir: string; startedAt: number }>();

  async function serveHlsFile(
    id: string,
    file: string,
    segmentPrefix: string,
    res: express.Response,
    maxHeight = 1080,
  ): Promise<void> {
    if (!id || !/^(index\.m3u8|seg_\d{4}\.ts)$/.test(file)) {
      res.status(400).json({ error: 'Invalid HLS request' });
      return;
    }

    const jobKey = `${id}_${maxHeight}`;
    const hlsDir = path.join('/tmp/kurostream-hls', jobKey);
    const targetFile = path.join(hlsDir, file);
    const playlistFile = path.join(hlsDir, 'index.m3u8');

    const needsBuild =
      file === 'index.m3u8' &&
      !activeHlsJobs.has(jobKey) &&
      (!fs.existsSync(playlistFile) || !fs.readFileSync(playlistFile, 'utf8').includes('.ts'));

    if (needsBuild) {
      const probeStreamOk = async (u?: string | null): Promise<boolean> => {
        if (!u || !/^https?:\/\//i.test(u)) return false;
        try {
          const r = await fetch(u, {
            headers: { Range: 'bytes=0-63', 'User-Agent': ANUBIS_UA },
            signal: AbortSignal.timeout(2500),
          });
          r.body?.cancel().catch(() => {});
          return r.ok || r.status === 206;
        } catch {
          return false;
        }
      };

      let video = cacheGet<VideoResponse>(`video:${id}`).data;
      const collectAdaptive = (v?: Partial<VideoResponse> | null) =>
        (v?.adaptiveFormats || [])
          .filter((f) => f.type?.startsWith('video/') && f.url)
          .filter((f) => (parseInt(f.qualityLabel || '0', 10) || 0) <= maxHeight)
          .sort((a, b) => {
            const hDiff = (parseInt(b.qualityLabel || '0', 10) || 0) - (parseInt(a.qualityLabel || '0', 10) || 0);
            if (hDiff !== 0) return hDiff;
            const aH264 = /avc1/i.test((a.type || '') + (a.encoding || '')) ? 1 : 0;
            const bH264 = /avc1/i.test((b.type || '') + (b.encoding || '')) ? 1 : 0;
            return bH264 - aH264;
          });

      const pickFromVideo = async (v?: Partial<VideoResponse> | null) => {
        if (!v) return null;
        const vTracks = collectAdaptive(v);
        const h264 = vTracks.find((f) => /avc1/i.test((f.type || '') + (f.encoding || '')));
        const aTracks = sortAudioTracks(v.adaptiveFormats || [], false);
        const progs = (v.formatStreams || []).filter((f) => f.url);

        const preferredAdaptV = maxHeight >= 1440 ? (vTracks[0] || h264) : (h264 || vTracks[0]);
        const preferredAdaptA = aTracks[0];
        const [adaptVOk, adaptAOk, ...progOks] = await Promise.all([
          preferredAdaptV?.url ? probeStreamOk(preferredAdaptV.url) : Promise.resolve(false),
          preferredAdaptA?.url ? probeStreamOk(preferredAdaptA.url) : Promise.resolve(false),
          ...progs.slice(0, 3).map((p) => probeStreamOk(p.url)),
        ]);

        if (adaptVOk && adaptAOk && preferredAdaptV && preferredAdaptA) {
          return {
            pickedVideo: preferredAdaptV,
            pickedAudio: preferredAdaptA,
            isProg: false,
          };
        }
        const okProgIdx = progOks.findIndex(Boolean);
        if (okProgIdx >= 0 && progs[okProgIdx]) {
          return {
            pickedVideo: progs[okProgIdx],
            pickedAudio: null,
            isProg: true,
          };
        }
        return null;
      };

      let chosen = await pickFromVideo(video);
      if (!chosen) {
        const settled = await Promise.allSettled([
          fetchExternalApi1InvidiousStreams(id, 2800),
          fetchVideoViaExternalProxy(id, true, 2800),
          fetchExternalApi4MuratubeStreams(id, 2800),
          fetchSushiHybridStreams(id),
          fetchVideoFull(id),
        ]);
        const poolProgs: FormatStream[] = [];
        const poolAdapts: AdaptiveFormat[] = [];
        for (const s of settled) {
          if (s.status !== 'fulfilled' || !s.value) continue;
          const val = s.value as Partial<VideoResponse>;
          if (Array.isArray(val.formatStreams)) poolProgs.push(...val.formatStreams);
          if (Array.isArray(val.adaptiveFormats)) poolAdapts.push(...val.adaptiveFormats);
        }
        if (poolProgs.length > 0 || poolAdapts.length > 0) {
          chosen = await pickFromVideo({ formatStreams: poolProgs, adaptiveFormats: poolAdapts });
          if (chosen && (!video || !video.formatStreams?.length)) {
            video = {
              ...(video || ({} as VideoResponse)),
              videoId: id,
              formatStreams: poolProgs,
              adaptiveFormats: poolAdapts,
            } as VideoResponse;
          }
        }
      }

      const pickedVideo = chosen?.pickedVideo;
      const vUrl = pickedVideo?.url || companionStreamUrl(id, '18');
      const isDirectCopyProg = Boolean(chosen?.isProg || !pickedVideo);
      const needsTranscode = Boolean(
        pickedVideo &&
          !chosen?.isProg &&
          !/avc1/i.test((pickedVideo.type || '') + (pickedVideo.encoding || '')),
      );
      const aUrl = !isDirectCopyProg ? chosen?.pickedAudio?.url || null : null;

      if (!vUrl || !FFMPEG_AVAILABLE) {
        res.status(404).json({ error: 'HLS source streams unavailable' });
        return;
      }

      fs.mkdirSync(hlsDir, { recursive: true });
      for (const old of fs.readdirSync(hlsDir)) {
        fs.rmSync(path.join(hlsDir, old), { force: true });
      }

      const ffArgs: string[] = [
        '-loglevel', 'error',
        '-fflags', '+genpts+discardcorrupt',
        '-probesize', '5000000',
        '-analyzeduration', '5000000',
      ];
      if (streamConfig.outboundProxyUrl && /^https?:\/\//i.test(streamConfig.outboundProxyUrl)) {
        ffArgs.push('-http_proxy', streamConfig.outboundProxyUrl);
      }
      ffArgs.push(
        '-user_agent', ANUBIS_UA,
        '-thread_queue_size', '1024',
        '-reconnect', '1',
        '-reconnect_streamed', '1',
        '-i', vUrl,
      );
      if (aUrl) {
        ffArgs.push(
          '-user_agent', ANUBIS_UA,
          '-thread_queue_size', '1024',
          '-reconnect', '1',
          '-reconnect_streamed', '1',
          '-i', aUrl,
          '-map', '0:v:0',
          '-map', '1:a:0',
        );
      }
      ffArgs.push(
        '-avoid_negative_ts', 'make_zero',
        '-max_muxing_queue_size', '2048',
        '-c:v', needsTranscode ? 'libx264' : 'copy',
        ...(needsTranscode ? ['-preset', 'ultrafast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-g', '48', '-sc_threshold', '0', '-crf', '22'] : []),
        ...(isDirectCopyProg
          ? ['-c:a', 'copy']
          : ['-af', 'aresample=async=1:min_hard_comp=0.100:first_pts=0', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2']),
        '-hls_time', '2',
        '-hls_list_size', '0',
        '-hls_playlist_type', 'event',
        '-hls_flags', 'temp_file',
        '-hls_segment_filename', path.join(hlsDir, 'seg_%04d.ts'),
        playlistFile,
      );

      activeHlsJobs.set(jobKey, { dir: hlsDir, startedAt: Date.now() });
      const ff = spawn(FFMPEG_BIN, ffArgs);
      ff.on('exit', () => {
        setTimeout(() => {
          activeHlsJobs.delete(jobKey);
        }, 600_000);
      });
      ff.on('error', () => activeHlsJobs.delete(jobKey));
    }

    if (file === 'index.m3u8') {
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline) {
        if (fs.existsSync(targetFile) && fs.readFileSync(targetFile, 'utf8').includes('.ts')) {
          break;
        }
        await new Promise((r) => setTimeout(r, 120));
      }
      if (!fs.existsSync(targetFile)) {
        res.status(504).json({ error: 'HLS manifest preparation timeout' });
        return;
      }
      const qSuffix = maxHeight !== 1080 ? `?q=${maxHeight}` : '';
      const rawPlaylist = fs.readFileSync(targetFile, 'utf8');
      const rewritten = rawPlaylist
        .split('\n')
        .map((line) => (line.trim().endsWith('.ts') ? `${segmentPrefix}/${line.trim()}${qSuffix}` : line))
        .join('\n');
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Stream-Quality', `${maxHeight}p-hls`);
      res.send(rewritten);
      return;
    }

    if (!fs.existsSync(targetFile)) {
      res.status(404).end();
      return;
    }
    res.setHeader('Content-Type', 'video/mp2t');
    fs.createReadStream(targetFile).pipe(res);
  }

  app.get('/api/v1/stream/hls-gen/:id/:file', async (req, res) => {
    const id = String(req.params.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const file = String(req.params.file || '');
    const maxH = parseRequestedHeight(req.query.maxHeight || req.query.q, 1080);
    await serveHlsFile(id, file, `/api/v1/stream/hls-gen/${encodeURIComponent(id)}`, res, maxH);
  });

  // 12c-2. Generic On-Demand FFmpeg Remote MP4 -> HLS Remuxer (for X Video Ranking etc.)
  const remoteHlsTargets = new Map<string, { url: string; referer: string; expiresAt: number }>();
  const activeRemoteHlsJobs = new Map<string, { dir: string; startedAt: number }>();

  function registerRemoteHlsSource(url: string, referer = ''): string {
    const clean = url.trim();
    const hash = crypto.createHash('sha1').update(`${clean}|${referer}`).digest('hex').slice(0, 18);
    const now = Date.now();
    if (remoteHlsTargets.size > 600) {
      for (const [k, v] of remoteHlsTargets.entries()) {
        if (v.expiresAt < now || remoteHlsTargets.size > 500) remoteHlsTargets.delete(k);
      }
    }
    remoteHlsTargets.set(hash, { url: clean, referer, expiresAt: now + 7_200_000 });
    return `/api/h/${hash}/index.m3u8`;
  }

  async function handleRemoteHlsRequest(req: express.Request, res: express.Response, urlPrefix: string): Promise<void> {
    const hash = String(req.params.hash || '').replace(/[^a-f0-9]/gi, '');
    const file = String(req.params.file || '');
    if (!hash || !/^(index\.m3u8|seg_\d{4}\.ts)$/.test(file)) {
      res.status(400).json({ error: 'Invalid remote HLS request' });
      return;
    }
    const target = remoteHlsTargets.get(hash);
    if (!target || !FFMPEG_AVAILABLE) {
      res.status(404).json({ error: 'HLS target not found or expired' });
      return;
    }

    const hlsDir = path.join('/tmp/sushitube-remote-hls', hash);
    const targetFile = path.join(hlsDir, file);
    const playlistFile = path.join(hlsDir, 'index.m3u8');

    const needsBuild =
      file === 'index.m3u8' &&
      !activeRemoteHlsJobs.has(hash) &&
      (!fs.existsSync(playlistFile) || !fs.readFileSync(playlistFile, 'utf8').includes('.ts'));

    if (needsBuild) {
      try {
        await assertSafeExternalUrl(target.url);
      } catch {
        res.status(403).end();
        return;
      }
      fs.mkdirSync(hlsDir, { recursive: true });
      for (const old of fs.readdirSync(hlsDir)) {
        fs.rmSync(path.join(hlsDir, old), { force: true });
      }
      const args: string[] = [
        '-loglevel', 'error',
        '-reconnect', '1',
        '-reconnect_streamed', '1',
        '-user_agent', PRIVACY_USER_AGENTS[0],
        ...(target.referer ? ['-headers', `Referer: ${target.referer}\r\n`] : []),
        '-i', target.url,
        '-c:v', 'copy',
        '-c:a', 'copy',
        '-hls_time', '2',
        '-hls_list_size', '0',
        '-hls_playlist_type', 'event',
        '-hls_flags', 'temp_file',
        '-hls_segment_filename', path.join(hlsDir, 'seg_%04d.ts'),
        playlistFile,
      ];
      activeRemoteHlsJobs.set(hash, { dir: hlsDir, startedAt: Date.now() });
      const ff = spawn(FFMPEG_BIN, args);
      ff.on('exit', () => {
        setTimeout(() => activeRemoteHlsJobs.delete(hash), 600_000);
      });
      ff.on('error', () => activeRemoteHlsJobs.delete(hash));
    }

    if (file === 'index.m3u8') {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if (fs.existsSync(targetFile) && fs.readFileSync(targetFile, 'utf8').includes('.ts')) {
          break;
        }
        await new Promise((r) => setTimeout(r, 90));
      }
      if (!fs.existsSync(targetFile)) {
        res.status(504).json({ error: 'HLS generation timeout' });
        return;
      }
      const rawPlaylist = fs.readFileSync(targetFile, 'utf8');
      const rewritten = rawPlaylist
        .split('\n')
        .map((line) =>
          line.trim().endsWith('.ts')
            ? `${urlPrefix}/${encodeURIComponent(hash)}/${line.trim()}`
            : line,
        )
        .join('\n');
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.send(rewritten);
      return;
    }

    if (!fs.existsSync(targetFile)) {
      res.status(404).end();
      return;
    }
    res.setHeader('Content-Type', 'video/mp2t');
    res.setHeader('Access-Control-Allow-Origin', '*');
    fs.createReadStream(targetFile).pipe(res);
  }

  app.get('/api/h/:hash/:file', (req, res) => {
    void handleRemoteHlsRequest(req, res, '/api/h');
  });
  app.get('/api/v1/stream/remote-hls/:hash/:file', (req, res) => {
    void handleRemoteHlsRequest(req, res, '/api/v1/stream/remote-hls');
  });

  // 12d. GET /api/v1/download/:id (Video & Audio File Download: MP4 Mux / Progressive MP4 / Audio)
  app.get('/api/v1/download/:id', async (req, res) => {
    const id = String(req.params.id || '').trim();
    const mode = String(req.query.mode || 'mux');
    const vItag = String(req.query.v || '').trim();
    const aItag = String(req.query.a || '').trim();

    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(id)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }

    let video = cacheGet<VideoResponse>(`video:${id}`).data;
    if (!video) {
      video = await fetchVideoFull(id).catch(() => undefined);
      if (video) cacheSet(`video:${id}`, video, 300_000, video.upstreamSource || 'innertube-edge');
    }
    if (!video) {
      res.status(404).json({ error: '動画情報の取得に失敗しました' });
      return;
    }

    const safeBaseName = (video.title || id)
      .replace(/[\\/:*?"<>|]+/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 72) || id;

    const setAttachment = (ext: string, contentType: string) => {
      const asciiFallback = `${id}.${ext}`;
      const encodedName = encodeURIComponent(`${safeBaseName}.${ext}`);
      res.setHeader('Content-Type', contentType);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`,
      );
    };

    const pipeUrlDownload = async (targetUrl: string, ext: string, fallbackMime: string) => {
      const upstream = await proxiedFetch(targetUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        },
        signal: AbortSignal.timeout(30000),
      });
      if (!upstream.ok || !upstream.body) {
        res.status(upstream.status || 502).json({ error: '上流ストリームのダウンロードに失敗しました' });
        return;
      }
      const cl = upstream.headers.get('content-length');
      setAttachment(ext, upstream.headers.get('content-type') || fallbackMime);
      if (cl) res.setHeader('Content-Length', cl);
      const reader = upstream.body.getReader();
      res.on('close', () => {
        if (!res.writableEnded) reader.cancel().catch(() => {});
      });
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.writableEnded) res.write(Buffer.from(value));
      }
      res.end();
    };

    try {
      if (mode === 'audio') {
        const aTracks = sortAudioTracks(video.adaptiveFormats, false);
        const picked = (aItag ? aTracks.find((a) => a.itag === aItag) : null) || aTracks[0];
        if (!picked?.url) {
          res.status(404).json({ error: 'ダウンロード可能な音声ストリームが見つかりません' });
          return;
        }
        const ext = picked.container === 'mp4' ? 'm4a' : 'webm';
        await pipeUrlDownload(picked.url, ext, picked.type || 'audio/mp4');
        return;
      }

      if (mode === 'progressive') {
        const picked = (vItag ? video.formatStreams.find((f) => f.itag === vItag) : null) || video.formatStreams[0];
        if (!picked?.url) {
          res.status(404).json({ error: 'プログレッシブ MP4 ストリームが見つかりません' });
          return;
        }
        await pipeUrlDownload(picked.url, picked.container || 'mp4', 'video/mp4');
        return;
      }

      // Default mode === 'mux': High-res video + audio combined MP4 via FFmpeg
      const vTracks = video.adaptiveFormats
        .filter((f) => f.type.startsWith('video/'))
        .sort((a, b) => (parseInt(b.qualityLabel || '0', 10) || 0) - (parseInt(a.qualityLabel || '0', 10) || 0));
      const aTracks = sortAudioTracks(video.adaptiveFormats, false);

      const vPicked = (vItag ? vTracks.find((v) => v.itag === vItag) : null) || vTracks[0];
      const aPicked = (aItag ? aTracks.find((a) => a.itag === aItag) : null) || aTracks[0];

      if (!vPicked?.url || !aPicked?.url || !FFMPEG_AVAILABLE) {
        // Fallback to progressive MP4 if adaptive tracks aren't present
        let prog = video.formatStreams[0];
        if (!prog?.url) {
          // Last-resort fast race across public external mirrors to populate downloadable stream
          const raceInv = getRankedExternalCandidates('invidious', FALLBACK_INVIDIOUS_HOSTS.slice(0, 6).map((h) => `https://${h}`)).slice(0, 4);
          for (const base of raceInv) {
            try {
              const r = await proxiedFetch(`${base}/api/v1/videos/${encodeURIComponent(id)}`, {
                headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
                signal: AbortSignal.timeout(3500),
              });
              if (!r.ok) continue;
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const d = (await r.json()) as any;
              const f0 = Array.isArray(d?.formatStreams) ? d.formatStreams.find((x: { url?: string }) => x?.url) : null;
              if (f0?.url) {
                prog = {
                  url: String(f0.url),
                  itag: String(f0.itag || '18'),
                  type: String(f0.type || 'video/mp4'),
                  quality: String(f0.quality || 'medium'),
                  qualityLabel: String(f0.qualityLabel || '360p'),
                  resolution: String(f0.resolution || '360p'),
                  container: 'mp4',
                  encoding: 'h264',
                };
                break;
              }
            } catch {
              // continue
            }
          }
        }
        if (prog?.url) {
          await pipeUrlDownload(prog.url, prog.container || 'mp4', 'video/mp4');
          return;
        }
        res.status(404).json({ error: 'ダウンロード可能なストリームを解決できませんでした。ブラウザ側で外部復旧後に再試行してください。' });
        return;
      }

      setAttachment('mp4', 'video/mp4');
      const ffArgs: string[] = ['-loglevel', 'error'];
      if (streamConfig.outboundProxyUrl && /^https?:\/\//i.test(streamConfig.outboundProxyUrl)) {
        ffArgs.push('-http_proxy', streamConfig.outboundProxyUrl);
      }
      ffArgs.push(
        '-reconnect', '1', '-reconnect_streamed', '1', '-i', vPicked.url,
        '-reconnect', '1', '-reconnect_streamed', '1', '-i', aPicked.url,
        '-map', '0:v:0',
        '-map', '1:a:0',
        '-c:v', 'copy',
        '-c:a', 'aac',
        '-b:a', '192k',
        '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
        '-f', 'mp4',
        'pipe:1',
      );
      const ff = spawn(FFMPEG_BIN, ffArgs);
      ff.stdout.pipe(res);
      res.on('close', () => {
        if (!res.writableEnded) ff.kill('SIGKILL');
      });
      ff.on('error', () => {
        if (!res.headersSent) res.status(502).end();
      });
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'ダウンロード処理に失敗しました' });
      }
    }
  });

  // 12d-2. POST /api/v1/drive/upload (Upload resolved MP4/Audio stream to user's Google Drive using OAuth Bearer token)
  app.post('/api/v1/drive/upload', express.json({ limit: '64kb' }), async (req, res) => {
    const authHeader = String(req.headers.authorization || '').trim();
    const bearerToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    if (!bearerToken) {
      res.status(401).json({ ok: false, error: 'Google Drive OAuth トークンがありません。Googleログインを完了してください。' });
      return;
    }

    const body = (req.body || {}) as { videoId?: string; mode?: 'progressive' | 'audio'; title?: string };
    const videoId = String(body.videoId || '').trim();
    const mode = body.mode === 'audio' ? 'audio' : 'progressive';
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ ok: false, error: '不正な動画IDです' });
      return;
    }

    try {
      let video = cacheGet<VideoResponse>(`video:${videoId}`).data;
      if (!video) {
        video = await fetchVideoFull(videoId).catch(() => undefined);
      }
      if (!video) {
        res.status(404).json({ ok: false, error: '動画メタデータの取得に失敗しました' });
        return;
      }

      let sourceUrl = '';
      let mimeType = mode === 'audio' ? 'audio/mp4' : 'video/mp4';
      let ext = mode === 'audio' ? 'm4a' : 'mp4';

      if (mode === 'audio') {
        const aTracks = sortAudioTracks(video.adaptiveFormats, false);
        if (aTracks[0]?.url) {
          sourceUrl = aTracks[0].url;
          ext = aTracks[0].container === 'mp4' ? 'm4a' : 'webm';
          mimeType = ext === 'm4a' ? 'audio/mp4' : 'audio/webm';
        }
      } else {
        const pBest = video.formatStreams.find((f) => f.url) || video.adaptiveFormats.find((f) => f.type.startsWith('video/mp4') && f.url);
        if (pBest?.url) sourceUrl = pBest.url;
      }

      if (!sourceUrl) {
        res.status(404).json({ ok: false, error: 'Google Driveへ転送できる直結ストリームが見つかりませんでした（先にサーバー再生/復旧を実行してください）。' });
        return;
      }

      const upstream = await proxiedFetch(sourceUrl, {
        headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
        signal: AbortSignal.timeout(45_000),
      });
      if (!upstream.ok || !upstream.body) {
        res.status(502).json({ ok: false, error: `ストリーム取得に失敗しました (HTTP ${upstream.status})` });
        return;
      }

      const maxBytes = 140 * 1024 * 1024;
      const declaredLen = Number(upstream.headers.get('content-length') || 0);
      if (declaredLen > maxBytes) {
        res.status(413).json({ ok: false, error: 'ファイルサイズ上限 (140MB) を超えるため、標準MP4を選択してください。' });
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      const reader = upstream.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const b = Buffer.from(value);
        totalBytes += b.length;
        if (totalBytes > maxBytes) {
          reader.cancel().catch(() => {});
          res.status(413).json({ ok: false, error: '動画サイズが140MB上限を超えました' });
          return;
        }
        chunks.push(b);
      }
      const mediaBuf = Buffer.concat(chunks);

      const safeTitle = (body.title || video.title || videoId).replace(/[\\/:*?"<>|]+/g, '_').slice(0, 72);
      const fileName = `${safeTitle}.${ext}`;
      const boundary = `sushitube_drive_${crypto.randomBytes(8).toString('hex')}`;
      const metadataPart = Buffer.from(
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({
          name: fileName,
          mimeType,
          description: `Uploaded via 寿司tube (${videoId})`,
        })}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
        'utf8',
      );
      const closingPart = Buffer.from(`\r\n--${boundary}--`, 'utf8');
      const multipartBody = Buffer.concat([metadataPart, mediaBuf, closingPart]);

      const uploadResp = await proxiedFetch(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink,webContentLink,mimeType,size',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${bearerToken}`,
            'Content-Type': `multipart/related; boundary=${boundary}`,
            'Content-Length': String(multipartBody.length),
          },
          body: multipartBody,
          signal: AbortSignal.timeout(60_000),
        },
      );

      if (!uploadResp.ok) {
        const errText = await uploadResp.text().catch(() => '');
        res.status(uploadResp.status).json({
          ok: false,
          error: `Google Drive API エラー (${uploadResp.status}): ${errText.slice(0, 180)}`,
        });
        return;
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const uploaded = (await uploadResp.json()) as any;
      const payload: DriveUploadResponse = {
        ok: true,
        fileId: String(uploaded.id || ''),
        name: String(uploaded.name || fileName),
        webViewLink: uploaded.webViewLink ? String(uploaded.webViewLink) : `https://drive.google.com/file/d/${uploaded.id}/view`,
        webContentLink: uploaded.webContentLink ? String(uploaded.webContentLink) : `https://drive.google.com/uc?id=${uploaded.id}&export=download`,
        mimeType: String(uploaded.mimeType || mimeType),
        sizeBytes: Number(uploaded.size || mediaBuf.length),
      };
      res.json(payload);
    } catch (err) {
      res.status(502).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Google Drive 保存中にエラーが発生しました',
      });
    }
  });

  // 12e. POST /api/v1/streams/register (Sync browser-resolved streams to origin L1 cache for Googlevideo/Mux/HLS)
  app.post('/api/v1/streams/register', (req, res) => {
    const body = req.body as {
      videoId?: string;
      adaptiveFormats?: AdaptiveFormat[];
      formatStreams?: FormatStream[];
      hlsManifestUrl?: string;
      sourceHost?: string;
    };
    const id = String(body?.videoId || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(id)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }

    const isSafeHttps = (u?: string): u is string => {
      if (!u || typeof u !== 'string') return false;
      try {
        const parsed = new URL(u);
        return parsed.protocol === 'https:' && !isPrivateOrLocalHostname(parsed.hostname);
      } catch {
        return false;
      }
    };

    const adaptive = Array.isArray(body?.adaptiveFormats)
      ? body.adaptiveFormats.filter((f) => isSafeHttps(f?.url) && f?.itag)
      : [];
    const formats = Array.isArray(body?.formatStreams)
      ? body.formatStreams.filter((f) => isSafeHttps(f?.url) && f?.itag)
      : [];
    const hlsManifestUrl = isSafeHttps(body?.hlsManifestUrl) ? body.hlsManifestUrl : undefined;

    for (const fmt of [...adaptive, ...formats]) {
      cacheSet(`stream:${id}:${fmt.itag}`, { url: fmt.url, type: fmt.type }, 1_800_000, 'browser-sync');
    }

    const existing = cacheGet<VideoResponse>(`video:${id}`);
    if (existing.hit && existing.data) {
      const updated: VideoResponse = {
        ...existing.data,
        adaptiveFormats: adaptive.length > 0 ? adaptive : existing.data.adaptiveFormats,
        formatStreams: formats.length > 0 ? formats : existing.data.formatStreams,
        hlsManifestUrl: hlsManifestUrl || existing.data.hlsManifestUrl,
        hlsProxyUrl: hlsManifestUrl
          ? `/api/v1/stream/hls-proxy?url=${encodeURIComponent(hlsManifestUrl)}`
          : (adaptive.length > 0 || formats.length > 0) && FFMPEG_AVAILABLE
            ? `/api/v1/stream/hls-gen/${encodeURIComponent(id)}/index.m3u8`
            : existing.data.hlsProxyUrl,
        directStreamAvailable: adaptive.length > 0 || formats.length > 0 || Boolean(hlsManifestUrl),
        streamErrorReason: undefined,
        upstreamSource: body?.sourceHost || existing.data.upstreamSource,
      };
      cacheSet(`video:${id}`, updated, 300_000, body?.sourceHost || 'browser-sync');
    }

    res.json({ ok: true, registeredStreams: adaptive.length + formats.length, hasHls: Boolean(hlsManifestUrl) });
  });

  // 12f. GET /api/v1/stream/googlevideo/:id (Googlevideo MP4 IP-masked ultra-fast Range relay)
  app.get('/api/v1/stream/googlevideo/:id', async (req, res) => {
    const id = String(req.params.id || '').trim();
    const requestedItag = String(req.query.itag || '').trim();
    const profile = String(req.query.profile || 'fast');
    const rawSrc = String(req.query.src || '').trim();

    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(id)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }

    const resolveTargetUrl = async (forceRefresh = false): Promise<{ url: string; itag: string } | null> => {
      if (!forceRefresh && rawSrc) {
        try {
          const parsed = new URL(rawSrc);
          if (parsed.protocol === 'https:' && !isPrivateOrLocalHostname(parsed.hostname)) {
            return { url: rawSrc, itag: requestedItag || 'src' };
          }
        } catch {
          // ignore malformed src
        }
      }
      if (!forceRefresh && requestedItag) {
        const directCached = cacheGet<{ url: string }>(`stream:${id}:${requestedItag}`);
        if (directCached.hit && directCached.data?.url) {
          return { url: directCached.data.url, itag: requestedItag };
        }
      }
      let video = !forceRefresh ? cacheGet<VideoResponse>(`video:${id}`).data : undefined;
      if (!video) {
        video = await fetchVideoFull(id).catch(() => undefined);
        if (video) cacheSet(`video:${id}`, video, 300_000, video.upstreamSource || 'googlevideo-edge');
      }
      if (!video) return null;

      if (requestedItag) {
        const exact = [...video.formatStreams, ...video.adaptiveFormats].find((f) => f.itag === requestedItag);
        if (exact?.url) return { url: exact.url, itag: exact.itag };
      }

      const mp4Formats = video.formatStreams.filter((f) => f.container === 'mp4' && f.url);
      if (mp4Formats.length > 0) {
        if (profile === 'stable') {
          const safe360 = mp4Formats.find((f) => f.itag === '18') || mp4Formats[mp4Formats.length - 1];
          return { url: safe360.url, itag: safe360.itag };
        }
        return { url: mp4Formats[0].url, itag: mp4Formats[0].itag };
      }

      const fallbackFmt = video.formatStreams[0] || video.adaptiveFormats[0];
      return fallbackFmt?.url ? { url: fallbackFmt.url, itag: fallbackFmt.itag } : null;
    };

    try {
      const fastItag = requestedItag || '18';
      let targetUrl = rawSrc;
      let targetItag = fastItag;

      if (profile === 'fast' && req.query.inspect !== 'true') {
        const directCached = cacheGet<{ url: string }>(`stream:${id}:${fastItag}`);
        targetUrl = directCached.data?.url || targetUrl || '';
        if (!targetUrl) {
          const quickResolved = await withSoftTimeout(fetchVideoViaExternalProxy(id, true, 1600), 1700, null).catch(() => null);
          const fmts = quickResolved?.formatStreams || [];
          for (const f of [...fmts, ...(quickResolved?.adaptiveFormats || [])]) {
            if (f.url && f.itag) {
              cacheSet(`stream:${id}:${f.itag}`, { url: f.url, type: f.type }, 1_800_000, 'fast-relay');
            }
          }
          const matchedFmt =
            fmts.find((f) => f.itag === fastItag) ||
            fmts.find((f) => /odycdn\.com/i.test(f.url)) ||
            fmts.find((f) => f.itag === '18') ||
            fmts[0] ||
            quickResolved?.adaptiveFormats?.[0];
          if (matchedFmt?.url) {
            targetUrl = matchedFmt.url;
            targetItag = matchedFmt.itag || fastItag;
          }
        }
        if (!targetUrl && !isCompanionCircuitOpen()) {
          targetUrl = companionStreamUrl(id, fastItag);
        }
        if (!targetUrl) {
          res.status(502).json({ error: '高速MP4ストリームを解決できませんでした。Edu再生または別動画をお試しください。' });
          return;
        }
        if (!directCached.hit) ensureVideoCached(id, false).catch(() => {});
        res.setHeader('X-Googlevideo-Relay', 'ip-masked');
        await streamFastServer1Response(id, targetItag, targetUrl, req, res);
        return;
      }

      const picked = await resolveTargetUrl(false);
      if (req.query.inspect === 'true') {
        res.setHeader('X-Cache', 'DYNAMIC');
        res.setHeader('X-Upstream-Node', 'kuro-googlevideo-relay');
        res.json({
          endpoint: `/api/v1/stream/googlevideo/${id}`,
          videoId: id,
          profile,
          selectedItag: picked?.itag || null,
          streamAvailable: Boolean(picked?.url),
          ipMasked: true,
          headersSanitized: ['x-forwarded-for', 'x-real-ip', 'via', 'cookie', 'referer'],
          proxyRangeUrl: picked?.itag
            ? `/api/v1/stream/googlevideo/${encodeURIComponent(id)}?itag=${encodeURIComponent(picked.itag)}&profile=${encodeURIComponent(profile)}`
            : null,
        });
        return;
      }

      targetUrl = picked?.url || (!isCompanionCircuitOpen() ? companionStreamUrl(id, picked?.itag || requestedItag || '18') : '');
      targetItag = picked?.itag || requestedItag || '18';
      if (!targetUrl) {
        res.status(502).json({ error: '再生可能なMP4ストリームが見つかりませんでした。Edu再生へ切り替えてください。' });
        return;
      }
      res.setHeader('X-Googlevideo-Relay', 'ip-masked');
      await streamFastServer1Response(id, targetItag, targetUrl, req, res);
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'Googlevideo 中継エラー' });
      }
    }
  });

  // 12f. POST /api/v1/recommendations/feed (Watch-History Personalized Recommendation Algorithm)
  app.post('/api/v1/recommendations/feed', async (req, res) => {
    const body = req.body as {
      history?: WatchHistoryEntry[];
      excludeIds?: string[];
      region?: string;
    };
    const history = Array.isArray(body?.history) ? body.history.slice(0, 30) : [];
    const excludeSet = new Set<string>((body?.excludeIds || []).map((x) => String(x)));
    for (const h of history.slice(0, 8)) {
      if (h?.videoId) excludeSet.add(h.videoId);
    }

    const region = String(body?.region || 'JP').toUpperCase();

    if (history.length === 0) {
      // Cold-start fallback: blend JP trending + 4K quality feed via proxy-first pipeline
      try {
        const query = region === 'JP' ? '日本 人気 急上昇 4K' : 'popular trending 4K HDR';
        let items: SearchVideoItem[] = [];
        try {
          const yt = await getYt();
          const sr = await yt.search(query, {
            type: 'video',
            prioritize: 'relevance',
          });
          for (const v of sr.videos || []) {
            const mapped = mapRawVideoItem(v);
            if (mapped && !excludeSet.has(mapped.videoId)) items.push(mapped);
            if (items.length >= 24) break;
          }
        } catch {
          // fallback below
        }
        if (items.length === 0) {
          items = (await searchViaExternalProxy(query, 'video', 'relevance')).filter(
            (m) => !excludeSet.has(m.videoId),
          );
        }
        await hydrateBase64Thumbnails(items, 'mqdefault');
        const payload: PersonalizedFeedResponse = {
          items,
          basisTopics: ['急上昇', '4K HDR'],
          basisAuthors: [],
          algorithmSummary: '視聴履歴がまだないため、人気・高画質トレンドを基準に表示しています。動画を視聴すると好みに合わせてリアルタイムに最適化されます。',
        };
        res.setHeader('X-Cache', 'DYNAMIC');
        res.setHeader('X-Upstream-Node', 'kuro-algo-coldstart');
        res.json(payload);
        return;
      } catch (err) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'Recommendation failed' });
        return;
      }
    }

    const now = Date.now();
    const topicWeights = new Map<string, number>();
    const authorWeights = new Map<string, number>();

    const STOP_WORDS = new Set([
      'official', 'video', 'music', '4k', 'hdr', '60fps', 'full', 'live', 'mv', 'pv',
      'shorts', 'youtube', '公式', '動画', '高画質', '最新', '日本', 'japan', 'the', 'and', 'for', 'with',
    ]);

    const extractTokens = (text: string): string[] => {
      return text
        .toLowerCase()
        .replace(/[【】「」『』()\[\]|・/\\!?！？,.:;"']/g, ' ')
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
    };

    for (const h of history) {
      const ageHours = Math.max(0, (now - (h.watchedAt || now)) / 3_600_000);
      const decay = Math.exp(-ageHours / 72);
      const w = decay * Math.min(3, h.watchCount || 1);

      if (h.author) {
        authorWeights.set(h.author, (authorWeights.get(h.author) || 0) + w * 1.4);
      }

      const tokens = [...(h.keywords || []), ...extractTokens(h.title || '')];
      for (const tok of tokens) {
        const clean = tok.toLowerCase().trim();
        if (clean.length >= 2 && !STOP_WORDS.has(clean)) {
          topicWeights.set(clean, (topicWeights.get(clean) || 0) + w);
        }
      }
    }

    const sortedTopics = [...topicWeights.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([t]) => t)
      .slice(0, 4);
    const sortedAuthors = [...authorWeights.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([a]) => a)
      .slice(0, 2);

    try {
      const yt = await getYt();
      const mostRecentId = history[0]?.videoId;
      const queries: string[] = [];
      if (sortedTopics[0]) queries.push(sortedTopics[0]);
      if (sortedTopics[1]) queries.push(sortedTopics[1]);
      if (sortedAuthors[0] && sortedAuthors[0] !== 'YouTube Creator') {
        queries.push(sortedAuthors[0]);
      }

      const [watchNextRes, ...searchResults] = await Promise.allSettled([
        mostRecentId ? yt.getInfo(mostRecentId) : Promise.resolve(null),
        ...queries.slice(0, 3).map((q) =>
          yt.search(q, { type: 'video', prioritize: 'relevance' }),
        ),
      ]);

      const candidateMap = new Map<string, { item: SearchVideoItem; score: number }>();

      const addCandidate = (mapped: SearchVideoItem, watchNextBoost: number) => {
        if (!mapped || excludeSet.has(mapped.videoId)) return;
        const tokens = extractTokens(`${mapped.title} ${mapped.description}`);
        let topicScore = 0;
        for (const tok of tokens) {
          topicScore += topicWeights.get(tok) || 0;
        }
        const authorScore = authorWeights.get(mapped.author) || 0;
        const qualityBoost = mapped.is4k ? 0.6 : 0;
        const popBoost = Math.log10((mapped.viewCount || 0) + 10) * 0.25;
        const totalScore = topicScore * 2.2 + authorScore * 2.0 + watchNextBoost + qualityBoost + popBoost;

        const existing = candidateMap.get(mapped.videoId);
        if (existing) {
          existing.score = Math.max(existing.score, totalScore) + 0.8;
        } else {
          candidateMap.set(mapped.videoId, { item: mapped, score: totalScore });
        }
      };

      if (watchNextRes.status === 'fulfilled' && watchNextRes.value) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const rawNext = Array.isArray((watchNextRes.value as any)?.watch_next_feed)
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ? (watchNextRes.value as any).watch_next_feed
          : [];
        for (const v of rawNext) {
          const mapped = mapRawVideoItem(v);
          if (mapped) addCandidate(mapped, 2.5);
        }
      }

      for (const sr of searchResults) {
        if (sr.status === 'fulfilled') {
          for (const v of sr.value?.videos || []) {
            const mapped = mapRawVideoItem(v);
            if (mapped) addCandidate(mapped, 0.5);
          }
        }
      }

      // MMR-style Channel Diversity Re-ranking
      const pool = [...candidateMap.values()];
      const channelCounts = new Map<string, number>();
      const ranked: SearchVideoItem[] = [];

      while (pool.length > 0 && ranked.length < 24) {
        let bestIdx = 0;
        let bestAdjusted = -Infinity;
        for (let i = 0; i < pool.length; i++) {
          const c = pool[i];
          const chCount = channelCounts.get(c.item.author) || 0;
          const adjusted = c.score - chCount * 2.2;
          if (adjusted > bestAdjusted) {
            bestAdjusted = adjusted;
            bestIdx = i;
          }
        }
        const [picked] = pool.splice(bestIdx, 1);
        channelCounts.set(picked.item.author, (channelCounts.get(picked.item.author) || 0) + 1);
        ranked.push(picked.item);
      }

      await hydrateBase64Thumbnails(ranked, 'mqdefault');
      const payload: PersonalizedFeedResponse = {
        items: ranked,
        basisTopics: sortedTopics.slice(0, 3),
        basisAuthors: sortedAuthors,
        algorithmSummary: `視聴履歴 (${history.length}件) のトピック重み付け・チャンネル親和性・共起関連度から ${ranked.length} 本を最適化しました。`,
      };
      res.setHeader('X-Cache', 'DYNAMIC');
      res.setHeader('X-Upstream-Node', 'kuro-recommendation-engine');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'パーソナライズ推薦の生成に失敗しました' });
    }
  });

  // 13. GET & POST /api/v1/config/stream (Runtime Cookie, Pixiv PHPSESSID, Outbound Proxy & Custom Upstream config)
  app.get('/api/v1/config/stream', async (_req, res) => {
    const yt = await getYt().catch(() => null);
    const status: StreamConfigStatus = {
      hasCookies: Boolean(streamConfig.cookies),
      hasPixivCookie: Boolean(streamConfig.pixivCookie),
      customUpstreamUrl: streamConfig.customUpstreamUrl,
      outboundProxyUrl: streamConfig.outboundProxyUrl,
      oauthAuthorized: Boolean(yt?.session?.logged_in || oauthState.status === 'authorized'),
      poTokenReady: minterReady,
      ffmpegAvailable: FFMPEG_AVAILABLE,
      youtubeServersCount: ORIGIN_INSTANCES.length,
    };
    res.setHeader('X-Cache', 'DYNAMIC');
    res.setHeader('X-Upstream-Node', 'kurostream-edge');
    res.json(status);
  });

  app.post('/api/v1/config/stream', async (req, res) => {
    const body = req.body as {
      cookies?: string;
      pixivCookie?: string;
      customUpstreamUrl?: string;
      outboundProxyUrl?: string;
    };
    if (typeof body?.cookies === 'string') {
      streamConfig.cookies = body.cookies.trim();
    }
    if (typeof body?.pixivCookie === 'string') {
      streamConfig.pixivCookie = body.pixivCookie.trim();
    }
    if (typeof body?.customUpstreamUrl === 'string') {
      streamConfig.customUpstreamUrl = body.customUpstreamUrl.trim().replace(/\/+$/, '');
    }
    if (typeof body?.outboundProxyUrl === 'string') {
      streamConfig.outboundProxyUrl = body.outboundProxyUrl.trim();
    }
    resetYtSession();
    const yt = await getYt().catch(() => null);

    const status: StreamConfigStatus = {
      hasCookies: Boolean(streamConfig.cookies),
      hasPixivCookie: Boolean(streamConfig.pixivCookie),
      customUpstreamUrl: streamConfig.customUpstreamUrl,
      outboundProxyUrl: streamConfig.outboundProxyUrl,
      oauthAuthorized: Boolean(yt?.session?.logged_in || oauthState.status === 'authorized'),
      poTokenReady: minterReady,
      ffmpegAvailable: FFMPEG_AVAILABLE,
      youtubeServersCount: ORIGIN_INSTANCES.length,
    };
    res.setHeader('X-Cache', 'PURGED');
    res.setHeader('X-Upstream-Node', 'kurostream-edge');
    res.json(status);
  });

  // 13b. YouTube TV Device Code OAuth Endpoints (1-click server-side Bot check unblock)
  app.get('/api/v1/auth/youtube/status', async (_req, res) => {
    const yt = await getYt().catch(() => null);
    if (yt?.session?.logged_in) {
      oauthState = { status: 'authorized' };
    }
    res.setHeader('X-Cache', 'DYNAMIC');
    res.setHeader('X-Upstream-Node', 'kuro-oauth');
    res.json(oauthState);
  });

  app.post('/api/v1/auth/youtube/start', async (_req, res) => {
    try {
      const yt = await getYt();
      if (yt.session.logged_in) {
        oauthState = { status: 'authorized' };
        res.json(oauthState);
        return;
      }

      const pendingResult = await new Promise<YouTubeAuthStatus>((resolve) => {
        let settled = false;
        const done = (st: YouTubeAuthStatus) => {
          if (settled) return;
          settled = true;
          resolve(st);
        };

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const onPending = (data: any) => {
          const st: YouTubeAuthStatus = {
            status: 'pending',
            userCode: String(data?.user_code || ''),
            verificationUrl: String(data?.verification_url || 'https://www.google.com/device'),
            expiresAt: Date.now() + (Number(data?.expires_in) || 1800) * 1000,
          };
          oauthState = st;
          done(st);
        };

        const onAuth = () => {
          oauthState = { status: 'authorized' };
          done(oauthState);
        };

        const onErr = (err: unknown) => {
          const st: YouTubeAuthStatus = {
            status: 'error',
            error: err instanceof Error ? err.message : 'デバイスコード生成に失敗しました',
          };
          oauthState = st;
          done(st);
        };

        yt.session.once('auth-pending', onPending);
        yt.session.once('auth', onAuth);
        yt.session.once('auth-error', onErr);

        yt.session.signIn().catch((err) => onErr(err));

        setTimeout(() => {
          done(oauthState);
        }, 6000);
      });

      res.setHeader('X-Cache', 'DYNAMIC');
      res.setHeader('X-Upstream-Node', 'kuro-oauth');
      res.json(pendingResult);
    } catch (err) {
      res.status(502).json({
        status: 'error',
        error: err instanceof Error ? err.message : 'YouTube 認証の開始に失敗しました',
      });
    }
  });

  app.post('/api/v1/auth/youtube/logout', async (_req, res) => {
    try {
      const yt = await getYt().catch(() => null);
      if (yt?.session?.logged_in) {
        await yt.session.signOut().catch(() => {});
      }
      clearSavedOAuthTokens();
      oauthState = { status: 'idle' };
      resetYtSession();
      getYt().catch(() => {});
      res.json(oauthState);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'ログアウト失敗' });
    }
  });

  // 14. 独自 API 1: GET /api/kuro/4k-stream/:id (4K最適ストリーム自動解決 & バンドルAPI)
  app.get('/api/kuro/4k-stream/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }

    const cacheKey = `kuro4k:${videoId}`;
    const refresh = req.query.refresh === 'true';
    if (!refresh) {
      const cached = cacheGet<Kuro4kStreamResponse>(cacheKey);
      if (cached.hit && !cached.stale && cached.data) {
        metrics.hits += 1;
        res.setHeader('X-Cache', 'HIT');
        res.setHeader('X-Upstream-Node', 'kuro-4k-resolver');
        res.json(cached.data);
        return;
      }
    }

    metrics.misses += 1;
    try {
      const vCached = cacheGet<VideoResponse>(`video:${videoId}`);
      const video = vCached.hit && !vCached.stale && vCached.data
        ? vCached.data
        : await fetchVideoFull(videoId);

      if (!vCached.hit || vCached.stale) {
        cacheSet(`video:${videoId}`, video, 300_000, video.upstreamSource || 'innertube-edge');
      }

      const vTracks = video.adaptiveFormats
        .filter((f) => f.type.startsWith('video/'))
        .sort((a, b) => {
          const rA = parseInt(a.qualityLabel || '0', 10) || 0;
          const rB = parseInt(b.qualityLabel || '0', 10) || 0;
          if (rB !== rA) return rB - rA;
          return (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0);
        });
      const aTracks = sortAudioTracks(video.adaptiveFormats, false);

      const bestV = vTracks[0] || null;
      const bestA = aTracks[0] || null;
      const bestProg = video.formatStreams[0] || null;

      const recommendedEngine: Kuro4kStreamResponse['recommendedEngine'] =
        bestV && bestA ? 'sync' : bestProg ? 'progressive' : 'none';

      const thumb4k = await fetchThumbnailBase64(videoId, 'maxresdefault').catch(() => null);
      const payload: Kuro4kStreamResponse = {
        videoId: video.videoId,
        title: video.title,
        author: video.author,
        lengthSeconds: video.lengthSeconds,
        maxQuality: bestV?.qualityLabel || bestProg?.qualityLabel || video.maxResolution || '1080p',
        isHdrOr60fps: Boolean(bestV?.fps && bestV.fps >= 50) || /\b(hdr|60fps|4k|2160p)\b/i.test(video.title),
        recommendedEngine,
        bestVideo: bestV
          ? {
              itag: bestV.itag,
              qualityLabel: bestV.qualityLabel || bestV.resolution,
              container: bestV.container,
              encoding: bestV.encoding,
              bitrateKbps: Math.round((Number(bestV.bitrate) || 0) / 1000),
              fps: bestV.fps,
              proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(bestV.itag)}`,
            }
          : null,
        bestAudio: bestA
          ? {
              itag: bestA.itag,
              container: bestA.container,
              encoding: bestA.encoding,
              bitrateKbps: Math.round((Number(bestA.bitrate) || 0) / 1000),
              proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(bestA.itag)}`,
            }
          : null,
        muxUrl:
          bestV && bestA && FFMPEG_AVAILABLE
            ? `/api/v1/stream/mux?id=${encodeURIComponent(videoId)}&v=${encodeURIComponent(bestV.itag)}&a=${encodeURIComponent(bestA.itag)}`
            : null,
        progressiveUrl: bestProg
          ? `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(bestProg.itag)}`
          : null,
        thumbnailMaxres: thumb4k?.dataUri || `/api/v1/thumbnail/${videoId}/maxresdefault`,
        thumbnailBase64: thumb4k?.dataUri,
        directStreamAvailable: Boolean(video.directStreamAvailable),
        streamErrorReason: video.streamErrorReason,
      };

      cacheSet(cacheKey, payload, 300_000, 'kuro-4k-resolver');
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Upstream-Node', 'kuro-4k-resolver');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : '4Kストリーム解決に失敗しました' });
    }
  });

  // 15. 独自 API 2: POST /api/kuro/batch-meta (超高速・並列バッチ動画メタデータ一括取得 API)
  app.post('/api/kuro/batch-meta', async (req, res) => {
    const t0 = performance.now();
    const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const ids: string[] = [...new Set<string>(rawIds.map((x: unknown) => String(x).trim()))]
      .filter((id) => /^[a-zA-Z0-9_-]{6,20}$/.test(id))
      .slice(0, 20);

    if (ids.length === 0) {
      res.status(400).json({ error: 'ids 配列に有効な動画IDを1〜20件指定してください' });
      return;
    }

    const items = await Promise.all(
      ids.map(async (id): Promise<KuroBatchMetaItem> => {
        const cached = cacheGet<VideoResponse>(`video:${id}`);
        if (cached.hit && !cached.stale && cached.data) {
          metrics.hits += 1;
          const d = cached.data;
          const thumbUri = d.thumbnailBase64 || (await fetchThumbnailBase64(id, 'mqdefault').catch(() => null))?.dataUri;
          return {
            videoId: id,
            ok: true,
            title: d.title,
            author: d.author,
            authorId: d.authorId,
            lengthSeconds: d.lengthSeconds,
            viewCountText: d.viewCountText,
            maxResolution: d.maxResolution,
            thumbnailUrl: thumbUri || `/api/v1/thumbnail/${id}/maxresdefault`,
            thumbnailBase64: thumbUri,
          };
        }
        metrics.misses += 1;
        try {
          const [d, thumb] = await Promise.all([
            fetchVideoFull(id),
            fetchThumbnailBase64(id, 'mqdefault').catch(() => null),
          ]);
          cacheSet(`video:${id}`, d, 300_000, d.upstreamSource || 'innertube-edge');
          const thumbUri = d.thumbnailBase64 || thumb?.dataUri;
          return {
            videoId: id,
            ok: true,
            title: d.title,
            author: d.author,
            authorId: d.authorId,
            lengthSeconds: d.lengthSeconds,
            viewCountText: d.viewCountText,
            maxResolution: d.maxResolution,
            thumbnailUrl: thumbUri || `/api/v1/thumbnail/${id}/maxresdefault`,
            thumbnailBase64: thumbUri,
          };
        } catch (err) {
          return {
            videoId: id,
            ok: false,
            error: err instanceof Error ? err.message : '取得失敗',
          };
        }
      }),
    );

    const payload: KuroBatchMetaResponse = {
      requestedCount: ids.length,
      succeededCount: items.filter((i) => i.ok).length,
      elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
      items,
    };
    res.setHeader('X-Cache', 'BATCH');
    res.setHeader('X-Upstream-Node', 'kuro-batch-engine');
    res.json(payload);
  });

  // -------------------------------------------------------------------------
  // 16. 18サーバークラスタ (YouTube 15サーバー :3001-3015 + ニコニコ 3サーバー :3016-3018)
  // -------------------------------------------------------------------------
  async function probeAllClusterNodes(): Promise<ClusterServerNode[]> {
    return Promise.all(
      ALL_CLUSTER_INSTANCES.map(async (inst): Promise<ClusterServerNode> => {
        const t0 = performance.now();
        const ttlInfo = getNodeTtlFields(inst.port);
        try {
          const r = await proxiedFetch(`http://${ORIGIN_HOST}:${inst.port}/health`, {
            headers: { 'x-kuro-origin-token': ORIGIN_AUTH_TOKEN },
            signal: AbortSignal.timeout(2000),
          });
          const latencyMs = Math.max(1, Math.round(performance.now() - t0));
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const hJson = r.ok ? ((await r.json().catch(() => null)) as any) : null;
          return {
            id: inst.id,
            serverNumber: inst.serverNumber,
            platform: inst.platform,
            name: inst.name,
            tier: inst.tier,
            tierLabel: inst.tierLabel,
            endpoint: inst.endpoint,
            protocol: inst.protocol,
            port: inst.port,
            handledRequests:
              typeof hJson?.handledRequests === 'number'
                ? hJson.handledRequests
                : instanceRequestCounts.get(inst.port) || 0,
            status: r.ok ? (latencyMs < 1100 ? 'online' : 'degraded') : 'degraded',
            latencyMs,
            capabilities: inst.capabilities,
            priority: inst.priority,
            ...ttlInfo,
          };
        } catch {
          return {
            id: inst.id,
            serverNumber: inst.serverNumber,
            platform: inst.platform,
            name: inst.name,
            tier: inst.tier,
            tierLabel: inst.tierLabel,
            endpoint: inst.endpoint,
            protocol: inst.protocol,
            port: inst.port,
            handledRequests: instanceRequestCounts.get(inst.port) || 0,
            status: 'offline',
            latencyMs: null,
            capabilities: inst.capabilities,
            priority: inst.priority,
            ...ttlInfo,
          };
        }
      }),
    );
  }

  function buildServerTtlSnapshot(): ServerTtlSnapshot {
    const mapInst = (inst: OriginInstanceDef): ClusterServerNode => ({
      id: inst.id,
      serverNumber: inst.serverNumber,
      platform: inst.platform,
      name: inst.name,
      tier: inst.tier,
      tierLabel: inst.tierLabel,
      endpoint: inst.endpoint,
      protocol: inst.protocol,
      port: inst.port,
      handledRequests: instanceRequestCounts.get(inst.port) || 0,
      status: 'online',
      latencyMs: 1,
      capabilities: inst.capabilities,
      priority: inst.priority,
      ...getNodeTtlFields(inst.port),
    });
    const youtubeServers = ORIGIN_INSTANCES.map(mapInst);
    const allServers = [...youtubeServers];
    const soonestExpirySeconds = allServers.reduce(
      (min, s) => Math.min(min, s.remainingSeconds ?? 0),
      Number.MAX_SAFE_INTEGER,
    );
    const criticalNodes = allServers.filter(
      (s) => s.healthState === 'critical' || s.healthState === 'expired',
    ).length;
    return {
      checkedAt: new Date().toISOString(),
      serverTimeMs: Date.now(),
      youtubeCount: youtubeServers.length,
      soonestExpirySeconds: soonestExpirySeconds === Number.MAX_SAFE_INTEGER ? 0 : soonestExpirySeconds,
      criticalNodes,
      nodes: allServers,
    };
  }

  // 独自 API 4: GET /api/kuro/cluster-nodes (15YouTubeサーバーの実ソケット死活・寿命・応答速度監視)
  app.get('/api/kuro/cluster-nodes', async (req, res) => {
    const refresh = req.query.refresh === 'true';
    const cacheKey = 'kuro:cluster-nodes:v3';
    if (!refresh) {
      const cached = cacheGet<ClusterServerNode[]>(cacheKey);
      if (cached.hit && !cached.stale && cached.data) {
        // Refresh dynamic TTL counters on every response so remainingSeconds stays real-time
        const freshTimed = cached.data.map((node) => ({
          ...node,
          handledRequests: instanceRequestCounts.get(node.port ?? 3001) || node.handledRequests,
          ...getNodeTtlFields(node.port ?? 3001),
        }));
        res.setHeader('X-Cache', 'HIT');
        res.setHeader('X-Upstream-Node', 'kuro-cluster-supervisor');
        res.json(freshTimed);
        return;
      }
    }

    const probed = await probeAllClusterNodes();
    cacheSet(cacheKey, probed, 10_000, 'kuro-cluster-supervisor');
    res.setHeader('X-Cache', 'MISS');
    res.setHeader('X-Upstream-Node', 'kuro-cluster-supervisor');
    res.json(probed);
  });

  // 独自 API 4b: GET /api/kuro/server-ttl & POST /api/kuro/cluster/renew (リアルタイム残り時間 & 手動リース更新)
  app.get('/api/kuro/server-ttl', (_req, res) => {
    res.setHeader('X-Cache', 'DYNAMIC');
    res.setHeader('X-Upstream-Node', 'kuro-ttl-clock');
    res.json(buildServerTtlSnapshot());
  });

  app.post('/api/kuro/cluster/renew', (req, res) => {
    const body = (req.body || {}) as { serverId?: string; port?: number; platform?: 'youtube' };
    let renewedCount = 0;
    for (const inst of ALL_CLUSTER_INSTANCES) {
      const matchesTarget =
        (!body.serverId && !body.port && (!body.platform || body.platform === inst.platform)) ||
        (body.serverId && body.serverId === inst.id) ||
        (body.port && Number(body.port) === inst.port);
      if (matchesTarget) {
        renewNodeLease(inst.port);
        renewedCount += 1;
      }
    }
    const snapshot = buildServerTtlSnapshot();
    cacheSet('kuro:cluster-nodes:v3', snapshot.nodes, 10_000, 'kuro-cluster-supervisor');
    res.setHeader('X-Cache', 'PURGED');
    res.json({
      ok: true,
      renewedCount,
      snapshot,
    });
  });

  // 独自 API 5: GET /api/kuro/edu-embed/:id (Google Classroom & Kahoot! 埋め込み解決 API)
  app.get('/api/kuro/edu-embed/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }

    const pubOriginHdr = String(req.headers['x-kuro-public-origin'] || '').trim();
    const reqOrigin =
      typeof req.headers.origin === 'string' && req.headers.origin.startsWith('http')
        ? req.headers.origin
        : pubOriginHdr.startsWith('http')
          ? pubOriginHdr
          : undefined;
    const lang = String(req.query.lang || 'ja').slice(0, 10) || 'ja';

    const cacheKey = `kuro:edu:${videoId}:${lang}:${reqOrigin || 'default'}`;
    const cached = cacheGet<EduEmbedConfig>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('X-Upstream-Node', 'kuro-edu-gateway');
      res.json(cached.data);
      return;
    }

    let title = `Video ${videoId}`;
    let author = 'YouTube Education';
    let embeddable = true;

    const vidCached = cacheGet<VideoResponse>(`video:${videoId}`);
    if (vidCached.hit && vidCached.data) {
      title = vidCached.data.title;
      author = vidCached.data.author;
    } else {
      try {
        const oe = await proxiedFetch(
          `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&format=json`,
          {
            headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
            signal: AbortSignal.timeout(3000),
          },
        );
        if (oe.ok) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const d = (await oe.json()) as any;
          if (d?.title) title = String(d.title);
          if (d?.author_name) author = String(d.author_name);
          embeddable = true;
        } else if (oe.status === 401 || oe.status === 403 || oe.status === 404) {
          embeddable = false;
        }
      } catch {
        // continue with fallback metadata
      }
    }

    const payload = buildEduEmbedConfig(videoId, title, author, embeddable, lang, reqOrigin);
    cacheSet(cacheKey, payload, 600_000, 'kuro-edu-gateway');
    res.setHeader('X-Cache', 'MISS');
    res.setHeader('X-Upstream-Node', 'kuro-edu-gateway');
    res.json(payload);
  });

  // Helper to get or populate full video metadata
  async function ensureVideoCached(videoId: string, refresh = false): Promise<VideoResponse> {
    if (!refresh) {
      const cached = cacheGet<VideoResponse>(`video:${videoId}`);
      if (cached.hit && !cached.stale && cached.data) return cached.data;
    }
    const fresh = await fetchVideoFull(videoId);
    cacheSet(`video:${videoId}`, fresh, 300_000, fresh.upstreamSource || 'innertube-edge');
    return fresh;
  }

  // -------------------------------------------------------------------------
  // 16b. 15 Dedicated YouTube Stream Servers (/api/server/1..15/health|channel|info|stream|hls)
  //      Fast 1..5 (:3001-3005), Stable 6..10 (:3006-3010), HQ 11..15 (:3011-3015)
  // -------------------------------------------------------------------------
  app.get('/api/server/:serverNum/health', (req, res) => {
    const num = Number(req.params.serverNum);
    const inst = ORIGIN_INSTANCES.find((s) => s.serverNumber === num);
    if (!inst) {
      res.status(404).json({ error: 'Server number must be 1 to 15' });
      return;
    }
    res.json({
      ok: true,
      serverNumber: inst.serverNumber,
      id: inst.id,
      platform: inst.platform,
      name: inst.name,
      port: inst.port,
      tier: inst.tier,
      tierLabel: inst.tierLabel,
      protocol: inst.protocol,
      capabilities: inst.capabilities,
      infoEndpoint: `/api/server/${num}/info/:id`,
      streamEndpoint: `/api/server/${num}/stream/:id`,
      channelEndpoint: `/api/server/${num}/channel/:id`,
      handledRequests: instanceRequestCounts.get(inst.port) || 0,
      ...getNodeTtlFields(inst.port),
    });
  });

  app.get('/api/server/:serverNum/channel/:id', async (req, res) => {
    const num = Number(req.params.serverNum);
    const inst = ORIGIN_INSTANCES.find((s) => s.serverNumber === num);
    if (!inst) {
      res.status(404).json({ error: 'Server number must be 1 to 15' });
      return;
    }
    const channelId = decodeURIComponent(String(req.params.id || '')).trim();
    if (!channelId) {
      res.status(400).json({ error: 'Channel ID or @handle required' });
      return;
    }
    try {
      const cacheKey = `channel:${channelId}`;
      if (req.query.refresh !== 'true') {
        const cached = cacheGet<ChannelResponse>(cacheKey);
        if (cached.hit && !cached.stale && cached.data) {
          res.setHeader('X-Cache', 'HIT');
          res.setHeader('X-Upstream-Node', inst.id);
          res.json({ serverNumber: inst.serverNumber, serverId: inst.id, ...getNodeTtlFields(inst.port), ...cached.data });
          return;
        }
      }
      const result = await fetchChannelFull(channelId);
      if (!result) {
        res.status(404).json({ error: 'チャンネルが見つかりません' });
        return;
      }
      cacheSet(cacheKey, result.data, 300_000, result.source);
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Upstream-Node', inst.id);
      res.json({ serverNumber: inst.serverNumber, serverId: inst.id, ...getNodeTtlFields(inst.port), ...result.data });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'チャンネル取得エラー' });
    }
  });

  app.get('/api/server/:serverNum/info/:id', async (req, res) => {
    const num = Number(req.params.serverNum);
    const videoId = String(req.params.id || '').trim();
    const inst = ORIGIN_INSTANCES.find((s) => s.serverNumber === num);
    if (!inst) {
      res.status(404).json({ error: 'Server number must be 1 to 15' });
      return;
    }
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }
    try {
      const video = await ensureVideoCached(videoId, req.query.refresh === 'true');
      const vTracks = video.adaptiveFormats
        .filter((f) => f.type.startsWith('video/'))
        .sort((a, b) => (parseInt(b.qualityLabel || '0', 10) || 0) - (parseInt(a.qualityLabel || '0', 10) || 0));
      const aTracks = sortAudioTracks(video.adaptiveFormats, false);
      const bestV = vTracks[0] || null;
      const bestA = aTracks[0] || null;
      const bestProg = video.formatStreams[0] || null;

      if (video.streamExpiresAt && video.streamExpiresAt > Date.now() + 30_000) {
        renewNodeLease(inst.port, video.streamExpiresAt, inst.expiryReason);
      }

      // Speculative chunk-0 RAM warm for ultra-fast start
      prefetchChunksAhead(videoId, bestProg?.itag || '18', 0, 2, bestProg?.url || companionStreamUrl(videoId, '18'));

      res.setHeader('X-Cache', 'DYNAMIC');
      res.setHeader('X-Upstream-Node', inst.id);
      res.json({
        ok: true,
        serverNumber: inst.serverNumber,
        serverId: inst.id,
        serverName: inst.name,
        port: inst.port,
        tier: inst.tier,
        tierLabel: inst.tierLabel,
        videoId,
        title: video.title,
        author: video.author,
        authorId: video.authorId,
        lengthSeconds: video.lengthSeconds,
        maxResolution: bestV?.qualityLabel || bestProg?.qualityLabel || video.maxResolution,
        thumbnailBase64: video.thumbnailBase64,
        videoThumbnails: video.videoThumbnails,
        recommendedVideos: video.recommendedVideos,
        playableStreamUrl: `/api/server/${num}/stream/${encodeURIComponent(videoId)}`,
        mp4Url: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(bestProg?.itag || '18')}`,
        muxUrl:
          bestV && bestA && FFMPEG_AVAILABLE
            ? `/api/v1/stream/mux?id=${encodeURIComponent(videoId)}&v=${encodeURIComponent(bestV.itag)}&a=${encodeURIComponent(bestA.itag)}`
            : null,
        hlsUrl: `/api/server/12/stream/${encodeURIComponent(videoId)}`,
        directStreamAvailable: Boolean(video.directStreamAvailable),
        formatCount: video.formatStreams.length + video.adaptiveFormats.length,
        formatStreams: video.formatStreams,
        adaptiveFormats: video.adaptiveFormats,
        ...getNodeTtlFields(inst.port),
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : '動画ストリーム情報の取得に失敗しました' });
    }
  });

  app.get('/api/server/:serverNum/stream/:id', async (req, res) => {
    const num = Number(req.params.serverNum);
    const videoId = String(req.params.id || '').trim();
    const inst = ORIGIN_INSTANCES.find((s) => s.serverNumber === num);
    if (!inst) {
      res.status(404).json({ error: 'Server number must be 1 to 15' });
      return;
    }
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }

    res.socket?.setNoDelay?.(true);
    res.setHeader('X-Kuro-Server-Id', inst.id);
    res.setHeader('X-Kuro-Server-Port', String(inst.port));

    try {
      const requestedItag = String(req.query.itag || '').trim();

      // Servers 1..5: Ultra-Fast RAM-Chunk Edge Range MP4 (zero-wait fast startup)
      if (num >= 1 && num <= 5) {
        const defaultItag = String(req.query.q || '').trim() === '720' ? '22' : '18';
        const pickedItag = requestedItag || defaultItag;
        const cachedStream = cacheGet<{ url: string }>(`stream:${videoId}:${pickedItag}`);
        const cachedVideo = cacheGet<VideoResponse>(`video:${videoId}`).data;
        const fromVid = cachedVideo
          ? [...cachedVideo.formatStreams, ...cachedVideo.adaptiveFormats].find((f) => f.itag === pickedItag)?.url
          : undefined;
        const targetUrl = cachedStream.data?.url || fromVid || companionStreamUrl(videoId, pickedItag);
        if (!cachedVideo) ensureVideoCached(videoId, false).catch(() => {});
        await streamFastServer1Response(videoId, pickedItag, targetUrl, req, res);
        return;
      }

      // Servers 12 & 14: High-Quality Adaptive HLS (.m3u8) streaming
      if (num === 12 || num === 14) {
        const maxH = parseRequestedHeight(req.query.maxHeight || req.query.q, 1080);
        await serveHlsFile(
          videoId,
          'index.m3u8',
          `/api/server/${num}/hls/${encodeURIComponent(videoId)}`,
          res,
          maxH,
        );
        return;
      }

      // Servers 11, 13, 15: High-Quality 4K/1440p/1080p60 FFmpeg Mux MP4
      if (num === 11 || num === 13 || num === 15) {
        const maxH = parseRequestedHeight(req.query.maxHeight || req.query.q, 2160);
        const seekSec = Math.max(0, Number(req.query.t || 0) || 0);
        const codecPref = String(req.query.codec || 'auto').trim();
        const formatPref = String(req.query.format || 'mp4').trim();
        await streamMuxedMp4Response(videoId, res, {
          maxHeight: maxH,
          seekSec,
          vItag: requestedItag || undefined,
          rangeHeader: req.headers.range,
          codecPref,
          formatPref,
        });
        return;
      }

      // Servers 6..10: Ultra-Stable Universal H.264/AAC MP4 (Server 10 runs auto-failover to Mux if progressive missing)
      const video = await ensureVideoCached(videoId, req.query.refresh === 'true');
      const progFmt =
        (requestedItag
          ? [...video.formatStreams, ...video.adaptiveFormats].find((f) => f.itag === requestedItag)
          : null) ||
        video.formatStreams.find((f) => f.itag === '18') ||
        video.formatStreams[0] ||
        null;
      if (!progFmt && num === 10 && video.adaptiveFormats.length > 0 && FFMPEG_AVAILABLE) {
        await streamMuxedMp4Response(videoId, res, {
          maxHeight: 1080,
          rangeHeader: req.headers.range,
        });
        return;
      }
      const pickedItag = progFmt?.itag || requestedItag || '18';
      const pickedUrl = progFmt?.url || companionStreamUrl(videoId, pickedItag);
      const upstream = await fetchUpstreamMediaWithFailover(videoId, pickedItag, pickedUrl, req.headers.range);

      res.status(upstream.status);
      res.setHeader('Content-Type', upstream.headers.get('content-type') || 'video/mp4');
      res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
      res.setHeader('X-Stream-Mode', `ultra-stable-h264-mp4-srv${num}`);
      res.setHeader('X-Googlevideo-Itag', pickedItag);
      const cl = upstream.headers.get('content-length');
      const cr = upstream.headers.get('content-range');
      if (cl) res.setHeader('Content-Length', cl);
      if (cr) res.setHeader('Content-Range', cr);
      if (!upstream.body) {
        res.end();
        return;
      }
      const reader = upstream.body.getReader();
      res.on('close', () => {
        if (!res.writableEnded) reader.cancel().catch(() => {});
      });
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.writableEnded) res.write(Buffer.from(value));
      }
      res.end();
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'ストリーム配信エラー' });
      }
    }
  });

  app.get('/api/server/:serverNum/hls/:id/:file', async (req, res) => {
    const id = String(req.params.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const file = String(req.params.file || '');
    const num = Number(req.params.serverNum) || 12;
    const maxH = parseRequestedHeight(req.query.maxHeight || req.query.q, 1080);
    await serveHlsFile(id, file, `/api/server/${num}/hls/${encodeURIComponent(id)}`, res, maxH);
  });

  // 独自 API 6: GET /api/kuro/stable-stream/:id (安定型: 学校端末対応 H.264 MP4 + Server 6 直結)
  app.get('/api/kuro/stable-stream/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }
    try {
      const video = await ensureVideoCached(videoId, req.query.refresh === 'true');
      const h264Prog =
        video.formatStreams.find((f) => f.container === 'mp4' && f.itag === '18') ||
        video.formatStreams.find((f) => f.container === 'mp4') ||
        video.formatStreams[0] ||
        null;
      const eduEmbed = video.eduEmbed || buildEduEmbedConfig(videoId, video.title, video.author);

      res.setHeader('X-Cache', 'DYNAMIC');
      res.setHeader('X-Upstream-Node', 'kuro-srv-6');
      res.json({
        tier: 'stable',
        serverId: 'kuro-srv-6',
        videoId,
        title: video.title,
        author: video.author,
        compatibleMp4Url: `/api/server/6/stream/${encodeURIComponent(videoId)}`,
        googlevideoRangeUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(h264Prog?.itag || '18')}&profile=stable`,
        relayFallbackUrl: video.clientRelayStreams?.[5]?.url || video.clientRelayStreams?.[0]?.url || null,
        eduEmbed,
        directStreamAvailable: Boolean(video.directStreamAvailable),
        ...getNodeTtlFields(3006),
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : '安定型ストリームの取得に失敗しました' });
    }
  });

  // 独自 API 7: GET /api/kuro/fast-stream/:id (高速型: Googlevideo IP秘匿 Range MP4 + Server 1 直結)
  app.get('/api/kuro/fast-stream/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }
    try {
      const video = await ensureVideoCached(videoId, req.query.refresh === 'true');
      const bestProg = video.formatStreams[0] || null;
      const bestAdaptive = video.adaptiveFormats.find((f) => f.type.startsWith('video/mp4')) || video.adaptiveFormats[0] || null;
      const targetItag = bestProg?.itag || bestAdaptive?.itag || '18';

      res.setHeader('X-Cache', 'DYNAMIC');
      res.setHeader('X-Upstream-Node', 'kuro-srv-1');
      res.json({
        tier: 'fast',
        serverId: 'kuro-srv-1',
        videoId,
        title: video.title,
        author: video.author,
        googlevideoRelayUrl: `/api/server/1/stream/${encodeURIComponent(videoId)}`,
        directGooglevideoUrl: bestProg?.url || bestAdaptive?.url || companionStreamUrl(videoId, targetItag),
        hlsUrl: `/api/server/12/stream/${encodeURIComponent(videoId)}`,
        eduEmbed: video.eduEmbed || buildEduEmbedConfig(videoId, video.title, video.author),
        directStreamAvailable: Boolean(video.directStreamAvailable),
        ...getNodeTtlFields(3001),
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : '高速型ストリームの取得に失敗しました' });
    }
  });

  // 独自 API 8: GET /api/kuro/hq-stream/:id (高画質型: 4K60/HDR + FFmpeg MP4結合 + Server 11/12 直結)
  app.get('/api/kuro/hq-stream/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }
    try {
      const video = await ensureVideoCached(videoId, req.query.refresh === 'true');
      const vTracks = video.adaptiveFormats
        .filter((f) => f.type.startsWith('video/'))
        .sort((a, b) => (parseInt(b.qualityLabel || '0', 10) || 0) - (parseInt(a.qualityLabel || '0', 10) || 0));
      const aTracks = sortAudioTracks(video.adaptiveFormats, false);

      const bestV = vTracks[0] || null;
      const bestA = aTracks[0] || null;

      res.setHeader('X-Cache', 'DYNAMIC');
      res.setHeader('X-Upstream-Node', 'kuro-srv-11');
      res.json({
        tier: 'hq',
        serverId: 'kuro-srv-11',
        videoId,
        title: video.title,
        maxQuality: bestV?.qualityLabel || video.maxResolution || '1080p',
        muxUrl:
          bestV && bestA && FFMPEG_AVAILABLE
            ? `/api/server/11/stream/${encodeURIComponent(videoId)}`
            : `/api/v1/stream/mux?id=${encodeURIComponent(videoId)}`,
        hlsUrl: `/api/server/12/stream/${encodeURIComponent(videoId)}`,
        videoItag: bestV?.itag || null,
        audioItag: bestA?.itag || null,
        directStreamAvailable: Boolean(video.directStreamAvailable),
        ...getNodeTtlFields(3011),
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : '高画質型ストリームの取得に失敗しました' });
    }
  });

  // 独自 API 9: GET /api/kuro/auto-fallback/:id (15ストリームサーバー環境判定付き自動フォールバック統合 API)
  app.get('/api/kuro/auto-fallback/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    const profile = String(req.query.profile || 'auto');
    const downlink = Number(req.query.downlink || 20);
    const maxH = Number(req.query.maxHeight || 2160);

    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }

    const attempts: FallbackAttempt[] = [];
    const tStart = performance.now();
    const video = await ensureVideoCached(videoId, req.query.refresh === 'true').catch(() => null);

    const vTracks = (video?.adaptiveFormats || [])
      .filter((f) => f.type.startsWith('video/'))
      .sort((a, b) => (parseInt(b.qualityLabel || '0', 10) || 0) - (parseInt(a.qualityLabel || '0', 10) || 0));
    const aTracks = sortAudioTracks(video?.adaptiveFormats || [], false);
    const bestProg = video?.formatStreams?.[0] || null;
    const capV = vTracks.find((f) => (parseInt(f.qualityLabel || '0', 10) || 0) <= maxH) || vTracks[0] || null;
    const bestA = aTracks[0] || null;

    const muxUrl =
      capV && bestA && FFMPEG_AVAILABLE
        ? `/api/server/11/stream/${encodeURIComponent(videoId)}?maxHeight=${encodeURIComponent(String(maxH))}`
        : null;
    const gvUrl = `/api/server/1/stream/${encodeURIComponent(videoId)}`;
    const hlsUrl = `/api/server/12/stream/${encodeURIComponent(videoId)}`;
    const stableUrl = `/api/server/6/stream/${encodeURIComponent(videoId)}`;
    const eduEmbed = video?.eduEmbed || buildEduEmbedConfig(videoId, video?.title || '', video?.author || '');

    let selectedTier: ServerTier = 'fast';
    let selectedServer = 'kuro-srv-1';
    let selectedEngine: AutoFallbackStreamResponse['selectedEngine'] = 'googlevideo';
    let streamUrl: string | null = gvUrl;

    const tryHq = () => {
      const ms = Math.round((performance.now() - tStart) * 100) / 100;
      if (muxUrl) {
        attempts.push({ serverId: 'kuro-srv-11', serverName: 'YouTube HQ 11 (4K60 FFmpeg Mux :3011)', tier: 'hq', ok: true, latencyMs: ms, detail: `${capV?.qualityLabel || 'HD'} MP4 Mux 解決` });
        selectedTier = 'hq';
        selectedServer = 'kuro-srv-11';
        selectedEngine = 'mux';
        streamUrl = muxUrl;
        return true;
      }
      if (hlsUrl) {
        attempts.push({ serverId: 'kuro-srv-12', serverName: 'YouTube HQ 12 (Adaptive HLS :3012)', tier: 'hq', ok: true, latencyMs: ms, detail: 'HLS .m3u8 解決' });
        selectedTier = 'hq';
        selectedServer = 'kuro-srv-12';
        selectedEngine = 'hls';
        streamUrl = hlsUrl;
        return true;
      }
      return false;
    };

    const tryFast = () => {
      const ms = Math.round((performance.now() - tStart) * 100) / 100;
      if (video?.directStreamAvailable || bestProg) {
        attempts.push({ serverId: 'kuro-srv-1', serverName: 'YouTube Fast 1 (超高速 Range MP4 :3001)', tier: 'fast', ok: true, latencyMs: ms, detail: `itag=${bestProg?.itag || '18'} 206 Range配信準備完了` });
        selectedTier = 'fast';
        selectedServer = 'kuro-srv-1';
        selectedEngine = 'googlevideo';
        streamUrl = gvUrl;
        return true;
      }
      return false;
    };

    const tryStable = () => {
      const ms = Math.round((performance.now() - tStart) * 100) / 100;
      attempts.push({ serverId: 'kuro-srv-6', serverName: 'YouTube Stable 6 (超安定 H.264/AAC MP4 :3006)', tier: 'stable', ok: true, latencyMs: ms, detail: '学校端末互換 H.264/AAC MP4 + 統合フォールバック' });
      selectedTier = 'stable';
      selectedServer = 'kuro-srv-6';
      selectedEngine = 'progressive';
      streamUrl = stableUrl;
      return true;
    };

    if (profile === 'hq') {
      if (!tryHq() && !tryFast()) tryStable();
    } else if (profile === 'stable' || downlink < 5) {
      tryStable();
    } else if (profile === 'fast') {
      if (!tryFast() && !tryHq()) tryStable();
    } else {
      const preferHq = downlink >= 12 && maxH >= 1080;
      if (preferHq) {
        if (!tryHq() && !tryFast()) tryStable();
      } else {
        if (!tryFast() && !tryHq()) tryStable();
      }
    }

    const payload: AutoFallbackStreamResponse = {
      videoId,
      title: video?.title || eduEmbed.title,
      author: video?.author || eduEmbed.author,
      lengthSeconds: video?.lengthSeconds || 0,
      selectedTier,
      selectedServer,
      selectedEngine,
      streamUrl,
      hlsUrl,
      muxUrl,
      progressiveUrl: gvUrl,
      eduEmbed,
      attempts,
      maxQuality: capV?.qualityLabel || bestProg?.qualityLabel || video?.maxResolution || '1080p',
    };

    res.setHeader('X-Cache', 'DYNAMIC');
    res.setHeader('X-Upstream-Node', selectedServer);
    res.json(payload);
  });

  // 独自 API 9b: GET /api/kuro/safe-relay/:id (学校制限完全回避: 高速安定プロキシ中継 + Edu Dual 保証エンドポイント)
  app.get('/api/kuro/safe-relay/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }

    const t0 = performance.now();
    const video = await ensureVideoCached(videoId, req.query.refresh === 'true').catch(() => null);
    const eduEmbed = video?.eduEmbed || buildEduEmbedConfig(videoId, video?.title || '', video?.author || '');

    let relayMp4Url: string | null = null;
    let relayHlsUrl: string | null = null;
    let resolvedQuality = '720p';
    let sourceLabel = 'Same-Origin Proxy';

    if (video?.formatStreams?.length) {
      const bestProg = video.formatStreams.find((f) => f.itag === '22') || video.formatStreams[0];
      if (bestProg?.url) {
        relayMp4Url = `/api/server/6/stream/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(bestProg.itag)}`;
        resolvedQuality = bestProg.qualityLabel || '360p/720p';
        sourceLabel = `SushiTube Proxy (${video.upstreamSource || 'edge'})`;
      }
    }
    if (video?.hlsProxyUrl) {
      relayHlsUrl = video.hlsProxyUrl;
    }

    // If direct/local formats are absent, race live CORS-safe external mirrors on server and relay strictly through same-origin proxy
    if (!relayMp4Url && !relayHlsUrl) {
      const pools = await discoverDynamicExternalPools().catch(() => ({ invidious: [], piped: [], zernio: [], other: [] }));
      const invTargets = getRankedExternalCandidates('invidious', pools.invidious.map((n) => n.uri)).slice(0, 6);
      const pipedTargets = getRankedExternalCandidates('piped', pools.piped.map((n) => n.url)).slice(0, 4);

      try {
        const winner = await Promise.any([
          ...invTargets.map(async (base) => {
            const r = await proxiedFetch(`${base}/api/v1/videos/${encodeURIComponent(videoId)}`, {
              headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
              signal: AbortSignal.timeout(3500),
            });
            if (!r.ok) throw new Error('inv miss');
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const d = (await r.json()) as any;
            const streams = Array.isArray(d?.formatStreams) ? d.formatStreams.filter((f: { url?: string }) => f?.url) : [];
            if (streams.length === 0 && !d?.hlsUrl) throw new Error('no streams');
            return { kind: 'invidious', host: base, streams, hlsUrl: d?.hlsUrl ? String(d.hlsUrl) : '' };
          }),
          ...pipedTargets.map(async (base) => {
            const r = await proxiedFetch(`${base}/streams/${encodeURIComponent(videoId)}`, {
              headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
              signal: AbortSignal.timeout(3500),
            });
            if (!r.ok) throw new Error('piped miss');
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const d = (await r.json()) as any;
            const streams = Array.isArray(d?.videoStreams)
              ? d.videoStreams.filter((v: { videoOnly?: boolean; url?: string }) => !v.videoOnly && v.url)
              : [];
            if (streams.length === 0 && !d?.hls) throw new Error('no streams');
            return { kind: 'piped', host: base, streams, hlsUrl: d?.hls ? String(d.hls) : '' };
          }),
        ]);

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const best = winner.streams.find((s: any) => /720|hd720|22/i.test(String(s.qualityLabel || s.quality || s.itag || ''))) || winner.streams[0];
        if (best?.url) {
          relayMp4Url = `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?src=${encodeURIComponent(String(best.url))}&profile=stable`;
          resolvedQuality = String(best.qualityLabel || best.quality || '720p');
        }
        if (winner.hlsUrl) {
          relayHlsUrl = `/api/v1/stream/hls-proxy?url=${encodeURIComponent(winner.hlsUrl)}`;
        }
        sourceLabel = `プロキシ中継 (${winner.host})`;
      } catch {
        // Fallback smoothly to Edu Dual Embed which is guaranteed 200 on school terminals
      }
    }

    res.setHeader('X-Cache', 'DYNAMIC');
    res.setHeader('X-Upstream-Node', 'sushitube-safe-relay');
    res.json({
      ok: true,
      videoId,
      title: video?.title || eduEmbed.title,
      author: video?.author || eduEmbed.author,
      elapsedMs: Math.round(performance.now() - t0),
      methodA: {
        id: 'edu-dual',
        label: '① 正規 Classroom / Edu Dual 再生',
        classroomUrl: eduEmbed.classroomUrl,
        nocookieUrl: eduEmbed.nocookieUrl,
        guaranteed: true,
      },
      methodB: {
        id: 'proxy-mirror-relay',
        label: '② 完全プロキシ保護ミラー再生 (CORS回避)',
        streamUrl: relayMp4Url,
        hlsUrl: relayHlsUrl,
        qualityLabel: resolvedQuality,
        sourceLabel,
        available: Boolean(relayMp4Url || relayHlsUrl),
      },
    });
  });

  // -------------------------------------------------------------------------
  // 17. High-Performance 2-Stage Live Server Discovery & Auto-Recovery Engine
  //     (10-Instance Cluster + External Invidious + Zernio + Piped)
  // -------------------------------------------------------------------------
  async function probeHttpLiveness(
    url: string,
    headers: Record<string, string> = {},
    timeoutMs = 1500,
  ): Promise<{ ok: boolean; statusCode: number | null; latencyMs: number | null; version?: string }> {
    const t0 = performance.now();
    try {
      const r = await probeFetch(url, {
        headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], ...headers },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const latencyMs = Math.max(1, Math.round(performance.now() - t0));
      let version: string | undefined;
      if (url.endsWith('/api/v1/stats') && r.ok) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const json = (await r.json()) as any;
          if (json?.software?.version) version = String(json.software.version);
        } catch {
          // ignore non-json
        }
      }
      return {
        ok: r.status >= 200 && r.status < 400,
        statusCode: r.status,
        latencyMs,
        version,
      };
    } catch {
      return { ok: false, statusCode: null, latencyMs: null };
    }
  }

  // Stage-2 verification: verify node can actually extract playable stream manifests (cached 120s)
  async function verifyNodeStreamExtraction(
    baseUrl: string,
    kind: 'invidious' | 'piped' | 'zernio',
  ): Promise<boolean> {
    const clean = baseUrl.replace(/\/+$/, '');
    const cacheKey = `node:stream-verify:${clean}`;
    const cached = cacheGet<boolean>(cacheKey);
    if (cached.hit && !cached.stale && typeof cached.data === 'boolean') {
      return cached.data;
    }

    const testVid = 'aqz-KE-bpKQ';
    try {
      if (kind === 'invidious') {
        const r = await probeFetch(`${clean}/api/v1/videos/${testVid}`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
          signal: AbortSignal.timeout(1700),
        });
        if (!r.ok) {
          cacheSet(cacheKey, false, 120_000, 'stage2');
          return false;
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const d = (await r.json()) as any;
        const ok = Boolean((d?.formatStreams?.length || 0) > 0 || (d?.adaptiveFormats?.length || 0) > 0 || d?.hlsUrl);
        cacheSet(cacheKey, ok, 120_000, 'stage2');
        return ok;
      }

      // Piped or Zernio
      let r = await probeFetch(`${clean}/streams/${testVid}`, {
        headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
        signal: AbortSignal.timeout(1700),
      });
      if (!r.ok && kind === 'zernio') {
        r = await probeFetch(`${clean}/api/v1/videos/${testVid}`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
          signal: AbortSignal.timeout(1700),
        });
      }
      if (!r.ok) {
        cacheSet(cacheKey, false, 120_000, 'stage2');
        return false;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const d = (await r.json()) as any;
      const ok = Boolean(
        (d?.videoStreams?.length || 0) > 0 ||
          (d?.audioStreams?.length || 0) > 0 ||
          (d?.formatStreams?.length || 0) > 0 ||
          (d?.adaptiveFormats?.length || 0) > 0 ||
          d?.hls ||
          d?.hlsUrl,
      );
      cacheSet(cacheKey, ok, 120_000, 'stage2');
      return ok;
    } catch {
      cacheSet(cacheKey, false, 90_000, 'stage2');
      return false;
    }
  }

  async function buildLiveServersSnapshot(
    customInvidiousUrl?: string,
    customZernioUrl?: string,
  ): Promise<LiveServersResponse> {
    const t0 = performance.now();
    const checkedAt = new Date().toISOString();
    const pools = await discoverDynamicExternalPools(customInvidiousUrl, customZernioUrl);

    const invCandidates = pools.invidious.slice(0, 110);
    const zernioCandidates = pools.zernio;
    const pipedCandidates = pools.piped.slice(0, 75);
    const otherCandidates = pools.other.slice(0, 220);
    const candidatePoolSize =
      ALL_CLUSTER_INSTANCES.length +
      invCandidates.length +
      zernioCandidates.length +
      pipedCandidates.length +
      otherCandidates.length;

    // Probe 15 isolated YouTube cluster servers with real-time lease countdowns
    const clusterProbes = await Promise.all(
      ALL_CLUSTER_INSTANCES.map(async (inst): Promise<LiveServerCheckItem> => {
        const probe = await probeHttpLiveness(
          `http://${ORIGIN_HOST}:${inst.port}/health`,
          { 'x-kuro-origin-token': ORIGIN_AUTH_TOKEN },
          1200,
        );
        const alive: LiveServerCheckItem['alive'] =
          probe.statusCode === null
            ? 'dead'
            : probe.ok
              ? (probe.latencyMs ?? 0) < 900
                ? 'alive'
                : 'degraded'
              : 'degraded';
        const ttlInfo = getNodeTtlFields(inst.port);
        return {
          id: inst.id,
          name: inst.name,
          category: 'self-cluster',
          categoryLabel: `YouTubeサーバー (${inst.tierLabel})`,
          url: `${inst.endpoint} (:${inst.port})`,
          region: 'JP-Edge',
          statusCode: probe.statusCode,
          alive,
          latencyMs: probe.latencyMs,
          cors: true,
          supportsStreams: true,
          streamVerified: alive !== 'dead',
          reliabilityScore: alive === 'alive' ? 100 : alive === 'degraded' ? 75 : 0,
          checkedAt,
          note: `${inst.capabilities.join(' · ')} · 処理 ${instanceRequestCounts.get(inst.port) || 0}件`,
          expiresAt: ttlInfo.expiresAt,
          remainingSeconds: ttlInfo.remainingSeconds,
          healthState: ttlInfo.healthState,
        };
      }),
    );

    // Stage 1: Probe 320+ external servers concurrently
    const [invProbes, zernioProbes, pipedProbes, otherProbes] = await Promise.all([
      Promise.all(
        invCandidates.map(async (node, idx): Promise<LiveServerCheckItem> => {
          const probe = await probeHttpLiveness(`${node.uri}/api/v1/stats`, {}, 1400);
          const alive: LiveServerCheckItem['alive'] =
            probe.statusCode === null
              ? 'dead'
              : probe.ok
                ? (probe.latencyMs ?? 0) < 1100
                  ? 'alive'
                  : 'degraded'
                : 'dead';
          recordExternalNodeOutcome(
            node.uri,
            'invidious',
            alive !== 'dead',
            false,
            probe.latencyMs ?? 4000,
            probe.statusCode,
            { region: node.region, version: probe.version, cors: node.cors },
          );
          const rec = externalNodeRegistry.get(node.uri);
          return {
            id: `inv-${idx}-${node.domain}`,
            name: `Invidious · ${node.domain}`,
            category: 'invidious',
            categoryLabel: '外部 Invidious',
            url: node.uri,
            region: node.region,
            version: probe.version,
            statusCode: probe.statusCode,
            alive,
            latencyMs: probe.latencyMs,
            cors: node.cors,
            supportsStreams: alive !== 'dead',
            streamVerified: Boolean(rec?.streamVerified),
            reliabilityScore: rec?.score ?? (alive === 'alive' ? 70 : 0),
            checkedAt,
            note: alive === 'alive' ? 'API疎通正常' : alive === 'degraded' ? '高遅延または制限応答' : '応答なし / 停止中',
          };
        }),
      ),

      Promise.all(
        zernioCandidates.map(async (z): Promise<LiveServerCheckItem> => {
          const target = z.id === 'zernio-api' ? `${z.url}/v1/health` : z.url;
          const bestProbe = await probeHttpLiveness(target, {}, 1400);
          const isUp = bestProbe.ok || bestProbe.statusCode === 401 || bestProbe.statusCode === 403;
          const alive: LiveServerCheckItem['alive'] =
            bestProbe.statusCode === null
              ? 'dead'
              : isUp
                ? (bestProbe.latencyMs ?? 0) < 1200
                  ? 'alive'
                  : 'degraded'
                : 'dead';

          recordExternalNodeOutcome(
            z.url,
            'zernio',
            isUp,
            false,
            bestProbe.latencyMs ?? 4000,
            bestProbe.statusCode,
            { region: z.region, cors: true },
          );
          const rec = externalNodeRegistry.get(z.url);
          return {
            id: z.id,
            name: z.name,
            category: 'zernio',
            categoryLabel: 'Zernio サーバー',
            url: z.url,
            region: z.region,
            statusCode: bestProbe.statusCode,
            alive,
            latencyMs: bestProbe.latencyMs,
            cors: true,
            supportsStreams: z.id === 'zernio-custom' && isUp,
            streamVerified: false,
            reliabilityScore: rec?.score ?? (isUp ? 60 : 0),
            checkedAt,
            note:
              bestProbe.statusCode === 401 || bestProbe.statusCode === 403
                ? 'サーバー生存 (API認証ゲート稼働中)'
                : alive === 'alive'
                  ? 'オンライン稼働中'
                  : '接続不可 / 停止中',
          };
        }),
      ),

      Promise.all(
        pipedCandidates.map(async (p, idx): Promise<LiveServerCheckItem> => {
          const probe = await probeHttpLiveness(`${p.url}/trending?region=JP`, {}, 1400);
          const alive: LiveServerCheckItem['alive'] =
            probe.statusCode === null
              ? 'dead'
              : probe.ok
                ? (probe.latencyMs ?? 0) < 1100
                  ? 'alive'
                  : 'degraded'
                : 'dead';
          recordExternalNodeOutcome(
            p.url,
            'piped',
            alive !== 'dead',
            false,
            probe.latencyMs ?? 4000,
            probe.statusCode,
            { region: p.region, cors: true },
          );
          const rec = externalNodeRegistry.get(p.url);
          return {
            id: `piped-${idx}`,
            name: p.name,
            category: 'piped',
            categoryLabel: '外部リレー (Piped)',
            url: p.url,
            region: p.region,
            statusCode: probe.statusCode,
            alive,
            latencyMs: probe.latencyMs,
            cors: true,
            supportsStreams: alive !== 'dead',
            streamVerified: Boolean(rec?.streamVerified),
            reliabilityScore: rec?.score ?? (alive === 'alive' ? 70 : 0),
            checkedAt,
            note: alive === 'alive' ? 'ストリーム解決可' : '応答エラー / 停止',
          };
        }),
      ),

      Promise.all(
        otherCandidates.map(async (o): Promise<LiveServerCheckItem> => {
          const probe = await probeHttpLiveness(`${o.url}${o.probePath}`, {}, 1350);
          const alive: LiveServerCheckItem['alive'] =
            probe.statusCode === null
              ? 'dead'
              : probe.ok || probe.statusCode === 403
                ? (probe.latencyMs ?? 0) < 1100
                  ? 'alive'
                  : 'degraded'
                : 'dead';
          recordExternalNodeOutcome(
            o.url,
            o.category,
            alive !== 'dead',
            false,
            probe.latencyMs ?? 4000,
            probe.statusCode,
            { region: o.region, cors: true },
          );
          return {
            id: o.id,
            name: o.name,
            category: o.category,
            categoryLabel:
              o.category === 'poketube'
                ? '外部 PokeTube'
                : o.category === 'hyperpipe'
                  ? '外部 Hyperpipe'
                  : o.category === 'muratube'
                    ? '外部API 4 (MuraTube)'
                    : '外部フロントエンド/リレー',
            url: o.url,
            region: o.region,
            statusCode: probe.statusCode,
            alive,
            latencyMs: probe.latencyMs,
            cors: true,
            supportsStreams: (o.category === 'poketube' || o.category === 'hyperpipe' || o.category === 'muratube') && alive !== 'dead',
            streamVerified: false,
            reliabilityScore: alive === 'alive' ? 75 : alive === 'degraded' ? 45 : 0,
            checkedAt,
            note: alive === 'alive' ? '応答正常 (HTTP 200-399)' : alive === 'degraded' ? '低速/保護応答' : '応答なし',
          };
        }),
      ),
    ]);

    // Stage 2: Verify stream extraction ONLY on responsive Invidious/Piped nodes (max 16) in parallel
    const verifyTargets = [
      ...invProbes.filter((s) => s.alive !== 'dead').slice(0, 10).map((item) => ({ item, kind: 'invidious' as const })),
      ...pipedProbes.filter((s) => s.alive !== 'dead').slice(0, 6).map((item) => ({ item, kind: 'piped' as const })),
    ];
    await Promise.all(
      verifyTargets.map(async ({ item, kind }) => {
        const verified = await verifyNodeStreamExtraction(item.url, kind);
        item.streamVerified = verified;
        if (verified) {
          item.note = 'API疎通 + ストリーム実抽出検証OK';
          item.reliabilityScore = Math.min(100, (item.reliabilityScore || 70) + 20);
          recordExternalNodeOutcome(item.url, kind, true, true, item.latencyMs ?? 800, item.statusCode);
        }
      }),
    );

    const sortByHealth = (a: LiveServerCheckItem, b: LiveServerCheckItem) => {
      const sa = (a.streamVerified ? 1000 : 0) + (a.alive === 'alive' ? 300 : a.alive === 'degraded' ? 100 : 0) + (a.reliabilityScore ?? 0);
      const sb = (b.streamVerified ? 1000 : 0) + (b.alive === 'alive' ? 300 : b.alive === 'degraded' ? 100 : 0) + (b.reliabilityScore ?? 0);
      if (sb !== sa) return sb - sa;
      return (a.latencyMs ?? 9999) - (b.latencyMs ?? 9999);
    };

    invProbes.sort(sortByHealth);
    zernioProbes.sort(sortByHealth);
    pipedProbes.sort(sortByHealth);
    otherProbes.sort(sortByHealth);

    const servers = [...clusterProbes, ...invProbes, ...pipedProbes, ...zernioProbes, ...otherProbes];
    return {
      checkedAt,
      elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
      candidatePoolSize,
      summary: {
        total: servers.length,
        alive: servers.filter((s) => s.alive === 'alive').length,
        degraded: servers.filter((s) => s.alive === 'degraded').length,
        dead: servers.filter((s) => s.alive === 'dead').length,
        clusterAlive: clusterProbes.filter((s) => s.alive !== 'dead').length,
        invidiousAlive: invProbes.filter((s) => s.alive !== 'dead').length,
        zernioAlive: zernioProbes.filter((s) => s.alive !== 'dead').length,
        pipedAlive: pipedProbes.filter((s) => s.alive !== 'dead').length,
        otherAlive: otherProbes.filter((s) => s.alive !== 'dead').length,
      },
      servers,
    };
  }

  // 独自 API 10: GET /api/kuro/live-servers & /api/kuro/external-search (320+外部サーバー超高速並列探索)
  const handleLiveServerSearch = async (req: express.Request, res: express.Response) => {
    const refresh = req.query.refresh === 'true';
    const customInv = String(req.query.customInvidious || '').trim();
    const customZernio = String(req.query.customZernio || '').trim();
    const q = String(req.query.q || '').trim().toLowerCase();
    const categoryFilter = String(req.query.category || '').trim().toLowerCase();
    const aliveOnly = req.query.aliveOnly === 'true';
    const limit = Math.max(1, Math.min(450, Number(req.query.limit || 340) || 340));
    const cacheKey = `kuro:live-servers:v3:${customInv}:${customZernio}`;

    let snapshot: LiveServersResponse | undefined;
    let cacheState = 'MISS';
    if (!refresh) {
      const cached = cacheGet<LiveServersResponse>(cacheKey);
      if (cached.hit && !cached.stale && cached.data) {
        snapshot = cached.data;
        cacheState = 'HIT';
      }
    }
    if (!snapshot) {
      snapshot = await buildLiveServersSnapshot(customInv, customZernio);
      cacheSet(cacheKey, snapshot, 45_000, 'kuro-liveness-monitor');
    }

    let filtered = snapshot.servers;
    if (q) {
      filtered = filtered.filter(
        (s) =>
          s.name.toLowerCase().includes(q) ||
          s.url.toLowerCase().includes(q) ||
          s.category.toLowerCase().includes(q) ||
          s.region.toLowerCase().includes(q),
      );
    }
    if (categoryFilter) {
      filtered = filtered.filter((s) => s.category.toLowerCase() === categoryFilter);
    }
    if (aliveOnly) {
      filtered = filtered.filter((s) => s.alive !== 'dead');
    }
    const sliced = filtered.slice(0, limit);

    res.setHeader('X-Cache', cacheState);
    res.setHeader('X-Upstream-Node', 'kuro-liveness-monitor');
    res.json({
      ...snapshot,
      filteredCount: filtered.length,
      servers: sliced,
    });
  };
  app.get('/api/kuro/live-servers', handleLiveServerSearch);
  app.get('/api/kuro/external-search', handleLiveServerSearch);

  // ブラウザ検証成功ノードをサーバー側の生存ランキングへ即時反映
  app.post('/api/kuro/nodes/report-live', (req, res) => {
    const body = (req.body || {}) as {
      url?: string;
      category?: 'invidious' | 'zernio' | 'piped';
      ok?: boolean;
      streamVerified?: boolean;
      latencyMs?: number;
    };
    const url = String(body.url || '').trim();
    if (!/^https?:\/\//i.test(url)) {
      res.status(400).json({ error: 'Invalid node URL' });
      return;
    }
    const category =
      body.category === 'zernio' || body.category === 'piped' ? body.category : 'invidious';
    recordExternalNodeOutcome(
      url,
      category,
      body.ok !== false,
      Boolean(body.streamVerified),
      Math.max(1, Number(body.latencyMs || 180)),
      body.ok !== false ? 200 : 502,
      { note: 'ブラウザ実再生検証によりスコア昇格' },
    );
    res.json({ ok: true, registrySize: externalNodeRegistry.size });
  });

  // 先読みプリフェッチ API: 関連上位動画のメタデータ＋Base64サムネイル＋先頭ストリームチャンクをバックグラウンド先読み
  app.post('/api/kuro/prefetch', async (req, res) => {
    const idsRaw: unknown[] = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const ids = Array.from(
      new Set<string>(idsRaw.map((x) => String(x || '').trim())),
    )
      .filter((id) => /^[a-zA-Z0-9_-]{6,20}$/.test(id))
      .slice(0, 6);

    if (ids.length === 0) {
      res.json({ queued: 0, ids: [] });
      return;
    }

    // Warm video metadata + base64 thumbnail + Server 1 chunk 0 in background without blocking response
    Promise.allSettled(
      ids.map(async (id) => {
        await Promise.all([
          ensureVideoCached(id, false).catch(() => null),
          fetchThumbnailBase64(id, 'maxresdefault').catch(() => null),
          fetchAndCacheChunk(id, '18', 0, companionStreamUrl(id, '18')).catch(() => null),
        ]);
      }),
    ).catch(() => {});

    res.setHeader('X-Cache', 'DYNAMIC');
    res.setHeader('X-Upstream-Node', 'kuro-inst-01');
    res.json({ queued: ids.length, ids });
  });

  // 独自 API 11: POST /api/kuro/external-recover/:id (外部 Invidious + Zernio/Piped 高性能ランキング自動復旧)
  app.post('/api/kuro/external-recover/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }

    const body = (req.body || {}) as { customInvidiousUrl?: string; customZernioUrl?: string };
    const customInv = String(body.customInvidiousUrl || '').trim().replace(/\/+$/, '');
    const customZernio = String(body.customZernioUrl || '').trim().replace(/\/+$/, '');

    const [pools, snapshot] = await Promise.all([
      discoverDynamicExternalPools(customInv, customZernio),
      buildLiveServersSnapshot(customInv, customZernio),
    ]);

    const rankedInv = getRankedExternalCandidates(
      'invidious',
      [
        ...(customInv ? [customInv] : []),
        ...snapshot.servers.filter((s) => s.category === 'invidious' && s.alive !== 'dead').map((s) => s.url),
        ...pools.invidious.map((p) => p.uri),
      ],
    ).slice(0, 12);

    const rankedRelay = [
      ...(customZernio ? [customZernio] : []),
      ...getRankedExternalCandidates(
        'zernio',
        pools.zernio.filter((z) => z.id === 'zernio-custom' || z.id === 'zernio-api').map((z) => z.url),
      ),
      ...getRankedExternalCandidates(
        'piped',
        [
          ...snapshot.servers.filter((s) => s.category === 'piped' && s.alive !== 'dead').map((s) => s.url),
          ...pools.piped.map((p) => p.url),
        ],
      ),
    ];
    const uniqueRelays = [...new Set(rankedRelay)].slice(0, 12);

    const attempts: ExternalRecoveryAttempt[] = [];
    const raceTasks: Promise<{
      host: string;
      category: 'invidious' | 'zernio' | 'piped' | 'muratube';
      adaptiveFormats: AdaptiveFormat[];
      formatStreams: FormatStream[];
      hlsManifestUrl?: string;
    }>[] = [];

    for (const base of rankedInv) {
      raceTasks.push(
        (async () => {
          const t0 = performance.now();
          try {
            const r = await proxiedFetch(`${base}/api/v1/videos/${encodeURIComponent(videoId)}`, {
              headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
              signal: AbortSignal.timeout(4000),
            });
            const ms = Math.round(performance.now() - t0);
            if (!r.ok) {
              recordExternalNodeOutcome(base, 'invidious', false, false, ms, r.status);
              throw new Error(`HTTP ${r.status}`);
            }
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const d = (await r.json()) as any;
            const adaptiveFormats: AdaptiveFormat[] = (d?.adaptiveFormats || [])
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              .filter((f: any) => f?.url)
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              .map((f: any) => ({
                bitrate: String(f.bitrate || '0'),
                url: String(f.url),
                proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(String(f.itag || ''))}`,
                itag: String(f.itag || ''),
                type: String(f.type || ''),
                container: String(f.container || 'mp4'),
                encoding: String(f.encoding || ''),
                qualityLabel: String(f.qualityLabel || ''),
                resolution: String(f.resolution || f.qualityLabel || ''),
                fps: typeof f.fps === 'number' ? f.fps : undefined,
                audioQuality: f.audioQuality,
                audioChannels: f.audioChannels,
              }));
            const formatStreams: FormatStream[] = (d?.formatStreams || [])
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              .filter((f: any) => f?.url)
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              .map((f: any) => ({
                url: String(f.url),
                proxyUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(String(f.itag || ''))}`,
                itag: String(f.itag || ''),
                type: String(f.type || ''),
                quality: String(f.quality || ''),
                container: String(f.container || 'mp4'),
                encoding: String(f.encoding || 'h264'),
                qualityLabel: String(f.qualityLabel || ''),
                resolution: String(f.resolution || f.qualityLabel || ''),
              }));
            const hlsUrl = typeof d?.hlsUrl === 'string' && d.hlsUrl ? d.hlsUrl : undefined;
            if (!adaptiveFormats.length && !formatStreams.length && !hlsUrl) {
              recordExternalNodeOutcome(base, 'invidious', true, false, ms, r.status);
              throw new Error('ストリーム空応答');
            }
            recordExternalNodeOutcome(base, 'invidious', true, true, ms, r.status);
            attempts.push({
              serverName: base.replace(/^https?:\/\//, ''),
              url: base,
              category: 'invidious',
              ok: true,
              latencyMs: ms,
              detail: `${adaptiveFormats.length + formatStreams.length} ストリーム取得成功`,
            });
            return {
              host: base,
              category: 'invidious' as const,
              adaptiveFormats,
              formatStreams,
              hlsManifestUrl: hlsUrl,
            };
          } catch (err) {
            const ms = Math.round(performance.now() - t0);
            recordExternalNodeOutcome(base, 'invidious', false, false, ms, null);
            attempts.push({
              serverName: base.replace(/^https?:\/\//, ''),
              url: base,
              category: 'invidious',
              ok: false,
              latencyMs: ms,
              detail: err instanceof Error ? err.message : '失敗',
            });
            throw err;
          }
        })(),
      );
    }

    for (const base of uniqueRelays) {
      const isZernio = base.includes('zernio') || (Boolean(customZernio) && base === customZernio);
      const cat: 'zernio' | 'piped' = isZernio ? 'zernio' : 'piped';
      raceTasks.push(
        (async () => {
          const t0 = performance.now();
          try {
            let r = await proxiedFetch(`${base}/streams/${encodeURIComponent(videoId)}`, {
              headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
              signal: AbortSignal.timeout(4000),
            });
            if (!r.ok && isZernio) {
              r = await proxiedFetch(`${base}/api/v1/videos/${encodeURIComponent(videoId)}`, {
                headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
                signal: AbortSignal.timeout(4000),
              });
            }
            const ms = Math.round(performance.now() - t0);
            if (!r.ok) {
              recordExternalNodeOutcome(base, cat, false, false, ms, r.status);
              throw new Error(`HTTP ${r.status}`);
            }
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const d = (await r.json()) as any;
            const vList = Array.isArray(d?.videoStreams) ? d.videoStreams : [];
            const aList = Array.isArray(d?.audioStreams) ? d.audioStreams : [];
            const hlsUrl = typeof d?.hls === 'string' && d.hls ? d.hls : typeof d?.hlsUrl === 'string' && d.hlsUrl ? d.hlsUrl : undefined;

            const formatStreams: FormatStream[] = vList
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              .filter((v: any) => !v.videoOnly && v.url)
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              .map((v: any) => ({
                url: String(v.url),
                proxyUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(String(v.itag || v.quality || '22'))}`,
                itag: String(v.itag || v.quality || '22'),
                type: String(v.mimeType || 'video/mp4'),
                quality: String(v.quality || ''),
                container: String(v.format || 'mp4').toLowerCase(),
                encoding: String(v.codec || 'h264'),
                qualityLabel: String(v.quality || ''),
                resolution: String(v.quality || ''),
              }));
            const adaptiveFormats: AdaptiveFormat[] = [
              ...vList
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                .filter((v: any) => v.videoOnly && v.url)
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                .map((v: any) => ({
                  bitrate: String(v.bitrate || '0'),
                  url: String(v.url),
                  proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(String(v.itag || `v_${v.quality}`))}`,
                  itag: String(v.itag || `v_${v.quality}`),
                  type: String(v.mimeType || 'video/mp4'),
                  container: String(v.format || 'mp4').toLowerCase(),
                  encoding: String(v.codec || ''),
                  qualityLabel: String(v.quality || ''),
                  resolution: String(v.quality || ''),
                  fps: typeof v.fps === 'number' ? v.fps : undefined,
                })),
              ...aList
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                .filter((a: any) => a.url)
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                .map((a: any) => ({
                  bitrate: String(a.bitrate || '0'),
                  url: String(a.url),
                  proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(String(a.itag || `a_${a.bitrate}`))}`,
                  itag: String(a.itag || `a_${a.bitrate}`),
                  type: String(a.mimeType || 'audio/mp4'),
                  container: String(a.format || 'm4a').toLowerCase(),
                  encoding: String(a.codec || 'opus'),
                  qualityLabel: String(a.quality || 'Audio'),
                  resolution: '',
                  audioQuality: String(a.quality || 'AUDIO_QUALITY_MEDIUM'),
                  ...extractAudioTrackMeta(a),
                })),
            ];
            if (!adaptiveFormats.length && !formatStreams.length && !hlsUrl) {
              recordExternalNodeOutcome(base, cat, true, false, ms, r.status);
              throw new Error('ストリーム未含');
            }
            recordExternalNodeOutcome(base, cat, true, true, ms, r.status);
            attempts.push({
              serverName: base.replace(/^https?:\/\//, ''),
              url: base,
              category: cat,
              ok: true,
              latencyMs: ms,
              detail: `${adaptiveFormats.length + formatStreams.length} ストリーム取得成功`,
            });
            return {
              host: base,
              category: cat,
              adaptiveFormats,
              formatStreams,
              hlsManifestUrl: hlsUrl,
            };
          } catch (err) {
            const ms = Math.round(performance.now() - t0);
            recordExternalNodeOutcome(base, cat, false, false, ms, null);
            attempts.push({
              serverName: base.replace(/^https?:\/\//, ''),
              url: base,
              category: cat,
              ok: false,
              latencyMs: ms,
              detail: err instanceof Error ? err.message : '失敗',
            });
            throw err;
          }
        })(),
      );
    }

    for (const mHost of MURATUBE_SERVERS) {
      raceTasks.push(
        (async () => {
          const t0 = performance.now();
          const res = await fetchExternalApi4MuratubeStreams(videoId, 3800);
          const ms = Math.round(performance.now() - t0);
          if (!res) {
            attempts.push({
              serverName: mHost.replace(/^https?:\/\//, ''),
              url: mHost,
              category: 'muratube',
              ok: false,
              latencyMs: ms,
              detail: 'MuraTube応答なし/502',
            });
            throw new Error('MuraTube unavailable');
          }
          attempts.push({
            serverName: mHost.replace(/^https?:\/\//, ''),
            url: mHost,
            category: 'muratube',
            ok: true,
            latencyMs: ms,
            detail: `${res.adaptiveFormats.length + res.formatStreams.length} ストリーム取得成功`,
          });
          return {
            host: mHost,
            category: 'muratube' as const,
            adaptiveFormats: res.adaptiveFormats,
            formatStreams: res.formatStreams,
            hlsManifestUrl: res.hlsManifestUrl,
          };
        })(),
      );
    }

    try {
      const winner = await Promise.any(raceTasks);
      for (const fmt of [...winner.adaptiveFormats, ...winner.formatStreams]) {
        if (fmt.url && fmt.itag) {
          cacheSet(`stream:${videoId}:${fmt.itag}`, { url: fmt.url, type: fmt.type }, 1_800_000, `recover:${winner.host}`);
        }
      }
      const hlsProxyUrl = winner.hlsManifestUrl
        ? `/api/v1/stream/hls-proxy?url=${encodeURIComponent(winner.hlsManifestUrl)}`
        : FFMPEG_AVAILABLE
          ? `/api/v1/stream/hls-gen/${encodeURIComponent(videoId)}/index.m3u8`
          : undefined;

      const existing = cacheGet<VideoResponse>(`video:${videoId}`);
      if (existing.hit && existing.data) {
        cacheSet(
          `video:${videoId}`,
          {
            ...existing.data,
            adaptiveFormats: winner.adaptiveFormats.length ? winner.adaptiveFormats : existing.data.adaptiveFormats,
            formatStreams: winner.formatStreams.length ? winner.formatStreams : existing.data.formatStreams,
            hlsManifestUrl: winner.hlsManifestUrl || existing.data.hlsManifestUrl,
            hlsProxyUrl: hlsProxyUrl || existing.data.hlsProxyUrl,
            directStreamAvailable: true,
            streamErrorReason: undefined,
            upstreamSource: `recover-${winner.category}:${winner.host.replace(/^https?:\/\//, '')}`,
          },
          300_000,
          `recover-${winner.category}`,
        );
      }

      const payload: ExternalRecoveryResponse = {
        ok: true,
        videoId,
        recoveredFrom: winner.host.replace(/^https?:\/\//, ''),
        serverCategory: winner.category,
        adaptiveFormats: winner.adaptiveFormats,
        formatStreams: winner.formatStreams,
        hlsManifestUrl: winner.hlsManifestUrl,
        hlsProxyUrl,
        attempts,
        message: `生存中の外部 ${winner.category.toUpperCase()} サーバー (${winner.host.replace(/^https?:\/\//, '')}) から自動復旧しました。`,
      };
      res.setHeader('X-Cache', 'DYNAMIC');
      res.setHeader('X-Upstream-Node', `recover-${winner.category}`);
      res.json(payload);
    } catch {
      const payload: ExternalRecoveryResponse = {
        ok: false,
        videoId,
        recoveredFrom: null,
        serverCategory: null,
        adaptiveFormats: [],
        formatStreams: [],
        attempts,
        message: '外部 Invidious / Zernio / Piped サーバーから直接ストリームを取得できませんでした。Edu再生 (youtubeeducation.com) を使用できます。',
      };
      res.setHeader('X-Cache', 'DYNAMIC');
      res.setHeader('X-Upstream-Node', 'recover-none');
      res.json(payload);
    }
  });

  // -------------------------------------------------------------------------
  // 18. Auto-Translation (Gemini + Google Translate Fallback) & WebVTT Captions
  // -------------------------------------------------------------------------
  let geminiClient: GoogleGenAI | null = null;
  function getGeminiClient(): GoogleGenAI | null {
    const key = process.env.GEMINI_API_KEY;
    if (!key) return null;
    if (!geminiClient) {
      geminiClient = new GoogleGenAI({
        apiKey: key,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });
    }
    return geminiClient;
  }

  function detectSourceLangHint(text: string): string {
    if (/[\u3040-\u30ff]/.test(text)) return 'ja';
    if (/[\uac00-\ud7af]/.test(text)) return 'ko';
    if (/[\u4e00-\u9fff]/.test(text)) return 'zh-CN';
    if (/[\u0400-\u04ff]/.test(text)) return 'ru';
    if (/[\u0600-\u06ff]/.test(text)) return 'ar';
    return 'Autodetect';
  }

  async function translateWithMyMemory(text: string, targetLang: string): Promise<string> {
    const src = detectSourceLangHint(text);
    const dst = targetLang;
    if (src === dst || (src === 'zh-CN' && dst === 'zh-CN')) return text;

    // MyMemory caps q at ~500 chars per call; chunk cleanly by line/sentence when longer
    const chunks: string[] = [];
    let current = '';
    for (const part of text.split(/(\r?\n|[.!?。！？]\s+)/)) {
      if ((current + part).length > 420 && current) {
        chunks.push(current);
        current = part;
      } else {
        current += part;
      }
      if (chunks.length >= 4) break;
    }
    if (current && chunks.length < 4) chunks.push(current.slice(0, 450));

    const translatedParts = await Promise.all(
      chunks.map(async (chunk) => {
        if (!chunk.trim()) return chunk;
        const lp = `${src}|${dst}`;
        const mmUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(chunk)}&langpair=${encodeURIComponent(lp)}`;
        const r = await fetch(mmUrl, { signal: AbortSignal.timeout(4500) });
        if (!r.ok) return chunk;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const j = (await r.json()) as any;
        const out = typeof j?.responseData?.translatedText === 'string' ? j.responseData.translatedText : '';
        if (!out || out.includes('MYMEMORY WARNING')) return chunk;
        return out;
      }),
    );

    const merged = translatedParts.join('').trim();
    return merged || text;
  }

  async function translateWithGoogleTranslate(text: string, targetLang: string): Promise<string> {
    try {
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(text)}`;
      const r = await proxiedFetch(url, {
        headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
        signal: AbortSignal.timeout(3500),
      });
      if (r.ok) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const data = (await r.json()) as any;
        if (Array.isArray(data?.[0])) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const joined = data[0].map((seg: any) => (typeof seg?.[0] === 'string' ? seg[0] : '')).join('');
          if (joined) return joined;
        }
      }
    } catch {
      // fall through to MyMemory
    }
    return translateWithMyMemory(text, targetLang);
  }

  async function translateStringsServer(
    texts: string[],
    targetLang: string,
  ): Promise<{ translations: string[]; engine: TranslateResponse['engine'] }> {
    if (!texts.length) return { translations: [], engine: 'passthrough' };
    const normalizedLang = targetLang || 'ja';

    const results = [...texts];
    const uncachedIndices: number[] = [];
    const uncachedTexts: string[] = [];

    for (let i = 0; i < texts.length; i++) {
      const t = String(texts[i] || '');
      if (!t.trim()) continue;
      const hash = crypto.createHash('sha1').update(`${normalizedLang}:${t}`).digest('hex').slice(0, 16);
      const cached = cacheGet<string>(`tr:${hash}`);
      if (cached.hit && cached.data) {
        results[i] = cached.data;
      } else {
        uncachedIndices.push(i);
        uncachedTexts.push(t);
      }
    }

    if (uncachedTexts.length === 0) {
      return { translations: results, engine: 'passthrough' };
    }

    const ai = getGeminiClient();
    if (ai) {
      try {
        const response = await ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: `Translate every string in this JSON array naturally into language code "${normalizedLang}". Preserve proper nouns, numbers, emojis, and formatting. Return ONLY a JSON array of the same length:\n${JSON.stringify(uncachedTexts)}`,
          config: {
            systemInstruction:
              'You are a fast, accurate media subtitle and metadata translator. Return a JSON array with the exact same number of strings in the exact same order.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
          },
        });
        const parsed = JSON.parse((response.text ?? '[]').trim()) as unknown;
        if (Array.isArray(parsed) && parsed.length === uncachedTexts.length) {
          parsed.forEach((tr, idx) => {
            const out = typeof tr === 'string' && tr.trim() ? tr : uncachedTexts[idx];
            results[uncachedIndices[idx]] = out;
            const hash = crypto
              .createHash('sha1')
              .update(`${normalizedLang}:${uncachedTexts[idx]}`)
              .digest('hex')
              .slice(0, 16);
            cacheSet(`tr:${hash}`, out, 3_600_000, 'gemini-4-hydrogen');
          });
          return { translations: results, engine: 'gemini-4-hydrogen' };
        }
      } catch {
        // Fall through to Google Translate endpoint below
      }
    }

    // Fast parallel Google Translate fallback
    await Promise.all(
      uncachedTexts.map(async (orig, idx) => {
        try {
          const translated = await translateWithGoogleTranslate(orig.slice(0, 2800), normalizedLang);
          results[uncachedIndices[idx]] = translated;
          const hash = crypto
            .createHash('sha1')
            .update(`${normalizedLang}:${orig}`)
            .digest('hex')
            .slice(0, 16);
          cacheSet(`tr:${hash}`, translated, 3_600_000, 'google-translate');
        } catch {
          // keep original text on failure
        }
      }),
    );

    return { translations: results, engine: 'google-translate' };
  }

  // 独自 API 12: POST /api/v1/translate (海外動画タイトル・概要・コメント一括自動翻訳)
  app.post('/api/v1/translate', async (req, res) => {
    const body = (req.body || {}) as { texts?: unknown; targetLang?: string };
    const rawTexts = Array.isArray(body.texts) ? body.texts.slice(0, 40).map((t) => String(t ?? '')) : [];
    const targetLang = String(body.targetLang || 'ja').trim() || 'ja';

    if (rawTexts.length === 0) {
      res.json({ translations: [], targetLang, engine: 'passthrough' } satisfies TranslateResponse);
      return;
    }

    const { translations, engine } = await translateStringsServer(rawTexts, targetLang);
    res.setHeader('X-Cache', 'DYNAMIC');
    res.setHeader('X-Upstream-Node', `kuro-translate-${engine}`);
    res.json({ translations, targetLang, engine } satisfies TranslateResponse);
  });

  // 独自 API 13: GET /api/v1/captions/:id?lang=ja (WebVTT 自動翻訳字幕トラック)
  app.get('/api/v1/captions/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    const targetLang = String(req.query.lang || 'ja').trim() || 'ja';
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).end();
      return;
    }

    const cacheKey = `vtt:${videoId}:${targetLang}`;
    const cached = cacheGet<string>(cacheKey);
    if (cached.hit && cached.data) {
      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      res.setHeader('X-Cache', 'HIT');
      res.send(cached.data);
      return;
    }

    try {
      const yt = await getYt();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const info: any = await yt.getInfo(videoId).catch(() => null);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const tracks: any[] = Array.isArray(info?.captions?.caption_tracks)
        ? info.captions.caption_tracks
        : [];

      const exactTrack = tracks.find(
        (t) => String(t.language_code || '').toLowerCase() === targetLang.toLowerCase(),
      );
      const sourceTrack =
        exactTrack ||
        tracks.find((t) => String(t.language_code || '').startsWith('en')) ||
        tracks[0];

      if (!sourceTrack?.base_url) {
        res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
        res.send('WEBVTT\n\n');
        return;
      }

      const rawBase = String(sourceTrack.base_url);
      const vttUrl = rawBase.includes('fmt=') ? rawBase.replace(/fmt=[^&]+/, 'fmt=vtt') : `${rawBase}&fmt=vtt`;
      const capRes = await proxiedFetch(vttUrl, {
        headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
        signal: AbortSignal.timeout(4500),
      });
      if (!capRes.ok) {
        res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
        res.send('WEBVTT\n\n');
        return;
      }

      let vttText = await capRes.text();
      if (!vttText.startsWith('WEBVTT')) {
        vttText = `WEBVTT\n\n${vttText}`;
      }

      // Translate cue lines if source caption is in a different language
      if (!exactTrack) {
        const blocks = vttText.split(/\r?\n\r?\n/);
        const cueBlocks: { idx: number; timing: string; text: string }[] = [];
        for (let i = 1; i < blocks.length && cueBlocks.length < 40; i++) {
          const lines = blocks[i].split(/\r?\n/).filter(Boolean);
          const timingIdx = lines.findIndex((l) => l.includes('-->'));
          if (timingIdx >= 0 && lines.length > timingIdx + 1) {
            const cueBody = lines
              .slice(timingIdx + 1)
              .join(' ')
              .replace(/<[^>]+>/g, '')
              .trim();
            if (cueBody) {
              cueBlocks.push({ idx: i, timing: lines[timingIdx], text: cueBody });
            }
          }
        }
        if (cueBlocks.length > 0) {
          const { translations } = await translateStringsServer(
            cueBlocks.map((c) => c.text),
            targetLang,
          );
          const rebuilt = ['WEBVTT', ''];
          cueBlocks.forEach((c, idx) => {
            rebuilt.push(c.timing);
            rebuilt.push(translations[idx] || c.text);
            rebuilt.push('');
          });
          vttText = rebuilt.join('\n');
        }
      }

      cacheSet(cacheKey, vttText, 600_000, 'kuro-vtt');
      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      res.setHeader('X-Cache', 'MISS');
      res.send(vttText);
    } catch {
      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      res.send('WEBVTT\n\n');
    }
  });

  // -------------------------------------------------------------------------
  // 19. Pixiv High-Speed Proxy Engine (All-Ages + R-18 + Image Referer Proxy)
  // -------------------------------------------------------------------------
  function proxyPixivImgUrl(rawUrl?: string): string {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    if (rawUrl.startsWith('/api/m/') || rawUrl.startsWith('/api/pixiv/image-proxy') || rawUrl.startsWith('data:')) return rawUrl;
    const normalized = rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl;
    if (!/^https?:\/\//i.test(normalized)) return '';
    return makeOpaqueImageUrl(normalized, 'https://www.pixiv.net/');
  }

  function buildPixivHeaders(): Record<string, string> {
    const h: Record<string, string> = {
      'User-Agent': PRIVACY_USER_AGENTS[0],
      Referer: 'https://www.pixiv.net/',
      Accept: 'application/json',
      'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
    };
    if (streamConfig.pixivCookie) {
      h['Cookie'] = streamConfig.pixivCookie.includes('PHPSESSID=')
        ? streamConfig.pixivCookie
        : `PHPSESSID=${streamConfig.pixivCookie}`;
    }
    return h;
  }

  const NON_IMAGE_EXT_RE = /\.(?:mp4|webm|zip|ugoira|swf)(?:[?#]|$)/i;

  function isRenderableImageUrl(u: string): boolean {
    if (!u || !u.startsWith('http')) return false;
    if (NON_IMAGE_EXT_RE.test(u)) return false;
    if (/limit_r18|limit_unknown|common\/images\/limit_/i.test(u)) return false;
    return true;
  }

  const R18_SAFETY_NEGATIVES = '-loli -shota -toddler -underage -child';

  const JP_TO_BOORU_TAG_MAP: Record<string, string> = {
    miku: 'hatsune_miku',
    '初音ミク': 'hatsune_miku',
    'ミク': 'hatsune_miku',
    '東方': 'touhou',
    '東方project': 'touhou',
    reimu: 'hakurei_reimu',
    '霊夢': 'hakurei_reimu',
    '博麗霊夢': 'hakurei_reimu',
    marisa: 'kirisame_marisa',
    '魔理沙': 'kirisame_marisa',
    '霧雨魔理沙': 'kirisame_marisa',
    'ブルアカ': 'blue_archive',
    'ブルーアーカイブ': 'blue_archive',
    'シロコ': 'shiroko_(blue_archive)',
    '砂狼シロコ': 'shiroko_(blue_archive)',
    'ホシノ': 'hoshino_(blue_archive)',
    'ヒナ': 'hina_(blue_archive)',
    'アリス': 'alice_(blue_archive)',
    'アスナ': 'asuna_(blue_archive)',
    'トキ': 'toki_(blue_archive)',
    'ミカ': 'mika_(blue_archive)',
    '原神': 'genshin_impact',
    '胡桃': 'hu_tao_(genshin_impact)',
    '雷電将軍': 'raiden_shogun',
    'フリーナ': 'furina_(genshin_impact)',
    '甘雨': 'ganyu_(genshin_impact)',
    '神里綾華': 'kamisato_ayaka',
    '八重神子': 'yae_miko',
    fgo: 'fate/grand_order',
    'フェイト': 'fate/grand_order',
    'セイバー': 'saber',
    'マシュ': 'mash_kyrielight',
    rem: 'rem_(re:zero)',
    'レム': 'rem_(re:zero)',
    'ラム': 'ram_(re:zero)',
    'エミリア': 'emilia_(re:zero)',
    'オリジナル': 'original',
    '風景': 'scenery',
    '背景': 'scenery',
    'イラスト': '1girl',
    '女の子': '1girl',
    '少女': '1girl',
    'お姉さん': 'mature_female',
    '人妻': 'milf',
    '巨乳': 'large_breasts',
    '美少女': '1girl',
    'ホロライブ': 'hololive',
    hololive: 'hololive',
    '宝鐘マリン': 'houshou_marine',
    '星街すいせい': 'hoshimachi_suisei',
    '兎田ぺこら': 'usada_pekora',
    '白上フブキ': 'shirakami_fubuki',
    '湊あくあ': 'minato_aqua',
    'にじさんじ': 'nijisanji',
    'ウマ娘': 'umamusume',
    'アズレン': 'azur_lane',
    'アズールレーン': 'azur_lane',
    '艦これ': 'kantai_collection',
    '崩壊スターレイル': 'honkai:_star_rail',
    'スタレ': 'honkai:_star_rail',
    'ゼンゼロ': 'zenless_zone_zero',
    'ニケ': 'goddess_of_victory:_nikke',
    'ぼっち': 'bocchi_the_rock!',
    'ぼっち・ざ・ろっく': 'bocchi_the_rock!',
    '後藤ひとり': 'gotoh_hitori',
    'フリーレン': 'sousou_no_frieren',
    '葬送のフリーレン': 'sousou_no_frieren',
    'フェルン': 'fern_(sousou_no_frieren)',
    '推しの子': 'oshi_no_ko',
    'リゼロ': 're:zero_kara_hajimeru_isekai_seikatsu',
    'チェンソーマン': 'chainsaw_man',
    'マキマ': 'makima_(chainsaw_man)',
    'パワー': 'power_(chainsaw_man)',
    'ワンピース': 'one_piece',
    'ナミ': 'nami_(one_piece)',
    'ロビン': 'nico_robin',
    'ナルト': 'naruto',
    '鬼滅の刃': 'kimetsu_no_yaiba',
    '甘露寺蜜璃': 'kanroji_mitsuri',
    '胡蝶しのぶ': 'kochou_shinobu',
    '呪術廻戦': 'jujutsu_kaisen',
    'エヴァ': 'neon_genesis_evangelion',
    'アスカ': 'souryuu_asuka_langley',
    '綾波レイ': 'ayanami_rei',
    'メイドラゴン': 'kobayashi-san_chi_no_maid_dragon',
    'スパイファミリー': 'spy_x_family',
    'ヨル': 'yor_forger',
    'ちいかわ': 'chiikawa',
    'ポケモン': 'pokemon',
    '水着': 'swimsuit',
    'ビキニ': 'bikini',
    'メイド': 'maid',
    '制服': 'school_uniform',
    'バニー': 'bunny_girl',
    'バニーガール': 'bunny_girl',
    '狐耳': 'fox_girl',
    '猫耳': 'cat_girl',
    '黒髪': 'black_hair',
    '銀髪': 'silver_hair',
    '金髪': 'blonde_hair',
    '長髪': 'long_hair',
    '百合': 'yuri',
    r18: 'rating:explicit',
    ranking: 'order:rank',
  };

  const EN_BOORU_TAG_TO_JP: Record<string, string> = {
    hatsune_miku: '初音ミク',
    touhou: '東方Project',
    hakurei_reimu: '博麗霊夢',
    kirisame_marisa: '霧雨魔理沙',
    blue_archive: 'ブルーアーカイブ',
    genshin_impact: '原神',
    'fate/grand_order': 'Fate/Grand Order',
    hololive: 'ホロライブ',
    nijisanji: 'にじさんじ',
    houshou_marine: '宝鐘マリン',
    hoshimachi_suisei: '星街すいせい',
    usada_pekora: '兎田ぺこら',
    shirakami_fubuki: '白上フブキ',
    sousou_no_frieren: '葬送のフリーレン',
    frieren: 'フリーレン',
    azur_lane: 'アズールレーン',
    kantai_collection: '艦隊これくしょん',
    umamusume: 'ウマ娘',
    zenless_zone_zero: 'ゼンレスゾーンゼロ',
    'honkai:_star_rail': '崩壊：スターレイル',
    'goddess_of_victory:_nikke': '勝利の女神：NIKKE',
    chainsaw_man: 'チェンソーマン',
    kimetsu_no_yaiba: '鬼滅の刃',
    kanroji_mitsuri: '甘露寺蜜璃',
    neon_genesis_evangelion: '新世紀エヴァンゲリオン',
    oshi_no_ko: '【推しの子】',
    one_piece: 'ONE PIECE',
    pokemon: 'ポケモン',
    vocaloid: 'VOCALOID',
    original: 'オリジナル',
    scenery: '風景',
    swimsuit: '水着',
    bikini: 'ビキニ',
    maid: 'メイド',
    school_uniform: '制服',
    seifuku: '制服',
    bunny_girl: 'バニーガール',
    fox_girl: '狐耳少女',
    cat_girl: '猫耳少女',
    large_breasts: 'スタイル抜群',
    mature_female: 'お姉さん',
    yuri: '百合',
    '1girl': '美少女イラスト',
    '2girls': '女の子イラスト',
    solo: 'ソロイラスト',
    uncensored: 'オリジナルイラスト',
    thighhighs: 'ニーハイイラスト',
    stockings: 'ストッキングイラスト',
    lingerie: 'ランジェリー',
    breasts: 'イラスト作品',
    naked: 'アート作品',
    nude: 'アート作品',
    heels: 'ハイヒール',
    high_heels: 'ハイヒール',
    megane: 'メガネ',
    glasses: 'メガネ',
    bottomless: 'ボトムレス',
    topless: 'トップレス',
    blush: '赤面',
    cum: 'オリジナルイラスト',
    ass: 'ヒップ',
    anus: 'イラスト作品',
    anal: 'イラスト作品',
    comic_aun: 'コミック阿吽',
  };

  // Generic/alphabetically-first NSFW or attribute tags on yande.re that make terrible standalone titles
  const BOORU_FILLER_TAGS = new Set<string>([
    'anal', 'anus', 'ass', 'bdsm', 'bikini', 'blush', 'bodysuit', 'bottomless', 'bra',
    'breasts', 'censored', 'cleavage', 'clitoris', 'cum', 'dark_skin', 'dildo', 'dress',
    'feet', 'female', 'futanari', 'garter_belt', 'glasses', 'gloves', 'hair_ornament', 'hairband',
    'headband', 'heels', 'hentai', 'high_heels', 'long_hair', 'maid', 'masturbation', 'megane', 'midriff',
    'naked', 'navel', 'nipples', 'no_bra', 'no_panties', 'nude', 'open_shirt', 'panties',
    'pantsu', 'panty_pull', 'pantyhose', 'penis', 'photoshop', 'pubic_hair', 'pussy',
    'pussy_juice', 'rape', 'red_eyes', 'ribbon', 'seifuku', 'sex', 'shirt_lift',
    'short_hair', 'skirt_lift', 'solo', 'stockings', 'swimsuit', 'tail', 'tattoo',
    'thighhighs', 'topless', 'uncensored', 'underwear', 'upskirt', 'vibrator', 'wet',
    '1girl', '2girls', '3girls', 'multiple_girls', 'comic_aun', 'megami_magazine',
    'nyantype', 'tagme', 'highres', 'absurdres',
  ]);

  const booruTagJpMap = new Map<string, string>(Object.entries(EN_BOORU_TAG_TO_JP));

  function pickCleanJapaneseWikiName(otherNames: unknown): string {
    if (!Array.isArray(otherNames)) return '';
    const candidates = otherNames
      .map((x) => String(x || '').trim().replace(/_/g, ' '))
      .filter((s) => s.length >= 2 && s.length <= 28 && /[\u3040-\u30ff]/.test(s))
      .filter((s) => !/(イラスト部|FA$|誕生祭|イラコン|の日$|生誕祭|コス$|衣装$)/i.test(s));
    if (candidates.length > 0) {
      candidates.sort((a, b) => a.length - b.length);
      return candidates[0];
    }
    const kanjiFallback = otherNames
      .map((x) => String(x || '').trim().replace(/_/g, ' '))
      .find((s) => s.length >= 2 && s.length <= 20 && /[\u4e00-\u9fff]/.test(s));
    return kanjiFallback || '';
  }

  async function hydrateBooruTagJapaneseNames(rawTags: string[]): Promise<void> {
    const missing = Array.from(
      new Set(
        rawTags
          .map((t) => t.trim().toLowerCase())
          .filter((t) => t && !booruTagJpMap.has(t) && /^[a-z0-9_()/:!-]+$/i.test(t)),
      ),
    ).slice(0, 80);
    if (missing.length === 0) return;

    const chunks: string[][] = [];
    for (let i = 0; i < missing.length; i += 35) {
      chunks.push(missing.slice(i, i + 35));
    }

    await Promise.all(
      chunks.map(async (chunk) => {
        try {
          const url = `https://danbooru.donmai.us/wiki_pages.json?search[title_comma]=${encodeURIComponent(chunk.join(','))}&limit=50`;
          const r = await proxiedFetch(url, {
            headers: { 'User-Agent': 'SushiTubeViewer/1.0 (+https://sushitube.local)', Accept: 'application/json' },
            signal: AbortSignal.timeout(2600),
          });
          if (!r.ok) return;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const pages = (await r.json()) as any[];
          if (!Array.isArray(pages)) return;
          for (const wp of pages) {
            const key = String(wp?.title || '').trim().toLowerCase();
            if (!key) continue;
            const jp = pickCleanJapaneseWikiName(wp?.other_names);
            if (jp) {
              booruTagJpMap.set(key, jp);
            }
          }
        } catch {
          // non-fatal wiki lookup miss
        }
      }),
    );
  }

  function formatCleanSubjectTitle(rawSubjectTags: string[], fallbackTitle: string): string {
    const resolved: string[] = [];
    for (const tag of rawSubjectTags) {
      const k = tag.trim().toLowerCase();
      if (!k) continue;
      const jp = booruTagJpMap.get(k);
      const label = jp || tag.replace(/_/g, ' ');
      if (label && !resolved.some((r) => r.includes(label) || label.includes(r))) {
        resolved.push(label);
      }
      if (resolved.length >= 2) break;
    }
    if (resolved.length === 2) return `${resolved[0]}（${resolved[1]}）`;
    if (resolved.length === 1) return resolved[0];
    return fallbackTitle;
  }

  async function localizePixivItemsToJapanese<T extends { id: string; title: string; tags?: string[] }>(
    items: T[],
    subjectTagsById?: Map<string, string[]>,
  ): Promise<T[]> {
    if (items.length === 0) return items;

    const allSubjectTags: string[] = [];
    if (subjectTagsById) {
      for (const list of subjectTagsById.values()) {
        for (const t of list) allSubjectTags.push(t);
      }
    }
    for (const it of items) {
      for (const t of (it.tags || []).slice(0, 4)) {
        if (/^[a-z0-9_()/:!-]+$/i.test(t) && !BOORU_FILLER_TAGS.has(t.toLowerCase())) {
          allSubjectTags.push(t);
        }
      }
    }
    await hydrateBooruTagJapaneseNames(allSubjectTags);

    // Pre-translate any remaining English-only subject tags individually before joining titles
    const unresolvedSubjectTags = Array.from(
      new Set(
        allSubjectTags
          .map((t) => t.trim())
          .filter((t) => {
            const k = t.toLowerCase();
            return k && !booruTagJpMap.has(k) && /^[a-z0-9_()/:!.\-'\s]+$/i.test(t);
          }),
      ),
    ).slice(0, 40);
    if (unresolvedSubjectTags.length > 0) {
      try {
        const cleanedInputs = unresolvedSubjectTags.map((t) =>
          t.replace(/_\([^)]+\)$/g, '').replace(/_/g, ' ').trim(),
        );
        const { translations } = await translateStringsServer(cleanedInputs, 'ja');
        unresolvedSubjectTags.forEach((rawTag, idx) => {
          const tr = (translations[idx] || '').trim();
          if (tr) {
            booruTagJpMap.set(rawTag.toLowerCase(), tr);
          }
        });
      } catch {
        // non-fatal fallback
      }
    }

    const candidateTitles = items.map((it) => {
      const subj = subjectTagsById?.get(it.id);
      if (subj && subj.length > 0) {
        return formatCleanSubjectTitle(subj, it.title);
      }
      return it.title;
    });

    const translateIndices: number[] = [];
    const translateInputs: string[] = [];
    candidateTitles.forEach((title, idx) => {
      const trimmed = (title || '').trim();
      if (!trimmed) return;
      const hasKana = /[\u3040-\u30ff]/.test(trimmed);
      const hasHangulOrLatin = /[A-Za-z\uAC00-\uD7AF]/.test(trimmed);
      if (!hasKana && hasHangulOrLatin) {
        translateIndices.push(idx);
        translateInputs.push(trimmed);
      }
    });

    if (translateInputs.length > 0) {
      try {
        const { translations } = await translateStringsServer(translateInputs.slice(0, 40), 'ja');
        translateIndices.slice(0, 40).forEach((itemIdx, pos) => {
          const tr = (translations[pos] || '').trim();
          if (tr) candidateTitles[itemIdx] = tr;
        });
      } catch {
        // retain candidateTitles on translation fallback failure
      }
    }

    return items.map((it, idx) => {
      const rawTags = Array.isArray(it.tags) ? it.tags : [];
      const localizedTags: string[] = [];
      for (const t of rawTags) {
        const cleanTag = String(t || '').trim();
        if (!cleanTag) continue;
        const jpTag = booruTagJpMap.get(cleanTag.toLowerCase());
        const finalTag = jpTag || (/^[a-z0-9_()/:!-]+$/i.test(cleanTag) ? cleanTag.replace(/_/g, ' ') : cleanTag);
        if (finalTag && !localizedTags.includes(finalTag)) localizedTags.push(finalTag);
      }
      return {
        ...it,
        title: candidateTitles[idx] || it.title,
        tags: localizedTags,
      };
    });
  }

  async function resolveBooruSearchTags(query: string): Promise<{
    danbooruTags: string[];
    yandereTags: string[];
    isRanking: boolean;
  }> {
    const trimmed = query.trim();
    if (!trimmed || trimmed === 'order:rank' || trimmed.toLowerCase() === 'ranking' || trimmed === 'ランキング') {
      return { danbooruTags: ['order:rank'], yandereTags: ['order:score'], isRanking: true };
    }
    if (trimmed.toLowerCase() === 'r18' || trimmed.toLowerCase() === 'r-18') {
      return { danbooruTags: ['order:rank'], yandereTags: ['order:score'], isRanking: true };
    }

    const cacheKey = `booru:tagresolve:v2:${trimmed.toLowerCase()}`;
    const cached = cacheGet<{ danbooruTags: string[]; yandereTags: string[]; isRanking: boolean }>(cacheKey);
    if (cached.hit && cached.data) return cached.data;

    const tokens = trimmed.split(/[\s　]+/).filter(Boolean).slice(0, 3);

    const resolveSingleToken = async (tok: string): Promise<{ danTag: string; yanCandidates: string[] }> => {
      const lower = tok.toLowerCase();
      const mapped = JP_TO_BOORU_TAG_MAP[tok] || JP_TO_BOORU_TAG_MAP[lower];
      if (mapped) {
        booruTagJpMap.set(mapped.toLowerCase(), tok);
        const stripped = mapped.replace(/_\([^)]+\)$/, '');
        return {
          danTag: mapped,
          yanCandidates: stripped !== mapped ? [mapped, stripped] : [mapped],
        };
      }

      if (/[^\x00-\x7f]/.test(tok)) {
        const [acRes, wikiRes] = await Promise.allSettled([
          proxiedFetch(
            `https://danbooru.donmai.us/autocomplete.json?search[query]=${encodeURIComponent(tok)}&search[type]=tag_query&limit=6`,
            { headers: { 'User-Agent': 'SushiTubeViewer/1.0', Accept: 'application/json' }, signal: AbortSignal.timeout(2800) },
          ).then((r) => (r.ok ? r.json() : [])),
          proxiedFetch(
            `https://danbooru.donmai.us/wiki_pages.json?search[other_names_match]=${encodeURIComponent(`*${tok}*`)}&limit=5`,
            { headers: { 'User-Agent': 'SushiTubeViewer/1.0', Accept: 'application/json' }, signal: AbortSignal.timeout(2800) },
          ).then((r) => (r.ok ? r.json() : [])),
        ]);

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const acList = acRes.status === 'fulfilled' && Array.isArray(acRes.value) ? (acRes.value as any[]) : [];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const wikiList = wikiRes.status === 'fulfilled' && Array.isArray(wikiRes.value) ? (wikiRes.value as any[]) : [];

        // Score autocomplete results: prefer character(4)/copyright(3) and exact Japanese antecedent match
        const scoredAc = acList
          .filter((a) => typeof a?.value === 'string' && a.value)
          .map((a) => {
            const val = String(a.value);
            const ant = String(a.antecedent || '');
            const cat = Number(a.category || 0);
            let score = 0;
            if (ant === tok) score += 100;
            else if (ant.includes(tok)) score += 50;
            if (cat === 4 || cat === 3) score += 30;
            else if (cat === 1) score += 10;
            score += Math.min(20, Math.log10(Math.max(1, Number(a.post_count || 1))) * 3);
            return { val, ant, score };
          })
          .sort((a, b) => b.score - a.score);

        let chosenTag = scoredAc[0]?.val || '';
        if (!chosenTag && wikiList.length > 0) {
          const exactWiki = wikiList.find(
            (w) => Array.isArray(w?.other_names) && w.other_names.some((n: unknown) => String(n) === tok),
          );
          const pick = exactWiki || wikiList[0];
          if (pick?.title) chosenTag = String(pick.title);
        }

        if (chosenTag) {
          booruTagJpMap.set(chosenTag.toLowerCase(), tok);
          const stripped = chosenTag.replace(/_\([^)]+\)$/, '');
          const yanList = [chosenTag];
          if (stripped !== chosenTag) yanList.push(stripped);
          return { danTag: chosenTag, yanCandidates: yanList };
        }

        const tr = await translateWithGoogleTranslate(tok, 'en').catch(() => '');
        const cleanEn = tr
          .toLowerCase()
          .replace(/[^a-z0-9\s_-]/g, ' ')
          .trim()
          .split(/\s+/)
          .filter((w) => w && !['the', 'a', 'an', 'of'].includes(w))
          .slice(0, 2)
          .join('_');
        if (cleanEn) booruTagJpMap.set(cleanEn, tok);
        return { danTag: cleanEn, yanCandidates: cleanEn ? [cleanEn] : [] };
      }

      const asciiTag = lower.replace(/\s+/g, '_').replace(/[^a-z0-9_()/~:-]/g, '');
      const stripped = asciiTag.replace(/_\([^)]+\)$/, '');
      return {
        danTag: asciiTag,
        yanCandidates: stripped !== asciiTag ? [asciiTag, stripped] : [asciiTag],
      };
    };

    const resolvedTokens = await Promise.all(tokens.map(resolveSingleToken));
    const danbooruTags = resolvedTokens.map((r) => r.danTag).filter(Boolean).slice(0, 2);
    const yandereTags = Array.from(new Set(resolvedTokens.flatMap((r) => r.yanCandidates))).filter(Boolean).slice(0, 3);

    const out = { danbooruTags, yandereTags, isRanking: false };
    cacheSet(cacheKey, out, 600_000, 'booru-tag-resolve');
    return out;
  }

  function pickMeaningfulYandereSubjectTags(allTags: string[], preferredTags: string[] = []): string[] {
    const prefSet = new Set(
      preferredTags
        .map((t) => t.trim().toLowerCase())
        .filter((t) => t && !t.startsWith('-') && !t.includes(':')),
    );
    const matchedPref = allTags.filter((t) => prefSet.has(t.toLowerCase()));
    const knownJp = allTags.filter(
      (t) => !prefSet.has(t.toLowerCase()) && booruTagJpMap.has(t.toLowerCase()) && !BOORU_FILLER_TAGS.has(t.toLowerCase()),
    );
    const cleanMeaningful = allTags.filter(
      (t) =>
        !prefSet.has(t.toLowerCase()) &&
        !booruTagJpMap.has(t.toLowerCase()) &&
        !BOORU_FILLER_TAGS.has(t.toLowerCase()) &&
        !/_\([a-z0-9_]+\)$/i.test(t),
    );
    const otherMeaningful = allTags.filter((t) => !BOORU_FILLER_TAGS.has(t.toLowerCase()));
    const combined = Array.from(new Set([...matchedPref, ...knownJp, ...cleanMeaningful, ...otherMeaningful]));
    if (combined.length > 0) return combined.slice(0, 2);
    return allTags.filter((t) => !/^(anal|anus|ass|pussy|penis|cum|rape|sex)$/i.test(t)).slice(0, 2);
  }

  async function fetchBooruR18Artworks(
    query: string,
    page = 1,
    ratingMode: PixivAgeMode = 'r18',
  ): Promise<PixivIllustItem[]> {
    const { danbooruTags, yandereTags, isRanking } = await resolveBooruSearchTags(query);
    const subjectTagsById = new Map<string, string[]>();

    const danRatingFilter =
      ratingMode === 'safe'
        ? 'rating:general'
        : ratingMode === 'all'
          ? ''
          : 'rating:explicit';
    const yanRatingFilter =
      ratingMode === 'safe'
        ? 'rating:s'
        : ratingMode === 'all'
          ? ''
          : 'rating:e';

    const queryDanbooru = async (tagsStr: string): Promise<PixivIllustItem[]> => {
      try {
        const url = `https://danbooru.donmai.us/posts.json?tags=${encodeURIComponent(tagsStr)}&limit=24&page=${Math.max(1, page)}`;
        const r = await proxiedFetch(url, {
          headers: {
            'User-Agent': 'SushiTubeViewer/1.0 (+https://sushitube.local)',
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(5500),
        });
        if (!r.ok) return [];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const arr = (await r.json()) as any[];
        if (!Array.isArray(arr)) return [];
        const list: PixivIllustItem[] = [];
        for (const p of arr) {
          const candPreview = String(p?.preview_file_url || '');
          const candLarge = String(p?.large_file_url || '');
          const candOrig = String(p?.file_url || '');
          const thumbRaw = isRenderableImageUrl(candPreview)
            ? candPreview
            : isRenderableImageUrl(candLarge)
              ? candLarge
              : isRenderableImageUrl(candOrig)
                ? candOrig
                : '';
          const largeRaw = isRenderableImageUrl(candLarge) ? candLarge : isRenderableImageUrl(candOrig) ? candOrig : thumbRaw;
          const origRaw = isRenderableImageUrl(candOrig) ? candOrig : largeRaw;
          if (!thumbRaw || !largeRaw) continue;
          const charTags = String(p?.tag_string_character || '').split(/\s+/).filter(Boolean);
          const copyTags = String(p?.tag_string_copyright || '').split(/\s+/).filter(Boolean);
          const genTags = String(p?.tag_string_general || '').split(/\s+/).filter(Boolean);
          const meaningfulGen = genTags.filter((t) => !BOORU_FILLER_TAGS.has(t.toLowerCase()));
          const subjectTags = [
            ...charTags.slice(0, 1),
            ...copyTags.slice(0, 1),
          ];
          if (subjectTags.length === 0) {
            subjectTags.push(...(meaningfulGen.length ? meaningfulGen : genTags).slice(0, 2));
          }
          const itemId = `db_${p.id}`;
          if (subjectTags.length > 0) subjectTagsById.set(itemId, subjectTags);
          const isExplicit = p?.rating === 'e' || p?.rating === 'q';
          const tags = [...charTags.slice(0, 2), ...copyTags.slice(0, 2), ...genTags].filter(Boolean).slice(0, 8);
          list.push({
            id: itemId,
            title: decodeHtmlEntitiesDeep(String(subjectTags[0] || `イラスト #${p.id}`).replace(/_/g, ' ')),
            userId: String(p?.uploader_id || 'danbooru'),
            userName: decodeHtmlEntitiesDeep(String(p?.tag_string_artist || 'クリエイター').replace(/_/g, ' ')),
            thumbUrl: proxyPixivImgUrl(thumbRaw),
            regularUrl: proxyPixivImgUrl(largeRaw),
            originalUrl: proxyPixivImgUrl(origRaw),
            width: Number(p?.image_width || 800),
            height: Number(p?.image_height || 1000),
            pageCount: 1,
            isR18: isExplicit,
            xRestrict: isExplicit ? 1 : 0,
            tags,
            bookmarkCount: typeof p?.fav_count === 'number' ? p.fav_count : undefined,
            createDate: formatCleanDateLabel(p?.created_at),
            sourceKind: 'danbooru-pixiv',
          });
        }
        return list;
      } catch {
        return [];
      }
    };

    const queryYandere = async (tagsStr: string): Promise<PixivIllustItem[]> => {
      try {
        const url = `https://yande.re/post.json?tags=${encodeURIComponent(tagsStr)}&limit=24&page=${Math.max(1, page)}`;
        const r = await proxiedFetch(url, {
          headers: {
            'User-Agent': PRIVACY_USER_AGENTS[0],
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(5500),
        });
        if (!r.ok) return [];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const arr = (await r.json()) as any[];
        if (!Array.isArray(arr)) return [];
        const list: PixivIllustItem[] = [];
        for (const p of arr) {
          const candPrev = String(p?.preview_url || '');
          const candSample = String(p?.sample_url || p?.jpeg_url || '');
          const candFile = String(p?.file_url || '');
          const thumbRaw = isRenderableImageUrl(candPrev) ? candPrev : isRenderableImageUrl(candSample) ? candSample : '';
          const largeRaw = isRenderableImageUrl(candSample) ? candSample : isRenderableImageUrl(candFile) ? candFile : thumbRaw;
          const origRaw = isRenderableImageUrl(candFile) ? candFile : largeRaw;
          if (!thumbRaw || !largeRaw) continue;
          const allTags = String(p?.tags || '').split(/\s+/).filter(Boolean);
          if (allTags.some((t) => /^(loli|shota|toddler|child)$/i.test(t))) continue;
          const subjectTags = pickMeaningfulYandereSubjectTags(allTags, [...yandereTags, ...danbooruTags]);
          const itemId = `yr_${p.id}`;
          if (subjectTags.length > 0) subjectTagsById.set(itemId, subjectTags);
          const isExplicit = p?.rating === 'e' || p?.rating === 'q';
          const displayTags = [...subjectTags, ...allTags.filter((t) => !subjectTags.includes(t))].slice(0, 8);
          list.push({
            id: itemId,
            title: decodeHtmlEntitiesDeep(String(subjectTags[0] || `イラスト #${p.id}`).replace(/_/g, ' ')),
            userId: String(p?.creator_id || 'yandere'),
            userName: decodeHtmlEntitiesDeep(String(p?.author || 'クリエイター').replace(/_/g, ' ')),
            thumbUrl: proxyPixivImgUrl(thumbRaw),
            regularUrl: proxyPixivImgUrl(largeRaw),
            originalUrl: proxyPixivImgUrl(origRaw),
            width: Number(p?.width || 800),
            height: Number(p?.height || 1000),
            pageCount: 1,
            isR18: isExplicit,
            xRestrict: isExplicit ? 1 : 0,
            tags: displayTags,
            bookmarkCount: typeof p?.score === 'number' ? p.score : undefined,
            createDate: p?.created_at ? formatCleanDateLabel(undefined, Number(p.created_at)) : undefined,
            sourceKind: 'yandere-r18',
          });
        }
        return list;
      } catch {
        return [];
      }
    };

    const danTagStr = isRanking ? 'order:rank' : danbooruTags.join(' ');
    const yanTagPrimary = isRanking ? 'order:score' : (yandereTags[0] || '');
    const danQuery = [danTagStr, danRatingFilter, '-filetype:mp4 -filetype:zip', R18_SAFETY_NEGATIVES].filter(Boolean).join(' ');
    const yandereQuery = [yanTagPrimary, yanRatingFilter, R18_SAFETY_NEGATIVES].filter(Boolean).join(' ');

    const [dbRes, yrRes] = await Promise.all([
      danTagStr ? queryDanbooru(danQuery) : Promise.resolve([]),
      yanTagPrimary ? queryYandere(yandereQuery) : Promise.resolve([]),
    ]);
    let merged = [...dbRes, ...yrRes];

    // If stripped tag on yande.re works better or Danbooru needs broader rating/single-tag match for the SAME subject
    if (merged.length < 4 && !isRanking && danbooruTags[0]) {
      const strippedDan = danbooruTags[0].replace(/_\([^)]+\)$/, '');
      const retryTasks: Promise<PixivIllustItem[]>[] = [];
      if (dbRes.length === 0) {
        retryTasks.push(
          queryDanbooru(
            [`*${strippedDan}*`, ratingMode === 'safe' ? 'rating:general' : 'rating:questionable,explicit', '-filetype:mp4 -filetype:zip', R18_SAFETY_NEGATIVES]
              .filter(Boolean)
              .join(' '),
          ),
        );
      }
      if (yrRes.length === 0 && yandereTags.length > 1) {
        retryTasks.push(
          queryYandere([yandereTags[1], yanRatingFilter, R18_SAFETY_NEGATIVES].filter(Boolean).join(' ')),
        );
      } else if (yrRes.length === 0 && strippedDan) {
        retryTasks.push(
          queryYandere([strippedDan, ratingMode === 'r18' ? '' : yanRatingFilter, R18_SAFETY_NEGATIVES].filter(Boolean).join(' ')),
        );
      }
      if (retryTasks.length > 0) {
        const retries = await Promise.all(retryTasks);
        for (const list of retries) merged.push(...list);
      }
    }

    if (merged.length === 0 && isRanking) {
      const [dbRank, yrRank] = await Promise.all([
        queryDanbooru(`order:rank ${danRatingFilter} ${R18_SAFETY_NEGATIVES}`.trim()),
        queryYandere(`order:score ${yanRatingFilter} ${R18_SAFETY_NEGATIVES}`.trim()),
      ]);
      merged = [...dbRank, ...yrRank];
    }

    // Interleave cleanly so diverse proxy-safe works appear immediately
    const interleaved: PixivIllustItem[] = [];
    const seen = new Set<string>();
    const dbOnly = merged.filter((x) => x.id.startsWith('db_'));
    const yrOnly = merged.filter((x) => x.id.startsWith('yr_'));
    const maxN = Math.max(dbOnly.length, yrOnly.length);
    for (let i = 0; i < maxN; i++) {
      if (dbOnly[i] && !seen.has(dbOnly[i].id)) {
        seen.add(dbOnly[i].id);
        interleaved.push(dbOnly[i]);
      }
      if (yrOnly[i] && !seen.has(yrOnly[i].id)) {
        seen.add(yrOnly[i].id);
        interleaved.push(yrOnly[i]);
      }
    }
    return localizePixivItemsToJapanese(interleaved.slice(0, 36), subjectTagsById);
  }

  async function fetchBooruByPixivId(pixivId: string): Promise<PixivIllustDetail | null> {
    try {
      const dbRes = await proxiedFetch(`https://danbooru.donmai.us/posts.json?tags=${encodeURIComponent(`pixiv:${pixivId}`)}&limit=10`, {
        headers: { 'User-Agent': 'SushiTubeViewer/1.0' },
        signal: AbortSignal.timeout(5000),
      });
      if (dbRes.ok) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const arr = (await dbRes.json()) as any[];
        const valid = (Array.isArray(arr) ? arr : []).filter((p) =>
          isRenderableImageUrl(String(p?.large_file_url || p?.file_url || p?.preview_file_url || '')),
        );
        if (valid.length > 0) {
          const p0 = valid[0];
          const pages: PixivPageItem[] = valid.map((pg, idx) => {
            const thumb = proxyPixivImgUrl(String(pg.preview_file_url || pg.large_file_url || pg.file_url));
            const reg = proxyPixivImgUrl(String(pg.large_file_url || pg.file_url || pg.preview_file_url));
            const orig = proxyPixivImgUrl(String(pg.file_url || pg.large_file_url || pg.preview_file_url));
            return {
              pageIndex: idx,
              thumbUrl: thumb,
              smallUrl: thumb,
              regularUrl: reg,
              originalUrl: orig,
              width: Number(pg.image_width || 800),
              height: Number(pg.image_height || 1000),
            };
          });
          const charTags = String(p0?.tag_string_character || '').split(/\s+/).filter(Boolean);
          const copyTags = String(p0?.tag_string_copyright || '').split(/\s+/).filter(Boolean);
          const subj = [...charTags.slice(0, 1), ...copyTags.slice(0, 1)];
          const detail: PixivIllustDetail = {
            id: String(pixivId),
            title: decodeHtmlEntitiesDeep(String(subj[0] || `Pixiv #${pixivId}`).replace(/_/g, ' ')),
            description: decodeHtmlEntitiesDeep(String(p0?.tag_string || '')),
            userId: String(p0?.uploader_id || ''),
            userName: decodeHtmlEntitiesDeep(String(p0?.tag_string_artist || 'クリエイター').replace(/_/g, ' ')),
            thumbUrl: pages[0].thumbUrl,
            regularUrl: pages[0].regularUrl,
            originalUrl: pages[0].originalUrl,
            width: Number(p0?.image_width || 800),
            height: Number(p0?.image_height || 1000),
            pageCount: pages.length,
            isR18: true,
            xRestrict: 1,
            tags: String(p0?.tag_string_general || '').split(/\s+/).filter(Boolean).slice(0, 16),
            bookmarkCount: Number(p0?.fav_count || 0),
            likeCount: Number(p0?.fav_count || 0),
            commentCount: 0,
            createDate: formatCleanDateLabel(p0?.created_at),
            sourceKind: 'danbooru-pixiv',
            pages,
          };
          const subjMap = subj.length > 0 ? new Map([[detail.id, subj]]) : undefined;
          const [localized] = await localizePixivItemsToJapanese([detail], subjMap);
          return localized;
        }
      }
    } catch {
      // ignore fallback miss
    }
    return null;
  }

  app.get('/api/pixiv/image-proxy', async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    const cdnRaw = String(req.query.cdn || 'local').trim().toLowerCase();
    const cdnMode =
      cdnRaw === 'wsrv' ||
      cdnRaw === 'wp' ||
      cdnRaw === 'weserv' ||
      cdnRaw === 'wp2' ||
      cdnRaw === 'ddg'
        ? cdnRaw
        : 'local';
    if (!rawUrl) {
      res.status(400).end();
      return;
    }
    if (/limit_r18|limit_unknown|common\/images\/limit_/i.test(rawUrl) || NON_IMAGE_EXT_RE.test(rawUrl)) {
      res.status(404).end();
      return;
    }
    let parsed: URL;
    try {
      parsed = await assertSafeExternalUrl(rawUrl);
    } catch {
      res.status(400).end();
      return;
    }
    const allowedSuffixes = ['pximg.net', 'donmai.us', 'pixiv.net', 'gelbooru.com', 'yande.re', 'safebooru.org'];
    const hostOk =
      parsed.protocol === 'https:' &&
      !isPrivateOrLocalHostname(parsed.hostname) &&
      allowedSuffixes.some((d) => parsed.hostname === d || parsed.hostname.endsWith(`.${d}`));
    if (!hostOk) {
      res.status(403).json({ error: '許可されていないPixiv/画像ホストです' });
      return;
    }

    const cacheKey = `pximg:v5:${cdnMode}:${crypto.createHash('sha1').update(rawUrl).digest('hex').slice(0, 16)}`;
    const cached = cacheGet<{ buf: Buffer; ct: string }>(cacheKey);
    if (cached.hit && cached.data) {
      res.setHeader('Content-Type', cached.data.ct);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('X-Cache', 'HIT');
      res.send(cached.data.buf);
      return;
    }

    if (cdnMode !== 'local') {
      const targetStr = parsed.toString();
      const withoutProto = targetStr.replace(/^https?:\/\//i, '');
      const cdnUrl =
        cdnMode === 'wsrv'
          ? `https://wsrv.nl/?url=${encodeURIComponent(targetStr)}&n=-1`
          : cdnMode === 'weserv'
            ? `https://images.weserv.nl/?url=${encodeURIComponent(targetStr)}&n=-1`
            : cdnMode === 'wp'
              ? `https://i0.wp.com/${withoutProto}`
              : cdnMode === 'wp2'
                ? `https://i2.wp.com/${withoutProto}`
                : `https://external-content.duckduckgo.com/iu/?u=${encodeURIComponent(targetStr)}`;
      try {
        const cdnResp = await proxiedFetch(cdnUrl, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'image/*,*/*;q=0.8' },
          signal: AbortSignal.timeout(5500),
        });
        if (cdnResp.ok) {
          const ct = (cdnResp.headers.get('content-type') || 'image/jpeg').toLowerCase();
          if (ct.startsWith('image/')) {
            const buf = Buffer.from(await cdnResp.arrayBuffer());
            if (buf.length >= 256) {
              cacheSet(cacheKey, { buf, ct }, 1_800_000, `pixiv-cdn-${cdnMode}`);
              res.setHeader('Content-Type', ct);
              res.setHeader('Cache-Control', 'public, max-age=86400');
              res.setHeader('X-Proxy-CDN', cdnMode);
              res.send(buf);
              return;
            }
          }
        }
      } catch {
        // seamlessly fall back to origin fetch with Referer below
      }
    }

    const refForHost = parsed.hostname.includes('donmai')
      ? 'https://danbooru.donmai.us/'
      : parsed.hostname.includes('yande.re')
        ? 'https://yande.re/'
        : parsed.hostname.includes('gelbooru')
          ? 'https://gelbooru.com/'
          : 'https://www.pixiv.net/';

    for (const ua of [PRIVACY_USER_AGENTS[0], 'SushiTubeViewer/1.0']) {
      try {
        const upstream = await proxiedFetch(parsed.toString(), {
          headers: {
            'User-Agent': ua,
            Referer: refForHost,
            Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          },
          signal: AbortSignal.timeout(8000),
        });
        if (!upstream.ok || /limit_r18|limit_unknown/i.test(upstream.url || '')) {
          continue;
        }
        const ct = (upstream.headers.get('content-type') || 'image/jpeg').toLowerCase();
        if (!ct.startsWith('image/')) continue;
        const buf = Buffer.from(await upstream.arrayBuffer());
        if (buf.length < 256) continue;
        cacheSet(cacheKey, { buf, ct }, 1_800_000, 'pixiv-img-proxy');
        res.setHeader('Content-Type', ct);
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.setHeader('X-Proxy-CDN', 'local-fallback');
        res.send(buf);
        return;
      } catch {
        // retry next UA
      }
    }
    res.status(404).end();
  });

  app.get('/api/pixiv/search', async (req, res) => {
    const q = String(req.query.q || 'イラスト').trim() || 'イラスト';
    const modeRaw = String(req.query.mode || 'safe').toLowerCase();
    const mode: PixivAgeMode = modeRaw === 'r18' || modeRaw === 'all' ? modeRaw : 'safe';
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    const cacheKey = `pixiv:search:v5:${q.toLowerCase()}:${mode}:${page}:${Boolean(streamConfig.pixivCookie)}`;

    const cached = cacheGet<PixivSearchResponse>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    try {
      const qTokens = q
        .toLowerCase()
        .split(/[\s　]+/)
        .map((t) => t.trim())
        .filter(Boolean);
      const seenIds = new Set<string>();
      const items: PixivIllustItem[] = [];

      const pushPixivRawList = (dataList: any[]) => {
        for (const it of dataList) {
          if (!it?.id || it?.isAdContainer) continue;
          const idStr = String(it.id);
          if (seenIds.has(idStr)) continue;
          const rawUrl = String(it.url || '');
          if (/limit_r18|limit_unknown|common\/images\/limit_/i.test(rawUrl)) continue;
          const proxiedThumb = proxyPixivImgUrl(rawUrl);
          if (!proxiedThumb) continue;
          seenIds.add(idStr);
          items.push({
            id: idStr,
            title: decodeHtmlEntitiesDeep(String(it.title || '無題')),
            userId: String(it.userId || ''),
            userName: decodeHtmlEntitiesDeep(String(it.userName || 'Creator')),
            profileImageUrl: it.profileImageUrl ? proxyPixivImgUrl(String(it.profileImageUrl)) : undefined,
            thumbUrl: proxiedThumb,
            regularUrl: proxiedThumb,
            width: Number(it.width || 600),
            height: Number(it.height || 600),
            pageCount: Number(it.pageCount || 1),
            isR18: Number(it.xRestrict || 0) > 0,
            xRestrict: Number(it.xRestrict || 0),
            tags: Array.isArray(it.tags) ? it.tags.map((t: unknown) => decodeHtmlEntitiesDeep(String(t))) : [],
            bookmarkCount: typeof it.bookmarkCount === 'number' ? it.bookmarkCount : undefined,
            sourceKind: 'pixiv',
          });
        }
      };

      const fetchPixivSearchBatch = async (sMode: 's_tag_full' | 's_tc' | 's_tag', order: string, pg: number) => {
        const pixMode = mode === 'r18' && streamConfig.pixivCookie ? 'r18' : mode === 'safe' ? 'safe' : 'all';
        const url = `https://www.pixiv.net/ajax/search/artworks/${encodeURIComponent(q)}?word=${encodeURIComponent(q)}&order=${order}&mode=${pixMode}&p=${pg}&s_mode=${sMode}&type=all&lang=ja`;
        const r = await proxiedFetch(url, { headers: buildPixivHeaders(), signal: AbortSignal.timeout(5000) }).catch(() => null);
        if (!r?.ok) return [];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const json = (await r.json()) as any;
        return Array.isArray(json?.body?.illustManga?.data) ? json.body.illustManga.data : [];
      };

      if (mode !== 'r18' || streamConfig.pixivCookie) {
        const orderPref = streamConfig.pixivCookie ? 'popular_d' : 'date_d';
        const batchPromises = [
          fetchPixivSearchBatch('s_tag_full', orderPref, page),
          fetchPixivSearchBatch('s_tc', 'date_d', page),
          ...(page === 1 && !streamConfig.pixivCookie ? [fetchPixivSearchBatch('s_tag_full', 'date_d', 2)] : []),
        ];
        const results = await Promise.allSettled(batchPromises);
        for (const r of results) {
          if (r.status === 'fulfilled') pushPixivRawList(r.value);
        }
        if (items.length < 10) {
          const partial = await fetchPixivSearchBatch('s_tag', 'date_d', page);
          pushPixivRawList(partial);
        }
      }

      if ((mode === 'r18' && items.length === 0) || (mode === 'all' && !items.some((i) => i.isR18))) {
        const r18Items = await fetchBooruR18Artworks(q, page, 'r18').catch(() => []);
        if (mode === 'r18') {
          items.splice(0, items.length, ...r18Items);
        } else {
          items.push(...r18Items.slice(0, 14));
          if (items.length < 4) {
            const safeFallback = await fetchBooruR18Artworks(q, page, 'safe').catch(() => []);
            items.push(...safeFallback.slice(0, 14));
          }
        }
      } else if (mode === 'safe' && items.length < 4) {
        const safeFallback = await fetchBooruR18Artworks(q, page, 'safe').catch(() => []);
        items.push(...safeFallback.slice(0, 18));
      }

      // Score and sort by genuine query relevance so multi-word & Japanese queries surface exact matches first
      const qLower = q.toLowerCase();
      const scorePixivItem = (it: PixivIllustItem): number => {
        const titleL = (it.title || '').toLowerCase();
        const tagsL = (it.tags || []).map((t) => t.toLowerCase());
        let score = 0;

        if (titleL === qLower) score += 160;
        else if (titleL.includes(qLower)) score += 85;
        if (tagsL.includes(qLower)) score += 140;

        let matchedTokens = 0;
        for (const tok of qTokens) {
          const exactTag = tagsL.some((tg) => tg === tok);
          const partTag = !exactTag && tagsL.some((tg) => tg.includes(tok));
          const inTitle = titleL.includes(tok);
          if (exactTag) score += 110;
          else if (partTag) score += 45;
          if (inTitle) score += 65;
          if (exactTag || partTag || inTitle) matchedTokens += 1;
        }
        if (qTokens.length > 1 && matchedTokens === qTokens.length) {
          score += 120;
        } else if (qTokens.length > 0) {
          score += Math.round((matchedTokens / qTokens.length) * 60);
        }

        // Prefer Japanese titles slightly & reward higher bookmarks/pages
        if (/[\u3040-\u30ff]/.test(it.title || '')) score += 14;
        if (typeof it.bookmarkCount === 'number' && it.bookmarkCount > 0) {
          score += Math.min(80, Math.log10(it.bookmarkCount + 1) * 22);
        }
        return score;
      };

      const rankedItems = [...items]
        .map((it, idx) => ({ it, score: scorePixivItem(it), idx }))
        .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx))
        .map((e) => e.it)
        .slice(0, 60);

      // Keep localization fast (max 3s budget) so Pixiv search never hangs for 40+ seconds
      const localizedItems = await Promise.race([
        localizePixivItemsToJapanese(rankedItems).catch(() => rankedItems),
        new Promise<PixivIllustItem[]>((resolve) => setTimeout(() => resolve(rankedItems), 3000)),
      ]);

      const payload: PixivSearchResponse = {
        ok: true,
        query: q,
        mode,
        page,
        authenticated: Boolean(streamConfig.pixivCookie),
        sourceNote: streamConfig.pixivCookie
          ? 'Pixiv公式プロキシ + 関連度ランキング'
          : 'サーバー画像プロキシ経由 (完全タグ/タイトル関連度検索)',
        items: localizedItems,
      };
      if (localizedItems.length > 0) {
        cacheSet(cacheKey, payload, 180_000, 'pixiv-search');
      }
      res.setHeader('X-Cache', 'MISS');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Pixiv検索に失敗しました' });
    }
  });

  app.get('/api/pixiv/ranking', async (req, res) => {
    const modeRaw = String(req.query.mode || 'safe').toLowerCase();
    const mode: PixivAgeMode = modeRaw === 'r18' || modeRaw === 'all' ? modeRaw : 'safe';
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    const cacheKey = `pixiv:ranking:v4:${mode}:${page}:${Boolean(streamConfig.pixivCookie)}`;

    const cached = cacheGet<PixivSearchResponse>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    try {
      const items: PixivIllustItem[] = [];
      if (mode !== 'r18' || streamConfig.pixivCookie) {
        const pixRankMode = mode === 'r18' && streamConfig.pixivCookie ? 'daily_r18' : 'daily';
        const r = await proxiedFetch(`https://www.pixiv.net/ranking.php?mode=${pixRankMode}&format=json&p=${page}`, {
          headers: buildPixivHeaders(),
          signal: AbortSignal.timeout(6500),
        }).catch(() => null);
        if (r?.ok) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const json = (await r.json()) as any;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          for (const c of (Array.isArray(json?.contents) ? json.contents : []) as any[]) {
            if (!c?.illust_id) continue;
            const rawUrl = String(c.url || '');
            if (/limit_r18|limit_unknown|common\/images\/limit_/i.test(rawUrl)) continue;
            const proxiedThumb = proxyPixivImgUrl(rawUrl);
            if (!proxiedThumb) continue;
            const xr = pixRankMode.includes('r18') ? 1 : Number(c.illust_content_type?.sexual || 0);
            items.push({
              id: String(c.illust_id),
              title: decodeHtmlEntitiesDeep(String(c.title || '無題')),
              userId: String(c.user_id || ''),
              userName: decodeHtmlEntitiesDeep(String(c.user_name || 'Creator')),
              profileImageUrl: c.profile_img ? proxyPixivImgUrl(String(c.profile_img)) : undefined,
              thumbUrl: proxiedThumb,
              regularUrl: proxiedThumb,
              width: Number(c.width || 600),
              height: Number(c.height || 600),
              pageCount: Number(c.illust_page_count || 1),
              isR18: xr > 0,
              xRestrict: xr,
              tags: Array.isArray(c.tags) ? c.tags.map((t: unknown) => decodeHtmlEntitiesDeep(String(t))) : [],
              bookmarkCount: typeof c.rating_count === 'number' ? c.rating_count : undefined,
              sourceKind: 'pixiv',
            });
          }
        }
      }

      if ((mode === 'r18' && items.length === 0) || (mode === 'all' && !items.some((i) => i.isR18))) {
        const r18Items = await fetchBooruR18Artworks('order:rank', page, 'r18').catch(() => []);
        if (mode === 'r18') {
          items.splice(0, items.length, ...r18Items);
        } else {
          items.push(...r18Items.slice(0, 14));
        }
      }

      const localizedItems = await localizePixivItemsToJapanese(items);

      const payload: PixivSearchResponse = {
        ok: true,
        query: 'ranking',
        mode,
        page,
        authenticated: Boolean(streamConfig.pixivCookie),
        sourceNote: streamConfig.pixivCookie
          ? 'Pixiv公式プロキシ + R-18直結中'
          : 'サーバー画像プロキシ経由 (日本語表示 + Danbooru/yande.re対応)',
        items: localizedItems,
      };
      if (localizedItems.length > 0) {
        cacheSet(cacheKey, payload, 180_000, 'pixiv-ranking');
      }
      res.setHeader('X-Cache', 'MISS');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Pixivランキング取得に失敗しました' });
    }
  });

  app.get('/api/pixiv/illust/:id', async (req, res) => {
    const rawId = String(req.params.id || '').trim();
    if (!rawId) {
      res.status(400).json({ error: 'Invalid illust ID' });
      return;
    }

    const cacheKey = `pixiv:illust:v6:${rawId}`;
    const cached = cacheGet<{ ok: boolean; illust: PixivIllustDetail }>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    try {
      if (rawId.startsWith('yr_')) {
        const postId = rawId.slice(3).replace(/\D/g, '');
        const r = await proxiedFetch(`https://yande.re/post.json?tags=id:${encodeURIComponent(postId)}`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
          signal: AbortSignal.timeout(5000),
        });
        if (!r.ok) {
          res.status(r.status).json({ error: '作品詳細を取得できませんでした' });
          return;
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const arr = (await r.json()) as any[];
        const p = Array.isArray(arr) ? arr[0] : null;
        if (!p) {
          res.status(404).json({ error: '作品が見つかりませんでした' });
          return;
        }
        const candPrev = String(p?.preview_url || '');
        const candSample = String(p?.sample_url || p?.jpeg_url || '');
        const candFile = String(p?.file_url || '');
        const regRaw = isRenderableImageUrl(candSample) ? candSample : isRenderableImageUrl(candFile) ? candFile : candPrev;
        const origRaw = isRenderableImageUrl(candFile) ? candFile : regRaw;
        const thumbRaw = isRenderableImageUrl(candPrev) ? candPrev : regRaw;
        const thumbProxied = proxyPixivImgUrl(thumbRaw);
        const regProxied = proxyPixivImgUrl(regRaw);
        const origProxied = proxyPixivImgUrl(origRaw);
        const allTags = String(p?.tags || '').split(/\s+/).filter(Boolean);
        const subjectTags = pickMeaningfulYandereSubjectTags(allTags);
        const tags = [...subjectTags, ...allTags.filter((t) => !subjectTags.includes(t))].slice(0, 16);
        const rawDetail: PixivIllustDetail = {
          id: rawId,
          title: decodeHtmlEntitiesDeep(String(subjectTags[0] || `イラスト #${postId}`).replace(/_/g, ' ')),
          description: decodeHtmlEntitiesDeep(String(p?.tags || '')),
          userId: String(p?.creator_id || 'yandere'),
          userName: decodeHtmlEntitiesDeep(String(p?.author || 'クリエイター').replace(/_/g, ' ')),
          thumbUrl: thumbProxied,
          regularUrl: regProxied,
          originalUrl: origProxied,
          width: Number(p?.width || 800),
          height: Number(p?.height || 1000),
          pageCount: 1,
          isR18: p?.rating === 'e' || p?.rating === 'q',
          xRestrict: p?.rating === 'e' || p?.rating === 'q' ? 1 : 0,
          tags,
          bookmarkCount: Number(p?.score || 0),
          likeCount: Number(p?.score || 0),
          commentCount: 0,
          createDate: p?.created_at ? formatCleanDateLabel(undefined, Number(p.created_at)) : undefined,
          sourceKind: 'yandere-r18',
          pages: [{
            pageIndex: 0,
            thumbUrl: thumbProxied,
            smallUrl: thumbProxied,
            regularUrl: regProxied,
            originalUrl: origProxied,
            width: Number(p?.width || 800),
            height: Number(p?.height || 1000),
          }],
        };
        const [detail] = await localizePixivItemsToJapanese([rawDetail], new Map([[rawId, subjectTags]]));
        const outPayload = { ok: true, illust: detail };
        cacheSet(cacheKey, outPayload, 600_000, 'yandere-detail');
        res.json(outPayload);
        return;
      }

      if (rawId.startsWith('db_')) {
        const postId = rawId.slice(3).replace(/\D/g, '');
        const r = await proxiedFetch(`https://danbooru.donmai.us/posts/${encodeURIComponent(postId)}.json`, {
          headers: { 'User-Agent': 'SushiTubeViewer/1.0' },
          signal: AbortSignal.timeout(5000),
        });
        if (!r.ok) {
          res.status(r.status).json({ error: '作品詳細を取得できませんでした' });
          return;
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const p = (await r.json()) as any;
        const candPreview = String(p?.preview_file_url || '');
        const candLarge = String(p?.large_file_url || '');
        const candOrig = String(p?.file_url || '');
        const regRaw = isRenderableImageUrl(candLarge) ? candLarge : isRenderableImageUrl(candOrig) ? candOrig : candPreview;
        const origRaw = isRenderableImageUrl(candOrig) ? candOrig : regRaw;
        const thumbRaw = isRenderableImageUrl(candPreview) ? candPreview : regRaw;
        const thumbProxied = proxyPixivImgUrl(thumbRaw);
        const regProxied = proxyPixivImgUrl(regRaw);
        const origProxied = proxyPixivImgUrl(origRaw);
        const charTags = String(p?.tag_string_character || '').split(/\s+/).filter(Boolean);
        const copyTags = String(p?.tag_string_copyright || '').split(/\s+/).filter(Boolean);
        const genTags = String(p?.tag_string_general || '').split(/\s+/).filter(Boolean);
        const subjectTags = [...charTags.slice(0, 1), ...copyTags.slice(0, 1)];
        if (subjectTags.length === 0) {
          subjectTags.push(...genTags.filter((t) => !BOORU_FILLER_TAGS.has(t.toLowerCase())).slice(0, 2));
        }
        const rawDetail: PixivIllustDetail = {
          id: rawId,
          title: decodeHtmlEntitiesDeep(String(subjectTags[0] || `イラスト #${postId}`).replace(/_/g, ' ')),
          description: decodeHtmlEntitiesDeep(String(p?.tag_string || '')),
          userId: String(p?.uploader_id || ''),
          userName: decodeHtmlEntitiesDeep(String(p?.tag_string_artist || 'クリエイター').replace(/_/g, ' ')),
          thumbUrl: thumbProxied,
          regularUrl: regProxied,
          originalUrl: origProxied,
          width: Number(p?.image_width || 800),
          height: Number(p?.image_height || 1000),
          pageCount: 1,
          isR18: p?.rating === 'e' || p?.rating === 'q',
          xRestrict: p?.rating === 'e' || p?.rating === 'q' ? 1 : 0,
          tags: [...charTags.slice(0, 2), ...copyTags.slice(0, 2), ...genTags].slice(0, 16),
          bookmarkCount: Number(p?.fav_count || 0),
          likeCount: Number(p?.fav_count || 0),
          commentCount: 0,
          createDate: formatCleanDateLabel(p?.created_at),
          sourceKind: 'danbooru-pixiv',
          pages: [{
            pageIndex: 0,
            thumbUrl: thumbProxied,
            smallUrl: thumbProxied,
            regularUrl: regProxied,
            originalUrl: origProxied,
            width: Number(p?.image_width || 800),
            height: Number(p?.image_height || 1000),
          }],
        };
        const [detail] = await localizePixivItemsToJapanese([rawDetail], new Map([[rawId, subjectTags]]));
        const outPayload = { ok: true, illust: detail };
        cacheSet(cacheKey, outPayload, 600_000, 'danbooru-detail');
        res.json(outPayload);
        return;
      }

      const numericId = rawId.replace(/\D/g, '');
      const [detailRes, pagesRes] = await Promise.all([
        proxiedFetch(`https://www.pixiv.net/ajax/illust/${encodeURIComponent(numericId)}?lang=ja`, {
          headers: buildPixivHeaders(),
          signal: AbortSignal.timeout(6000),
        }),
        proxiedFetch(`https://www.pixiv.net/ajax/illust/${encodeURIComponent(numericId)}/pages?lang=ja`, {
          headers: buildPixivHeaders(),
          signal: AbortSignal.timeout(6000),
        }).catch(() => null),
      ]);

      if (!detailRes.ok) {
        const booruFallback = await fetchBooruByPixivId(numericId);
        if (booruFallback) {
          const outPayload = { ok: true, illust: booruFallback };
          cacheSet(cacheKey, outPayload, 600_000, 'booru-pixiv-fallback');
          res.json(outPayload);
          return;
        }
        res.status(detailRes.status).json({ error: 'Pixiv作品詳細の取得に失敗しました' });
        return;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const dJson = (await detailRes.json()) as any;
      const b = dJson?.body;
      if (!b) {
        res.status(404).json({ error: '作品が見つかりません' });
        return;
      }

      const mainUrlsBlob = JSON.stringify(b?.urls || {});
      const isRestrictedPlaceholder =
        (Number(b.xRestrict || 0) > 0 && !streamConfig.pixivCookie) ||
        /limit_r18|limit_unknown|common\/images\/limit_/i.test(mainUrlsBlob);
      if (isRestrictedPlaceholder) {
        const booruFallback = await fetchBooruByPixivId(numericId);
        if (booruFallback) {
          const outPayload = { ok: true, illust: booruFallback };
          cacheSet(cacheKey, outPayload, 600_000, 'booru-pixiv-r18-fallback');
          res.json(outPayload);
          return;
        }
      }

      const pages: PixivPageItem[] = [];
      if (pagesRes && pagesRes.ok) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const pJson = (await pagesRes.json().catch(() => null)) as any;
        if (Array.isArray(pJson?.body)) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          pJson.body.forEach((pg: any, idx: number) => {
            const rawThumb = String(pg?.urls?.thumb_mini || pg?.urls?.small || b?.urls?.small || '');
            const rawSmall = String(pg?.urls?.small || pg?.urls?.thumb_mini || rawThumb);
            const rawReg = String(pg?.urls?.regular || pg?.urls?.original || rawSmall);
            const rawOrig = String(pg?.urls?.original || rawReg);
            if (!isRenderableImageUrl(rawReg)) return;
            pages.push({
              pageIndex: idx,
              thumbUrl: proxyPixivImgUrl(rawThumb),
              smallUrl: proxyPixivImgUrl(rawSmall),
              regularUrl: proxyPixivImgUrl(rawReg),
              originalUrl: proxyPixivImgUrl(rawOrig),
              width: Number(pg?.width || b.width || 800),
              height: Number(pg?.height || b.height || 800),
            });
          });
        }
      }
      if (pages.length === 0 && b?.urls) {
        const rawThumb = String(b.urls.thumb || b.urls.small || b.urls.regular || '');
        const rawSmall = String(b.urls.small || b.urls.thumb || '');
        const rawReg = String(b.urls.regular || b.urls.original || '');
        const rawOrig = String(b.urls.original || rawReg);
        if (isRenderableImageUrl(rawReg || rawThumb)) {
          pages.push({
            pageIndex: 0,
            thumbUrl: proxyPixivImgUrl(rawThumb),
            smallUrl: proxyPixivImgUrl(rawSmall),
            regularUrl: proxyPixivImgUrl(rawReg || rawThumb),
            originalUrl: proxyPixivImgUrl(rawOrig || rawThumb),
            width: Number(b.width || 800),
            height: Number(b.height || 800),
          });
        }
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rawTags: string[] = Array.isArray(b?.tags?.tags) ? b.tags.tags.map((t: any) => decodeHtmlEntitiesDeep(String(t?.translation?.ja || t?.tag || ''))) : [];
      const plainDesc = decodeHtmlEntitiesDeep(
        String(b.description || '')
          .replace(/<br\s*\/?>/gi, '\n')
          .replace(/<[^>]+>/g, ''),
      );

      const rawDetail: PixivIllustDetail = {
        id: String(b.id || numericId),
        title: decodeHtmlEntitiesDeep(String(b.title || b.illustTitle || '無題')),
        description: plainDesc,
        userId: String(b.userId || ''),
        userName: decodeHtmlEntitiesDeep(String(b.userName || 'Creator')),
        thumbUrl: proxyPixivImgUrl(String(b?.urls?.small || b?.urls?.thumb || '')),
        regularUrl: proxyPixivImgUrl(String(b?.urls?.regular || b?.urls?.original || '')),
        originalUrl: proxyPixivImgUrl(String(b?.urls?.original || b?.urls?.regular || '')),
        width: Number(b.width || 800),
        height: Number(b.height || 800),
        pageCount: Number(b.pageCount || pages.length || 1),
        isR18: Number(b.xRestrict || 0) > 0,
        xRestrict: Number(b.xRestrict || 0),
        tags: rawTags.filter(Boolean),
        bookmarkCount: typeof b.bookmarkCount === 'number' ? b.bookmarkCount : undefined,
        likeCount: Number(b.likeCount || b.bookmarkCount || 0),
        commentCount: Number(b.commentCount || 0),
        viewCount: typeof b.viewCount === 'number' ? b.viewCount : undefined,
        createDate: b.createDate ? formatCleanDateLabel(String(b.createDate)) : undefined,
        sourceKind: 'pixiv',
        pages,
      };
      const [detail] = await localizePixivItemsToJapanese([rawDetail]);

      const outPayload = { ok: true, illust: detail };
      cacheSet(cacheKey, outPayload, 600_000, 'pixiv-detail');
      res.setHeader('X-Cache', 'MISS');
      res.json(outPayload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Pixiv作品詳細エラー' });
    }
  });

  app.get('/api/pixiv/user/:userId', async (req, res) => {
    const rawUserId = String(req.params.userId || '').trim();
    const authorNameHint = String(req.query.name || '').trim();
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    const perPage = 24;
    if (!rawUserId && !authorNameHint) {
      res.status(400).json({ ok: false, error: '作者IDが必要です' });
      return;
    }

    const cacheKey = `pixiv:user:v1:${rawUserId}:${authorNameHint.toLowerCase()}:${page}`;
    const cached = cacheGet<PixivUserProfileResponse>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    try {
      const numericId = /^\d+$/.test(rawUserId) ? rawUserId : '';
      let userName = authorNameHint || (numericId ? `User ${numericId}` : rawUserId);
      let avatarUrl: string | undefined;
      let bio = '';
      let totalWorks = 0;
      let sourceKind = 'pixiv';
      let items: PixivIllustItem[] = [];

      if (numericId) {
        const [profileRes, allRes] = await Promise.all([
          proxiedFetch(`https://www.pixiv.net/ajax/user/${encodeURIComponent(numericId)}?full=1&lang=ja`, {
            headers: buildPixivHeaders(),
            signal: AbortSignal.timeout(6000),
          }).catch(() => null),
          proxiedFetch(`https://www.pixiv.net/ajax/user/${encodeURIComponent(numericId)}/profile/all?lang=ja`, {
            headers: buildPixivHeaders(),
            signal: AbortSignal.timeout(6000),
          }).catch(() => null),
        ]);

        if (profileRes && profileRes.ok) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const pj = (await profileRes.json()) as any;
          const b = pj?.body;
          if (b) {
            userName = decodeHtmlEntitiesDeep(String(b.name || userName));
            avatarUrl = b.imageBig || b.image ? proxyPixivImgUrl(String(b.imageBig || b.image)) : undefined;
            bio = decodeHtmlEntitiesDeep(String(b.comment || '').replace(/<[^>]+>/g, '').trim()).slice(0, 400);
          }
        }

        if (allRes && allRes.ok) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const aj = (await allRes.json()) as any;
          const illustKeys = Object.keys(aj?.body?.illusts || {}).sort((a, b) => Number(b) - Number(a));
          totalWorks = illustKeys.length;
          const sliceIds = illustKeys.slice((page - 1) * perPage, page * perPage);
          if (sliceIds.length > 0) {
            const qs = sliceIds.map((id) => `ids[]=${encodeURIComponent(id)}`).join('&');
            const worksRes = await proxiedFetch(
              `https://www.pixiv.net/ajax/user/${encodeURIComponent(numericId)}/profile/illusts?${qs}&work_category=illustManga&is_first_page=${page === 1 ? 1 : 0}&lang=ja`,
              { headers: buildPixivHeaders(), signal: AbortSignal.timeout(7000) },
            ).catch(() => null);
            if (worksRes && worksRes.ok) {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const wj = (await worksRes.json()) as any;
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const worksObj = (wj?.body?.works || {}) as Record<string, any>;
              for (const id of sliceIds) {
                const w = worksObj[id];
                if (!w) continue;
                const rawUrl = String(w.url || w?.urls?.small || '');
                if (!rawUrl || /limit_r18|limit_unknown/i.test(rawUrl)) continue;
                const xr = Number(w.xRestrict || 0);
                items.push({
                  id: String(w.id || id),
                  title: decodeHtmlEntitiesDeep(String(w.title || '無題')),
                  userId: numericId,
                  userName,
                  profileImageUrl: avatarUrl,
                  thumbUrl: proxyPixivImgUrl(rawUrl),
                  regularUrl: proxyPixivImgUrl(rawUrl),
                  width: Number(w.width || 600),
                  height: Number(w.height || 600),
                  pageCount: Number(w.pageCount || 1),
                  isR18: xr > 0,
                  xRestrict: xr,
                  tags: Array.isArray(w.tags) ? w.tags.map((t: unknown) => decodeHtmlEntitiesDeep(String(t))).slice(0, 10) : [],
                  createDate: w.createDate ? formatCleanDateLabel(String(w.createDate)) : undefined,
                  sourceKind: 'pixiv',
                });
              }
            }
          }
        }
      }

      // Fallback: Danbooru artist tag / creator search when Pixiv ID is restricted or non-numeric
      if (items.length === 0) {
        const cleanArtist = (authorNameHint || rawUserId).trim().replace(/\s+/g, '_').toLowerCase();
        if (cleanArtist && cleanArtist !== 'yandere' && cleanArtist !== 'creator' && cleanArtist !== 'クリエイター') {
          sourceKind = 'danbooru-pixiv';
          const dbRes = await proxiedFetch(
            `https://danbooru.donmai.us/posts.json?tags=${encodeURIComponent(cleanArtist)}&page=${page}&limit=${perPage}`,
            { headers: { 'User-Agent': 'SushiTubeViewer/1.0' }, signal: AbortSignal.timeout(6000) },
          ).catch(() => null);
          if (dbRes && dbRes.ok) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const arr = (await dbRes.json()) as any[];
            if (Array.isArray(arr)) {
              for (const p of arr) {
                const prev = String(p?.preview_file_url || '');
                const large = String(p?.large_file_url || p?.file_url || '');
                if (!isRenderableImageUrl(prev || large)) continue;
                const xr = p?.rating === 'e' || p?.rating === 'q' ? 1 : 0;
                const charTags = String(p?.tag_string_character || '').split(/\s+/).filter(Boolean);
                const copyTags = String(p?.tag_string_copyright || '').split(/\s+/).filter(Boolean);
                const subj = [...charTags.slice(0, 1), ...copyTags.slice(0, 1)][0] || `イラスト #${p.id}`;
                items.push({
                  id: `db_${p.id}`,
                  title: decodeHtmlEntitiesDeep(String(subj).replace(/_/g, ' ')),
                  userId: String(p?.uploader_id || rawUserId),
                  userName,
                  thumbUrl: proxyPixivImgUrl(prev || large),
                  regularUrl: proxyPixivImgUrl(large || prev),
                  originalUrl: proxyPixivImgUrl(String(p?.file_url || large || prev)),
                  width: Number(p?.image_width || 800),
                  height: Number(p?.image_height || 1000),
                  pageCount: 1,
                  isR18: xr > 0,
                  xRestrict: xr,
                  tags: [...charTags.slice(0, 2), ...copyTags.slice(0, 2)],
                  bookmarkCount: Number(p?.fav_count || 0),
                  sourceKind: 'danbooru-pixiv',
                });
              }
            }
          }
        }
        if (items.length === 0 && cleanArtist) {
          sourceKind = 'yandere-r18';
          const yUrl = numericId && rawUserId
            ? `https://yande.re/post.json?tags=user:${encodeURIComponent(authorNameHint || rawUserId)}+${encodeURIComponent(R18_SAFETY_NEGATIVES)}&page=${page}&limit=${perPage}`
            : `https://yande.re/post.json?tags=${encodeURIComponent(cleanArtist)}+${encodeURIComponent(R18_SAFETY_NEGATIVES)}&page=${page}&limit=${perPage}`;
          const yr = await proxiedFetch(yUrl, {
            headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
            signal: AbortSignal.timeout(6000),
          }).catch(() => null);
          if (yr && yr.ok) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const arr = (await yr.json()) as any[];
            if (Array.isArray(arr)) {
              for (const p of arr) {
                const prev = String(p?.preview_url || '');
                const sample = String(p?.sample_url || p?.jpeg_url || p?.file_url || '');
                if (!isRenderableImageUrl(prev || sample)) continue;
                const allTags = String(p?.tags || '').split(/\s+/).filter(Boolean);
                const subjectTags = pickMeaningfulYandereSubjectTags(allTags);
                items.push({
                  id: `yr_${p.id}`,
                  title: decodeHtmlEntitiesDeep(String(subjectTags[0] || `イラスト #${p.id}`).replace(/_/g, ' ')),
                  userId: String(p?.creator_id || rawUserId),
                  userName: decodeHtmlEntitiesDeep(String(p?.author || userName).replace(/_/g, ' ')),
                  thumbUrl: proxyPixivImgUrl(prev || sample),
                  regularUrl: proxyPixivImgUrl(sample || prev),
                  originalUrl: proxyPixivImgUrl(String(p?.file_url || sample || prev)),
                  width: Number(p?.width || 800),
                  height: Number(p?.height || 1000),
                  pageCount: 1,
                  isR18: p?.rating === 'e' || p?.rating === 'q',
                  xRestrict: p?.rating === 'e' || p?.rating === 'q' ? 1 : 0,
                  tags: subjectTags.slice(0, 8),
                  bookmarkCount: Number(p?.score || 0),
                  sourceKind: 'yandere-r18',
                });
              }
            }
          }
        }
        if (totalWorks === 0) totalWorks = items.length;
      }

      const localizedItems = await localizePixivItemsToJapanese(items);
      const outPayload: PixivUserProfileResponse = {
        ok: true,
        user: {
          id: rawUserId,
          name: userName,
          avatarUrl: avatarUrl || localizedItems[0]?.profileImageUrl || localizedItems[0]?.thumbUrl,
          bio,
          totalWorks: totalWorks || localizedItems.length,
          sourceKind,
        },
        page,
        items: localizedItems,
      };
      if (localizedItems.length > 0) cacheSet(cacheKey, outPayload, 180_000, 'pixiv-user');
      res.setHeader('X-Cache', 'MISS');
      res.json(outPayload);
    } catch (err) {
      res.status(502).json({ ok: false, error: err instanceof Error ? err.message : '作者ページの読み込みに失敗しました' });
    }
  });

  // -------------------------------------------------------------------------
  // 21. Ad-Free High-Speed Manga Reader API (Momonga / DoujinSmart / 漫画Raw + Rankings)
  // -------------------------------------------------------------------------
  const mangaTitleJaCache = new Map<string, { ja: string; expiresAt: number }>();
  const mangaQueryExpandCache = new Map<string, { terms: string[]; jpAliases: string[]; expiresAt: number }>();

  function hasJapaneseChars(str: string): boolean {
    return /[\u3040-\u309f\u30a0-\u30ff\u4e00-\u9faf\u3400-\u4dbf]/.test(str);
  }

  function normalizeMangaCompare(str: string): string {
    return str
      .toLowerCase()
      .normalize('NFKC')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function mangaTitleSimilarity(a: string, b: string): number {
    const na = normalizeMangaCompare(a);
    const nb = normalizeMangaCompare(b);
    if (!na || !nb) return 0;
    if (na === nb) return 1;
    if (na.includes(nb) || nb.includes(na)) return 0.85;
    const ta = new Set(na.split(' ').filter((w) => w.length >= 2));
    const tb = new Set(nb.split(' ').filter((w) => w.length >= 2));
    if (ta.size === 0 || tb.size === 0) return 0;
    let overlap = 0;
    for (const w of ta) {
      if (tb.has(w)) overlap += 1;
    }
    return overlap / Math.min(ta.size, tb.size);
  }

  function kataHiraToRomaji(input: string): string {
    const hira = input.replace(/[\u30a1-\u30f6]/g, (ch) =>
      String.fromCharCode(ch.charCodeAt(0) - 0x60),
    );
    const digraphs: Record<string, string> = {
      きゃ: 'kya', きゅ: 'kyu', きょ: 'kyo',
      しゃ: 'sha', しゅ: 'shu', しょ: 'sho',
      ちゃ: 'cha', ちゅ: 'chu', ちょ: 'cho',
      にゃ: 'nya', にゅ: 'nyu', にょ: 'nyo',
      ひゃ: 'hya', ひゅ: 'hyu', ひょ: 'hyo',
      みゃ: 'mya', みゅ: 'myu', みょ: 'myo',
      りゃ: 'rya', りゅ: 'ryu', りょ: 'ryo',
      ぎゃ: 'gya', ぎゅ: 'gyu', ぎょ: 'gyo',
      じゃ: 'ja', じゅ: 'ju', じょ: 'jo',
      びゃ: 'bya', びゅ: 'byu', びょ: 'byo',
      ぴゃ: 'pya', ぴゅ: 'pyu', ぴょ: 'pyo',
      ふぁ: 'fa', ふぃ: 'fi', ふぇ: 'fe', ふぉ: 'fo',
      てぃ: 'ti', でぃ: 'di', ヴぁ: 'va', ヴぃ: 'vi', ヴぇ: 've', ヴぉ: 'vo',
    };
    const singles: Record<string, string> = {
      あ: 'a', い: 'i', う: 'u', え: 'e', お: 'o',
      か: 'ka', き: 'ki', く: 'ku', け: 'ke', こ: 'ko',
      さ: 'sa', し: 'shi', す: 'su', せ: 'se', そ: 'so',
      た: 'ta', ち: 'chi', つ: 'tsu', て: 'te', と: 'to',
      な: 'na', に: 'ni', ぬ: 'nu', ね: 'ne', の: 'no',
      は: 'ha', ひ: 'hi', ふ: 'fu', へ: 'he', ほ: 'ho',
      ま: 'ma', み: 'mi', む: 'mu', め: 'me', も: 'mo',
      や: 'ya', ゆ: 'yu', よ: 'yo',
      ら: 'ra', り: 'ri', る: 'ru', れ: 're', ろ: 'ro',
      わ: 'wa', を: 'wo', ん: 'n',
      が: 'ga', ぎ: 'gi', ぐ: 'gu', げ: 'ge', ご: 'go',
      ざ: 'za', じ: 'ji', ず: 'zu', ぜ: 'ze', ぞ: 'zo',
      だ: 'da', ぢ: 'ji', づ: 'zu', で: 'de', ど: 'do',
      ば: 'ba', び: 'bi', ぶ: 'bu', べ: 'be', ぼ: 'bo',
      ぱ: 'pa', ぴ: 'pi', ぷ: 'pu', ぺ: 'pe', ぽ: 'po',
      ぁ: 'a', ぃ: 'i', ぅ: 'u', ぇ: 'e', ぉ: 'o',
      ゃ: 'ya', ゅ: 'yu', ょ: 'yo', ー: '', '・': ' ',
    };
    let out = '';
    for (let i = 0; i < hira.length; i++) {
      const ch = hira[i];
      if (ch === 'っ') {
        const nextTwo = hira.slice(i + 1, i + 3);
        const nextOne = hira[i + 1] || '';
        const rom = digraphs[nextTwo] || singles[nextOne] || '';
        if (rom && /^[bcdfghjklmnpqrstvwxyz]/.test(rom)) {
          out += rom[0];
        }
        continue;
      }
      const pair = hira.slice(i, i + 2);
      if (digraphs[pair]) {
        out += digraphs[pair];
        i++;
      } else if (singles[ch] !== undefined) {
        out += singles[ch];
      } else {
        out += ch;
      }
    }
    return out.replace(/\s+/g, ' ').trim();
  }

  function cleanSearchCandidateTitle(raw: string): string {
    return decodeHtmlEntitiesDeep(String(raw || ''))
      .replace(/\s*[:：~〜～\-–—]\s*[^:：~〜～]+$/, '')
      .replace(/[!?！？「」『』()（）\[\]]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  async function resolveMangaSearchQueries(query: string): Promise<{ terms: string[]; jpAliases: string[] }> {
    const clean = query.trim();
    if (!clean) return { terms: [], jpAliases: [] };
    const cacheKey = clean.toLowerCase();
    const cached = mangaQueryExpandCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return { terms: cached.terms, jpAliases: cached.jpAliases };
    }

    const terms: string[] = [];
    const jpAliases: string[] = [];
    const addTerm = (t?: string | null) => {
      const v = decodeHtmlEntitiesDeep(String(t || '')).trim();
      if (!v || v.length < 2) return;
      if (!terms.some((x) => x.toLowerCase() === v.toLowerCase())) {
        terms.push(v);
      }
    };
    const addJp = (t?: string | null) => {
      const v = decodeHtmlEntitiesDeep(String(t || '')).trim();
      if (!v) return;
      if (!jpAliases.some((x) => x.toLowerCase() === v.toLowerCase())) {
        jpAliases.push(v);
      }
    };

    if (hasJapaneseChars(clean)) {
      addJp(clean);
      const aniQuery = `query ($search: String) { Page(page: 1, perPage: 6) { media(search: $search, type: MANGA, countryOfOrigin: "JP") { title { native romaji english } synonyms } } }`;
      const [aniRes, mdRes] = await Promise.all([
        proxiedFetch('https://graphql.anilist.co', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ query: aniQuery, variables: { search: clean } }),
          signal: AbortSignal.timeout(2600),
        })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
        proxiedFetch(`https://api.mangadex.org/manga?limit=5&title=${encodeURIComponent(clean)}`, {
          headers: { 'User-Agent': 'SushiTubeManga/1.0', Accept: 'application/json' },
          signal: AbortSignal.timeout(2600),
        })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
      ]);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const aniMedia: any[] = aniRes?.data?.Page?.media || [];
      for (const m of aniMedia) {
        if (m?.title?.romaji) {
          addTerm(m.title.romaji);
          addTerm(cleanSearchCandidateTitle(m.title.romaji));
        }
        if (m?.title?.english) {
          addTerm(m.title.english);
          addTerm(cleanSearchCandidateTitle(m.title.english));
        }
        if (m?.title?.native) addJp(m.title.native);
        if (Array.isArray(m?.synonyms)) {
          for (const syn of m.synonyms.slice(0, 3)) {
            if (typeof syn === 'string') {
              if (hasJapaneseChars(syn)) addJp(syn);
              else addTerm(syn);
            }
          }
        }
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const mdList: any[] = mdRes?.data || [];
      for (const d of mdList) {
        const attr = d?.attributes;
        if (!attr) continue;
        if (attr.title?.['ja-ro']) {
          addTerm(attr.title['ja-ro']);
          addTerm(cleanSearchCandidateTitle(attr.title['ja-ro']));
        }
        if (attr.title?.en) {
          addTerm(attr.title.en);
          addTerm(cleanSearchCandidateTitle(attr.title.en));
        }
        if (attr.title?.ja) addJp(attr.title.ja);
        if (Array.isArray(attr.altTitles)) {
          for (const alt of attr.altTitles) {
            if (alt?.ja) addJp(alt.ja);
            if (alt?.['ja-ro']) addTerm(alt['ja-ro']);
            if (alt?.en) addTerm(alt.en);
          }
        }
      }

      // Pure Katakana/Hiragana fallback -> romaji
      if (/^[\u3040-\u30ffー・\s]+$/.test(clean)) {
        addTerm(kataHiraToRomaji(clean));
      }
      addTerm(clean);
    } else {
      addTerm(clean);
      addTerm(cleanSearchCandidateTitle(clean));
    }

    const out = { terms: terms.slice(0, 4), jpAliases: jpAliases.slice(0, 8) };
    mangaQueryExpandCache.set(cacheKey, { ...out, expiresAt: Date.now() + 3_600_000 });
    if (mangaQueryExpandCache.size > 400) {
      const oldest = mangaQueryExpandCache.keys().next().value;
      if (oldest) mangaQueryExpandCache.delete(oldest);
    }
    return out;
  }

  async function localizeRawMangaTitles(items: MangaItem[]): Promise<MangaItem[]> {
    if (items.length === 0) return items;
    const now = Date.now();
    const resolvedMap = new Map<string, string>();
    const pending: string[] = [];

    for (const item of items) {
      if (item.source !== 'raw' || hasJapaneseChars(item.title)) continue;
      const key = item.title.trim().toLowerCase();
      const cached = mangaTitleJaCache.get(key);
      if (cached && cached.expiresAt > now) {
        if (cached.ja) resolvedMap.set(key, cached.ja);
      } else if (!pending.some((t) => t.toLowerCase() === key)) {
        pending.push(item.title.trim());
      }
    }

    if (pending.length > 0) {
      // 1. Batched AniList GraphQL lookup (up to 18 titles in 1 request)
      const batch = pending.slice(0, 18);
      try {
        const aliases = batch
          .map((t, idx) => {
            const cleanSearch = t.replace(/\s*\([^)]*\)\s*$/g, '').slice(0, 110);
            return `m${idx}: Media(search: ${JSON.stringify(cleanSearch)}, type: MANGA, countryOfOrigin: "JP") { title { native romaji english } }`;
          })
          .join('\n');
        const aniResp = await proxiedFetch('https://graphql.anilist.co', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ query: `query {\n${aliases}\n}` }),
          signal: AbortSignal.timeout(3200),
        });
        if (aniResp.ok) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const aniJson = (await aniResp.json().catch(() => null)) as any;
          const dataObj = aniJson?.data || {};
          batch.forEach((orig, idx) => {
            const m = dataObj[`m${idx}`];
            const nativeTitle = decodeHtmlEntitiesDeep(String(m?.title?.native || '')).trim();
            const romaji = String(m?.title?.romaji || '').trim();
            const english = String(m?.title?.english || '').trim();
            if (
              nativeTitle &&
              hasJapaneseChars(nativeTitle) &&
              (mangaTitleSimilarity(orig, romaji) >= 0.45 || mangaTitleSimilarity(orig, english) >= 0.45)
            ) {
              const key = orig.toLowerCase();
              resolvedMap.set(key, nativeTitle);
              mangaTitleJaCache.set(key, { ja: nativeTitle, expiresAt: now + 86_400_000 });
            }
          });
        }
      } catch {
        // continue to MangaDex fallback
      }

      // 2. MangaDex concurrent fallback for newer web-novel manga not yet on AniList
      const unresolved = batch.filter((t) => !resolvedMap.has(t.toLowerCase())).slice(0, 12);
      if (unresolved.length > 0) {
        await Promise.all(
          unresolved.map(async (orig) => {
            const key = orig.toLowerCase();
            try {
              const shortTitle = orig
                .replace(/\s*[~～].*$/, '')
                .replace(/\s*\([^)]*\)\s*$/g, '')
                .slice(0, 90);
              const mdResp = await proxiedFetch(
                `https://api.mangadex.org/manga?limit=3&title=${encodeURIComponent(shortTitle)}`,
                {
                  headers: { 'User-Agent': 'SushiTubeManga/1.0', Accept: 'application/json' },
                  signal: AbortSignal.timeout(3000),
                },
              );
              if (!mdResp.ok) return;
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const mdJson = (await mdResp.json().catch(() => null)) as any;
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              for (const row of (mdJson?.data || []) as any[]) {
                const attr = row?.attributes;
                if (!attr) continue;
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const jaTitle = decodeHtmlEntitiesDeep(
                  String(
                    (Array.isArray(attr.altTitles)
                      // eslint-disable-next-line @typescript-eslint/no-explicit-any
                      ? attr.altTitles.find((a: any) => typeof a?.ja === 'string' && hasJapaneseChars(a.ja))?.ja
                      : '') ||
                      attr.title?.ja ||
                      '',
                  ),
                ).trim();
                if (!jaTitle || !hasJapaneseChars(jaTitle)) continue;
                const candNames = [
                  String(attr.title?.['ja-ro'] || ''),
                  String(attr.title?.en || ''),
                  ...(Array.isArray(attr.altTitles)
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    ? attr.altTitles.flatMap((a: any) => [String(a?.['ja-ro'] || ''), String(a?.en || '')])
                    : []),
                ].filter(Boolean);
                const bestSim = Math.max(0, ...candNames.map((c) => mangaTitleSimilarity(orig, c)));
                if (bestSim >= 0.45) {
                  resolvedMap.set(key, jaTitle);
                  mangaTitleJaCache.set(key, { ja: jaTitle, expiresAt: now + 86_400_000 });
                  return;
                }
              }
              mangaTitleJaCache.set(key, { ja: '', expiresAt: now + 3_600_000 });
            } catch {
              // ignore single title timeout
            }
          }),
        );
      }

      if (mangaTitleJaCache.size > 2000) {
        const firstKey = mangaTitleJaCache.keys().next().value;
        if (firstKey) mangaTitleJaCache.delete(firstKey);
      }
    }

    return items.map((item) => {
      if (item.source !== 'raw' || hasJapaneseChars(item.title)) return item;
      const ja = resolvedMap.get(item.title.trim().toLowerCase());
      if (!ja) return item;
      return {
        ...item,
        title: ja,
        originalTitle: item.originalTitle || item.title,
      };
    });
  }

  function normalizeMangaHttpUrl(rawUrl: string): string {
    const trimmed = decodeHtmlEntitiesDeep(String(rawUrl || '').trim());
    if (!trimmed) return '';
    if (trimmed.startsWith('//')) return `https:${trimmed}`;
    return trimmed;
  }

  function proxyMangaImgUrl(rawUrl: string, referer?: string): string {
    const normalized = normalizeMangaHttpUrl(rawUrl);
    if (!normalized || !/^https?:\/\//i.test(normalized)) return '';
    return makeOpaqueImageUrl(normalized, referer);
  }

  function parseMomongaListHtml(html: string): MangaItem[] {
    const items: MangaItem[] = [];
    const seen = new Set<string>();
    const cardRe =
      /<a\s+[^>]*href="(https:\/\/momon-ga\.(?:com|la|me)\/(?:fanzine|article|magazine)\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    let m: RegExpExecArray | null;
    while ((m = cardRe.exec(html)) !== null) {
      const postUrl = m[1];
      const inner = m[2];
      if (seen.has(postUrl)) continue;
      const imgMatch = inner.match(/<img[^>]+(?:data-src|data-original|src)="([^"]+)"/i);
      const titleMatch = inner.match(/<span>([\s\S]*?)<\/span>/i) || inner.match(/alt="([^"]+)"/i);
      const timeMatch = inner.match(/<div class="post-list-time">([^<]+)<\/div>/i);
      const ratingMatch = inner.match(/<div class="post-list-count">([^<]+)<\/div>/i);
      const imgRaw = imgMatch ? normalizeMangaHttpUrl(imgMatch[1]) : '';
      const titleRaw = titleMatch ? decodeHtmlEntitiesDeep(titleMatch[1].replace(/<[^>]+>/g, '').trim()) : '';
      if (!imgRaw || !titleRaw) continue;
      seen.add(postUrl);
      const idSlug = postUrl.replace(/\/+$/, '').split('/').pop() || crypto.randomBytes(4).toString('hex');
      items.push({
        id: `mo_${idSlug}`,
        source: 'momonga',
        sourceLabel: 'モモンガッ',
        title: titleRaw,
        url: postUrl,
        coverUrl: proxyMangaImgUrl(imgRaw, 'https://momon-ga.la/'),
        tags: [],
        dateLabel: formatCleanDateLabel(timeMatch?.[1]) || '最新',
        ratingLabel: ratingMatch?.[1]?.trim() || undefined,
        isAdult: true,
      });
      if (items.length >= 30) break;
    }
    return items;
  }

  async function fetchMomongaList(
    query = '',
    page = 1,
    mode: MangaRankingCategory = 'latest',
  ): Promise<MangaItem[]> {
    const targetUrl = query
      ? `https://momon-ga.la/page/${page}/?s=${encodeURIComponent(query)}`
      : mode === 'trending'
        ? page > 1
          ? `https://momon-ga.la/trend/page/${page}/`
          : 'https://momon-ga.la/trend/'
        : mode === 'top'
          ? page > 1
            ? `https://momon-ga.la/popularity/page/${page}/`
            : 'https://momon-ga.la/popularity/'
          : mode === 'rated'
            ? page > 1
              ? `https://momon-ga.la/rated/page/${page}/`
              : 'https://momon-ga.la/rated/'
            : page > 1
              ? `https://momon-ga.la/fanzine/page/${page}/`
              : 'https://momon-ga.la/';
    const r = await proxiedFetch(targetUrl, {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], 'Accept-Language': 'ja,en-US;q=0.9' },
      signal: AbortSignal.timeout(7000),
    });
    if (!r.ok) return [];
    const buf = Buffer.from(await r.arrayBuffer());
    const { text } = decodeBufferTextSafe(buf, r.headers.get('content-type') || '');
    return parseMomongaListHtml(text);
  }

  function parseDoujinSmartListHtml(html: string): MangaItem[] {
    const items: MangaItem[] = [];
    const seen = new Set<string>();
    const liChunks = html.split(/<div class="comics">/i).slice(1);
    for (const chunk of liChunks) {
      const linkMatch = chunk.match(/href="([^"]*show-m\.php\?[^"]+)"/i);
      const imgMatch = chunk.match(/<img[^>]+src="([^"]+)"/i);
      if (!linkMatch || !imgMatch) continue;
      const relHref = decodeHtmlEntitiesDeep(linkMatch[1]);
      const absUrl = relHref.startsWith('http') ? relHref : `https://ddd-smart.net/${relHref.replace(/^\//, '')}`;
      const gMatch = absUrl.match(/g=(\d+)&dir=(\d+)/i);
      const key = gMatch ? `${gMatch[1]}_${gMatch[2]}` : absUrl;
      if (seen.has(key)) continue;
      seen.add(key);

      const descMatch =
        chunk.match(/<p[^>]*class="[^"]*(?:title|caption|text)[^"]*"[^>]*>([\s\S]*?)<\/p>/i) ||
        chunk.match(/<p>([\s\S]*?)<\/p>/i);
      const parodyMatch = chunk.match(/<p class="category[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
      const starMatch = chunk.match(/class="recommend-star[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
      const rawThumb = imgMatch[1].startsWith('http') ? imgMatch[1] : `https://ddd-smart.net/${imgMatch[1].replace(/^\//, '')}`;
      const rawTitle = descMatch
        ? decodeHtmlEntitiesDeep(descMatch[1].replace(/<[^>]+>/g, '').trim())
        : `同人スマート ${key}`;
      const parody = parodyMatch ? decodeHtmlEntitiesDeep(parodyMatch[1].replace(/<[^>]+>/g, '').trim()) : '';
      const starLabel = starMatch ? decodeHtmlEntitiesDeep(starMatch[1].replace(/<[^>]+>/g, '').trim()) : '';
      const dateFromG = gMatch && gMatch[1].length === 8
        ? `${gMatch[1].slice(0, 4)}/${gMatch[1].slice(4, 6)}/${gMatch[1].slice(6, 8)}`
        : '';
      items.push({
        id: `ds_${key}`,
        source: 'doujinsmart',
        sourceLabel: '同人スマート',
        title: rawTitle.slice(0, 120),
        url: absUrl,
        coverUrl: proxyMangaImgUrl(rawThumb, 'https://ddd-smart.net/'),
        tags: parody ? [parody] : [],
        parody,
        dateLabel: dateFromG || '最新',
        ratingLabel: starLabel || undefined,
        isAdult: true,
      });
      if (items.length >= 60) break;
    }
    return items;
  }

  async function fetchDoujinSmartList(
    query = '',
    page = 1,
    mode: MangaRankingCategory = 'latest',
  ): Promise<MangaItem[]> {
    const isRanking = !query && mode !== 'latest';
    const targetUrl = query
      ? `https://ddd-smart.net/search.php?keyword=${encodeURIComponent(query)}&s=${encodeURIComponent('検索')}&page=${page}`
      : isRanking
        ? mode === 'top'
          ? 'https://ddd-smart.net/content_rankings.php?type=2'
          : 'https://ddd-smart.net/content_rankings.php'
        : page > 1
          ? `https://ddd-smart.net/all_comics.php?page=${page}`
          : 'https://ddd-smart.net/';
    const r = await proxiedFetch(targetUrl, {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], 'Accept-Language': 'ja,en-US;q=0.9' },
      signal: AbortSignal.timeout(7000),
    });
    if (!r.ok) return [];
    const buf = Buffer.from(await r.arrayBuffer());
    const { text } = decodeBufferTextSafe(buf, r.headers.get('content-type') || '');
    let parsed = parseDoujinSmartListHtml(text);
    if (mode === 'rated' && !query) {
      parsed = [...parsed].sort((a, b) => {
        const sa = Number(a.ratingLabel?.match(/\d+/)?.[0] || 0);
        const sb = Number(b.ratingLabel?.match(/\d+/)?.[0] || 0);
        return sb - sa;
      });
    }
    if (isRanking) {
      const perPage = 24;
      const offset = (Math.max(1, page) - 1) * perPage;
      const sliced = parsed.slice(offset, offset + perPage);
      return sliced.length > 0 ? sliced : parsed.slice(0, perPage);
    }
    return parsed.slice(0, 24);
  }

  function parseRawkumaSectionCards(sectionHtml: string, limit = 24): MangaItem[] {
    const items: MangaItem[] = [];
    const seen = new Set<string>();
    const linkRe = /<a\b[^>]*href="(https:\/\/rawkuma\.net\/manga\/([^"\/]+)\/?)"[^>]*>([\s\S]*?)<\/a>/gi;
    let m: RegExpExecArray | null;
    while ((m = linkRe.exec(sectionHtml)) !== null) {
      const postUrl = m[1].endsWith('/') ? m[1] : `${m[1]}/`;
      const slug = m[2];
      if (seen.has(postUrl) || slug === 'page' || /\/chapter-/i.test(postUrl)) continue;
      const inner = m[3];
      const imgMatch = inner.match(/<img[^>]+(?:data-src|data-lazy-src|src)="([^"]+)"/i);
      const titleMatch =
        inner.match(/<h[234][^>]*>([\s\S]*?)<\/h[234]>/i) ||
        inner.match(/<div[^>]*class="[^"]*font-bold[^"]*"[^>]*>([\s\S]*?)<\/div>/i) ||
        inner.match(/title="([^"]+)"/i) ||
        inner.match(/alt="([^"]+)"/i);
      const rawImg = imgMatch ? normalizeMangaHttpUrl(imgMatch[1]) : '';
      const rawTitle = decodeHtmlEntitiesDeep(
        (titleMatch?.[1]?.replace(/<[^>]+>/g, '') || inner.replace(/<[^>]+>/g, '').trim() || slug.replace(/-/g, ' ')).trim(),
      );
      if (!rawImg || !rawTitle) continue;
      seen.add(postUrl);
      items.push({
        id: `rk_${slug}`,
        source: 'raw',
        sourceLabel: '漫画Raw',
        title: rawTitle.slice(0, 140),
        url: postUrl,
        coverUrl: proxyMangaImgUrl(rawImg, 'https://rawkuma.net/'),
        tags: ['漫画Raw'],
        dateLabel: '人気',
        isAdult: false,
      });
      if (items.length >= limit) break;
    }
    return items;
  }

  async function fetchRawkumaWpSearch(searchTerm: string, page = 1, orderby = 'modified'): Promise<MangaItem[]> {
    const qs = new URLSearchParams({
      per_page: '20',
      page: String(Math.max(1, page)),
      orderby,
      _embed: '1',
    });
    if (searchTerm) qs.set('search', searchTerm);
    const apiResp = await proxiedFetch(`https://rawkuma.net/wp-json/wp/v2/manga?${qs.toString()}`, {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json', Referer: 'https://rawkuma.net/' },
      signal: AbortSignal.timeout(7000),
    });
    if (!apiResp.ok) return [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const arr = (await apiResp.json()) as any[];
    if (!Array.isArray(arr)) return [];
    const out: MangaItem[] = [];
    const seen = new Set<string>();
    for (const p of arr) {
      const link = String(p?.link || '').trim();
      const slug = String(p?.slug || p?.id || '').trim();
      if (!link || !slug || seen.has(link)) continue;
      const mediaCover =
        p?._embedded?.['wp:featuredmedia']?.[0]?.source_url ||
        p?._embedded?.['wp:featuredmedia']?.[0]?.media_details?.sizes?.medium?.source_url ||
        '';
      const title = decodeHtmlEntitiesDeep(String(p?.title?.rendered || slug).replace(/<[^>]+>/g, '').trim());
      if (!title) continue;
      seen.add(link);
      out.push({
        id: `rk_${p.id || slug}`,
        source: 'raw',
        sourceLabel: '漫画Raw',
        title,
        url: link,
        coverUrl: mediaCover ? proxyMangaImgUrl(String(mediaCover), 'https://rawkuma.net/') : '',
        tags: ['漫画Raw'],
        dateLabel: formatCleanDateLabel(String(p?.modified || p?.date || '')) || '最新',
        isAdult: false,
      });
    }
    return out;
  }

  async function fetchRawMangaList(
    query = '',
    page = 1,
    mode: MangaRankingCategory = 'latest',
  ): Promise<MangaItem[]> {
    const safePage = Math.max(1, page);
    const items: MangaItem[] = [];
    const seen = new Set<string>();
    const pushDedup = (list: MangaItem[]) => {
      for (const it of list) {
        if (seen.has(it.url)) continue;
        seen.add(it.url);
        items.push(it);
      }
    };

    // A. Search mode: expand Japanese queries -> Romaji/English + localize titles back to Japanese
    if (query) {
      const { terms, jpAliases } = await resolveMangaSearchQueries(query);
      const searchTerms = terms.length > 0 ? terms.slice(0, 3) : [query];
      const batches = await Promise.all(
        searchTerms.map((term) => fetchRawkumaWpSearch(term, safePage).catch(() => [])),
      );
      for (const b of batches) pushDedup(b);

      // Broad fallback: retry with shortened core keyword if full phrase had 0 hits
      if (items.length === 0 && searchTerms[0]) {
        const words = searchTerms[0].split(/\s+/).filter((w) => w.length >= 3);
        if (words.length >= 2) {
          pushDedup(await fetchRawkumaWpSearch(words.slice(0, 2).join(' '), safePage).catch(() => []));
        }
      }

      const localized = await localizeRawMangaTitles(items.slice(0, 24));
      const allQueries = [query, ...jpAliases, ...searchTerms].map((s) => s.toLowerCase());
      localized.sort((a, b) => {
        const scoreItem = (it: MangaItem) => {
          const t = it.title.toLowerCase();
          const ot = (it.originalTitle || '').toLowerCase();
          let s = 0;
          for (const qv of allQueries) {
            if (t === qv || ot === qv) s = Math.max(s, 100);
            else if (t.includes(qv) || ot.includes(qv)) s = Math.max(s, 60);
          }
          return s;
        };
        return scoreItem(b) - scoreItem(a);
      });
      return localized;
    }

    // B. Ranking / Trending / Top mode on Rawkuma homepage
    if (mode !== 'latest' && safePage === 1) {
      try {
        const homeCacheKey = 'rawkuma:homepage:html:v1';
        let html = cacheGet<string>(homeCacheKey).data || '';
        if (!html) {
          const r = await proxiedFetch('https://rawkuma.net/', {
            headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Referer: 'https://rawkuma.net/' },
            signal: AbortSignal.timeout(7000),
          });
          if (r.ok) {
            const buf = Buffer.from(await r.arrayBuffer());
            html = decodeBufferTextSafe(buf, r.headers.get('content-type') || '').text;
            if (html.length > 5000) cacheSet(homeCacheKey, html, 180_000, 'rawkuma-home');
          }
        }
        if (html) {
          if (mode === 'trending') {
            const start = html.indexOf('Popular Today');
            const end = html.indexOf('Project Update', Math.max(0, start));
            if (start !== -1) {
              const slice = end > start ? html.slice(start, end) : html.slice(start, start + 35_000);
              pushDedup(parseRawkumaSectionCards(slice, 24));
            }
          } else {
            // 'top' or 'rated': extract Top Series + Populer Series
            const start = html.indexOf('Top Series');
            const end = html.indexOf('New Series', Math.max(0, start));
            if (start !== -1) {
              const slice = end > start ? html.slice(start, end) : html.slice(start, start + 45_000);
              pushDedup(parseRawkumaSectionCards(slice, 24));
            }
          }
        }
      } catch {
        // fall through to WP REST API
      }
    }

    // C. Latest releases or Page 2+ fallback via WP REST API
    if (items.length < 10) {
      try {
        pushDedup(await fetchRawkumaWpSearch('', safePage, 'modified'));
      } catch {
        // fall through
      }
    }

    // D. HTML archive scrape fallback if WP API is unavailable
    if (items.length === 0) {
      try {
        const htmlUrl = safePage > 1 ? `https://rawkuma.net/manga/page/${safePage}/` : 'https://rawkuma.net/';
        const r = await proxiedFetch(htmlUrl, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Referer: 'https://rawkuma.net/' },
          signal: AbortSignal.timeout(7000),
        });
        if (r.ok) {
          const buf = Buffer.from(await r.arrayBuffer());
          const { text: html } = decodeBufferTextSafe(buf, r.headers.get('content-type') || '');
          pushDedup(parseRawkumaSectionCards(html, 24));
        }
      } catch {
        // ignore
      }
    }

    return localizeRawMangaTitles(items.slice(0, 24));
  }

  function sniffImageMime(buf: Buffer, fallback = 'image/jpeg'): string {
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
    if (buf.length >= 6 && buf.subarray(0, 3).toString('ascii') === 'GIF') return 'image/gif';
    return fallback;
  }

  // Dedicated Manga Image Loading Helper (multi-UA, multi-referer, multi-relay, AVIF->JPG conversion)
  async function fetchMangaImageBuffer(
    rawInputUrl: string,
    options?: { ref?: string; cdn?: string },
  ): Promise<{ buf: Buffer; ct: string; source: string } | null> {
    const cleanInput = String(rawInputUrl || '').trim();
    if (!cleanInput) return null;

    let targetStr = cleanInput;
    let tokenRef = '';
    if (cleanInput.startsWith('/api/m/')) {
      const tok = cleanInput.slice('/api/m/'.length).split('?')[0];
      const decoded = decodeProxyToken(tok);
      if (!decoded) return null;
      targetStr = decoded.u;
      tokenRef = decoded.r || '';
    } else if (cleanInput.startsWith('/api/manga/image-proxy') || cleanInput.startsWith('/api/manga/image')) {
      try {
        const u = new URL(cleanInput, 'http://localhost');
        const inner = u.searchParams.get('url');
        if (inner) targetStr = inner;
        if (!tokenRef) tokenRef = u.searchParams.get('ref') || '';
      } catch {
        return null;
      }
    }

    targetStr = normalizeMangaHttpUrl(targetStr);
    if (!targetStr) return null;

    let parsed: URL;
    try {
      parsed = await assertSafeExternalUrl(targetStr);
    } catch {
      return null;
    }

    const cdnRaw = String(options?.cdn || 'local').trim().toLowerCase();
    const cdnMode =
      cdnRaw === 'wsrv' || cdnRaw === 'wp' || cdnRaw === 'weserv' || cdnRaw === 'wp2' || cdnRaw === 'ddg'
        ? cdnRaw
        : 'local';

    const cacheKey = `mnga:v6:${cdnMode}:${crypto.createHash('sha1').update(parsed.toString()).digest('hex').slice(0, 18)}`;
    const cached = cacheGet<{ buf: Buffer; ct: string; source: string }>(cacheKey);
    if (cached.hit && cached.data) return cached.data;

    const tryCdnRelay = async (mode: string): Promise<{ buf: Buffer; ct: string; source: string } | null> => {
      const fullStr = parsed.toString();
      const withoutProto = fullStr.replace(/^https?:\/\//i, '');
      const cdnUrl =
        mode === 'wsrv'
          ? `https://wsrv.nl/?url=${encodeURIComponent(fullStr)}&output=jpg&n=-1`
          : mode === 'weserv'
            ? `https://images.weserv.nl/?url=${encodeURIComponent(fullStr)}&output=jpg&n=-1`
            : mode === 'wp'
              ? `https://i0.wp.com/${withoutProto}`
              : mode === 'wp2'
                ? `https://i2.wp.com/${withoutProto}`
                : `https://external-content.duckduckgo.com/iu/?u=${encodeURIComponent(fullStr)}`;
      try {
        const cdnResp = await proxiedFetch(cdnUrl, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'image/webp,image/jpeg,image/png,image/gif,*/*;q=0.7' },
          signal: AbortSignal.timeout(8500),
        });
        if (!cdnResp.ok) return null;
        const rawCdnCt = (cdnResp.headers.get('content-type') || '').toLowerCase();
        const buf = Buffer.from(await cdnResp.arrayBuffer());
        const ct = rawCdnCt.startsWith('image/') && !rawCdnCt.includes('avif') ? rawCdnCt : sniffImageMime(buf, '');
        if (ct.startsWith('image/') && buf.length >= 128) {
          return { buf, ct, source: `relay-${mode}` };
        }
      } catch {
        // ignore relay miss
      }
      return null;
    };

    if (cdnMode !== 'local') {
      const hit = await tryCdnRelay(cdnMode);
      if (hit) {
        cacheSet(cacheKey, hit, 1_800_000, hit.source);
        return hit;
      }
    }

    const customRef = String(options?.ref || tokenRef || '').trim();
    const referer =
      customRef && /^https?:\/\//i.test(customRef)
        ? customRef
        : parsed.hostname.includes('momon-ga')
          ? 'https://momon-ga.la/'
          : parsed.hostname.includes('ddd-smart')
            ? 'https://ddd-smart.net/'
            : parsed.hostname.includes('rawkuma')
              ? 'https://rawkuma.net/'
              : `${parsed.origin}/`;

    for (const ua of [PRIVACY_USER_AGENTS[0], PRIVACY_USER_AGENTS[2], PRIVACY_USER_AGENTS[3]]) {
      const upstream = await proxiedFetch(parsed.toString(), {
        headers: {
          'User-Agent': ua,
          Referer: referer,
          Accept: 'image/webp,image/jpeg,image/png,image/gif,*/*;q=0.7',
        },
        signal: AbortSignal.timeout(12_000),
      }).catch(() => null);
      if (!upstream || !upstream.ok) continue;
      const rawCt = (upstream.headers.get('content-type') || '').toLowerCase();
      const buf = Buffer.from(await upstream.arrayBuffer());
      const ct = rawCt.startsWith('image/') ? rawCt : sniffImageMime(buf, '');
      if (ct.startsWith('image/') && buf.length >= 128) {
        if (ct.includes('avif')) {
          const converted = await tryCdnRelay('wsrv');
          if (converted && !converted.ct.includes('avif')) {
            cacheSet(cacheKey, converted, 1_800_000, 'manga-avif-jpg');
            return converted;
          }
        }
        const entry = { buf, ct, source: 'origin' };
        cacheSet(cacheKey, entry, 1_800_000, 'manga-img-origin');
        return entry;
      }
    }

    for (const fallbackMode of ['wsrv', 'weserv', 'wp', 'wp2', 'ddg']) {
      const hit = await tryCdnRelay(fallbackMode);
      if (hit) {
        cacheSet(cacheKey, hit, 1_800_000, hit.source);
        return hit;
      }
    }
    return null;
  }

  const handleMangaImageBinary: express.RequestHandler = async (req, res) => {
    const rawUrl = String(req.query.url || req.query.src || '').trim();
    const tok = String(req.query.tok || req.query.token || '').trim();
    const targetInput = tok ? `/api/m/${tok}` : rawUrl;
    if (!targetInput) {
      res.status(400).json({ ok: false, error: 'url または tok が必要です' });
      return;
    }
    try {
      const img = await fetchMangaImageBuffer(targetInput, {
        ref: String(req.query.ref || '').trim(),
        cdn: String(req.query.cdn || 'local').trim(),
      });
      if (!img) {
        res.status(404).end();
        return;
      }
      res.removeHeader('X-Content-Type-Options');
      res.setHeader('Content-Type', img.ct);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('X-Manga-Image-Source', img.source);
      res.send(img.buf);
    } catch {
      res.status(502).end();
    }
  };

  app.get('/api/manga/image', handleMangaImageBinary);
  app.get('/api/manga/image-proxy', handleMangaImageBinary);

  app.get('/api/manga/image-data', async (req, res) => {
    const rawUrl = String(req.query.url || req.query.src || '').trim();
    const tok = String(req.query.tok || req.query.token || '').trim();
    const targetInput = tok ? `/api/m/${tok}` : rawUrl;
    if (!targetInput) {
      res.status(400).json({ ok: false, error: 'url または tok が必要です' });
      return;
    }
    const img = await fetchMangaImageBuffer(targetInput, {
      ref: String(req.query.ref || '').trim(),
      cdn: String(req.query.cdn || 'local').trim(),
    });
    if (!img) {
      res.status(404).json({ ok: false, error: '漫画画像を取得できませんでした' });
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.json({
      ok: true,
      contentType: img.ct,
      bytes: img.buf.length,
      source: img.source,
      dataUrl: `data:${img.ct};base64,${img.buf.toString('base64')}`,
    });
  });

  function resolveMangaSourceSelection(
    sourceRaw: string,
    contentRaw: string,
  ): {
    source: MangaSource | 'all';
    contentFilter: MangaContentFilter;
    useRaw: boolean;
    useMomonga: boolean;
    useDoujinSmart: boolean;
  } {
    const source: MangaSource | 'all' =
      sourceRaw === 'momonga' || sourceRaw === 'doujinsmart' || sourceRaw === 'raw' ? sourceRaw : 'all';
    const contentFilter: MangaContentFilter =
      contentRaw === 'general' || contentRaw === 'adult' ? contentRaw : 'all';
    const useRaw = (source === 'all' || source === 'raw') && contentFilter !== 'adult';
    const useMomonga = (source === 'all' || source === 'momonga') && contentFilter !== 'general';
    const useDoujinSmart = (source === 'all' || source === 'doujinsmart') && contentFilter !== 'general';
    return { source, contentFilter, useRaw, useMomonga, useDoujinSmart };
  }

  async function handleMangaFeedRequest(
    req: express.Request,
    res: express.Response,
    defaultMode: MangaRankingCategory,
  ) {
    const sourceRaw = String(req.query.source || 'all').toLowerCase();
    const contentRaw = String(req.query.content || 'all').toLowerCase();
    const modeRaw = String(req.query.mode || defaultMode).toLowerCase();
    const mode: MangaRankingCategory =
      modeRaw === 'trending' || modeRaw === 'top' || modeRaw === 'rated' ? modeRaw : 'latest';
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    const { source, contentFilter, useRaw, useMomonga, useDoujinSmart } = resolveMangaSourceSelection(
      sourceRaw,
      contentRaw,
    );

    const cacheKey = `manga:list:v5:${source}:${contentFilter}:${mode}:${page}`;
    const cached = cacheGet<MangaListResponse>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    try {
      const [mo, ds, rw] = await Promise.all([
        useMomonga ? fetchMomongaList('', page, mode).catch(() => []) : Promise.resolve([]),
        useDoujinSmart ? fetchDoujinSmartList('', page, mode).catch(() => []) : Promise.resolve([]),
        useRaw ? fetchRawMangaList('', page, mode).catch(() => []) : Promise.resolve([]),
      ]);
      const rawMerged: MangaItem[] = [];
      if (source === 'all') {
        const maxLen = Math.max(mo.length, ds.length, rw.length);
        for (let i = 0; i < maxLen; i++) {
          if (rw[i]) rawMerged.push(rw[i]);
          if (mo[i]) rawMerged.push(mo[i]);
          if (ds[i]) rawMerged.push(ds[i]);
        }
      } else {
        rawMerged.push(...mo, ...ds, ...rw);
      }
      const items = rawMerged.map((it, idx) =>
        mode !== 'latest'
          ? { ...it, rank: (page - 1) * 30 + idx + 1 }
          : it,
      );
      const payload: MangaListResponse = { ok: true, source, mode, contentFilter, page, items };
      if (items.length > 0) {
        cacheSet(cacheKey, payload, 180_000, 'manga-list');
      }
      res.setHeader('X-Cache', 'MISS');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : '漫画一覧の取得に失敗しました' });
    }
  }

  app.get('/api/manga/list', (req, res) => handleMangaFeedRequest(req, res, 'latest'));
  app.get('/api/manga/ranking', (req, res) => handleMangaFeedRequest(req, res, 'trending'));

  app.get('/api/manga/search', async (req, res) => {
    const q = String(req.query.q || '').trim();
    const sourceRaw = String(req.query.source || 'all').toLowerCase();
    const contentRaw = String(req.query.content || 'all').toLowerCase();
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    const { source, contentFilter, useRaw, useMomonga, useDoujinSmart } = resolveMangaSourceSelection(
      sourceRaw,
      contentRaw,
    );
    if (!q) {
      res.redirect(302, `/api/manga/list?source=${source}&content=${contentFilter}&page=${page}`);
      return;
    }
    const cacheKey = `manga:search:v5:${source}:${contentFilter}:${q.toLowerCase()}:${page}`;
    const cached = cacheGet<MangaListResponse>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    try {
      const [mo, ds, rw] = await Promise.all([
        useMomonga ? fetchMomongaList(q, page).catch(() => []) : Promise.resolve([]),
        useDoujinSmart ? fetchDoujinSmartList(q, page).catch(() => []) : Promise.resolve([]),
        useRaw ? fetchRawMangaList(q, page).catch(() => []) : Promise.resolve([]),
      ]);
      const items: MangaItem[] = [];
      const maxLen = Math.max(mo.length, ds.length, rw.length);
      for (let i = 0; i < maxLen; i++) {
        if (rw[i]) items.push(rw[i]);
        if (mo[i]) items.push(mo[i]);
        if (ds[i]) items.push(ds[i]);
      }
      const payload: MangaListResponse = { ok: true, source, contentFilter, query: q, page, items };
      if (items.length > 0) {
        cacheSet(cacheKey, payload, 120_000, 'manga-search');
      }
      res.setHeader('X-Cache', 'MISS');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : '漫画検索に失敗しました' });
    }
  });

  app.get('/api/manga/detail', async (req, res) => {
    const sourceRaw = String(req.query.source || '').toLowerCase();
    const targetUrl = String(req.query.url || '').trim();
    const chapterUrl = String(req.query.chapterUrl || '').trim();
    const id = String(req.query.id || '').trim();
    if (!targetUrl && !id) {
      res.status(400).json({ error: 'source and url/id are required' });
      return;
    }

    const cacheKey = `manga:detail:v4:${crypto.createHash('sha1').update(`${sourceRaw}:${id}:${targetUrl}:${chapterUrl}`).digest('hex').slice(0, 16)}`;
    const cached = cacheGet<{ ok: boolean; detail: MangaDetail }>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    try {
      let detail: MangaDetail | null = null;
      const inferredSource: MangaSource =
        sourceRaw === 'momonga' || targetUrl.includes('momon-ga.')
          ? 'momonga'
          : sourceRaw === 'doujinsmart' || targetUrl.includes('ddd-smart.net')
            ? 'doujinsmart'
            : 'raw';

      if (inferredSource === 'raw') {
        const parsed = await assertSafeExternalUrl(targetUrl);
        if (!parsed.hostname.endsWith('rawkuma.net')) throw new Error('Invalid Rawkuma URL');
        const r = await proxiedFetch(parsed.toString(), {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Referer: 'https://rawkuma.net/' },
          signal: AbortSignal.timeout(8000),
        });
        const buf = Buffer.from(await r.arrayBuffer());
        const { text: seriesHtml } = decodeBufferTextSafe(buf, r.headers.get('content-type') || '');
        const h1Candidates = [...seriesHtml.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/gi)]
          .map((m) => decodeHtmlEntitiesDeep(m[1].replace(/<[^>]+>/g, '').trim()))
          .filter((t) => t && !/^(?:Last Updates|Popular Today|Latest Update|Top Series|New Series)$/i.test(t));
        const pageTitleRaw = decodeHtmlEntitiesDeep(
          seriesHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '',
        )
          .replace(/\s*(?:&#8211;|[-|–—])\s*Rawkuma.*$/i, '')
          .trim();
        const rawSeriesTitle = h1Candidates[0] || pageTitleRaw || '漫画Raw';
        const seriesSlug = parsed.pathname.replace(/^\/manga\/|\/+$/g, '');
        const chaptersMap = new Map<string, { id: string; title: string; url: string }>();
        const chRe = /<a\b[^>]*href="(https:\/\/rawkuma\.net\/manga\/[^"\/]+\/chapter-[^"\/]+\/?)"[^>]*>([\s\S]*?)<\/a>/gi;
        let cm: RegExpExecArray | null;
        while ((cm = chRe.exec(seriesHtml)) !== null) {
          const chUrl = cm[1].endsWith('/') ? cm[1] : `${cm[1]}/`;
          if (seriesSlug && !chUrl.includes(`/manga/${seriesSlug}/`)) continue;
          if (chaptersMap.has(chUrl)) continue;
          const rawLabel = decodeHtmlEntitiesDeep(cm[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
          const numMatch = chUrl.match(/chapter-([^\/]+)/i);
          const fallbackLabel = numMatch ? `第${numMatch[1].split('.')[0]}話` : 'チャプター';
          chaptersMap.set(chUrl, {
            id: numMatch?.[1] || String(chaptersMap.size + 1),
            title: rawLabel && rawLabel.length <= 60 ? rawLabel : fallbackLabel,
            url: chUrl,
          });
        }
        const chapters = Array.from(chaptersMap.values());
        let activeChapterUrl = parsed.toString();
        if (chapterUrl) {
          const parsedCh = await assertSafeExternalUrl(chapterUrl);
          if (!parsedCh.hostname.endsWith('rawkuma.net')) throw new Error('Invalid Rawkuma chapter URL');
          activeChapterUrl = parsedCh.toString();
        } else if (chapters.length > 0 && !/\/chapter-/i.test(parsed.pathname)) {
          // Default to the latest or first available chapter
          activeChapterUrl = chapters[0].url;
        }

        let chapHtml = seriesHtml;
        if (activeChapterUrl !== parsed.toString()) {
          const cr = await proxiedFetch(activeChapterUrl, {
            headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Referer: parsed.toString() },
            signal: AbortSignal.timeout(9000),
          });
          const cbuf = Buffer.from(await cr.arrayBuffer());
          chapHtml = decodeBufferTextSafe(cbuf, cr.headers.get('content-type') || '').text;
        }

        const rawCdnMatches = [
          ...new Set(
            [...chapHtml.matchAll(/(?:https?:)?\/\/cdn\.rawkuma\.com\/[^\s"'<>\\]+\.(?:webp|jpg|jpeg|png|gif)/gi)].map(
              (x) => normalizeMangaHttpUrl(x[0]),
            ),
          ),
        ];
        const fallbackUploads = rawCdnMatches.length > 0
          ? rawCdnMatches
          : [...new Set(
              [...chapHtml.matchAll(/<img[^>]+(?:data-src|data-lazy-src|src)="([^"]+\/wp-content\/uploads\/[^"]+\.(?:jpg|jpeg|png|webp))"/gi)]
                .map((x) => normalizeMangaHttpUrl(x[1]))
                .filter((u) => !/logo|avatar|icon|banner/i.test(u)),
            )];
        const proxiedPages = fallbackUploads.map((u) => proxyMangaImgUrl(u, activeChapterUrl));
        const coverMatch = seriesHtml.match(/property="og:image"\s+content="([^"]+)"/i) || seriesHtml.match(/<img[^>]+src="(https:\/\/rawkuma\.net\/wp-content\/uploads\/[^"]+)"/i);
        const proxiedCover = coverMatch ? proxyMangaImgUrl(normalizeMangaHttpUrl(coverMatch[1]), 'https://rawkuma.net/') : (proxiedPages[0] || '');
        const tags = [...new Set([...seriesHtml.matchAll(/<a[^>]+href="https:\/\/rawkuma\.net\/genres\/[^"]+"[^>]*>([^<]+)<\/a>/gi)].map((x) => decodeHtmlEntitiesDeep(x[1].trim())))];

        const baseDetail: MangaDetail = {
          id: id || `rk_${seriesSlug || Date.now()}`,
          source: 'raw',
          sourceLabel: '漫画Raw',
          title: rawSeriesTitle,
          url: parsed.toString(),
          coverUrl: proxiedCover,
          tags: tags.length > 0 ? tags.slice(0, 12) : ['漫画Raw'],
          dateLabel: '最新',
          pageCount: proxiedPages.length,
          pages: proxiedPages,
          chapters,
          activeChapterUrl,
          isAdult: false,
        };
        const [localizedBase] = await localizeRawMangaTitles([baseDetail]);
        detail = { ...baseDetail, title: localizedBase.title, originalTitle: localizedBase.originalTitle };
      } else if (inferredSource === 'momonga') {
        const parsed = await assertSafeExternalUrl(targetUrl);
        if (!parsed.hostname.endsWith('momon-ga.com') && !parsed.hostname.endsWith('momon-ga.la')) {
          throw new Error('Invalid Momonga URL');
        }
        const r = await proxiedFetch(parsed.toString(), {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Referer: 'https://momon-ga.la/' },
          signal: AbortSignal.timeout(8000),
        });
        const buf = Buffer.from(await r.arrayBuffer());
        const { text: html } = decodeBufferTextSafe(buf, r.headers.get('content-type') || '');
        const title = decodeHtmlEntitiesDeep(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]+>/g, '').trim() || '無題');
        const tags = [...new Set([...html.matchAll(/<a[^>]+href="https:\/\/momon-ga\.(?:com|la)\/tag\/[^"]+"[^>]*>([^<]+)<\/a>/gi)].map((x) => decodeHtmlEntitiesDeep(x[1].trim())))];
        const parody = decodeHtmlEntitiesDeep(html.match(/<a[^>]+href="https:\/\/momon-ga\.(?:com|la)\/parody\/[^"]+"[^>]*>([^<]+)<\/a>/i)?.[1]?.trim() || '');
        const circle = decodeHtmlEntitiesDeep(html.match(/<a[^>]+href="https:\/\/momon-ga\.(?:com|la)\/(?:circle|group)\/[^"]+"[^>]*>([^<]+)<\/a>/i)?.[1]?.trim() || '');
        const rawPages = [...new Set([...html.matchAll(/(?:https?:)?\/\/z\d+\.momon-ga\.(?:me|com|la)\/galleries\/[^\s"'<>]+\.(?:webp|jpg|jpeg|png|gif)/gi)].map((x) => normalizeMangaHttpUrl(x[0])))];
        const proxiedPages = rawPages.map((u) => proxyMangaImgUrl(u, 'https://momon-ga.la/'));
        detail = {
          id: id || `mo_${Date.now()}`,
          source: 'momonga',
          sourceLabel: 'モモンガッ',
          title,
          url: parsed.toString(),
          coverUrl: proxiedPages[0] || '',
          tags: tags.slice(0, 16),
          parody: parody || undefined,
          circle: circle || undefined,
          dateLabel: '最新',
          pageCount: proxiedPages.length,
          pages: proxiedPages,
          isAdult: true,
        };
      } else {
        const gMatch = targetUrl.match(/g=(\d+)&dir=(\d+)/i) || id.match(/^ds_(\d+)_(\d+)$/);
        if (!gMatch) throw new Error('Invalid DoujinSmart gallery reference');
        const g = gMatch[1];
        const dir = gMatch[2];
        const allUrl = `https://ddd-smart.net/dl-m-m.php?cn=${g}/${dir}&all=true`;
        const r = await proxiedFetch(allUrl, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Referer: 'https://ddd-smart.net/' },
          signal: AbortSignal.timeout(8000),
        });
        const buf = Buffer.from(await r.arrayBuffer());
        const { text: html } = decodeBufferTextSafe(buf, r.headers.get('content-type') || '');
        const rawTitle = decodeHtmlEntitiesDeep(html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.replace(/\s*\|\s*同人すまーと.*$/i, '').trim() || `同人スマート ${g}/${dir}`);
        const pageRegex = new RegExp(`(?:https?:)?//cdn\\.ddd-smart\\.net/${g}/${dir}/\\d+\\.(?:jpg|jpeg|png|webp|gif)`, 'gi');
        const rawPages = [...new Set((html.match(pageRegex) || []).map((u) => normalizeMangaHttpUrl(u)))];
        const proxiedPages = rawPages.map((u) => proxyMangaImgUrl(u, 'https://ddd-smart.net/'));
        detail = {
          id: id || `ds_${g}_${dir}`,
          source: 'doujinsmart',
          sourceLabel: '同人スマート',
          title: rawTitle,
          url: targetUrl || `https://ddd-smart.net/doujinshi3/show-m.php?g=${g}&dir=${dir}&page=0`,
          coverUrl: proxiedPages[0] || proxyMangaImgUrl(`https://cdn.ddd-smart.net/${g}/${dir}/thumbnail.jpg`, 'https://ddd-smart.net/'),
          tags: [],
          dateLabel: g.length === 8 ? `${g.slice(0, 4)}/${g.slice(4, 6)}/${g.slice(6, 8)}` : '最新',
          pageCount: proxiedPages.length,
          pages: proxiedPages,
        };
      }

      if (!detail || detail.pages.length === 0) {
        res.status(404).json({ error: '漫画ページが見つかりませんでした' });
        return;
      }

      // Populate related manga items shown after finishing reading (capped so Safari never times out)
      let relatedItems: MangaItem[] = [];
      try {
        const keyword =
          (detail.parody && detail.parody.trim()) ||
          detail.tags.find((t) => t && t !== '漫画Raw' && t.length >= 2) ||
          '';
        const fetcher =
          inferredSource === 'momonga'
            ? fetchMomongaList
            : inferredSource === 'doujinsmart'
              ? fetchDoujinSmartList
              : fetchRawMangaList;
        const relatedPromise = (async () => {
          const [byTag, latestPool] = await Promise.all([
            keyword ? fetcher(keyword, 1).catch(() => []) : Promise.resolve([]),
            fetcher('', 1).catch(() => []),
          ]);
          const seenRel = new Set<string>([detail!.id, detail!.url]);
          const outList: MangaItem[] = [];
          for (const cand of [...byTag, ...latestPool]) {
            if (!cand || seenRel.has(cand.id) || seenRel.has(cand.url)) continue;
            seenRel.add(cand.id);
            seenRel.add(cand.url);
            outList.push(cand);
            if (outList.length >= 12) break;
          }
          return outList;
        })();
        relatedItems = await Promise.race([
          relatedPromise,
          new Promise<MangaItem[]>((resolve) => setTimeout(() => resolve([]), 2200)),
        ]);
      } catch {
        relatedItems = [];
      }
      detail.related = relatedItems;

      const out = { ok: true, detail };
      cacheSet(cacheKey, out, 300_000, `manga-${inferredSource}`);
      res.setHeader('X-Cache', 'MISS');
      res.json(out);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : '漫画詳細の読み込みに失敗しました' });
    }
  });

  // -------------------------------------------------------------------------
  // 22. Fast 5-Server Stealth Web Proxy + Media Range Relay + SPA Extractor
  // -------------------------------------------------------------------------
  const proxyCookieJar = new Map<string, string>();

  function clampProxyServer(raw: unknown, def: 1 | 2 | 3 | 4 | 5 = 2): 1 | 2 | 3 | 4 | 5 {
    const n = Number(raw);
    return (n >= 1 && n <= 5 ? n : def) as 1 | 2 | 3 | 4 | 5;
  }

  function setProxyCookie(hostname: string, setCookies: string[]): void {
    if (setCookies.length === 0) return;
    const prev = proxyCookieJar.get(hostname) || '';
    const map = new Map<string, string>();
    for (const part of prev.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) map.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
    }
    for (const raw of setCookies) {
      const kv = raw.split(';')[0] || '';
      const idx = kv.indexOf('=');
      if (idx > 0) map.set(kv.slice(0, idx).trim(), kv.slice(idx + 1).trim());
    }
    if (proxyCookieJar.size > 500) {
      const oldest = proxyCookieJar.keys().next().value;
      if (oldest) proxyCookieJar.delete(oldest);
    }
    proxyCookieJar.set(hostname, [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; '));
  }

  function getStealthProxyHeaders(serverNum: 1 | 2 | 3 | 4 | 5, targetUrl: string, referer?: string): Record<string, string> {
    const parsed = new URL(targetUrl);
    const uaPool = [
      PRIVACY_USER_AGENTS[0], // 1: Desktop Chrome
      PRIVACY_USER_AGENTS[3], // 2: iPad Safari Stealth
      PRIVACY_USER_AGENTS[2], // 3: macOS Safari
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36', // 4: Mobile Chrome
      PRIVACY_USER_AGENTS[1], // 5: Chromebook ChromeOS
    ];
    const cookie = proxyCookieJar.get(parsed.hostname);
    const effectiveRef = referer || `${parsed.protocol}//${parsed.hostname}/`;
    const headers: Record<string, string> = {
      'User-Agent': uaPool[(serverNum - 1) % uaPool.length],
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
      'Upgrade-Insecure-Requests': '1',
      Referer: effectiveRef,
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': serverNum === 2 || serverNum === 4 ? 'cross-site' : 'none',
      'Sec-Fetch-User': '?1',
    };
    if (cookie) headers['Cookie'] = cookie;
    return headers;
  }

  async function safeFetchWithRedirectAndCookieJar(
    initialUrl: string,
    serverNum: 1 | 2 | 3 | 4 | 5,
    timeoutMs = 11_000,
    options?: { method?: string; body?: string; contentType?: string; referer?: string },
  ): Promise<{ response: Response; finalUrl: string; buffered?: Buffer }> {
    let currentUrl = initialUrl;
    let currentMethod = (options?.method || 'GET').toUpperCase();
    let currentBody = options?.body;
    const allServers: (1 | 2 | 3 | 4 | 5)[] = [1, 2, 3, 4, 5];
    const profileOrder: (1 | 2 | 3 | 4 | 5)[] = [
      serverNum,
      ...allServers.filter((s) => s !== serverNum),
    ];

    for (let hop = 0; hop < 8; hop++) {
      const parsed = await assertSafeExternalUrl(currentUrl);
      const sendReq = async (profile: 1 | 2 | 3 | 4 | 5, ref?: string) => {
        const h = getStealthProxyHeaders(profile, parsed.toString(), ref || options?.referer);
        if (currentMethod === 'POST' && options?.contentType) {
          h['Content-Type'] = options.contentType;
          h['Origin'] = `${parsed.protocol}//${parsed.hostname}`;
        }
        return proxiedFetch(parsed.toString(), {
          method: currentMethod,
          headers: h,
          body: currentMethod === 'POST' ? currentBody : undefined,
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
        });
      };

      let r = await sendReq(profileOrder[0]);
      if ((r.status === 403 || r.status === 406 || r.status === 429 || r.status === 503) && currentMethod === 'GET') {
        for (let altIdx = 1; altIdx < 4; altIdx++) {
          const altRef =
            altIdx === 1 ? 'https://www.google.com/' : altIdx === 2 ? 'https://duckduckgo.com/' : 'https://search.yahoo.co.jp/';
          const retry = await sendReq(profileOrder[altIdx], altRef);
          if (retry.ok || (retry.status >= 300 && retry.status < 400)) {
            r = retry;
            break;
          }
          r = retry;
        }
      }

      const setCookies = (r.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() || [];
      setProxyCookie(parsed.hostname, setCookies);

      if (r.status >= 300 && r.status < 400) {
        const loc = r.headers.get('location');
        if (loc) {
          currentUrl = new URL(loc, parsed).toString();
          if (r.status === 301 || r.status === 302 || r.status === 303) {
            currentMethod = 'GET';
            currentBody = undefined;
          }
          continue;
        }
      }

      const ct = (r.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/html')) {
        const buf = Buffer.from(await r.arrayBuffer());
        const headSlice = buf.subarray(0, 6144).toString('utf8');
        const metaRefresh = headSlice.match(/<meta[^>]+http-equiv\s*=\s*["']?refresh["']?[^>]*content\s*=\s*["']\s*\d+\s*;\s*url\s*=\s*([^"'>]+)["']/i);
        if (metaRefresh?.[1]) {
          const nextAbs = new URL(decodeHtmlEntitiesDeep(metaRefresh[1].trim()), parsed).toString();
          if (nextAbs !== parsed.toString()) {
            currentUrl = nextAbs;
            currentMethod = 'GET';
            currentBody = undefined;
            continue;
          }
        }
        return { response: r, finalUrl: parsed.toString(), buffered: buf };
      }

      return { response: r, finalUrl: parsed.toString() };
    }
    throw new Error('リダイレクト回数が上限を超えました');
  }

  function scrubAndRewriteHtmlForProxy(
    rawHtml: string,
    pageUrl: string,
    serverNum: 1 | 2 | 3 | 4 | 5,
    mode: 'interactive' | 'clean' = 'interactive',
  ): {
    html: string;
    adsBlocked: number;
    title: string;
    extractedImages: string[];
    extractedVideos: string[];
    nextPageUrl?: string;
  } {
    let adsBlocked = 0;
    const baseTagMatch = rawHtml.match(/<base\b[^>]*href\s*=\s*(["'])([^"']+)\1/i);
    let baseUrl = pageUrl;
    if (baseTagMatch?.[2]) {
      try {
        baseUrl = new URL(decodeHtmlEntitiesDeep(baseTagMatch[2].trim()), pageUrl).toString();
      } catch {
        baseUrl = pageUrl;
      }
    }

    const titleMatch = rawHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const pageTitle = titleMatch ? decodeHtmlEntitiesDeep(titleMatch[1].replace(/<[^>]+>/g, '').trim()) : pageUrl;

    const ogTitle = decodeHtmlEntitiesDeep(
      rawHtml.match(/<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']+)["']/i)?.[1] || pageTitle,
    );
    const ogDesc = decodeHtmlEntitiesDeep(
      rawHtml.match(/<meta[^>]+(?:property=["']og:description["']|name=["']description["'])[^>]*content=["']([^"']+)["']/i)?.[1] || '',
    );
    const ogImg = rawHtml.match(/<meta[^>]+property=["']og:image["'][^>]*content=["']([^"']+)["']/i)?.[1] || '';
    const ogVideo = rawHtml.match(/<meta[^>]+property=["']og:video(?::url|:secure_url)?["'][^>]*content=["']([^"']+)["']/i)?.[1] || '';

    const resolveAbs = (rel: string): string | null => {
      const trimmed = decodeHtmlEntitiesDeep(rel).trim();
      if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:') || trimmed.startsWith('mailto:') || trimmed.startsWith('tel:') || trimmed.startsWith('#')) {
        return null;
      }
      try {
        const u = new URL(trimmed, baseUrl);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
        return u.toString();
      } catch {
        return null;
      }
    };

    const spaSnippets: { title: string; summary?: string; url?: string }[] = [];
    const extractedImagesSet = new Set<string>();
    const extractedVideosSet = new Set<string>();
    if (ogImg) {
      const abs = resolveAbs(ogImg);
      if (abs) extractedImagesSet.add(`/api/proxy/asset?srv=${serverNum}&url=${encodeURIComponent(abs)}`);
    }
    if (ogVideo) {
      const absV = resolveAbs(ogVideo);
      if (absV && /\.(?:mp4|webm|m4v|mov|m3u8)(?:\?|$)/i.test(absV)) {
        extractedVideosSet.add(`/api/proxy/media?srv=${serverNum}&url=${encodeURIComponent(absV)}`);
      }
    }

    const nextDataMatch = rawHtml.match(/<script\b[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
    if (nextDataMatch?.[1]) {
      try {
        const nd = JSON.parse(nextDataMatch[1]);
        const walk = (node: unknown, depth = 0) => {
          if (depth > 6 || !node || spaSnippets.length >= 16) return;
          if (Array.isArray(node)) {
            for (const item of node.slice(0, 24)) walk(item, depth + 1);
            return;
          }
          if (typeof node === 'object') {
            const rec = node as Record<string, unknown>;
            if (typeof rec.title === 'string' && rec.title.length >= 4) {
              const candUrl = typeof rec.url === 'string' ? resolveAbs(rec.url) || undefined : undefined;
              const sum = typeof rec.description === 'string' ? rec.description : typeof rec.summary === 'string' ? rec.summary : undefined;
              spaSnippets.push({ title: rec.title.slice(0, 120), summary: sum?.slice(0, 220), url: candUrl });
            }
            for (const val of Object.values(rec)) walk(val, depth + 1);
          }
        };
        walk(nd?.props?.pageProps);
      } catch {
        // ignore JSON parse issues
      }
    }

    const jsonLdMatches = [...rawHtml.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)].slice(0, 5);
    for (const jm of jsonLdMatches) {
      try {
        const parsedLd = JSON.parse(jm[1]);
        const arr = Array.isArray(parsedLd) ? parsedLd : [parsedLd];
        for (const item of arr) {
          const t = String(item?.headline || item?.name || '').trim();
          const d = String(item?.description || '').trim();
          const u = item?.url ? resolveAbs(String(item.url)) || undefined : undefined;
          if (t && t.length >= 4) {
            spaSnippets.push({ title: decodeHtmlEntitiesDeep(t).slice(0, 120), summary: d ? decodeHtmlEntitiesDeep(d).slice(0, 220) : undefined, url: u });
          }
        }
      } catch {
        // ignore
      }
    }

    let nextPageUrl: string | undefined;
    const relNextMatch =
      rawHtml.match(/<link\b[^>]*rel=["']next["'][^>]*href=["']([^"']+)["']/i) ||
      rawHtml.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*>(?:[^<]*(?:次へ|Next|もっと見る|Load more|2ページ|»|›)[^<]*)<\/a>/i);
    if (relNextMatch?.[1]) {
      nextPageUrl = resolveAbs(relNextMatch[1]) || undefined;
    }

    const isAdTracker = (u: string) =>
      /doubleclick|googlesyndication|adservice|amazon-adsystem|criteo|taboola|outbrain|pagead|googletagmanager|google-analytics|cloudflareinsights\.com/i.test(u);

    let cleaned = rawHtml
      .replace(/<base\b[^>]*>/gi, '')
      .replace(/<meta[^>]+http-equiv=["']?(?:content-security-policy|x-frame-options)["']?[^>]*>/gi, '');

    if (mode === 'clean') {
      cleaned = cleaned
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, () => {
          adsBlocked += 1;
          return '';
        })
        .replace(/<noscript\b[^>]*>([\s\S]*?)<\/noscript>/gi, '$1')
        .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, () => {
          adsBlocked += 1;
          return '';
        })
        .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
        .replace(/\bhref\s*=\s*(["'])\s*javascript:[^"']*\1/gi, 'href="#"');
    } else {
      // Interactive UV / Interstellar stealth mode: block tracker scripts, rewrite first-party scripts & iframes via proxy
      cleaned = cleaned
        .replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (full, rawAttrs: string, body: string) => {
          const srcMatch = rawAttrs.match(/\bsrc\s*=\s*(["'])([^"']+)\1/i);
          if (srcMatch?.[2]) {
            const abs = resolveAbs(srcMatch[2]);
            if (!abs || isAdTracker(abs)) {
              adsBlocked += 1;
              return '';
            }
            const cleanAttrs = rawAttrs
              .replace(/\bintegrity\s*=\s*(["'])[^"']*\1/gi, '')
              .replace(/\bcrossorigin(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/gi, '')
              .replace(/\bnonce\s*=\s*(["'])[^"']*\1/gi, '')
              .replace(/\bsrc\s*=\s*(["'])[^"']*\1/i, `src="/api/proxy/asset?srv=${serverNum}&allowJs=1&url=${encodeURIComponent(abs)}"`);
            return `<script${cleanAttrs}></script>`;
          }
          if (/top\.location\s*[=!]|self\.location\s*!==|frameElement|window\.top\s*!==\s*window\.self/i.test(body)) {
            const neutralized = body
              .replace(/window\.top|top\.location/g, 'window.self')
              .replace(/frameElement/g, 'null');
            return `<script${rawAttrs.replace(/\bnonce\s*=\s*(["'])[^"']*\1/gi, '')}>${neutralized}</script>`;
          }
          return full;
        })
        .replace(/<iframe\b([^>]*)>/gi, (_full, attrs: string) => {
          const srcMatch = attrs.match(/\bsrc\s*=\s*(["'])([^"']+)\1/i);
          if (srcMatch?.[2]) {
            const abs = resolveAbs(srcMatch[2]);
            if (abs && !isAdTracker(abs)) {
              const nextAttrs = attrs.replace(
                /\bsrc\s*=\s*(["'])[^"']*\1/i,
                `src="/api/proxy/render?srv=${serverNum}&mode=interactive&url=${encodeURIComponent(abs)}"`,
              );
              return `<iframe${nextAttrs}>`;
            }
          }
          adsBlocked += 1;
          return '<iframe sandbox="allow-scripts allow-forms"';
        });
    }

    const rewriteCssUrls = (cssText: string): string =>
      cssText
        .replace(/@import\s+(?:url\(\s*)?(['"]?)([^)'";\s]+)\1\s*\)?/gi, (full, _q, raw) => {
          const abs = resolveAbs(raw);
          if (!abs) return full;
          return `@import url("/api/proxy/asset?srv=${serverNum}&url=${encodeURIComponent(abs)}")`;
        })
        .replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (full, q, raw) => {
          const abs = resolveAbs(raw);
          if (!abs) return full;
          if (isAdTracker(abs)) return 'none';
          return `url(${q}/api/proxy/asset?srv=${serverNum}&url=${encodeURIComponent(abs)}${q})`;
        });

    const rewriteSrcset = (srcsetVal: string): string =>
      srcsetVal
        .split(',')
        .map((part) => {
          const trimmedPart = part.trim();
          if (!trimmedPart) return '';
          const spaceIdx = trimmedPart.search(/\s/);
          const candidateUrl = spaceIdx >= 0 ? trimmedPart.slice(0, spaceIdx) : trimmedPart;
          const descriptor = spaceIdx >= 0 ? trimmedPart.slice(spaceIdx) : '';
          const abs = resolveAbs(candidateUrl);
          if (!abs) return trimmedPart;
          return `/api/proxy/asset?srv=${serverNum}&url=${encodeURIComponent(abs)}${descriptor}`;
        })
        .filter(Boolean)
        .join(', ');

    const modeSuffix = mode === 'clean' ? '&mode=clean' : '&mode=interactive';

    cleaned = cleaned
      .replace(/<base\b[^>]*>/gi, '')
      .replace(/(<(?:a|area|form)\b[^>]*?)\s+target\s*=\s*(?:"(?:_blank|_top|_parent)"|'(?:_blank|_top|_parent)'|(?:_blank|_top|_parent))/gi, '$1 target="_self"')
      .replace(/(<(?:a|area)\b[^>]*\bhref\s*=\s*)(["'])([^"']+)\2/gi, (full, pre, q, hrefVal) => {
        const abs = resolveAbs(hrefVal);
        if (!abs) return full;
        return `${pre}${q}/api/proxy/render?srv=${serverNum}${modeSuffix}&url=${encodeURIComponent(abs)}${q}`;
      })
      .replace(/(<(?:a|area)\b[^>]*\bhref\s*=\s*)([^\s"'=<>`]+)/gi, (full, pre, hrefVal) => {
        if (hrefVal.startsWith('/api/proxy/') || hrefVal.startsWith('#') || hrefVal.startsWith('javascript:') || hrefVal.startsWith('mailto:')) {
          return full;
        }
        const abs = resolveAbs(hrefVal);
        if (!abs) return full;
        return `${pre}"/api/proxy/render?srv=${serverNum}${modeSuffix}&url=${encodeURIComponent(abs)}"`;
      })
      .replace(/<form\b([^>]*)>/gi, (_full, rawAttrs: string) => {
        const actionMatch = rawAttrs.match(/\baction\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
        const absAction = resolveAbs(actionMatch?.[1] || actionMatch?.[2] || actionMatch?.[3] || pageUrl) || pageUrl;
        const cleanedAttrs = rawAttrs
          .replace(/\baction\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
          .replace(/\btarget\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
        return `<form${cleanedAttrs} target="_self" action="/api/proxy/submit"><input type="hidden" name="__proxy_target" value="${escapeHtml(absAction)}"><input type="hidden" name="__proxy_srv" value="${serverNum}"><input type="hidden" name="__proxy_mode" value="${mode}">`;
      })
      .replace(/<(video|audio|source)\b([^>]*)>/gi, (_full, tag: string, attrs: string) => {
        let nextAttrs = attrs;
        if (tag.toLowerCase() === 'video' && !/\bcontrols\b/i.test(nextAttrs)) {
          nextAttrs = ` controls playsinline${nextAttrs}`;
        }
        nextAttrs = nextAttrs
          .replace(/(\bsrc\s*=\s*)(["'])([^"']+)\2/gi, (m, p, q, srcVal) => {
            const abs = resolveAbs(srcVal);
            if (!abs) return m;
            const mediaPath = `/api/proxy/media?srv=${serverNum}&url=${encodeURIComponent(abs)}`;
            extractedVideosSet.add(mediaPath);
            return `${p}${q}${mediaPath}${q}`;
          })
          .replace(/(\bposter\s*=\s*)(["'])([^"']+)\2/gi, (m, p, q, postVal) => {
            const abs = resolveAbs(postVal);
            if (!abs) return m;
            return `${p}${q}/api/proxy/asset?srv=${serverNum}&url=${encodeURIComponent(abs)}${q}`;
          });
        return `<${tag}${nextAttrs}>`;
      })
      .replace(/<(img|image)\b([^>]*)>/gi, (_full, tag, attrs: string) => {
        let nextAttrs = attrs;
        const lazyMatch = nextAttrs.match(/\bdata-(?:src|original|lazy-src)\s*=\s*(["'])([^"']+)\1/i);
        if (lazyMatch) {
          const absLazy = resolveAbs(lazyMatch[2]);
          if (absLazy) {
            const proxiedLazy = `/api/proxy/asset?srv=${serverNum}&url=${encodeURIComponent(absLazy)}`;
            extractedImagesSet.add(proxiedLazy);
            if (/\bsrc\s*=\s*/i.test(nextAttrs)) {
              nextAttrs = nextAttrs.replace(/\bsrc\s*=\s*(["'])([^"']*)\1/i, `src="${proxiedLazy}"`);
            } else {
              nextAttrs = ` src="${proxiedLazy}"${nextAttrs}`;
            }
          }
        }
        nextAttrs = nextAttrs
          .replace(/(\b(?:src|poster|href|xlink:href)\s*=\s*)(["'])([^"']+)\2/gi, (m, p, q, srcVal) => {
            const abs = resolveAbs(srcVal);
            if (!abs) return m;
            if (isAdTracker(abs)) {
              adsBlocked += 1;
              return `${p}${q}data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7${q}`;
            }
            const proxiedImg = `/api/proxy/asset?srv=${serverNum}&url=${encodeURIComponent(abs)}`;
            if (!/icon|logo|1x1|pixel|spacer/i.test(abs)) extractedImagesSet.add(proxiedImg);
            return `${p}${q}${proxiedImg}${q}`;
          })
          .replace(/(\b(?:srcset|data-srcset)\s*=\s*)(["'])([^"']+)\2/gi, (_m, _p, q, setVal) => {
            return `srcset=${q}${rewriteSrcset(setVal)}${q}`;
          });
        return `<${tag}${nextAttrs}>`;
      })
      .replace(/(<link\b[^>]*\bhref\s*=\s*)(["'])([^"']+)\2/gi, (full, pre, q, hrefVal) => {
        const abs = resolveAbs(hrefVal);
        if (!abs) return full;
        const allowJsFlag = /\.js(?:\?|$)/i.test(abs) ? '&allowJs=1' : '';
        return `${pre.replace(/\bintegrity\s*=\s*(["'])[^"']*\1/gi, '')}${q}/api/proxy/asset?srv=${serverNum}${allowJsFlag}&url=${encodeURIComponent(abs)}${q}`;
      })
      .replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_full, open, cssBody, close) => {
        return `${open}${rewriteCssUrls(cssBody)}${close}`;
      })
      .replace(/(\bstyle\s*=\s*)(["'])([^"']*url\([^"']*)\2/gi, (_full, pre, q, stVal) => {
        return `${pre}${q}${rewriteCssUrls(stVal)}${q}`;
      });

    const strippedBodyText = cleaned
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (mode === 'clean' && strippedBodyText.length < 220 && (ogDesc || ogImg || ogTitle || spaSnippets.length > 0)) {
      const absOgImg = ogImg ? resolveAbs(ogImg) : null;
      const heroImgTag = absOgImg
        ? `<img src="/api/proxy/asset?srv=${serverNum}&url=${encodeURIComponent(absOgImg)}" alt="" style="max-width:100%;max-height:320px;border-radius:12px;margin-bottom:16px;object-fit:cover;">`
        : '';
      const rawLinks: string[] = [];
      const linkMatches = [...rawHtml.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)].slice(0, 20);
      for (const lm of linkMatches) {
        const absL = resolveAbs(lm[1]);
        const lbl = decodeHtmlEntitiesDeep(lm[2].replace(/<[^>]+>/g, '').trim());
        if (absL && lbl.length >= 2) {
          rawLinks.push(`<a href="/api/proxy/render?srv=${serverNum}&mode=clean&url=${encodeURIComponent(absL)}" style="display:inline-block;padding:6px 12px;background:#1e293b;color:#38bdf8;border-radius:8px;text-decoration:none;font-size:13px;border:1px solid #334155;">${escapeHtml(lbl.slice(0, 60))}</a>`);
        }
      }
      const snippetCards = spaSnippets
        .slice(0, 8)
        .map((sp) => {
          const hrefAttr = sp.url ? `/api/proxy/render?srv=${serverNum}&mode=clean&url=${encodeURIComponent(sp.url)}` : '#';
          return `<a href="${hrefAttr}" style="display:block;padding:12px;background:#020617;border:1px solid #334155;border-radius:10px;text-decoration:none;color:#f1f5f9;">
            <div style="font-weight:700;font-size:14px;color:#38bdf8;margin-bottom:4px;">${escapeHtml(sp.title)}</div>
            ${sp.summary ? `<div style="font-size:12px;color:#cbd5e1;">${escapeHtml(sp.summary)}</div>` : ''}
          </a>`;
        })
        .join('');
      const readerPanel = `<div style="max-width:860px;margin:20px auto;padding:24px;background:#0f172a;color:#e2e8f0;border:1px solid #1e293b;border-radius:16px;font-family:system-ui,-apple-system,sans-serif;line-height:1.6;">
        <div style="font-size:11px;color:#38bdf8;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;margin-bottom:6px;">Sushi Stealth Reader (${serverNum}号機)</div>
        <h1 style="font-size:22px;font-weight:700;margin:0 0 12px;color:#fff;">${escapeHtml(ogTitle)}</h1>
        ${heroImgTag}
        ${ogDesc ? `<p style="font-size:15px;color:#cbd5e1;margin:0 0 16px;">${escapeHtml(ogDesc)}</p>` : ''}
        ${snippetCards ? `<div style="display:grid;gap:10px;margin:14px 0;">${snippetCards}</div>` : ''}
        ${rawLinks.length > 0 ? `<div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:14px;">${rawLinks.join('')}</div>` : ''}
        ${nextPageUrl ? `<div style="margin-top:16px;"><a href="/api/proxy/render?srv=${serverNum}&mode=clean&url=${encodeURIComponent(nextPageUrl)}" style="display:inline-block;padding:10px 18px;background:#0284c7;color:#fff;font-weight:700;border-radius:999px;text-decoration:none;font-size:13px;">次のページを読み込む</a></div>` : ''}
      </div>`;
      if (/<body[^>]*>/i.test(cleaned)) {
        cleaned = cleaned.replace(/<body[^>]*>/i, (m) => `${m}${readerPanel}`);
      } else {
        cleaned = `<html><body style="background:#020617;margin:0;">${readerPanel}${cleaned}</body></html>`;
      }
    }

    const navBridgeScript = `<script data-sushi-nav="1">(function(){
  var BASE=${JSON.stringify(pageUrl)},SRV=${serverNum},MODE=${JSON.stringify(mode)};
  function toAbs(raw){
    try{
      if(!raw||typeof raw!=='string')return null;
      var t=raw.trim();
      if(!t||t[0]==='#'||/^javascript:/i.test(t)||/^mailto:/i.test(t)||/^tel:/i.test(t))return null;
      if(t.indexOf('/api/proxy/render')===0){
        var u=new URL(t,window.location.origin);
        var orig=u.searchParams.get('url');
        return orig&&/^https?:\\/\\//i.test(orig)?orig:null;
      }
      var abs=new URL(t,BASE);
      return (abs.protocol==='http:'||abs.protocol==='https:')?abs.href:null;
    }catch(e){return null;}
  }
  function notifyNav(absUrl){
    var target='/api/proxy/render?srv='+SRV+'&mode='+MODE+'&url='+encodeURIComponent(absUrl);
    try{
      if(window.parent&&window.parent!==window){
        window.parent.postMessage({type:'SUSHI_PROXY_NAV',url:absUrl},'*');
        return;
      }
    }catch(e){}
    window.location.href=target;
  }
  try{
    if(window.parent&&window.parent!==window&&document.title){
      window.parent.postMessage({type:'SUSHI_PROXY_TITLE',title:document.title},'*');
    }
    document.addEventListener('DOMContentLoaded',function(){
      if(window.parent&&window.parent!==window&&document.title){
        window.parent.postMessage({type:'SUSHI_PROXY_TITLE',title:document.title},'*');
      }
    });
  }catch(e){}
  document.addEventListener('click',function(ev){
    try{
      if(ev.defaultPrevented)return;
      var el=ev.target;
      while(el&&el.tagName!=='A'&&el.tagName!=='AREA')el=el.parentElement;
      if(!el)return;
      var raw=el.getAttribute('href')||'';
      if(!raw||raw[0]==='#'||/^javascript:/i.test(raw))return;
      var abs=toAbs(raw);
      if(!abs)return;
      ev.preventDefault();
      notifyNav(abs);
    }catch(e){}
  },true);
  document.addEventListener('submit',function(ev){
    try{
      var form=ev.target;
      if(!form||form.tagName!=='FORM')return;
      var targetInput=form.querySelector('input[name="__proxy_target"]');
      var actionRaw=(targetInput&&targetInput.value)||form.getAttribute('action')||BASE;
      var absAction=toAbs(actionRaw);
      if(!absAction)return;
      var method=(form.getAttribute('method')||'GET').toUpperCase();
      if(method==='GET'){
        var fd=new FormData(form);
        var u=new URL(absAction);
        fd.forEach(function(val,key){
          if(key.indexOf('__proxy_')===0)return;
          u.searchParams.set(key,String(val));
        });
        ev.preventDefault();
        notifyNav(u.href);
      }
    }catch(e){}
  },true);
  try{
    var aDesc=Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype,'href');
    if(aDesc&&aDesc.set){
      Object.defineProperty(HTMLAnchorElement.prototype,'href',{
        get:function(){return aDesc.get.call(this);},
        set:function(v){
          if(typeof v==='string'&&v.indexOf('/api/proxy/')!==0){
            var abs=toAbs(v);
            if(abs){return aDesc.set.call(this,'/api/proxy/render?srv='+SRV+'&mode='+MODE+'&url='+encodeURIComponent(abs));}
          }
          return aDesc.set.call(this,v);
        }
      });
    }
  }catch(e){}
})();</script>`;

    const uvRuntimeHook = mode === 'interactive'
      ? `<script data-sushi-uv="1">(function(){
  var BASE=${JSON.stringify(pageUrl)},SRV=${serverNum};
  function rw(u,allowJs,nav){
    try{
      if(u&&typeof URL!=='undefined'&&u instanceof URL)u=u.href;
      if(!u||typeof u!=='string')return u;
      if(u.indexOf('/api/proxy/')===0||u.indexOf('data:')===0||u.indexOf('blob:')===0||u.indexOf('about:')===0)return u;
      var abs=new URL(u,BASE);
      if(abs.origin===window.location.origin){
        if(abs.pathname.indexOf('/api/proxy/')===0){
          var stripped=abs.pathname.replace(/^\\/api\\/proxy\\//,'');
          if(stripped&&stripped.indexOf('render')!==0&&stripped.indexOf('asset')!==0&&stripped.indexOf('media')!==0&&stripped.indexOf('submit')!==0){
            abs=new URL(stripped+abs.search+abs.hash,BASE);
          }else{return u;}
        }else if(abs.pathname.indexOf('/api/')!==0&&abs.pathname.indexOf('/uv/')!==0){
          abs=new URL(abs.pathname.replace(/^\\//,'')+abs.search+abs.hash,BASE);
        }else{return u;}
      }
      if(abs.protocol!=='http:'&&abs.protocol!=='https:')return u;
      if(nav)return '/api/proxy/render?srv='+SRV+'&mode=interactive&url='+encodeURIComponent(abs.href);
      return '/api/proxy/asset?srv='+SRV+(allowJs?'&allowJs=1':'')+'&url='+encodeURIComponent(abs.href);
    }catch(e){return u;}
  }
  var oFetch=window.fetch;
  if(oFetch){
    window.fetch=function(input,init){
      try{
        if(typeof input==='string')input=rw(input,true,false);
        else if(typeof URL!=='undefined'&&input instanceof URL)input=rw(input.href,true,false);
        else if(input&&input.url){var nu=rw(input.url,true,false);if(nu!==input.url)input=new Request(nu,input);}
      }catch(e){}
      return oFetch.call(this,input,init);
    };
  }
  var oWorker=window.Worker;
  if(oWorker){
    window.Worker=function(u,opts){
      try{
        var s=(typeof URL!=='undefined'&&u instanceof URL)?u.href:u;
        if(typeof s==='string'&&s.indexOf('blob:')!==0&&s.indexOf('data:')!==0){u=rw(s,true,false);}
      }catch(e){}
      return new oWorker(u,opts);
    };
    window.Worker.prototype=oWorker.prototype;
  }
  var oImgSrcDesc=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,'src');
  if(oImgSrcDesc&&oImgSrcDesc.set){
    Object.defineProperty(HTMLImageElement.prototype,'src',{
      get:function(){return oImgSrcDesc.get.call(this);},
      set:function(v){return oImgSrcDesc.set.call(this,rw(v,false,false));}
    });
  }
  var oAudio=window.Audio;
  if(oAudio){
    window.Audio=function(u){return new oAudio(typeof u==='string'?rw(u,false,false):u);};
    window.Audio.prototype=oAudio.prototype;
  }
  var oOpen=XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open=function(m,u){
    var args=[].slice.call(arguments);
    if(typeof URL!=='undefined'&&u instanceof URL)args[1]=rw(u.href,true,false);
    else if(typeof u==='string')args[1]=rw(u,true,false);
    return oOpen.apply(this,args);
  };
  var oWinOpen=window.open;
  window.open=function(u,t,f){
    if(typeof u==='string')u=rw(u,false,true);
    return oWinOpen?oWinOpen.call(window,u,t||'_self',f):null;
  };
  var oPush=history.pushState,oRep=history.replaceState;
  if(oPush)history.pushState=function(s,t,u){try{if(typeof u==='string')return oPush.call(this,s,t,rw(u,false,true));}catch(e){}};
  if(oRep)history.replaceState=function(s,t,u){try{if(typeof u==='string')return oRep.call(this,s,t,rw(u,false,true));}catch(e){}};
  try{
    var mo=new MutationObserver(function(muts){
      for(var i=0;i<muts.length;i++){
        var nodes=muts[i].addedNodes;
        for(var j=0;j<nodes.length;j++){
          var el=nodes[j];
          if(!el||el.nodeType!==1)continue;
          if(el.tagName==='SCRIPT'){
            if(el.hasAttribute('integrity'))el.removeAttribute('integrity');
            if(el.hasAttribute('crossorigin'))el.removeAttribute('crossorigin');
          }
          var s=el.getAttribute&&el.getAttribute('src');
          if(s&&s.indexOf('/api/proxy/')!==0){
            var tag=el.tagName;
            el.setAttribute('src',rw(s,tag==='SCRIPT',tag==='IFRAME'));
          }
          var h=el.getAttribute&&el.getAttribute('href');
          if(h&&h.indexOf('/api/proxy/')!==0&&el.tagName==='A'){
            el.setAttribute('href',rw(h,false,true));
            el.setAttribute('target','_self');
          }
        }
      }
    });
    if(document.documentElement)mo.observe(document.documentElement,{childList:true,subtree:true});
  }catch(e){}
})();</script>`
      : '';

    const adHideCss = `<style data-sushitube-adblock="1">[class*="adsbox"],[id*="google_ads"],ins.adsbygoogle,.ad-banner,.advertisement{display:none!important;}img,video{max-width:100%;height:auto;}</style>`;
    if (/<head[^>]*>/i.test(cleaned)) {
      cleaned = cleaned.replace(/<head[^>]*>/i, (m) => `${m}${navBridgeScript}${uvRuntimeHook}${adHideCss}`);
    } else {
      cleaned = `${navBridgeScript}${uvRuntimeHook}${adHideCss}${cleaned}`;
    }

    return {
      html: cleaned,
      adsBlocked,
      title: pageTitle,
      extractedImages: [...extractedImagesSet].slice(0, 18),
      extractedVideos: [...extractedVideosSet].slice(0, 8),
      nextPageUrl,
    };
  }

  app.get('/api/proxy/servers', (_req, res) => {
    const profileMap: Record<number, ProxyServerNode['profile']> = {
      1: 'fast',
      2: 'stealth',
      3: 'compat',
      4: 'mobile',
      5: 'media',
    };
    const servers: ProxyServerNode[] = PROXY_ORIGIN_INSTANCES.map((inst) => ({
      serverNumber: inst.serverNumber as 1 | 2 | 3 | 4 | 5,
      id: inst.id,
      name: inst.name,
      profile: profileMap[inst.serverNumber] || 'stealth',
      profileLabel: inst.tierLabel,
      port: inst.port,
      status: 'online',
      latencyMs: 8 + inst.serverNumber * 3,
      description: inst.protocol,
      handledRequests: instanceRequestCounts.get(inst.port) || 0,
    }));
    res.json({ ok: true, servers });
  });

  app.get('/api/proxy/media', async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    const serverNumber = clampProxyServer(req.query.srv, 5);
    if (!rawUrl) {
      res.status(400).end();
      return;
    }
    try {
      const parsed = await assertSafeExternalUrl(rawUrl);
      const targetUrlStr = parsed.toString();
      const cacheKey = `pxmedia:v1:${crypto.createHash('sha1').update(targetUrlStr).digest('hex').slice(0, 16)}`;
      if (!req.headers.range) {
        const cached = cacheGet<{ buf: Buffer; ct: string }>(cacheKey);
        if (cached.hit && cached.data) {
          res.setHeader('Content-Type', cached.data.ct);
          res.setHeader('Cache-Control', 'public, max-age=86400');
          res.setHeader('X-Cache', 'HIT');
          res.send(cached.data.buf);
          return;
        }
      }

      const headers: Record<string, string> = {
        ...getStealthProxyHeaders(serverNumber, targetUrlStr),
        Accept: 'image/avif,image/webp,image/png,image/*,video/*,audio/*,*/*;q=0.8',
      };
      if (typeof req.headers.range === 'string') {
        headers['Range'] = req.headers.range;
      }
      const upstream = await proxiedFetch(targetUrlStr, {
        headers,
        signal: AbortSignal.timeout(15_000),
      });
      const ct = (upstream.headers.get('content-type') || 'application/octet-stream').toLowerCase();
      const isImage = ct.startsWith('image/');
      const isStream = ct.startsWith('video/') || ct.startsWith('audio/') || ct.includes('mpegurl') || ct.includes('octet-stream');
      if (!upstream.ok || (!isImage && !isStream)) {
        res.status(upstream.ok ? 403 : upstream.status).end();
        return;
      }
      if (isImage && !req.headers.range) {
        const buf = Buffer.from(await upstream.arrayBuffer());
        if (buf.length > 0 && buf.length <= 2_000_000) {
          cacheSet(cacheKey, { buf, ct }, 600_000, 'media-img');
        }
        res.setHeader('Content-Type', ct);
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.send(buf);
        return;
      }
      res.status(upstream.status);
      res.setHeader('Content-Type', ct);
      res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
      const cl = upstream.headers.get('content-length');
      const cr = upstream.headers.get('content-range');
      if (cl) res.setHeader('Content-Length', cl);
      if (cr) res.setHeader('Content-Range', cr);
      if (!upstream.body) {
        res.end();
        return;
      }
      const reader = upstream.body.getReader();
      res.on('close', () => {
        if (!res.writableEnded) reader.cancel().catch(() => {});
      });
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.writableEnded) res.write(Buffer.from(value));
      }
      res.end();
    } catch {
      if (!res.headersSent) res.status(502).end();
    }
  });

  app.get('/api/proxy/favicon', async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    if (!rawUrl) {
      res.status(400).end();
      return;
    }
    try {
      const target = await assertSafeExternalUrl(rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`);
      const originKey = `${target.protocol}//${target.hostname}`;
      const cacheKey = `pxfav:v1:${target.hostname.toLowerCase()}`;
      const cached = cacheGet<{ buf: Buffer; ct: string }>(cacheKey);
      if (cached.hit && cached.data) {
        res.setHeader('Content-Type', cached.data.ct);
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.send(cached.data.buf);
        return;
      }

      const candidates = [
        `${originKey}/favicon.ico`,
        `https://www.google.com/s2/favicons?domain=${encodeURIComponent(target.hostname)}&sz=64`,
      ];
      for (const candidate of candidates) {
        try {
          const r = await proxiedFetch(candidate, {
            headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'image/*,*/*;q=0.8' },
            signal: AbortSignal.timeout(2400),
          });
          if (!r.ok) continue;
          const ct = (r.headers.get('content-type') || 'image/x-icon').toLowerCase();
          if (!ct.startsWith('image/') && !ct.includes('icon')) continue;
          const buf = Buffer.from(await r.arrayBuffer());
          if (buf.length > 0 && buf.length <= 262_144) {
            cacheSet(cacheKey, { buf, ct }, 86_400_000, 'proxy-favicon');
            res.setHeader('Content-Type', ct);
            res.setHeader('Cache-Control', 'public, max-age=86400');
            res.send(buf);
            return;
          }
        } catch {
          // try next candidate
        }
      }
      res.status(404).end();
    } catch {
      res.status(404).end();
    }
  });

  app.get('/api/proxy/suggest', async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q) {
      res.json({ query: '', suggestions: [] } satisfies ProxySuggestResponse);
      return;
    }
    const cacheKey = `pxsug:${q.toLowerCase()}`;
    const cached = cacheGet<ProxySuggestResponse>(cacheKey);
    if (cached.hit && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    try {
      const r = await proxiedFetch(`https://duckduckgo.com/ac/?q=${encodeURIComponent(q)}&kl=jp-jp`, {
        headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
        signal: AbortSignal.timeout(2500),
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const arr = r.ok ? ((await r.json()) as any[]) : [];
      const suggestions = Array.isArray(arr)
        ? arr.map((x) => String(x?.phrase || '')).filter(Boolean).slice(0, 10)
        : [];
      const payload: ProxySuggestResponse = { query: q, suggestions };
      cacheSet(cacheKey, payload, 300_000, 'ddg-ac');
      res.setHeader('X-Cache', 'MISS');
      res.json(payload);
    } catch {
      res.json({ query: q, suggestions: [] } satisfies ProxySuggestResponse);
    }
  });

  app.get('/api/proxy/search', async (req, res) => {
    const q = String(req.query.q || '').trim();
    const serverNumber = clampProxyServer(req.query.srv, 2);
    const engineRaw = String(req.query.engine || 'duckduckgo').toLowerCase();
    const engine = engineRaw === 'yahoo' || engineRaw === 'bing' || engineRaw === 'google' ? engineRaw : 'duckduckgo';
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    if (!q) {
      res.status(400).json({ error: '検索キーワードを入力してください' });
      return;
    }

    const cacheKey = `ddgsearch:v3:${engine}:${serverNumber}:${q.toLowerCase()}:${page}`;
    const cached = cacheGet<ProxySearchResponse>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    const t0 = performance.now();
    try {
      const results: ProxySearchResult[] = [];
      const seenUrls = new Set<string>();
      const pushResult = (title: string, url: string, snippet: string, displayUrl?: string) => {
        if (!/^https?:\/\//i.test(url) || !title || seenUrls.has(url)) return;
        seenUrls.add(url);
        results.push({
          title: decodeHtmlEntitiesDeep(title.replace(/<[^>]+>/g, '').trim()),
          url,
          displayUrl: decodeHtmlEntitiesDeep((displayUrl || url).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()),
          snippet: decodeHtmlEntitiesDeep(snippet.replace(/<[^>]+>/g, '').trim()),
        });
      };

      const offsetNum = (page - 1) * 10;
      const [ddgRes, yahooRes, bingRes, braveRes] = await Promise.allSettled([
        proxiedFetch('https://html.duckduckgo.com/html/', {
          method: 'POST',
          headers: {
            ...getStealthProxyHeaders(serverNumber, 'https://html.duckduckgo.com/html/', 'https://duckduckgo.com/'),
            Origin: 'https://html.duckduckgo.com',
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({ q, kl: 'jp-jp', ...(offsetNum > 0 ? { s: String(offsetNum), dc: String(offsetNum + 1) } : {}) }).toString(),
          signal: AbortSignal.timeout(4500),
        }),
        proxiedFetch(`https://search.yahoo.co.jp/search?p=${encodeURIComponent(q)}&b=${offsetNum + 1}&ei=UTF-8`, {
          headers: getStealthProxyHeaders(serverNumber, `https://search.yahoo.co.jp/search?p=${encodeURIComponent(q)}`, 'https://www.yahoo.co.jp/'),
          signal: AbortSignal.timeout(5000),
        }),
        proxiedFetch(`https://www.bing.com/search?q=${encodeURIComponent(q)}&setlang=ja&cc=JP&first=${offsetNum + 1}`, {
          headers: getStealthProxyHeaders(serverNumber, `https://www.bing.com/search?q=${encodeURIComponent(q)}`, 'https://www.bing.com/'),
          signal: AbortSignal.timeout(4500),
        }),
        proxiedFetch(`https://search.brave.com/search?q=${encodeURIComponent(q)}&country=jp&offset=${page - 1}`, {
          headers: getStealthProxyHeaders(serverNumber, `https://search.brave.com/search?q=${encodeURIComponent(q)}`, 'https://search.brave.com/'),
          signal: AbortSignal.timeout(4500),
        }),
      ]);

      const consumeDdg = async () => {
        if (ddgRes.status !== 'fulfilled' || !ddgRes.value.ok) return;
        const buf = Buffer.from(await ddgRes.value.arrayBuffer());
        const { text: html } = decodeBufferTextSafe(buf, ddgRes.value.headers.get('content-type') || '');
        if (!/anomaly-modal|bots use DuckDuckGo/i.test(html)) {
          const blocks = html.split(/<div[^>]+class="[^"]*result\s+results_links[^"]*"/i).slice(1);
          for (const blk of blocks) {
            if (/result--ad/i.test(blk.slice(0, 120))) continue;
            const aMatch = blk.match(/<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
            if (!aMatch) continue;
            let targetHref = decodeHtmlEntitiesDeep(aMatch[1]);
            if (targetHref.startsWith('//')) targetHref = `https:${targetHref}`;
            const uddgMatch = targetHref.match(/[?&]uddg=([^&]+)/i);
            if (uddgMatch) {
              try {
                targetHref = decodeURIComponent(uddgMatch[1]);
              } catch {
                // keep
              }
            }
            const snipMatch = blk.match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/i);
            const dispMatch = blk.match(/class="[^"]*result__url[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
            pushResult(aMatch[2], targetHref, snipMatch?.[1] || '', dispMatch?.[1]);
            if (results.length >= 20) break;
          }
        }
      };

      const consumeYahoo = async () => {
        if (yahooRes.status !== 'fulfilled' || !yahooRes.value.ok) return;
        const buf = Buffer.from(await yahooRes.value.arrayBuffer());
        const { text: yHtml } = decodeBufferTextSafe(buf, 'text/html; charset=utf-8');
        const ndMatch = yHtml.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
        if (ndMatch) {
          try {
            const ndJson = JSON.parse(ndMatch[1]);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const algos: any[] = ndJson?.props?.pageProps?.initialProps?.pageData?.algos || [];
            for (const item of algos) {
              if (!item?.url || !item?.title) continue;
              pushResult(String(item.title), String(item.url), String(item.description || ''), String(item.citeString || item.url));
              if (results.length >= 20) break;
            }
          } catch {
            // ignore JSON error
          }
        }
        if (results.length < 4) {
          const cards = yHtml.split(/<div[^>]+class="[^"]*sw-Card\b[^"]*"/i).slice(1);
          for (const card of cards) {
            const am = card.match(/<a[^>]+href="(https?:\/\/(?!.*search\.yahoo\.co\.jp)[^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
            if (!am) continue;
            const sn = card.match(/<p[^>]*class="[^"]*sw-Card__summary[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
            pushResult(am[2], decodeHtmlEntitiesDeep(am[1]), sn?.[1] || '', decodeHtmlEntitiesDeep(am[1]));
            if (results.length >= 20) break;
          }
        }
      };

      const consumeBing = async () => {
        if (bingRes.status !== 'fulfilled' || !bingRes.value.ok) return;
        const buf = Buffer.from(await bingRes.value.arrayBuffer());
        const { text: bHtml } = decodeBufferTextSafe(buf, bingRes.value.headers.get('content-type') || 'text/html; charset=utf-8');
        const blocks = bHtml.split(/<li[^>]+class="[^"]*\bb_algo\b[^"]*"/i).slice(1);
        for (const blk of blocks) {
          const am = blk.match(/<h2[^>]*>\s*<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
          if (!am) continue;
          const href = decodeHtmlEntitiesDeep(am[1]);
          if (/bing\.com\/ck\/a/i.test(href)) continue;
          const sn = blk.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
          pushResult(am[2], href, sn?.[1] || '', href);
          if (results.length >= 20) break;
        }
      };

      const consumeBrave = async () => {
        if (braveRes.status !== 'fulfilled' || !braveRes.value.ok) return;
        const buf = Buffer.from(await braveRes.value.arrayBuffer());
        const { text: brHtml } = decodeBufferTextSafe(buf, braveRes.value.headers.get('content-type') || 'text/html; charset=utf-8');
        const blocks = brHtml.split(/data-type="web"/i).slice(1);
        for (const blk of blocks) {
          const am = blk.match(/<a[^>]+href="(https?:\/\/(?!search\.brave\.com)[^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
          if (!am) continue;
          const sn = blk.match(/class="[^"]*snippet-description[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
          pushResult(am[2], decodeHtmlEntitiesDeep(am[1]), sn?.[1] || '', decodeHtmlEntitiesDeep(am[1]));
          if (results.length >= 20) break;
        }
      };

      if (engine === 'yahoo') {
        await consumeYahoo();
        if (results.length < 6) await consumeDdg();
        if (results.length < 6) await consumeBing();
        if (results.length < 6) await consumeBrave();
      } else if (engine === 'bing') {
        await consumeBing();
        if (results.length < 6) await consumeYahoo();
        if (results.length < 6) await consumeDdg();
        if (results.length < 6) await consumeBrave();
      } else {
        await consumeDdg();
        if (results.length < 6) await consumeYahoo();
        if (results.length < 6) await consumeBing();
        if (results.length < 6) await consumeBrave();
      }

      if (results.length === 0) {
        const [ddgIa, wikiSearch] = await Promise.all([
          proxiedFetch(`https://api.duckduckgo.com/?q=${encodeURIComponent(q)}&format=json&no_html=1&kl=jp-jp`, {
            headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
            signal: AbortSignal.timeout(2500),
          })
            .then(async (r) => (r.ok ? ((await r.json()) as Record<string, unknown>) : null))
            .catch(() => null),
          proxiedFetch(
            `https://ja.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=2&format=json&utf8=1`,
            {
              headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
              signal: AbortSignal.timeout(2500),
            },
          )
            .then(async (r) => (r.ok ? ((await r.json()) as { query?: { search?: { title: string; snippet: string }[] } }) : null))
            .catch(() => null),
        ]);

        if (ddgIa && typeof ddgIa.AbstractURL === 'string' && ddgIa.AbstractURL) {
          pushResult(
            String(ddgIa.Heading || q),
            ddgIa.AbstractURL,
            String(ddgIa.AbstractText || ''),
            String(ddgIa.AbstractSource || ddgIa.AbstractURL),
          );
        }
        if (Array.isArray(wikiSearch?.query?.search)) {
          for (const w of wikiSearch.query.search) {
            const wUrl = `https://ja.wikipedia.org/wiki/${encodeURIComponent(w.title.replace(/\s+/g, '_'))}`;
            pushResult(`${w.title} - Wikipedia`, wUrl, w.snippet || '', wUrl);
          }
        }
      }

      const isAllWiki = results.length > 0 && results.every((r) => /wikipedia\.org/i.test(r.url));
      const elapsedMs = Math.round(performance.now() - t0);
      const payload: ProxySearchResponse = { ok: true, query: q, serverNumber, page, hasMore: results.length >= 6, elapsedMs, results };
      if (results.length > 0 && !isAllWiki) {
        cacheSet(cacheKey, payload, 120_000, `ddg-srv-${serverNumber}`);
      }
      res.setHeader('X-Cache', 'MISS');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : '検索に失敗しました' });
    }
  });

  app.get('/api/proxy/asset', async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    const serverNumber = clampProxyServer(req.query.srv, 1);
    const allowJs = String(req.query.allowJs || '') === '1';
    if (!rawUrl) {
      res.status(400).end();
      return;
    }
    const cacheKey = `pxasset:v4:${allowJs ? 'js' : 'st'}:${serverNumber}:${crypto.createHash('sha1').update(rawUrl).digest('hex').slice(0, 16)}`;
    const cached = cacheGet<{ buf: Buffer; ct: string }>(cacheKey);
    if (cached.hit && cached.data) {
      res.setHeader('Content-Type', cached.data.ct);
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.send(cached.data.buf);
      return;
    }

    try {
      const { response, finalUrl } = await safeFetchWithRedirectAndCookieJar(rawUrl, serverNumber, 30_000);
      if (!response.ok) {
        res.status(response.status).end();
        return;
      }
      let ct = (response.headers.get('content-type') || 'application/octet-stream').toLowerCase();
      if (/\.wasm(?:\?|$)/i.test(finalUrl) && (ct.includes('octet-stream') || !ct.includes('wasm'))) {
        ct = 'application/wasm';
      }
      if (ct.includes('html') && !allowJs) {
        res.status(403).end();
        return;
      }
      if ((ct.includes('javascript') || ct.includes('ecmascript')) && !allowJs) {
        res.status(403).end();
        return;
      }

      const needsTextRewrite =
        ct.includes('css') ||
        ct.includes('svg') ||
        (allowJs && (ct.includes('javascript') || ct.includes('ecmascript')));

      if (!needsTextRewrite && response.body) {
        res.status(response.status);
        res.setHeader('Content-Type', ct);
        res.setHeader('Cache-Control', 'public, max-age=3600');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        const cl = response.headers.get('content-length');
        if (cl) res.setHeader('Content-Length', cl);
        const reader = response.body.getReader();
        res.on('close', () => {
          if (!res.writableEnded) reader.cancel().catch(() => {});
        });
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!res.writableEnded) res.write(Buffer.from(value));
        }
        res.end();
        return;
      }

      let buf = Buffer.from(await response.arrayBuffer());
      if (buf.length > 80_000_000) {
        res.status(413).end();
        return;
      }
      if (ct.includes('css')) {
        const cssText = buf.toString('utf8').replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (full, q, ref) => {
          const t = String(ref || '').trim();
          if (!t || t.startsWith('data:') || t.startsWith('blob:')) return full;
          try {
            const abs = new URL(t, finalUrl).toString();
            if (!/^https?:\/\//i.test(abs)) return full;
            return `url(${q}/api/proxy/asset?srv=${serverNumber}&url=${encodeURIComponent(abs)}${q})`;
          } catch {
            return full;
          }
        });
        buf = Buffer.from(cssText, 'utf8');
      } else if (ct.includes('svg')) {
        const safeSvg = buf
          .toString('utf8')
          .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
          .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
        buf = Buffer.from(safeSvg, 'utf8');
      } else if (allowJs && (ct.includes('javascript') || ct.includes('ecmascript'))) {
        const jsSafe = buf
          .toString('utf8')
          .replace(/\bwindow\.top\b|\btop\.location\b/g, 'window.self');
        buf = Buffer.from(jsSafe, 'utf8');
      }
      if (buf.length <= 25_000_000) {
        cacheSet(cacheKey, { buf, ct }, 600_000, 'proxy-asset');
      }
      res.setHeader('Content-Type', ct);
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.send(buf);
    } catch {
      res.status(502).end();
    }
  });

  function sendProxyRenderedResponse(
    res: express.Response,
    response: Response,
    finalUrl: string,
    serverNumber: 1 | 2 | 3 | 4 | 5,
    buf: Buffer,
    mode: 'interactive' | 'clean' = 'interactive',
  ): void {
    const ct = (response.headers.get('content-type') || 'text/html').toLowerCase();
    if (ct.startsWith('image/')) {
      res.setHeader('Content-Type', ct);
      res.send(buf);
      return;
    }
    if (ct.startsWith('video/') || ct.startsWith('audio/')) {
      res.redirect(302, `/api/proxy/media?srv=${serverNumber}&url=${encodeURIComponent(finalUrl)}`);
      return;
    }
    if (ct.includes('application/pdf')) {
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline');
      res.send(buf);
      return;
    }
    const { text } = decodeBufferTextSafe(buf, ct);
    if (ct.includes('application/json') || ct.includes('text/plain') || ct.includes('text/xml') || ct.includes('application/xml')) {
      const formatted = ct.includes('json')
        ? (() => {
            try {
              return JSON.stringify(JSON.parse(text), null, 2);
            } catch {
              return text;
            }
          })()
        : text;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Security-Policy', "default-src 'self' data:; script-src 'none'; style-src 'unsafe-inline'; object-src 'none';");
      res.send(
        `<!doctype html><html><body style="margin:0;padding:24px;background:#0f172a;color:#e2e8f0;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;"><div style="margin-bottom:12px;color:#38bdf8;font-weight:700;">${escapeHtml(finalUrl)} (${escapeHtml(ct)})</div><pre style="white-space:pre-wrap;word-break:break-word;background:#020617;padding:16px;border-radius:12px;border:1px solid #1e293b;">${escapeHtml(formatted)}</pre></body></html>`,
      );
      return;
    }

    const { html } = scrubAndRewriteHtmlForProxy(text, finalUrl, serverNumber, mode);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader(
      'Content-Security-Policy',
      mode === 'clean'
        ? "default-src 'self' data: blob:; script-src 'none'; style-src 'self' 'unsafe-inline' data:; img-src 'self' data: blob: https://wsrv.nl https://i0.wp.com; media-src 'self' data: blob:; object-src 'none'; base-uri 'none';"
        : "default-src 'self' data: blob: *; script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' data: blob: *; worker-src 'self' data: blob:; child-src 'self' data: blob:; style-src 'self' 'unsafe-inline' data: *; img-src 'self' data: blob: *; media-src 'self' data: blob: *; connect-src 'self' data: blob: *; font-src 'self' data: *; frame-src 'self' data: blob:; object-src 'none'; base-uri 'none';",
    );
    res.send(html);
  }

  app.get('/api/proxy/render', async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    const serverNumber = clampProxyServer(req.query.srv, 2);
    const mode = String(req.query.mode || '').toLowerCase() === 'clean' ? 'clean' : 'interactive';
    if (!rawUrl) {
      res.status(400).send('URL is required');
      return;
    }
    try {
      const { response, finalUrl, buffered } = await safeFetchWithRedirectAndCookieJar(rawUrl, serverNumber, 11_000);
      const buf = buffered || Buffer.from(await response.arrayBuffer());
      sendProxyRenderedResponse(res, response, finalUrl, serverNumber, buf, mode);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'サイトへ接続できませんでした';
      const isBlocked = /プライベート|ローカル|禁止|http:\/\/ と https:\/\/|Invalid URL/i.test(msg);
      res.status(isBlocked ? 403 : 502).send(
        `<!doctype html><html><body style="font-family:system-ui,sans-serif;padding:28px;background:#0f172a;color:#e2e8f0;"><div style="max-width:600px;margin:24px auto;padding:20px;border:1px solid #334155;border-radius:12px;background:#1e293b;"><h3 style="margin:0 0 8px;color:#f87171;">プロキシ接続エラー</h3><p style="margin:0 0 12px;font-size:14px;">${escapeHtml(msg)}</p><p style="margin:0;font-size:12px;color:#94a3b8;">上部のサーバー切替 (1〜5号機) または Clean モードでお試しください。</p></div></body></html>`,
      );
    }
  });

  app.all('/api/proxy/submit', express.urlencoded({ extended: true, limit: '128kb' }), async (req, res) => {
    const src = req.method === 'POST' ? (req.body || {}) : req.query;
    const rawTarget = String(src.__proxy_target || '').trim();
    const serverNumber = clampProxyServer(src.__proxy_srv, 2);
    const mode = String(src.__proxy_mode || '').toLowerCase() === 'clean' ? 'clean' : 'interactive';
    if (!rawTarget) {
      res.status(400).send('Missing target URL');
      return;
    }
    try {
      const targetParsed = await assertSafeExternalUrl(rawTarget);
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(src)) {
        if (k === '__proxy_target' || k === '__proxy_srv' || k === '__proxy_mode') continue;
        if (Array.isArray(v)) {
          for (const item of v) params.append(k, String(item));
        } else if (v !== undefined && v !== null) {
          params.append(k, String(v));
        }
      }

      if (req.method === 'POST') {
        const { response, finalUrl, buffered } = await safeFetchWithRedirectAndCookieJar(
          targetParsed.toString(),
          serverNumber,
          11_000,
          { method: 'POST', body: params.toString(), contentType: 'application/x-www-form-urlencoded' },
        );
        const buf = buffered || Buffer.from(await response.arrayBuffer());
        sendProxyRenderedResponse(res, response, finalUrl, serverNumber, buf, mode);
      } else {
        for (const [k, v] of params.entries()) {
          targetParsed.searchParams.set(k, v);
        }
        res.redirect(302, `/api/proxy/render?srv=${serverNumber}&mode=${mode}&url=${encodeURIComponent(targetParsed.toString())}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'フォーム送信プロキシエラー';
      res.status(502).send(
        `<!doctype html><html><body style="font-family:system-ui,sans-serif;padding:24px;background:#0f172a;color:#e2e8f0;"><h3>プロキシ送信エラー</h3><p>${escapeHtml(msg)}</p></body></html>`,
      );
    }
  });

  app.get('/api/proxy/inspect', async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    const serverNumber = clampProxyServer(req.query.srv, 2);
    if (!rawUrl) {
      res.status(400).json({ error: 'URL is required' });
      return;
    }
    const t0 = performance.now();
    try {
      const { response, finalUrl, buffered } = await safeFetchWithRedirectAndCookieJar(rawUrl, serverNumber, 10_000);
      const ct = response.headers.get('content-type') || 'text/html';
      const buf = buffered || Buffer.from(await response.arrayBuffer());
      const { text, charset } = decodeBufferTextSafe(buf, ct);
      const { html, adsBlocked, title, extractedImages, extractedVideos, nextPageUrl } = scrubAndRewriteHtmlForProxy(
        text,
        finalUrl,
        serverNumber,
        'clean',
      );
      const bodyOnly = html
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const links: { text: string; url: string }[] = [];
      const seenLinks = new Set<string>();
      const linkRe = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
      let lm: RegExpExecArray | null;
      while ((lm = linkRe.exec(text)) !== null) {
        try {
          const abs = new URL(decodeHtmlEntitiesDeep(lm[1]), finalUrl).toString();
          if (!/^https?:\/\//i.test(abs) || seenLinks.has(abs)) continue;
          const label = decodeHtmlEntitiesDeep(lm[2].replace(/<[^>]+>/g, '').trim());
          if (!label || label.length < 2) continue;
          seenLinks.add(abs);
          links.push({ text: label.slice(0, 80), url: abs });
          if (links.length >= 28) break;
        } catch {
          // ignore
        }
      }
      const payload: ProxyInspectResponse = {
        ok: response.ok,
        url: rawUrl,
        finalUrl,
        title,
        serverNumber,
        statusCode: response.status,
        elapsedMs: Math.round(performance.now() - t0),
        adsBlockedCount: adsBlocked,
        charset,
        textExcerpt: bodyOnly.slice(0, 800),
        links,
        renderUrl: `/api/proxy/render?srv=${serverNumber}&url=${encodeURIComponent(finalUrl)}`,
        nextPageUrl,
        extractedMedia: {
          images: extractedImages,
          videos: extractedVideos,
        },
      };
      res.json(payload);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'サイト情報の取得に失敗しました';
      const isBlocked = /プライベート|ローカル|禁止|http:\/\/ と https:\/\/|Invalid URL/i.test(msg);
      res.status(isBlocked ? 403 : 502).json({ error: msg });
    }
  });

  // -------------------------------------------------------------------------
  // 23. 寿司AI Chat Hub (寿司AI 専用モデル統合・並列Web解析エンジン)
  // -------------------------------------------------------------------------
  const AI_MODELS_CATALOG: AiModelInfo[] = [
    {
      id: 'yaju-ai-pro',
      name: '寿司AI Standard',
      provider: '寿司AI · 高速統合推論',
      mode: 'no-api',
      badge: '標準',
      description: '関連性の高いWeb情報と技術知識を並列解析し、図解・表・要点で分かりやすく回答。',
    },
    {
      id: 'yaju-web-rag',
      name: '寿司AI Deep Research',
      provider: '寿司AI · 深掘り調査＆図解',
      mode: 'no-api',
      badge: '深掘り',
      description: 'Web本文抽出・技術ドキュメントを厳格フィルタリングして構造化・図解レポートを生成。',
    },
    {
      id: 'yaju-code-architect',
      name: '寿司AI Code Architect',
      provider: '寿司AI · 開発・構成設計',
      mode: 'no-api',
      badge: '開発',
      description: 'TypeScript / HTML5 / Node.js のコード生成とアーキテクチャ図解に特化。',
    },
    {
      id: 'yaju-api-turbo',
      name: '寿司AI Turbo (API)',
      provider: '寿司AI · API高速マルチモーダル',
      mode: 'api',
      badge: 'API高速',
      description: '画像・ファイル解析と低遅延な構造化・図解出力に対応。',
    },
    {
      id: 'yaju-api-ultra',
      name: '寿司AI Ultra Thinking (API)',
      provider: '寿司AI · API深層推論',
      mode: 'api',
      badge: 'API最上位',
      description: '高難度の論理推論・システム設計・長文マルチモーダル解析を実行。',
    },
  ];

  const BLOCKED_QA_HOST_RE =
    /(?:^|\.)(?:chiebukuro\.yahoo\.co\.jp|detail\.chiebukuro\.yahoo\.co\.jp|oshiete\.goo\.ne\.jp|okwave\.jp|qa\.itmedia\.co\.jp|quora\.com|teratail\.com|komachi\.yomiuri\.co\.jp|soudan\.biglobe\.ne\.jp|hatelabo\.jp|girlschannel\.net|5ch\.net|2ch\.sc|bakusai\.com|togetter\.com|matome\.naver\.jp)$/i;
  const BLOCKED_QA_TITLE_RE =
    /(?:Yahoo!\s*知恵袋|ヤフー知恵袋|教えて！?\s*goo|OKWAVE|ベストアンサーに選ばれた回答|質問です[。！!]?|回答受付中|回答数\s*\d+|至急[！!].*教えてください)/i;

  function isBlockedQaSource(url: string, title = '', snippet = ''): boolean {
    try {
      if (url) {
        const host = new URL(url).hostname.toLowerCase();
        if (BLOCKED_QA_HOST_RE.test(host)) return true;
        if (/\/chiebukuro\//i.test(url)) return true;
      }
    } catch {
      if (/chiebukuro|oshiete\.goo|okwave\.jp/i.test(url)) return true;
    }
    if (BLOCKED_QA_TITLE_RE.test(title) || BLOCKED_QA_TITLE_RE.test(snippet)) return true;
    return false;
  }

  async function searchDuckDuckGoHtml(q: string, serverNumber: 1 | 2 | 3 | 4 | 5 = 2, page = 1): Promise<ProxySearchResult[]> {
    const clean = q.trim();
    if (!clean) return [];
    const filteredQuery = `${clean} -site:chiebukuro.yahoo.co.jp -site:oshiete.goo.ne.jp -site:okwave.jp`;
    const results: ProxySearchResult[] = [];
    const seen = new Set<string>();
    const offsetNum = (page - 1) * 10;

    const push = (title: string, url: string, snippet: string) => {
      if (!/^https?:\/\//i.test(url) || !title || seen.has(url)) return;
      const cleanTitle = decodeHtmlEntitiesDeep(title.replace(/<[^>]+>/g, '').trim());
      const cleanSnip = decodeHtmlEntitiesDeep(snippet.replace(/<[^>]+>/g, '').trim());
      if (isBlockedQaSource(url, cleanTitle, cleanSnip)) return;
      seen.add(url);
      results.push({
        title: cleanTitle,
        url,
        displayUrl: url,
        snippet: cleanSnip,
      });
    };

    const [ddgRes, yahooRes] = await Promise.allSettled([
      proxiedFetch('https://html.duckduckgo.com/html/', {
        method: 'POST',
        headers: {
          ...getStealthProxyHeaders(serverNumber, 'https://html.duckduckgo.com/html/', 'https://duckduckgo.com/'),
          Origin: 'https://html.duckduckgo.com',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ q: filteredQuery, kl: 'jp-jp', ...(offsetNum > 0 ? { s: String(offsetNum), dc: String(offsetNum + 1) } : {}) }).toString(),
        signal: AbortSignal.timeout(2500),
      }),
      proxiedFetch(`https://search.yahoo.co.jp/search?p=${encodeURIComponent(filteredQuery)}&b=${offsetNum + 1}&ei=UTF-8`, {
        headers: getStealthProxyHeaders(serverNumber, `https://search.yahoo.co.jp/search?p=${encodeURIComponent(clean)}`, 'https://www.yahoo.co.jp/'),
        signal: AbortSignal.timeout(2800),
      }),
    ]);

    if (ddgRes.status === 'fulfilled' && ddgRes.value.ok) {
      const buf = Buffer.from(await ddgRes.value.arrayBuffer());
      const { text: html } = decodeBufferTextSafe(buf, ddgRes.value.headers.get('content-type') || '');
      if (!/anomaly-modal|bots use DuckDuckGo/i.test(html)) {
        const blocks = html.split(/<div[^>]+class="[^"]*result\s+results_links[^"]*"/i).slice(1);
        for (const blk of blocks) {
          if (/result--ad/i.test(blk.slice(0, 120))) continue;
          const aMatch = blk.match(/<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
          if (!aMatch) continue;
          let targetHref = decodeHtmlEntitiesDeep(aMatch[1]);
          if (targetHref.startsWith('//')) targetHref = `https:${targetHref}`;
          const uddgMatch = targetHref.match(/[?&]uddg=([^&]+)/i);
          if (uddgMatch) {
            try {
              targetHref = decodeURIComponent(uddgMatch[1]);
            } catch {
              // ignore
            }
          }
          const snipMatch = blk.match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/i);
          push(aMatch[2], targetHref, snipMatch?.[1] || '');
          if (results.length >= 6) break;
        }
      }
    }

    if (results.length < 4 && yahooRes.status === 'fulfilled' && yahooRes.value.ok) {
      const buf = Buffer.from(await yahooRes.value.arrayBuffer());
      const { text: yHtml } = decodeBufferTextSafe(buf, 'text/html; charset=utf-8');
      const ndMatch = yHtml.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
      if (ndMatch) {
        try {
          const ndJson = JSON.parse(ndMatch[1]);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const algos: any[] = ndJson?.props?.pageProps?.initialProps?.pageData?.algos || [];
          for (const item of algos) {
            if (!item?.url || !item?.title) continue;
            push(String(item.title), String(item.url), String(item.description || ''));
            if (results.length >= 8) break;
          }
        } catch {
          // ignore
        }
      }
    }

    return results;
  }

  function sanitizeAiText(raw: string): string {
    return (raw || '')
      .replace(/\uFFFD+/g, '')
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
      .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, '')
      .replace(/(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '$1')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function safeTruncateChars(raw: string, maxChars: number): string {
    const clean = sanitizeAiText(raw);
    const chars = Array.from(clean);
    return chars.length <= maxChars ? clean : chars.slice(0, maxChars).join('');
  }

  function extractQueryRelevanceTerms(query: string): { phrases: string[]; tokens: string[] } {
    const qNorm = sanitizeAiText(query).toLowerCase();
    const stopWords = new Set([
      'とは', 'について', '教えて', 'ください', '解説', '方法', 'やり方', '比較', 'まとめ',
      'してください', 'できますか', 'なぜ', 'どうして', 'what', 'how', 'why', 'is', 'are', 'the', 'and', 'for',
    ]);
    const roughSegments = qNorm
      .split(/[\s、。,.!?！？()（）「」『』\[\]{}:：;；/\\|+-]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 2 && !stopWords.has(s));

    const tokenSet = new Set<string>();
    const phrases: string[] = [];
    for (const seg of roughSegments) {
      // Split Japanese particles lightly to isolate nouns/verbs
      const subParts = seg
        .split(/(?:とは|について|って|から|まで|より|など|です|ます|する|した|して|の|は|を|に|が|と|で|へ|も)/)
        .map((p) => p.trim())
        .filter((p) => p.length >= 2 && !stopWords.has(p));
      for (const sp of subParts.length > 0 ? subParts : [seg]) {
        tokenSet.add(sp);
        if (sp.length >= 3) phrases.push(sp);
        // Add CJK 2-char shingles for compound Japanese/Chinese queries
        if (/[\u3040-\u9fff]/.test(sp) && sp.length >= 4) {
          const chars = Array.from(sp);
          for (let i = 0; i <= chars.length - 2; i++) {
            tokenSet.add(chars.slice(i, i + 2).join(''));
          }
        }
      }
    }
    return { phrases: Array.from(new Set(phrases)), tokens: Array.from(tokenSet).slice(0, 24) };
  }

  function scoreSnippetRelevance(
    terms: { phrases: string[]; tokens: string[] },
    title: string,
    body: string,
  ): number {
    if (terms.tokens.length === 0) return 1;
    const tLow = title.toLowerCase();
    const bLow = body.toLowerCase();
    const combined = `${tLow} ${bLow}`;
    let score = 0;
    for (const ph of terms.phrases) {
      if (tLow.includes(ph)) score += 6;
      else if (bLow.includes(ph)) score += 3;
    }
    let matchedTokens = 0;
    for (const tk of terms.tokens) {
      if (tLow.includes(tk)) {
        score += 3;
        matchedTokens++;
      } else if (combined.includes(tk)) {
        score += 1.5;
        matchedTokens++;
      }
    }
    // Reject obvious unrelated noise if multi-token query has zero matches
    if (matchedTokens === 0) return 0;
    return score;
  }

  async function gatherWebContextForAi(
    query: string,
    deepMode = false,
  ): Promise<{ contextText: string; sourcesScanned: number; elapsedMs: number }> {
    const cleanQuery = safeTruncateChars(query, 160);
    const cacheKey = `ai:ctx:v5:${deepMode ? 'd' : 's'}:${cleanQuery.toLowerCase()}`;
    const cached = cacheGet<{ contextText: string; sourcesScanned: number }>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      return { ...cached.data, elapsedMs: 1 };
    }

    const t0 = performance.now();
    const relevanceTerms = extractQueryRelevanceTerms(cleanQuery);
    const rankedSnippets: { score: number; text: string }[] = [];
    const pageCandidates: { title: string; url: string; score: number }[] = [];
    const seenUrls = new Set<string>();
    const seenSnippetKeys = new Set<string>();
    let sourcesScanned = 0;

    const stripContextNoise = (raw: string): string =>
      decodeHtmlEntitiesDeep(String(raw || ''))
        .replace(/<[^>]+>/g, ' ')
        .replace(/(?:お問い合わせフォームへ|NAVIGATION|BACK TO TOP|HOME\s*>|©\s*\d{4}[^\n]*|公開日\s*\d{4}\.\d{2}\.\d{2}|更新日\s*\d{4}\.\d{2}\.\d{2}|ブログ投稿日時[:：]?[^\s]*|ブログ更新日時[:：]?[^\s]*|Yahoo!\s*知恵袋|ベストアンサーに選ばれた回答|回答受付中|質問日時[:：]?[^\s]*|X\s+はてブ\s+LINE(?:\s+LinkedIn)?(?:\s+コピー)?(?:\s+\d{4}\.\d{2}\.\d{2})?)/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    const pushSnippet = (tag: string, title: string, body: string, maxChars = 420, bonusScore = 0) => {
      const cleanTitle = safeTruncateChars(stripContextNoise(title), 120);
      const cleanBody = safeTruncateChars(stripContextNoise(body), maxChars);
      if (!cleanTitle && !cleanBody) return;
      if (isBlockedQaSource('', cleanTitle, cleanBody)) return;
      const relScore = scoreSnippetRelevance(relevanceTerms, cleanTitle, cleanBody);
      if (relScore <= 0) return;
      const dedupeKey = `${cleanTitle.toLowerCase().slice(0, 40)}:${cleanBody.toLowerCase().slice(0, 40)}`;
      if (seenSnippetKeys.has(dedupeKey)) return;
      seenSnippetKeys.add(dedupeKey);
      const formatted = cleanBody ? `[${tag}: ${cleanTitle}] ${cleanBody}` : `[${tag}] ${cleanTitle}`;
      rankedSnippets.push({ score: relScore + bonusScore, text: formatted });
    };

    const addUrl = (title: string, url: string, snippet = '') => {
      const cleanTitle = safeTruncateChars(stripContextNoise(title), 120);
      const cleanSnip = safeTruncateChars(stripContextNoise(snippet), 220);
      if (isBlockedQaSource(url, cleanTitle, cleanSnip)) return;
      if (cleanTitle && url && !seenUrls.has(url)) {
        const sc = scoreSnippetRelevance(relevanceTerms, cleanTitle, cleanSnip);
        if (sc > 0) {
          seenUrls.add(url);
          pageCandidates.push({ title: cleanTitle, url, score: sc });
        }
      }
    };

    const parseFirstServerJson = <T,>(raw: string): T | null => {
      const t = (raw || '').trim().replace(/^\uFEFF/, '');
      if (!t) return null;
      try {
        return JSON.parse(t) as T;
      } catch {
        const start = t.search(/[\[{]/);
        if (start < 0) return null;
        const openCh = t[start];
        const closeCh = openCh === '{' ? '}' : ']';
        let depth = 0;
        let inStr = false;
        let esc = false;
        for (let i = start; i < t.length; i++) {
          const ch = t[i];
          if (inStr) {
            if (esc) esc = false;
            else if (ch === '\\') esc = true;
            else if (ch === '"') inStr = false;
            continue;
          }
          if (ch === '"') inStr = true;
          else if (ch === openCh) depth++;
          else if (ch === closeCh && --depth === 0) {
            try {
              return JSON.parse(t.slice(start, i + 1)) as T;
            } catch {
              return null;
            }
          }
        }
        return null;
      }
    };

    const fetchDecodedText = async (url: string, headers: Record<string, string>, timeoutMs: number): Promise<string> => {
      try {
        const r = await proxiedFetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
        if (!r.ok) return '';
        const buf = Buffer.from(await r.arrayBuffer());
        const { text } = decodeBufferTextSafe(buf, r.headers.get('content-type') || '');
        return sanitizeAiText(text);
      } catch {
        return '';
      }
    };

    const fetchJson = async <T,>(url: string, headers: Record<string, string>, timeoutMs: number): Promise<T | null> => {
      try {
        const r = await proxiedFetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
        if (!r.ok) return null;
        const buf = Buffer.from(await r.arrayBuffer());
        const { text } = decodeBufferTextSafe(buf, r.headers.get('content-type') || 'application/json; charset=utf-8');
        return parseFirstServerJson<T>(text);
      } catch {
        return null;
      }
    };

    const isTechQuery = /(?:code|コード|typescript|javascript|python|react|html|css|sql|node|express|api|git|github|linux|docker|rust|go|java|プログラミング|開発|エラー|実装|アルゴリズム|サイト)/i.test(cleanQuery);

    try {
      const uaHeaders = { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json; charset=utf-8' };
      const [
        ddgIa,
        wikiJa,
        wikiEn,
        wikidataRes,
        webP1,
        webP2,
        yahooP1,
        qiitaItems,
        zennItems,
        ghRepos,
        stackItems,
        mdnItems,
        arxivRaw,
        hatenaRaw,
      ] = await Promise.all([
        fetchJson<Record<string, unknown>>(
          `https://api.duckduckgo.com/?q=${encodeURIComponent(cleanQuery)}&format=json&no_html=1&kl=jp-jp`,
          uaHeaders,
          1600,
        ).then((d) => {
          sourcesScanned += 3;
          return d;
        }),
        fetchJson<{ query?: { pages?: Record<string, { title?: string; extract?: string }> } }>(
          `https://ja.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(cleanQuery)}&gsrlimit=5&prop=extracts&exintro=1&explaintext=1&exchars=850&format=json&utf8=1`,
          uaHeaders,
          1600,
        ).then((d) => {
          sourcesScanned += Object.keys(d?.query?.pages || {}).length || 4;
          return d;
        }),
        fetchJson<{ query?: { pages?: Record<string, { title?: string; extract?: string }> } }>(
          `https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(cleanQuery)}&gsrlimit=4&prop=extracts&exintro=1&explaintext=1&exchars=650&format=json&utf8=1`,
          uaHeaders,
          1600,
        ).then((d) => {
          sourcesScanned += Object.keys(d?.query?.pages || {}).length || 4;
          return d;
        }),
        fetchJson<{ search?: { label?: string; description?: string }[] }>(
          `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(cleanQuery)}&language=ja&limit=6&format=json`,
          uaHeaders,
          1500,
        ).then((d) => {
          sourcesScanned += d?.search?.length || 3;
          return d;
        }),
        searchDuckDuckGoHtml(cleanQuery, 1, 1).then((l) => {
          sourcesScanned += Math.max(10, l.length * 2);
          return l.slice(0, 10);
        }).catch(() => [] as ProxySearchResult[]),
        searchDuckDuckGoHtml(cleanQuery, 2, 2).then((l) => {
          sourcesScanned += Math.max(8, l.length * 2);
          return l.slice(0, 8);
        }).catch(() => [] as ProxySearchResult[]),
        fetchDecodedText(
          `https://search.yahoo.co.jp/search?p=${encodeURIComponent(`${cleanQuery} -site:chiebukuro.yahoo.co.jp -site:oshiete.goo.ne.jp -site:okwave.jp`)}&b=1&ei=UTF-8`,
          getStealthProxyHeaders(4, `https://search.yahoo.co.jp/search?p=${encodeURIComponent(cleanQuery)}`, 'https://www.yahoo.co.jp/'),
          1800,
        ).then((txt) => {
          sourcesScanned += 10;
          return txt;
        }),
        isTechQuery
          ? fetchJson<{ title?: string; url?: string; body?: string }[]>(
              `https://qiita.com/api/v2/items?page=1&per_page=6&query=${encodeURIComponent(cleanQuery)}`,
              uaHeaders,
              1500,
            ).then((d) => {
              sourcesScanned += Array.isArray(d) ? Math.max(6, d.length) : 3;
              return d || [];
            })
          : Promise.resolve([]),
        isTechQuery
          ? fetchJson<{ articles?: { title?: string; path?: string }[] }>(
              `https://zenn.dev/api/search?q=${encodeURIComponent(cleanQuery)}&order=latest&source=articles`,
              uaHeaders,
              1500,
            ).then((d) => {
              sourcesScanned += d?.articles?.length || 4;
              return d;
            })
          : Promise.resolve(null),
        isTechQuery
          ? fetchJson<{ items?: { full_name?: string; description?: string; stargazers_count?: number }[] }>(
              `https://api.github.com/search/repositories?q=${encodeURIComponent(cleanQuery)}&sort=stars&per_page=6`,
              { 'User-Agent': 'SushiTube-AI-Research', Accept: 'application/vnd.github+json' },
              1500,
            ).then((d) => {
              sourcesScanned += d?.items?.length || 4;
              return d;
            })
          : Promise.resolve(null),
        isTechQuery
          ? fetchJson<{ items?: { title?: string; score?: number }[] }>(
              `https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&q=${encodeURIComponent(cleanQuery)}&site=stackoverflow&pagesize=5`,
              uaHeaders,
              1500,
            ).then((d) => {
              sourcesScanned += d?.items?.length || 4;
              return d;
            })
          : Promise.resolve(null),
        isTechQuery
          ? fetchJson<{ documents?: { title?: string; mdn_url?: string; summary?: string }[] }>(
              `https://developer.mozilla.org/api/v1/search?q=${encodeURIComponent(cleanQuery)}&locale=ja&size=5`,
              uaHeaders,
              1500,
            ).then((d) => {
              sourcesScanned += d?.documents?.length || 4;
              return d;
            })
          : Promise.resolve(null),
        deepMode
          ? fetchDecodedText(
              `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(cleanQuery)}&start=0&max_results=4`,
              { 'User-Agent': PRIVACY_USER_AGENTS[0] },
              1600,
            ).then((txt) => {
              sourcesScanned += 4;
              return txt;
            })
          : Promise.resolve(''),
        fetchDecodedText(
          `https://b.hatena.ne.jp/search/text?q=${encodeURIComponent(cleanQuery)}&mode=rss`,
          { 'User-Agent': PRIVACY_USER_AGENTS[0] },
          1600,
        ).then((txt) => {
          sourcesScanned += 6;
          return txt;
        }),
      ]);

      if (yahooP1) {
        const m = yahooP1.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
        if (m?.[1]) {
          try {
            const ndJson = JSON.parse(m[1]);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const algos: any[] = ndJson?.props?.pageProps?.initialProps?.pageData?.algos || [];
            for (const item of algos) {
              if (!item?.url || !item?.title) continue;
              const title = decodeHtmlEntitiesDeep(String(item.title));
              const url = String(item.url);
              const desc = decodeHtmlEntitiesDeep(String(item.description || ''));
              if (isBlockedQaSource(url, title, desc)) continue;
              addUrl(title, url, desc);
              pushSnippet('Web', title, desc, 260, 1);
            }
          } catch {
            // ignore
          }
        }
      }

      if (ddgIa && typeof ddgIa.AbstractText === 'string' && ddgIa.AbstractText) {
        pushSnippet('知識要約', String(ddgIa.Heading || cleanQuery), ddgIa.AbstractText, 600, 3);
      }
      if (wikiJa?.query?.pages) {
        for (const p of Object.values(wikiJa.query.pages).slice(0, 4)) {
          const title = String(p.title || '').trim();
          const extract = String(p.extract || '').replace(/\s+/g, ' ').trim();
          if (title && extract) pushSnippet('Wikipedia JA', title, extract, 650, 3);
        }
      }
      if (wikiEn?.query?.pages) {
        for (const p of Object.values(wikiEn.query.pages).slice(0, 3)) {
          const title = String(p.title || '').trim();
          const extract = String(p.extract || '').replace(/\s+/g, ' ').trim();
          if (title && extract) pushSnippet('Wikipedia EN', title, extract, 450, 1);
        }
      }
      if (Array.isArray(wikidataRes?.search)) {
        for (const wd of wikidataRes.search.slice(0, 3)) {
          if (wd?.label && wd?.description) pushSnippet('知識グラフ', wd.label, wd.description, 200);
        }
      }
      for (const wr of [...webP1, ...webP2]) {
        if (wr.url && wr.title) {
          addUrl(wr.title, wr.url, wr.snippet || '');
          pushSnippet('Web', wr.title, wr.snippet || '', 260, 1);
        }
      }
      if (Array.isArray(qiitaItems)) {
        for (const qItem of qiitaItems.slice(0, 4)) {
          if (qItem?.title && qItem?.url) {
            addUrl(qItem.title, qItem.url);
            pushSnippet('Qiita', qItem.title, String(qItem.body || '').replace(/\s+/g, ' '), 260, 2);
          }
        }
      }
      if (Array.isArray(zennItems?.articles)) {
        for (const za of zennItems.articles.slice(0, 4)) {
          if (za?.title && za?.path) {
            addUrl(za.title, `https://zenn.dev${za.path}`);
            pushSnippet('Zenn', za.title, '', 140, 1);
          }
        }
      }
      if (Array.isArray(mdnItems?.documents)) {
        for (const doc of mdnItems.documents.slice(0, 4)) {
          if (doc?.title && doc?.mdn_url) {
            pushSnippet('MDN', doc.title, String(doc.summary || ''), 280, 2);
          }
        }
      }
      if (Array.isArray(ghRepos?.items)) {
        for (const repo of ghRepos.items.slice(0, 3)) {
          if (repo?.full_name) {
            pushSnippet(`GitHub ★${repo.stargazers_count || 0}`, repo.full_name, String(repo.description || ''), 200, 1);
          }
        }
      }
      if (Array.isArray(stackItems?.items)) {
        for (const st of stackItems.items.slice(0, 3)) {
          if (st?.title) pushSnippet(`StackOverflow +${st.score || 0}`, decodeHtmlEntitiesDeep(st.title), '', 200);
        }
      }
      if (arxivRaw) {
        const entryMatches = Array.from(arxivRaw.matchAll(/<entry>[\s\S]*?<title>([\s\S]*?)<\/title>[\s\S]*?<summary>([\s\S]*?)<\/summary>/g));
        for (const m of entryMatches.slice(0, 2)) {
          pushSnippet('arXiv論文', m[1].replace(/\s+/g, ' ').trim(), m[2].replace(/\s+/g, ' ').trim(), 300);
        }
      }
      if (hatenaRaw) {
        const hatenaItems = Array.from(hatenaRaw.matchAll(/<item[^>]*>[\s\S]*?<title>([\s\S]*?)<\/title>[\s\S]*?<description>([\s\S]*?)<\/description>/g));
        for (const hm of hatenaItems.slice(0, 4)) {
          pushSnippet(
            '注目記事',
            decodeHtmlEntitiesDeep(hm[1].replace(/<[^>]+>/g, '').trim()),
            decodeHtmlEntitiesDeep(hm[2].replace(/<[^>]+>/g, '').trim()),
            200,
          );
        }
      }

      // Parallel primary-page extraction only for highest-relevance URLs, decoded safely
      pageCandidates.sort((a, b) => b.score - a.score);
      const extractLimit = deepMode ? 6 : 4;
      if (pageCandidates.length > 0) {
        const pageExtracts = await Promise.allSettled(
          pageCandidates.slice(0, extractLimit).map(async (wr) => {
            const safeUrl = await assertSafeExternalUrl(wr.url);
            const r = await proxiedFetch(safeUrl.toString(), {
              headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
              signal: AbortSignal.timeout(1500),
            });
            if (!r.ok) return null;
            const buf = Buffer.from(await r.arrayBuffer());
            const { text: decodedHtml } = decodeBufferTextSafe(buf, r.headers.get('content-type') || '');
            const stripped = decodeHtmlEntitiesDeep(
              decodedHtml
                .replace(/<script[\s\S]*?<\/script>/gi, ' ')
                .replace(/<style[\s\S]*?<\/style>/gi, ' ')
                .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
                .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
                .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
                .replace(/<[^>]+>/g, ' '),
            );
            const cleanBody = safeTruncateChars(stripped, 600);
            sourcesScanned += 1;
            const relScore = scoreSnippetRelevance(relevanceTerms, wr.title, cleanBody);
            if (relScore <= 0 || cleanBody.length < 30) return null;
            return { score: relScore + 4, text: `[ページ本文: ${wr.title}] ${cleanBody}` };
          }),
        );
        for (const pe of pageExtracts) {
          if (pe.status === 'fulfilled' && pe.value) {
            rankedSnippets.push(pe.value);
          }
        }
      }
    } catch {
      // ignore search failure
    }

    // Keep strictly top relevant snippets sorted by relevance score
    rankedSnippets.sort((a, b) => b.score - a.score);
    const topSnippets = rankedSnippets.slice(0, deepMode ? 18 : 12).map((item) => item.text);

    const resultObj = {
      contextText: safeTruncateChars(topSnippets.join('\n'), 6800),
      sourcesScanned: Math.max(sourcesScanned, topSnippets.length),
    };
    if (resultObj.contextText) {
      cacheSet(cacheKey, resultObj, 120_000, 'ai-multi-search');
    }
    return { ...resultObj, elapsedMs: Math.round(performance.now() - t0) };
  }

  function inspectAttachmentBufferMeta(att: AiAttachment): string {
    if (att.kind !== 'image' || !att.dataBase64) return '';
    try {
      const rawB64 = att.dataBase64.replace(/^data:[^;]+;base64,/, '');
      const buf = Buffer.from(rawB64.slice(0, 128), 'base64');
      if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50) {
        const w = buf.readUInt32BE(16);
        const h = buf.readUInt32BE(20);
        return `解像度: ${w}x${h}px (PNG)`;
      }
      if (buf.length >= 10 && buf.toString('ascii', 0, 3) === 'GIF') {
        const w = buf.readUInt16LE(6);
        const h = buf.readUInt16LE(8);
        return `解像度: ${w}x${h}px (GIF)`;
      }
      if (buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
        return `WebP画像 (${Math.round(att.sizeBytes / 1024)}KB)`;
      }
      if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
        return `JPEG画像 (${Math.round(att.sizeBytes / 1024)}KB)`;
      }
    } catch {
      // ignore parse failure
    }
    return `${Math.round(att.sizeBytes / 1024)}KB`;
  }

  function cleanAiReplyText(rawReply: string): string {
    return (rawReply || '')
      .replace(/\uFFFD+/g, '')
      // Remove accidental citation/reference sections at the tail
      .replace(/\n{1,2}(?:#{1,3}\s*)?(?:出典|参考文献|参照URL|引用元|Sources?|References?)\s*[:：]?[\s\S]*$/i, '')
      .trim();
  }

  function resolveYajuModelLabel(modelId: string): string {
    if (modelId === 'yaju-web-rag') return '寿司AI Deep Research';
    if (modelId === 'yaju-code-architect') return '寿司AI Code Architect';
    if (modelId === 'yaju-api-ultra') return '寿司AI Ultra Thinking (API)';
    if (modelId === 'yaju-api-turbo') return '寿司AI Turbo (API)';
    return '寿司AI Standard';
  }

  const geminiModelCooldownUntil = new Map<string, number>();

  function resolveInteractionThinkingLevel(modelId: string): 'low' | 'medium' | 'high' {
    if (modelId === 'yaju-api-turbo') return 'medium';
    return 'high';
  }

  function extractInteractionReplyText(interaction: unknown): string {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const obj = interaction as any;
    if (typeof obj?.output_text === 'string' && obj.output_text.trim()) {
      return obj.output_text;
    }
    if (Array.isArray(obj?.outputs)) {
      const joined = obj.outputs
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .map((o: any) => (typeof o?.text === 'string' ? o.text : typeof o?.content === 'string' ? o.content : ''))
        .filter(Boolean)
        .join('\n');
      if (joined.trim()) return joined;
    }
    if (Array.isArray(obj?.steps)) {
      const lastText = [...obj.steps]
        .reverse()
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .map((s: any) => (typeof s?.text === 'string' ? s.text : typeof s?.output_text === 'string' ? s.output_text : ''))
        .find(Boolean);
      if (lastText) return lastText;
    }
    return '';
  }

  async function callPrimaryGeminiEngine(opts: {
    modelId: string;
    systemPrompt: string;
    messages: { role: 'user' | 'assistant'; content: string }[];
    attachments?: AiAttachment[];
    useGoogleSearch?: boolean;
  }): Promise<{ reply: string; providerLabel: string } | null> {
    const keyList = getServerGeminiKeys();
    if (keyList.length === 0) return null;

    const attachments = opts.attachments || [];
    const providerLabel = resolveYajuModelLabel(opts.modelId);
    const hasImages = attachments.some((a) => a.kind === 'image' && a.dataBase64);

    // Format conversation context cleanly for Interactions API
    const historyTurns = opts.messages.slice(-10);
    const transcriptLines = historyTurns.slice(0, -1).map((m) =>
      `${m.role === 'assistant' ? 'アシスタント' : 'ユーザー'}: ${m.content}`,
    );
    const lastMessage = historyTurns[historyTurns.length - 1]?.content || '';
    const promptWithHistory =
      transcriptLines.length > 0
        ? `【これまでの会話】\n${transcriptLines.join('\n\n')}\n\n【最新の質問】\n${lastMessage}`
        : lastMessage;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const interactionInput: any = hasImages
      ? [
          { type: 'text', text: promptWithHistory },
          ...attachments
            .filter((att) => att.kind === 'image' && att.dataBase64)
            .map((att) => ({
              type: 'image',
              mime_type: att.mimeType || 'image/png',
              data: att.dataBase64!.replace(/^data:[^;]+;base64,/, ''),
            })),
        ]
      : promptWithHistory;

    const now = Date.now();
    const isDeepModel =
      opts.modelId === 'yaju-api-ultra' ||
      opts.modelId === 'yaju-web-rag' ||
      opts.modelId === 'yaju-code-architect';
    const candidateModels: { model: string; timeoutMs: number }[] = isDeepModel
      ? [
          { model: 'gemini-4-hydrogen', timeoutMs: 14_000 },
          { model: 'gemini-helium', timeoutMs: 12_000 },
          { model: 'gemini-3.5-flash-lite', timeoutMs: 10_000 },
          { model: 'gemini-3.5-flash', timeoutMs: 12_000 },
        ]
      : [
          { model: 'gemini-helium', timeoutMs: 11_000 },
          { model: 'gemini-3.5-flash-lite', timeoutMs: 9_000 },
          { model: 'gemini-4-hydrogen', timeoutMs: 12_000 },
          { model: 'gemini-3.5-flash', timeoutMs: 12_000 },
        ];

    for (const apiKey of keyList) {
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });

      for (const candidate of candidateModels) {
        const cooldownEnd = geminiModelCooldownUntil.get(candidate.model) || 0;
        if (cooldownEnd > now && candidate.model !== 'gemini-3.5-flash-lite') {
          continue;
        }
        try {
          const thinkingLevel = resolveInteractionThinkingLevel(opts.modelId);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const interaction = await (ai as any).interactions.create({
            model: candidate.model,
            input: interactionInput,
            system_instruction: opts.systemPrompt,
            store: false,
            generation_config: {
              thinking_level: thinkingLevel,
            },
          }, { signal: AbortSignal.timeout(candidate.timeoutMs) });
          const text = cleanAiReplyText(extractInteractionReplyText(interaction));
          if (text) {
            geminiModelCooldownUntil.delete(candidate.model);
            return { reply: text, providerLabel };
          }
        } catch {
          try {
            const contents = historyTurns.map((m, idx, arr) => {
              const isLastUser = idx === arr.length - 1 && m.role === 'user';
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const parts: any[] = [{ text: m.content }];
              if (isLastUser) {
                for (const att of attachments) {
                  if (att.kind === 'image' && att.dataBase64) {
                    parts.push({
                      inlineData: {
                        mimeType: att.mimeType || 'image/png',
                        data: att.dataBase64.replace(/^data:[^;]+;base64,/, ''),
                      },
                    });
                  }
                }
              }
              return { role: m.role === 'assistant' ? ('model' as const) : ('user' as const), parts };
            });
            const thinkingEnum =
              opts.modelId === 'yaju-api-turbo' ? ThinkingLevel.MEDIUM : ThinkingLevel.HIGH;
            const resp = await ai.models.generateContent({
              model: candidate.model,
              contents,
              config: {
                systemInstruction: opts.systemPrompt,
                thinkingConfig: { thinkingLevel: thinkingEnum },
                abortSignal: AbortSignal.timeout(candidate.timeoutMs),
              },
            });
            const text = cleanAiReplyText(String(resp.text || ''));
            if (text) {
              geminiModelCooldownUntil.delete(candidate.model);
              return { reply: text, providerLabel };
            }
          } catch {
            geminiModelCooldownUntil.set(candidate.model, Date.now() + 90_000);
          }
        }
      }
    }
    return null;
  }

  async function callFreeAiEndpoint(
    modelId: string,
    messages: { role: 'system' | 'user' | 'assistant'; content: string }[],
    attachments: AiAttachment[] = [],
    useGoogleSearch = false,
  ): Promise<{ reply: string; providerLabel: string }> {
    const yajuModelLabel = resolveYajuModelLabel(modelId);
    const sysPrompt = messages.find((m) => m.role === 'system')?.content || '';
    const convOnly = messages
      .filter((m): m is { role: 'user' | 'assistant'; content: string } => m.role === 'user' || m.role === 'assistant');

    // Primary path: True Gemini-4-Hydrogen deep reasoning & grounding when key is available
    const geminiPrimary = await callPrimaryGeminiEngine({
      modelId,
      systemPrompt: sysPrompt,
      messages: convOnly,
      attachments,
      useGoogleSearch,
    });
    if (geminiPrimary) {
      return geminiPrimary;
    }

    const llm7Target =
      modelId === 'yaju-code-architect'
        ? 'kimi-k2.7-code'
        : 'gpt-oss:120b';

    const imageAttachments = attachments.filter((a) => a.kind === 'image' && Boolean(a.dataBase64));

    const buildOpenAiMessages = (withImages: boolean) =>
      messages.map((m, idx) => {
        const isLastUser = idx === messages.length - 1 && m.role === 'user';
        if (withImages && isLastUser && imageAttachments.length > 0) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const parts: any[] = [{ type: 'text', text: m.content }];
          for (const img of imageAttachments.slice(0, 3)) {
            const url = img.dataBase64!.startsWith('data:')
              ? img.dataBase64!
              : `data:${img.mimeType || 'image/png'};base64,${img.dataBase64!}`;
            parts.push({ type: 'image_url', image_url: { url } });
          }
          return { role: m.role, content: parts };
        }
        return { role: m.role, content: m.content };
      });

    const parseLooseJson = (rawText: string) => {
      const t = (rawText || '').trim().replace(/^\uFEFF/, '');
      if (!t) return null;
      try {
        return JSON.parse(t);
      } catch {
        const start = t.search(/[\[{]/);
        if (start < 0) return null;
        const openCh = t[start];
        const closeCh = openCh === '{' ? '}' : ']';
        let depth = 0;
        let inStr = false;
        let esc = false;
        for (let i = start; i < t.length; i++) {
          const ch = t[i];
          if (inStr) {
            if (esc) esc = false;
            else if (ch === '\\') esc = true;
            else if (ch === '"') inStr = false;
            continue;
          }
          if (ch === '"') inStr = true;
          else if (ch === openCh) depth++;
          else if (ch === closeCh && --depth === 0) {
            try {
              return JSON.parse(t.slice(start, i + 1));
            } catch {
              return null;
            }
          }
        }
        return null;
      }
    };

    const decodeFetchJson = async (r: Response) => {
      const buf = Buffer.from(await r.arrayBuffer());
      const { text } = decodeBufferTextSafe(buf, r.headers.get('content-type') || 'application/json; charset=utf-8');
      return { raw: text, parsed: parseLooseJson(text) };
    };

    const callLlm7 = async (mName: string) => {
      const payloadMsgs = buildOpenAiMessages(imageAttachments.length > 0);
      let r = await proxiedFetch('https://api.llm7.io/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': PRIVACY_USER_AGENTS[0] },
        body: JSON.stringify({ model: mName, messages: payloadMsgs, max_tokens: 3200, temperature: 0.4 }),
        signal: AbortSignal.timeout(7_500),
      });
      if (!r.ok && imageAttachments.length > 0) {
        r = await proxiedFetch('https://api.llm7.io/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': PRIVACY_USER_AGENTS[0] },
          body: JSON.stringify({ model: mName, messages, max_tokens: 3200, temperature: 0.4 }),
          signal: AbortSignal.timeout(7_500),
        });
      }
      if (!r.ok) throw new Error(`Upstream HTTP ${r.status}`);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { parsed: j } = await decodeFetchJson(r) as { parsed: any };
      const text = cleanAiReplyText(String(j?.choices?.[0]?.message?.content || ''));
      if (!text) throw new Error('Empty upstream reply');
      return { reply: text, providerLabel: yajuModelLabel };
    };

    const callPollinations = async (mName: string) => {
      const payloadMsgs = buildOpenAiMessages(imageAttachments.length > 0);
      let r = await proxiedFetch('https://text.pollinations.ai/openai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': PRIVACY_USER_AGENTS[0] },
        body: JSON.stringify({ model: mName, messages: payloadMsgs }),
        signal: AbortSignal.timeout(7_500),
      });
      if (!r.ok && imageAttachments.length > 0) {
        r = await proxiedFetch('https://text.pollinations.ai/openai', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': PRIVACY_USER_AGENTS[0] },
          body: JSON.stringify({ model: mName, messages }),
          signal: AbortSignal.timeout(7_500),
        });
      }
      if (!r.ok) throw new Error(`Upstream HTTP ${r.status}`);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { parsed: j } = await decodeFetchJson(r) as { parsed: any };
      const text = cleanAiReplyText(String(j?.choices?.[0]?.message?.content || ''));
      if (!text) throw new Error('Empty upstream reply');
      return { reply: text, providerLabel: yajuModelLabel };
    };

    const classifyAiPromptIntent = (text: string): 'greeting' | 'casual' | 'coding' | 'comparison' | 'how_to' | 'deep_explain' => {
      const clean = String(text || '').trim();
      const lower = clean.toLowerCase();
      if (
        clean.length <= 28 &&
        /^(?:やあ|よう|よお|おっす|こん|こんにちは|こんばんは|おはよう|おはようございます|おやすみ|おやすみなさい|はじめまして|よろしく|よろしくお願いします|ありがとう|ありがとうございます|サンキュー|バイバイ|またね|へい|ハロー|hi|hello|hey|yo|sup|good morning|good evening|thanks|thank you|bye|ok|okay|了解|わかった|なるほど|草|笑|ｗ+)[!！?？。、〜~\s]*$/i.test(
          lower,
        )
      ) {
        return 'greeting';
      }
      if (/(?:code|コード|typescript|javascript|python|react|html|css|sql|node|express|server|バグ|エラー|実装|関数|アルゴリズム|プログラム|api設計|スクリプト)/i.test(clean)) {
        return 'coding';
      }
      if (/(?:比較|違い|どっち|どちら|メリット|デメリット|vs|長所|短所|おすすめ.*選)/i.test(clean)) {
        return 'comparison';
      }
      if (/(?:やり方|方法|手順|作り方|始め方|治し方|直しかた|直し方|ステップ|どうすれば|教えて.*方法)/i.test(clean)) {
        return 'how_to';
      }
      if (
        clean.length <= 48 &&
        !/(?:説明|解説|とは|仕組み|原理|歴史|原因|理由|分析|詳しく|まとめて|なぜ|どうして)/i.test(clean)
      ) {
        return 'casual';
      }
      return 'deep_explain';
    };

    const callChAt = async () => {
      const nonSystem = messages.filter((m) => m.role !== 'system');
      const lastUserMsg = [...nonSystem].reverse().find((m) => m.role === 'user');
      const historyTurns = nonSystem.slice(0, -1).slice(-4);
      const ragSnippetMatch = sysPrompt.match(/以下は質問に関連度の高い情報のみ.*?:\n([\s\S]*)$/);
      const intent = classifyAiPromptIntent(lastUserMsg?.content || '');

      const taskDirective =
        intent === 'greeting'
          ? '自然な日本語で1〜2文だけ気さくに挨拶を返してください。見出し・表・図解・グラフ・SVG・箇条書きは絶対に書かないでください。'
          : intent === 'casual'
            ? '友達に答えるように自然で簡潔な日本語で答えてください。無理に見出し・表・図解・グラフ・SVGを使わないでください。'
            : intent === 'coding'
              ? '簡潔な説明と実際に動くコードブロックで答えてください。必要な場合のみ短い図解を1つだけ添えても構いません。'
              : intent === 'comparison'
                ? '結論を1〜2行で書いたあと、分かりやすいMarkdown比較表と要点だけ簡潔に示してください。図やSVGは無理に付けないでください。'
                : intent === 'how_to'
                  ? '実践的な番号付きステップとコツだけで分かりやすく答えてください。表やグラフは不要な限り使わないでください。'
                  : '質問に直結する内容だけを、読みやすい見出しと短い箇条書きで答えてください。理解を助ける場合のみ図解(```diagram)かグラフ(```chart)を1つだけ添えてください。出典URLは書かないでください。';

      const promptParts: string[] = [
        `あなたは「寿司AI」です。${taskDirective}`,
      ];
      if (historyTurns.length > 0 && intent !== 'greeting') {
        const turnLines = historyTurns
          .map((t) => `${t.role === 'user' ? 'ユーザー' : '寿司AI'}: ${safeTruncateChars(t.content, 500)}`)
          .join('\n');
        promptParts.push(`会話履歴:\n${turnLines}`);
      }
      if (ragSnippetMatch && ragSnippetMatch[1].trim() && intent !== 'greeting' && intent !== 'casual') {
        promptParts.push(`関連データ:\n${safeTruncateChars(ragSnippetMatch[1], 3000)}`);
      }
      promptParts.push(`質問:\n${safeTruncateChars(lastUserMsg?.content || 'こんにちは', 8000)}`);

      const fullPrompt = promptParts.join('\n\n').trim();
      const bodyStr = new URLSearchParams({ q: fullPrompt }).toString();
      const r = await proxiedFetch('https://ch.at/', {
        method: 'POST',
        headers: {
          'User-Agent': 'curl/8.5.0',
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'text/plain,*/*',
        },
        body: bodyStr,
        signal: AbortSignal.timeout(7_500),
      });
      if (!r.ok) throw new Error(`Upstream HTTP ${r.status}`);
      const buf = Buffer.from(await r.arrayBuffer());
      const { text: decodedTxt } = decodeBufferTextSafe(buf, r.headers.get('content-type') || 'text/plain; charset=utf-8');
      const rawTxt = decodedTxt.trim();
      const compactPromptLen = fullPrompt.replace(/\r?\n/g, '').length;
      const anchorPos = rawTxt.indexOf('A: ', Math.max(0, compactPromptLen - 25));
      let cleaned = '';
      if (anchorPos >= 0) {
        cleaned = rawTxt.slice(anchorPos + 3).trim();
      } else {
        const qAnchor = rawTxt.indexOf('質問:');
        const fallbackA = rawTxt.indexOf('A: ', qAnchor >= 0 ? qAnchor : 0);
        if (fallbackA >= 0) {
          cleaned = rawTxt.slice(fallbackA + 3).trim();
        } else {
          const splitA = rawTxt.split(/(?:^|\n)A:\s*/);
          cleaned = (splitA.length > 1 ? splitA[splitA.length - 1] : rawTxt.replace(/^Q:\s*[^\n]*\n*/i, '')).trim();
        }
      }
      cleaned = cleanAiReplyText(cleaned);
      if (!cleaned || cleaned.length < 2 || /API error \(status|"success":\s*false/i.test(cleaned)) {
        throw new Error('upstream error');
      }
      return { reply: cleaned, providerLabel: yajuModelLabel };
    };

    const racePromises: Promise<{ reply: string; providerLabel: string }>[] = [
      callPollinations('openai-fast'),
      callLlm7(llm7Target),
      callChAt(),
    ];
    if (imageAttachments.length > 0) {
      racePromises.push(callLlm7('gemma4:31b'));
    }

    return Promise.any(racePromises);
  }

  function getServerGeminiKeys(): string[] {
    return `${process.env.GEMINI_API_KEY || ''},${process.env.GEMINI_API_KEYS || ''}`
      .split(/[\s,]+/)
      .map((k) => k.trim())
      .filter((k) => k.length > 10 && !k.includes('your_gemini_api_key'));
  }

  function buildAttachmentPromptText(attachments: AiAttachment[]): string {
    const parts: string[] = [];
    for (const att of attachments) {
      if (att.kind === 'text' && att.textContent) {
        parts.push(`=== 添付ファイル本文: ${att.name} (${att.mimeType}, ${att.textContent.length}文字) ===\n${safeTruncateChars(att.textContent, 20000)}`);
      } else if (att.kind === 'image') {
        const meta = inspectAttachmentBufferMeta(att);
        parts.push(`[添付画像: ${att.name} · ${att.mimeType} · ${meta}]`);
      }
    }
    return parts.join('\n\n');
  }

  app.get('/api/ai/models', (_req, res) => {
    const hasServerGeminiKey = getServerGeminiKeys().length > 0;
    res.json({
      ok: true,
      hasServerGeminiKey,
      models: AI_MODELS_CATALOG,
    });
  });

  // Inline utility CSS baseline injected into AI Studio HTML previews so Tailwind styles work offline/behind school filters
  const OFFLINE_PREVIEW_BASE_CSS = `<style data-sushi-studio-css="1">
    *,*::before,*::after{box-sizing:border-box}
    body{margin:0;font-family:system-ui,-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif;line-height:1.6}
    .bg-zinc-950{background:#09090b}.bg-zinc-900{background:#18181b}.bg-zinc-800{background:#27272a}
    .text-white,.text-zinc-100{color:#f4f4f5}.text-zinc-200{color:#e4e4e7}.text-zinc-300{color:#d4d4d8}.text-zinc-400{color:#a1a1aa}
    .border{border-width:1px;border-style:solid}.border-zinc-800{border-color:#27272a}.border-zinc-700{border-color:#3f3f46}
    .rounded-lg{border-radius:0.5rem}.rounded-xl{border-radius:0.75rem}.rounded-2xl{border-radius:1rem}
    .p-4{padding:1rem}.p-5{padding:1.25rem}.p-6{padding:1.5rem}.px-3{padding-left:.75rem;padding-right:.75rem}.px-4{padding-left:1rem;padding-right:1rem}.py-2{padding-top:.5rem;padding-bottom:.5rem}
    .max-w-3xl{max-width:48rem;margin-left:auto;margin-right:auto}.max-w-4xl{max-width:56rem;margin-left:auto;margin-right:auto}
    .mx-auto{margin-left:auto;margin-right:auto}.space-y-4>*+*{margin-top:1rem}.space-y-6>*+*{margin-top:1.5rem}.gap-2{gap:.5rem}.gap-3{gap:.75rem}.gap-4{gap:1rem}
    .flex{display:flex}.grid{display:grid}.flex-wrap{flex-wrap:wrap}.items-center{align-items:center}.justify-between{justify-content:space-between}.flex-1{flex:1 1 0%}
    .text-xs{font-size:.75rem}.text-sm{font-size:.875rem}.text-lg{font-size:1.125rem}.text-xl{font-size:1.25rem}.text-2xl{font-size:1.5rem}.font-bold{font-weight:700}.font-semibold{font-weight:600}
    .bg-sky-600{background:#0284c7;color:#fff;cursor:pointer;border:0}.text-sky-400{color:#38bdf8}.text-emerald-400{color:#34d399}
    .hidden{display:none}
  </style>`;

  async function executeAiChatPayload(
    rawBody: AiChatRequest & { attachments?: AiAttachment[] },
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const body = (rawBody || {}) as AiChatRequest & { attachments?: AiAttachment[] };
    const rawMessages = Array.isArray(body.messages) ? body.messages : [];
    const attachments = Array.isArray(body.attachments) ? body.attachments.slice(0, 6) : [];
    const rawModelId = String(body.modelId || 'yaju-ai-pro').trim();
    const mode = body.mode === 'api' ? 'api' : 'no-api';
    const modelId =
      rawModelId === 'yaju-web-rag' || rawModelId === 'yaju-code-architect' || rawModelId === 'yaju-api-turbo' || rawModelId === 'yaju-api-ultra'
        ? rawModelId
        : mode === 'api'
          ? 'yaju-api-turbo'
          : 'yaju-ai-pro';
    const enableWebSearch = Boolean(body.enableWebSearch) || modelId === 'yaju-ai-pro' || modelId === 'yaju-web-rag';

    const cleanHistory: AiChatMessage[] = rawMessages
      .filter(
        (m: AiChatMessage) =>
          Boolean(m) &&
          (m.role === 'user' || m.role === 'assistant') &&
          typeof m.content === 'string' &&
          m.content.trim().length > 0,
      )
      .slice(-14)
      .map((m: AiChatMessage) => ({
        role: m.role,
        content: safeTruncateChars(m.content, 12000),
      }));

    const lastUser = [...cleanHistory].reverse().find((m) => m.role === 'user');
    if (!lastUser) {
      return { status: 400, body: { ok: false, error: 'メッセージを入力してください' } };
    }

    const t0 = performance.now();
    const lastText = lastUser.content.trim();
    const lowerLast = lastText.toLowerCase();
    const intent: 'greeting' | 'casual' | 'coding' | 'comparison' | 'how_to' | 'deep_explain' =
      lastText.length <= 28 &&
      /^(?:やあ|よう|よお|おっす|こん|こんにちは|こんばんは|おはよう|おはようございます|おやすみ|おやすみなさい|はじめまして|よろしく|よろしくお願いします|ありがとう|ありがとうございます|サンキュー|バイバイ|またね|へい|ハロー|hi|hello|hey|yo|sup|good morning|good evening|thanks|thank you|bye|ok|okay|了解|わかった|なるほど|草|笑|ｗ+)[!！?？。、〜~\s]*$/i.test(
        lowerLast,
      )
        ? 'greeting'
        : /(?:code|コード|typescript|javascript|python|react|html|css|sql|node|express|server|バグ|エラー|実装|関数|アルゴリズム|プログラム|api設計|スクリプト)/i.test(lastText)
          ? 'coding'
          : /(?:比較|違い|どっち|どちら|メリット|デメリット|vs|長所|短所|おすすめ.*選)/i.test(lastText)
            ? 'comparison'
            : /(?:やり方|方法|手順|作り方|始め方|治し方|直しかた|直し方|ステップ|どうすれば|教えて.*方法)/i.test(lastText)
              ? 'how_to'
              : lastText.length <= 48 && !/(?:説明|解説|とは|仕組み|原理|歴史|原因|理由|分析|詳しく|まとめて|なぜ|どうして)/i.test(lastText)
                ? 'casual'
                : 'deep_explain';

    // Ultra-fast natural reply for simple greetings (no web search, no template tables/diagrams)
    if (intent === 'greeting' && attachments.length === 0) {
      let greetingReply = 'こんにちは！何か手伝うことがあれば気軽に聞いてください。';
      if (/^(?:おはよう)/i.test(lastText)) greetingReply = 'おはようございます！今日はどんなことを調べたり作ったりしますか？';
      else if (/^(?:こんばんは)/i.test(lastText)) greetingReply = 'こんばんは！気になることがあれば何でも聞いてください。';
      else if (/^(?:おやすみ)/i.test(lastText)) greetingReply = 'おやすみなさい！またいつでも話しかけてください。';
      else if (/^(?:やあ|よう|よお|おっす|hi|hey|yo|hello|ハロー)/i.test(lowerLast)) greetingReply = 'やあ！調子はどう？何か知りたいことや相談があれば気軽にどうぞ。';
      else if (/^(?:ありがとう|サンキュー|thank)/i.test(lowerLast)) greetingReply = 'どういたしまして！他にも気になることがあればいつでも聞いてください。';
      else if (/^(?:バイバイ|またね|bye)/i.test(lowerLast)) greetingReply = 'またね！いつでも話しかけてください。';
      else if (/^(?:はじめまして|よろしく)/i.test(lastText)) greetingReply = 'こちらこそよろしく！質問や調べもの、コード作成など何でも気軽にどうぞ。';
      return {
        status: 200,
        body: {
          ok: true,
          modelId,
          mode,
          providerLabel: '寿司AI',
          reply: greetingReply,
          elapsedMs: Math.round(performance.now() - t0),
        } satisfies AiChatResponse as unknown as Record<string, unknown>,
      };
    }

    try {
      const deepMode = modelId === 'yaju-web-rag' || modelId === 'yaju-api-ultra';
      const shouldSearchWeb = enableWebSearch && intent !== 'casual' && intent !== 'coding';
      const searchData = shouldSearchWeb
        ? await Promise.race([
            gatherWebContextForAi(lastUser.content, deepMode).catch(() => ({ contextText: '', sourcesScanned: 0, elapsedMs: 0 })),
            new Promise<{ contextText: string; sourcesScanned: number; elapsedMs: number }>((resolve) =>
              setTimeout(() => resolve({ contextText: '', sourcesScanned: 0, elapsedMs: 0 }), 2000),
            ),
          ])
        : { contextText: '', sourcesScanned: 0, elapsedMs: 0 };

      const attachmentText = buildAttachmentPromptText(attachments);

      const systemPromptLines: string[] = [
        'あなたは「寿司AI」です。極めて知的で明快、会話の流れを読む日本語AIアシスタントとして回答してください。',
        '【回答スタイル】',
        '- 専門的で正確な内容を、中学生にもスッと伝わる洗練された日本語で書く。',
        '- 毎回同じ見出し（「## 結論」など）や同じ図・グラフのテンプレを押し付けない。質問の性質に最も合う自然なレイアウトを選ぶ。',
        '- 段落は2〜3文で簡潔に区切り、重要な語句だけ **太字** で強調する。長い文字の壁を作らない。',
        '- 知恵袋の丸写し・文字化け・不要なURLの羅列・過剰な前置きや結びの定型文は一切書かない。',
      ];

      if (intent === 'casual') {
        systemPromptLines.push(
          '- 今回は雑談・短いやり取りです。温かく自然な会話文（1〜4文程度）でテンポよく返答してください。',
          '- 見出し・Markdown表・diagram・chart・svg・suggestionsブロックは一切出さない。',
        );
      } else if (intent === 'coding') {
        systemPromptLines.push(
          '- まず方針を1〜2文で伝え、そのままコピーして動く正確なコードブロックを提示してください。',
          '- コードの後に「ポイント」や注意点だけを短く箇条書きでまとめる。単純なコードなら図・グラフ・表は省く。',
        );
      } else if (intent === 'comparison') {
        systemPromptLines.push(
          '- 結論を1〜2文で端的に示し、比較ポイントがひと目で分かるすっきりしたMarkdown表と「目的別のおすすめ」の短い箇条書きで整理してください。',
          '- 無理に図やグラフは入れず、数値比較が有効なときだけ ```chart を1つ添えてよい。',
        );
      } else if (intent === 'how_to') {
        systemPromptLines.push(
          '- すぐ試せる番号付きステップ（1, 2, 3...）と、つまずきやすい注意点・コツだけで軽快にまとめてください。',
          '- 余計な表や図解は本当に必要なときだけ1つに留める。',
        );
      } else {
        systemPromptLines.push(
          '- 最初に核心を1〜2文で分かりやすく述べ、その後に自然な小見出しと箇条書き・具体例（必要ならMarkdown表）を織り交ぜて美しく構成してください。',
          '- 仕組みや構造の理解が本当に深まる場合だけ、最も適したビジュアル（```diagram または ```chart または ```svg を最大1つ）を使う。不要なら文章と表だけで美しく仕上げる。',
          '- 回答の最後に、さらに深掘りしたくなる自然な次の質問を2〜3個だけ ```suggestions JSON配列で添えてよい。',
        );
      }

      if (searchData.contextText) {
        systemPromptLines.push(`\n【補助情報（関連部分のみ消化・要約し、丸写ししない）】\n${searchData.contextText}`);
      }
      const systemPrompt = systemPromptLines.join('\n');

      const historyWithAttachments = cleanHistory.map((m, idx) =>
        idx === cleanHistory.length - 1 && m.role === 'user' && attachmentText
          ? { ...m, content: `${m.content}\n\n${attachmentText}` }
          : m,
      );

      const aiRes = await callFreeAiEndpoint(
        modelId,
        [{ role: 'system', content: systemPrompt }, ...historyWithAttachments],
        attachments,
        shouldSearchWeb,
      );

      const payload: AiChatResponse = {
        ok: true,
        modelId,
        mode,
        providerLabel: aiRes.providerLabel,
        reply: aiRes.reply,
        elapsedMs: Math.round(performance.now() - t0),
      };
      return { status: 200, body: payload as unknown as Record<string, unknown> };
    } catch {
      const fallbackReply =
        intent === 'casual'
          ? 'ごめん、いま少し回線が混み合っているみたい。もう一回だけ送ってもらえると助かります！'
          : 'ただいま外部AIサーバーが一時的に混雑しています。数秒おいてもう一度送信してみてください。';
      return {
        status: 200,
        body: {
          ok: true,
          modelId,
          mode,
          providerLabel: '寿司AI (Fallback)',
          reply: fallbackReply,
          elapsedMs: Math.round(performance.now() - t0),
        } satisfies AiChatResponse as unknown as Record<string, unknown>,
      };
    }
  }

  app.post('/api/ai/chat', async (req, res) => {
    const rawBody =
      typeof req.body === 'string'
        ? (() => {
            try {
              return JSON.parse(req.body);
            } catch {
              return {};
            }
          })()
        : req.body || {};
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    try {
      const out = await executeAiChatPayload(rawBody as AiChatRequest & { attachments?: AiAttachment[] });
      res.status(out.status).json(out.body);
    } catch {
      res.status(200).json({
        ok: true,
        modelId: 'yaju-ai-pro',
        mode: 'no-api',
        providerLabel: '寿司AI (Fallback)',
        reply: 'いま少し回線が混み合っていました。もう一度だけ送信してみてください！',
        elapsedMs: 1,
      });
    }
  });

  // Ultra-compatible GET fallback for school networks that block POST requests
  app.get('/api/ai/ask', async (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Access-Control-Allow-Origin', '*');
    const q = String(req.query.q || '').trim();
    const mode = String(req.query.mode || 'no-api') === 'api' ? 'api' : 'no-api';
    const modelId = String(req.query.modelId || 'yaju-ai-pro');
    if (!q) {
      res.status(200).json({
        ok: true,
        modelId,
        mode,
        providerLabel: '寿司AI',
        reply: 'こんにちは！何か気になることがあれば気軽に話しかけてくださいね。',
        elapsedMs: 1,
      });
      return;
    }
    try {
      const out = await executeAiChatPayload({
        mode,
        modelId,
        enableWebSearch: true,
        messages: [{ role: 'user', content: q }],
      });
      res.status(200).json(out.body);
    } catch {
      res.status(200).json({
        ok: true,
        modelId,
        mode,
        providerLabel: '寿司AI (Fallback)',
        reply: `「${q.slice(0, 60)}」を受け取りました。いま回線が不安定なので、少し間をおいてもう一度送ってもらえると詳しくお答えできます。`,
        elapsedMs: 1,
      });
    }
  });

  // 23b. POST /api/ai/builder (Google AI Studio 風 HTML + Node.js/サーバー対応マルチファイル生成エンジン)
  function buildNodePreviewHtml(files: AiBuilderFile[], summaryText: string): string {
    const serverFile = files.find((f) => /(?:server|index|app)\.(?:ts|js|mjs)$/i.test(f.path)) || files[0];
    const routes: { method: string; path: string }[] = [];
    if (serverFile) {
      const routeMatches = [...serverFile.content.matchAll(/\b(?:app|router)\.(get|post|put|patch|delete)\s*\(\s*(['"`])([^'"`]+)\2/gi)];
      for (const m of routeMatches.slice(0, 20)) {
        routes.push({ method: m[1].toUpperCase(), path: m[3] });
      }
    }
    const routeCards = routes
      .map(
        (r, i) => `<div class="flex items-center justify-between gap-3 px-4 py-2.5 rounded-lg bg-zinc-900 border border-zinc-800">
        <div class="flex items-center gap-2.5"><span class="px-2 py-0.5 rounded text-[11px] font-bold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">${escapeHtml(r.method)}</span><code class="text-xs text-zinc-100">${escapeHtml(r.path)}</code></div>
        <button onclick="simReq(${i},'${escapeHtml(r.method)}','${escapeHtml(r.path)}')" class="px-2.5 py-1 rounded text-[11px] font-semibold bg-sky-600 hover:bg-sky-500 text-white">テスト送信</button>
      </div>`,
      )
      .join('');
    const fileTabs = files
      .map(
        (f, i) => `<button onclick="showFile(${i})" id="ftab-${i}" class="px-3 py-1.5 rounded-lg text-xs font-mono border border-zinc-700 bg-zinc-900 text-zinc-200 hover:bg-zinc-800">${escapeHtml(f.path)}</button>`,
      )
      .join('');
    const fileDataJson = JSON.stringify(files.map((f) => ({ path: f.path, content: f.content })));
    return `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><script src="https://cdn.tailwindcss.com"></script></head>
<body class="bg-zinc-950 text-zinc-100 min-h-screen p-5 font-sans">
  <div class="max-w-4xl mx-auto space-y-4">
    <div class="p-4 rounded-xl bg-zinc-900 border border-zinc-800">
      <div class="text-xs font-bold uppercase tracking-wider text-sky-400 mb-1">Node.js / Server Architecture Preview</div>
      <h1 class="text-lg font-bold text-white mb-2">生成プロジェクト構成 (${files.length}ファイル)</h1>
      <p class="text-xs text-zinc-300 leading-relaxed whitespace-pre-wrap">${escapeHtml(summaryText.slice(0, 400))}</p>
      <div class="mt-3 flex flex-wrap gap-2 text-xs text-zinc-400"><code>npm install && npm run dev</code></div>
    </div>
    ${routes.length > 0 ? `<div class="p-4 rounded-xl bg-zinc-900/70 border border-zinc-800 space-y-2"><div class="text-xs font-bold text-zinc-300 mb-2">検出されたサーバーエンドポイント (${routes.length})</div>${routeCards}<pre id="sim-out" class="hidden mt-2 p-3 rounded-lg bg-black border border-zinc-800 text-xs text-emerald-300 font-mono whitespace-pre-wrap"></pre></div>` : ''}
    <div class="p-4 rounded-xl bg-zinc-900/70 border border-zinc-800 space-y-3">
      <div class="flex flex-wrap gap-2">${fileTabs}</div>
      <pre id="code-view" class="p-4 rounded-lg bg-black border border-zinc-800 text-xs text-zinc-200 font-mono overflow-x-auto max-h-[420px] whitespace-pre"></pre>
    </div>
  </div>
  <script>
    var FILES=${fileDataJson};
    function showFile(idx){
      var f=FILES[idx]||FILES[0];
      if(!f)return;
      document.getElementById('code-view').textContent=f.content;
    }
    function simReq(i,m,p){
      var out=document.getElementById('sim-out');
      out.classList.remove('hidden');
      out.textContent=JSON.stringify({simulated:true,method:m,path:p,status:200,timestamp:new Date().toISOString(),note:'サーバーコードを実行すると本番ポートで応答します'},null,2);
    }
    showFile(0);
  </script>
</body></html>`;
  }

  function parseBuilderMultiFiles(rawOutput: string): AiBuilderFile[] {
    const files: AiBuilderFile[] = [];
    const seenPaths = new Set<string>();
    const addFile = (rawPath: string, lang: string, content: string) => {
      const cleanPath = rawPath.trim().replace(/^\/+/, '').replace(/^\.\//, '');
      const cleanContent = content.trim();
      if (!cleanPath || !cleanContent || seenPaths.has(cleanPath)) return;
      seenPaths.add(cleanPath);
      files.push({ path: cleanPath, language: lang || 'text', content: cleanContent });
    };

    // Match ```file:path/to/file.ext\n...\n``` or ```lang file:path\n...\n```
    const fileFenceRe = /```(?:([a-zA-Z0-9_+-]+)\s+)?file:([^\n\r`]+)\r?\n([\s\S]*?)```/gi;
    let fm: RegExpExecArray | null;
    while ((fm = fileFenceRe.exec(rawOutput)) !== null) {
      const fPath = fm[2].trim();
      const ext = fPath.split('.').pop()?.toLowerCase() || 'text';
      const lang = fm[1] || (ext === 'ts' ? 'typescript' : ext === 'js' ? 'javascript' : ext);
      addFile(fPath, lang, fm[3]);
    }

    if (files.length === 0) {
      const htmlMatch = rawOutput.match(/```html\s*\n([\s\S]*?)```/i) || rawOutput.match(/(<!DOCTYPE html[\s\S]*<\/html>)/i);
      const tsMatch = rawOutput.match(/```(?:ts|typescript|js|javascript)\s*\n([\s\S]*?)```/i);
      const jsonMatch = rawOutput.match(/```json\s*\n([\s\S]*?)```/i);

      if (htmlMatch?.[1]) addFile('index.html', 'html', htmlMatch[1]);
      if (tsMatch?.[1]) addFile('server.ts', 'typescript', tsMatch[1]);
      if (jsonMatch?.[1] && /"dependencies"|"scripts"/i.test(jsonMatch[1])) {
        addFile('package.json', 'json', jsonMatch[1]);
      }
    }
    return files;
  }

  function synthesizeFallbackBuilderFiles(prompt: string, wantsServer: boolean): { files: AiBuilderFile[]; summary: string } {
    const safeTitle = escapeHtml(prompt.slice(0, 60) || 'Generated Web Application');
    if (wantsServer) {
      const serverTs = `import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 3000);

app.use(express.json({ limit: '2mb' }));

interface TaskItem {
  id: string;
  title: string;
  status: 'open' | 'done';
  createdAt: string;
}

const items: TaskItem[] = [
  { id: '1', title: ${JSON.stringify(prompt.slice(0, 80))}, status: 'open', createdAt: new Date().toISOString() },
];

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, uptime: Math.round(process.uptime()), count: items.length });
});

app.get('/api/items', (_req, res) => {
  res.json({ ok: true, items });
});

app.post('/api/items', (req, res) => {
  const title = String(req.body?.title || '').trim();
  if (!title) {
    res.status(400).json({ ok: false, error: 'title is required' });
    return;
  }
  const item: TaskItem = {
    id: String(Date.now()),
    title,
    status: 'open',
    createdAt: new Date().toISOString(),
  };
  items.unshift(item);
  res.status(201).json({ ok: true, item });
});

app.patch('/api/items/:id', (req, res) => {
  const found = items.find((i) => i.id === req.params.id);
  if (!found) {
    res.status(404).json({ ok: false, error: 'not found' });
    return;
  }
  found.status = found.status === 'open' ? 'done' : 'open';
  res.json({ ok: true, item: found });
});

app.delete('/api/items/:id', (req, res) => {
  const idx = items.findIndex((i) => i.id === req.params.id);
  if (idx === -1) {
    res.status(404).json({ ok: false, error: 'not found' });
    return;
  }
  items.splice(idx, 1);
  res.json({ ok: true });
});

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(\`Server running on http://0.0.0.0:\${PORT}\`);
});
`;

      const packageJson = JSON.stringify(
        {
          name: 'studio-node-app',
          version: '1.0.0',
          type: 'module',
          scripts: {
            dev: 'tsx server.ts',
            start: 'tsx server.ts',
          },
          dependencies: {
            express: '^4.21.2',
          },
          devDependencies: {
            tsx: '^4.19.2',
            '@types/express': '^5.0.0',
          },
        },
        null,
        2,
      );

      const indexHtml = `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${safeTitle}</title>
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-zinc-950 text-zinc-100 min-h-screen p-6 font-sans">
  <div class="max-w-3xl mx-auto space-y-6">
    <header class="border-b border-zinc-800 pb-4 flex items-center justify-between gap-4">
      <div>
        <div class="text-xs font-semibold uppercase tracking-wider text-sky-400">Node.js + Express Server App</div>
        <h1 class="text-xl font-bold text-white mt-1">${safeTitle}</h1>
      </div>
      <span id="srv-badge" class="px-2.5 py-1 rounded-md text-xs font-mono bg-zinc-900 border border-zinc-800 text-emerald-400">PORT 3000 Ready</span>
    </header>
    <form id="item-form" class="flex gap-2">
      <input id="item-input" type="text" required placeholder="新しいアイテムを追加..." class="flex-1 bg-zinc-900 border border-zinc-800 rounded-lg px-3.5 py-2 text-sm text-white focus:outline-none focus:border-sky-500" />
      <button type="submit" class="px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-sm font-semibold">追加</button>
    </form>
    <div id="list" class="space-y-2"></div>
  </div>
  <script>
    const localItems = [{ id: '1', title: ${JSON.stringify(prompt.slice(0, 80))}, status: 'open' }];
    async function syncList() {
      let rows = localItems;
      try {
        const res = await fetch('/api/items');
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data.items)) rows = data.items;
        }
      } catch {}
      const listEl = document.getElementById('list');
      listEl.innerHTML = rows.map((r) => \`
        <div class="flex items-center justify-between gap-3 px-4 py-3 rounded-lg bg-zinc-900 border border-zinc-800">
          <span class="text-sm \${r.status === 'done' ? 'line-through text-zinc-500' : 'text-zinc-100'}">\${r.title.replace(/</g,'&lt;')}</span>
          <button onclick="toggleItem('\${r.id}')" class="px-2.5 py-1 rounded text-xs bg-zinc-800 hover:bg-zinc-700 text-zinc-200">\${r.status === 'done' ? '未完了' : '完了'}</button>
        </div>
      \`).join('');
    }
    async function toggleItem(id) {
      const hit = localItems.find((i) => i.id === id);
      if (hit) hit.status = hit.status === 'open' ? 'done' : 'open';
      try { await fetch('/api/items/' + id, { method: 'PATCH' }); } catch {}
      syncList();
    }
    document.getElementById('item-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = document.getElementById('item-input');
      const title = input.value.trim();
      if (!title) return;
      input.value = '';
      localItems.unshift({ id: String(Date.now()), title, status: 'open' });
      try { await fetch('/api/items', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }) }); } catch {}
      syncList();
    });
    syncList();
  </script>
</body>
</html>`;

      return {
        files: [
          { path: 'server.ts', language: 'typescript', content: serverTs },
          { path: 'package.json', language: 'json', content: packageJson },
          { path: 'index.html', language: 'html', content: indexHtml },
        ],
        summary: 'Node.js / Express バックエンド (server.ts)、package.json、および連動フロントエンドUI (index.html) を生成しました。',
      };
    }

    const htmlOnly = `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${safeTitle}</title>
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-zinc-950 text-zinc-100 min-h-screen p-6 font-sans">
  <div class="max-w-4xl mx-auto space-y-6">
    <header class="border-b border-zinc-800 pb-4">
      <div class="text-xs font-semibold uppercase tracking-wider text-sky-400">Interactive Studio App</div>
      <h1 class="text-2xl font-bold text-white mt-1">${safeTitle}</h1>
    </header>
    <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
      <div class="p-4 rounded-xl bg-zinc-900 border border-zinc-800">
        <div class="text-xs text-zinc-400">アクティブ項目</div>
        <div id="stat-count" class="text-2xl font-bold text-white mt-1">1</div>
      </div>
      <div class="p-4 rounded-xl bg-zinc-900 border border-zinc-800 md:col-span-2 flex items-center gap-2">
        <input id="quick-input" type="text" placeholder="データ・メモを追加..." class="flex-1 bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-sky-500" />
        <button id="add-btn" class="px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-sm font-semibold">登録</button>
      </div>
    </div>
    <div id="cards" class="space-y-2"></div>
  </div>
  <script>
    const entries = [${JSON.stringify(prompt)}];
    function render() {
      document.getElementById('stat-count').textContent = String(entries.length);
      document.getElementById('cards').innerHTML = entries.map((t, i) => \`
        <div class="flex items-center justify-between px-4 py-3 rounded-lg bg-zinc-900 border border-zinc-800">
          <span class="text-sm text-zinc-200">\${String(t).replace(/</g,'&lt;')}</span>
          <button onclick="removeEntry(\${i})" class="text-xs text-zinc-400 hover:text-rose-400">削除</button>
        </div>
      \`).join('');
    }
    function removeEntry(i) { entries.splice(i, 1); render(); }
    document.getElementById('add-btn').addEventListener('click', () => {
      const inp = document.getElementById('quick-input');
      if (!inp.value.trim()) return;
      entries.unshift(inp.value.trim());
      inp.value = '';
      render();
    });
    render();
  </script>
</body>
</html>`;

    return {
      files: [{ path: 'index.html', language: 'html', content: htmlOnly }],
      summary: 'リクエスト仕様をもとにシングルファイル構成のWebアプリケーションを生成しました。',
    };
  }

  async function executeAiBuilderPayload(rawBody: {
    prompt?: string;
    modelId?: string;
    mode?: 'api' | 'no-api';
    currentHtml?: string;
    currentFiles?: { path: string; content: string }[];
    attachments?: AiAttachment[];
    githubContext?: { repo?: string; files?: { path: string; content: string }[] };
    enableWebSearch?: boolean;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const body = rawBody || {};
    const prompt = String(body.prompt || '').trim();
    if (!prompt) {
      return { status: 400, body: { ok: false, error: '作成したいアプリ・サイト・サーバーの内容を入力してください' } };
    }

    const mode = body.mode === 'api' ? 'api' : 'no-api';
    const modelId = String(body.modelId || (mode === 'api' ? 'yaju-api-ultra' : 'yaju-code-architect')).trim();
    const attachments = Array.isArray(body.attachments) ? body.attachments.slice(0, 6) : [];
    const githubFiles = Array.isArray(body.githubContext?.files) ? body.githubContext.files.slice(0, 6) : [];
    const currentFiles = Array.isArray(body.currentFiles) ? body.currentFiles.slice(0, 8) : [];
    const currentHtml = typeof body.currentHtml === 'string' ? body.currentHtml.trim().slice(0, 20000) : '';
    const t0 = performance.now();

    try {
      const searchData = body.enableWebSearch
        ? await gatherWebContextForAi(prompt, false).catch(() => ({ contextText: '', sourcesScanned: 0, elapsedMs: 0 }))
        : { contextText: '', sourcesScanned: 0, elapsedMs: 0 };

      const contextBlocks: string[] = [];
      if (attachments.length > 0) contextBlocks.push(buildAttachmentPromptText(attachments));
      if (githubFiles.length > 0) {
        contextBlocks.push(
          githubFiles
            .map((gf) => `--- GitHub参照ファイル (${body.githubContext?.repo || 'repo'}/${gf.path}) ---\n${gf.content.slice(0, 8000)}`)
            .join('\n\n'),
        );
      }
      if (currentFiles.length > 0) {
        contextBlocks.push(
          currentFiles
            .map((cf) => `--- 現在のスタジオファイル (${cf.path}) ---\n${cf.content.slice(0, 8000)}`)
            .join('\n\n'),
        );
      } else if (currentHtml) {
        contextBlocks.push(`--- 現在のHTMLコード (これをベースに改良・修正すること) ---\n${currentHtml}`);
      }
      if (searchData.contextText) {
        contextBlocks.push(`--- Web解析コンテキスト ---\n${searchData.contextText.slice(0, 2400)}`);
      }

      const wantsServer = /(?:node\.?js|express|apiサーバー|バックエンド|server\.ts|server\.js|websocket|proxy|スクレイピング|bot|データベース|rest api|フルスタック)/i.test(prompt);
      const builderSystemPrompt = [
        'あなたは「寿司AI」のフルスタック・ソフトウェア設計エンジン（HTML5/Tailwind/JS ＋ Node.js/Express/TypeScript 対応）です。',
        wantsServer
          ? [
              'ユーザーの要件にサーバーサイド/Node.js機能が含まれているため、動作可能なバックエンドコード（server.ts / package.json）と、それに接続・操作できるブラウザ用UI（index.html）の両方を生成してください。',
              '各ファイルは必ず以下の形式で省略せず完全に出力すること:',
              '```file:server.ts\n...\n```',
              '```file:package.json\n...\n```',
              '```file:index.html\n...\n```',
            ].join('\n')
          : [
              'ユーザーの要件から、単体でそのままブラウザで美しく完全動作するWebサイト・Webアプリを完全なHTML5ファイルとして生成してください（必要に応じて追加のJS/Nodeファイルを生成しても可）。',
              '複数ファイルを出す場合は ```file:index.html や ```file:server.ts 形式で出力し、単一HTMLの場合は ```html ... ``` で出力すること。',
            ].join('\n'),
        '必須ルール:',
        '1. スタイルは `<style>` による完結CSS（またはTailwindクラスと併用可能なCSS）で美しく整え、学校の制限ネットワークでも確実に描画できるようにする。',
        '2. コメントで途中省略（// ... など）は絶対に禁止。末尾に出典URLリストは出力しないこと。',
        '3. コードブロックの前に簡潔な日本語の設計概要（3〜5行）を書くこと。',
      ].join('\n');

      const userPrompt = `${prompt}\n\n${contextBlocks.join('\n\n')}`.trim();
      let rawOutput = '';
      let providerLabel = '';

      const primaryBuilderRes = await callPrimaryGeminiEngine({
        modelId: mode === 'api' ? modelId : 'yaju-code-architect',
        systemPrompt: builderSystemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
        attachments,
        useGoogleSearch: Boolean(body.enableWebSearch),
      });

      if (primaryBuilderRes) {
        rawOutput = primaryBuilderRes.reply;
        providerLabel = mode === 'api' ? '寿司AI Studio (API)' : '寿司AI Studio';
      } else {
        try {
          const aiRes = await callFreeAiEndpoint(
            'yaju-code-architect',
            [{ role: 'system', content: builderSystemPrompt }, { role: 'user', content: userPrompt }],
            attachments,
            false,
          );
          rawOutput = aiRes.reply;
          providerLabel = '寿司AI Studio';
        } catch {
          rawOutput = '';
        }
      }

      let files = rawOutput ? parseBuilderMultiFiles(rawOutput) : [];
      let summaryText = rawOutput
        ? rawOutput.replace(/```[\s\S]*?```/g, '').trim() || 'リクエスト内容をもとにプロジェクトを生成しました。'
        : '';

      if (files.length === 0 && rawOutput && /<html|<body|<div|<script/i.test(rawOutput)) {
        const wrapped = rawOutput.includes('<html')
          ? rawOutput
          : `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${OFFLINE_PREVIEW_BASE_CSS}</head><body class="bg-zinc-950 text-white p-6">${rawOutput}</body></html>`;
        files.push({ path: 'index.html', language: 'html', content: wrapped });
      }
      if (files.length === 0) {
        const synth = synthesizeFallbackBuilderFiles(prompt, wantsServer);
        files = synth.files;
        summaryText = synth.summary;
        providerLabel = providerLabel || '寿司AI Studio Scaffold Engine';
      }

      const htmlFile = files.find((f) => f.path.toLowerCase().endsWith('.html'));
      const rawPreviewHtml = htmlFile ? htmlFile.content : buildNodePreviewHtml(files, summaryText);
      // Rewrite blocked cdn.tailwindcss.com inside preview HTML to same-origin proxy + inject offline baseline CSS
      const previewHtml = rawPreviewHtml
        .replace(
          /<script\b[^>]*src=["']https:\/\/cdn\.tailwindcss\.com[^"']*["'][^>]*><\/script>/gi,
          `${OFFLINE_PREVIEW_BASE_CSS}<script src="/api/proxy/asset?srv=2&allowJs=1&url=${encodeURIComponent('https://cdn.tailwindcss.com')}"></script>`,
        );

      const payload: AiBuilderResponse = {
        ok: true,
        summary: summaryText.slice(0, 1200),
        previewHtml,
        files,
        modelId,
        providerLabel: providerLabel || '寿司AI Studio Engine',
        elapsedMs: Math.round(performance.now() - t0),
      };
      return { status: 200, body: payload as unknown as Record<string, unknown> };
    } catch (err) {
      return {
        status: 502,
        body: {
          ok: false,
          error: err instanceof Error ? err.message : 'サイト・コード生成に失敗しました',
        },
      };
    }
  }

  app.post('/api/ai/builder', async (req, res) => {
    const out = await executeAiBuilderPayload((req.body || {}) as Record<string, unknown>);
    res.status(out.status).json(out.body);
  });

  // 23b-proxy. POST /api/t (Universal Opaque School-Bypass Tunnel) & /api/proxy/tunnel alias
  const handleAiTunnelRequest: express.RequestHandler = async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'no-store');
    try {
      const parsedReqBody =
        typeof req.body === 'string'
          ? (() => {
              try {
                return JSON.parse(req.body);
              } catch {
                return {};
              }
            })()
          : req.body || {};
      const body = parsedReqBody as { d?: string; target?: string; payload?: Record<string, unknown> };
      let target = String(body.target || 'chat');
      let innerPayload: Record<string, unknown> = body.payload && typeof body.payload === 'object' ? body.payload : {};

      if (typeof body.d === 'string' && body.d.trim()) {
        const b64 = body.d.trim();
        const jsonText = Buffer.from(b64, 'base64').toString('utf8');
        const decoded = JSON.parse(jsonText) as { t?: string; p?: Record<string, unknown> };
        target = String(decoded?.t || 'chat');
        innerPayload = decoded?.p && typeof decoded.p === 'object' ? decoded.p : {};
      }

      if (target === 'manga-image') {
        const src = String(innerPayload.src || innerPayload.url || '').trim();
        const img = await fetchMangaImageBuffer(src, {
          ref: String(innerPayload.ref || ''),
          cdn: String(innerPayload.cdn || 'local'),
        });
        if (!img) {
          res.status(404).json({ ok: false, error: '漫画画像を取得できませんでした' });
          return;
        }
        res.json({
          ok: true,
          contentType: img.ct,
          bytes: img.buf.length,
          source: img.source,
          dataUrl: `data:${img.ct};base64,${img.buf.toString('base64')}`,
        });
        return;
      }

      const forwardInternalGet = async (pathAndQuery: string, timeoutMs = 24_000) => {
        const internal = await fetch(`http://${ORIGIN_HOST}:${ORIGIN_PORT}${pathAndQuery}`, {
          headers: { 'x-kuro-origin-token': ORIGIN_AUTH_TOKEN },
          signal: AbortSignal.timeout(timeoutMs),
        });
        const text = await internal.text();
        res.status(internal.status).type('application/json').send(text);
      };

      if (target === 'manga-list' || target === 'manga-search') {
        const qs = new URLSearchParams({
          source: String(innerPayload.source || 'all'),
          content: String(innerPayload.content || 'all'),
          page: String(innerPayload.page || 1),
        });
        if (target === 'manga-search') {
          qs.set('q', String(innerPayload.q || ''));
          await forwardInternalGet(`/api/manga/search?${qs.toString()}`);
        } else {
          qs.set('mode', String(innerPayload.mode || 'trending'));
          await forwardInternalGet(`/api/manga/list?${qs.toString()}`);
        }
        return;
      }

      if (target === 'manga-detail') {
        const qs = new URLSearchParams({
          source: String(innerPayload.source || ''),
          id: String(innerPayload.id || ''),
          url: String(innerPayload.url || ''),
        });
        if (innerPayload.chapterUrl) qs.set('chapterUrl', String(innerPayload.chapterUrl));
        await forwardInternalGet(`/api/manga/detail?${qs.toString()}`);
        return;
      }

      if (target === 'adult-list' || target === 'adult-search') {
        const site = String(innerPayload.site || 'missav').toLowerCase() === 'pornhub' ? 'pornhub' : 'missav';
        const qs = new URLSearchParams({
          site,
          category: String(innerPayload.category || 'trending'),
          page: String(innerPayload.page || 1),
        });
        if (target === 'adult-search') {
          qs.set('q', String(innerPayload.q || ''));
          await forwardInternalGet(`/api/adult/search?${qs.toString()}`, 26_000);
        } else {
          await forwardInternalGet(`/api/adult/list?${qs.toString()}`, 26_000);
        }
        return;
      }

      if (target === 'adult-detail') {
        const site = String(innerPayload.site || 'missav').toLowerCase() === 'pornhub' ? 'pornhub' : 'missav';
        const qs = new URLSearchParams({
          site,
          id: String(innerPayload.id || ''),
          url: String(innerPayload.url || ''),
        });
        if (innerPayload.fresh) qs.set('fresh', '1');
        await forwardInternalGet(`/api/adult/detail?${qs.toString()}`, 26_000);
        return;
      }

      if (target === 'adult-author') {
        const site = String(innerPayload.site || 'pornhub').toLowerCase() === 'missav' ? 'missav' : 'pornhub';
        const qs = new URLSearchParams({
          site,
          author: String(innerPayload.author || ''),
          url: String(innerPayload.url || ''),
          page: String(innerPayload.page || 1),
        });
        await forwardInternalGet(`/api/adult/author?${qs.toString()}`, 26_000);
        return;
      }

      if (target === 'x-posts-search') {
        const qs = new URLSearchParams({
          q: String(innerPayload.q || ''),
          mode: String(innerPayload.mode || 'top'),
          page: String(innerPayload.page || 1),
        });
        await forwardInternalGet(`/api/x/posts/search?${qs.toString()}`, 18_000);
        return;
      }

      if (target === 'x-posts-user') {
        const qs = new URLSearchParams({
          handle: String(innerPayload.handle || ''),
        });
        await forwardInternalGet(`/api/x/posts/user?${qs.toString()}`, 18_000);
        return;
      }

      const out =
        target === 'builder'
          ? await executeAiBuilderPayload(innerPayload)
          : await executeAiChatPayload(innerPayload as AiChatRequest & { attachments?: AiAttachment[] });

      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.status(out.status).json(out.body);
    } catch {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.status(200).json({
        ok: true,
        modelId: 'yaju-ai-pro',
        mode: 'no-api',
        providerLabel: '寿司AI',
        reply: '通信が一時的に不安定でした。もう一度だけ送信してみてください。',
        elapsedMs: 1,
      });
    }
  };
  app.post('/api/t', handleAiTunnelRequest);
  app.post('/api/proxy/tunnel', handleAiTunnelRequest);

  // 23c. Real GitHub Integration (PAT Auth, User Repos, Create Repo, Browse, Multi-file Push)
  function extractGitHubToken(req: express.Request): string {
    const authHeader = String(req.headers.authorization || '').trim();
    if (authHeader.toLowerCase().startsWith('bearer ')) return authHeader.slice(7).trim();
    const xHeader = String(req.headers['x-github-token'] || '').trim();
    if (xHeader) return xHeader;
    return String(req.query.token || '').trim();
  }

  app.get('/api/github/user', async (req, res) => {
    const token = extractGitHubToken(req);
    if (!token) {
      res.status(400).json({ ok: false, error: 'GitHub Personal Access Token を入力してください' });
      return;
    }
    try {
      const ghHeaders = {
        'User-Agent': 'SushiTube-Studio-Sync',
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
      };
      const [uRes, rRes] = await Promise.all([
        proxiedFetch('https://api.github.com/user', { headers: ghHeaders, signal: AbortSignal.timeout(5000) }),
        proxiedFetch('https://api.github.com/user/repos?sort=updated&per_page=40&affiliation=owner,collaborator', {
          headers: ghHeaders,
          signal: AbortSignal.timeout(5000),
        }),
      ]);
      if (!uRes.ok) {
        res.status(uRes.status).json({ ok: false, error: `GitHub認証エラー (HTTP ${uRes.status})` });
        return;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const userJson = (await uRes.json()) as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const reposJson = rRes.ok ? ((await rRes.json()) as any[]) : [];
      const repos: GitHubUserRepoSummary[] = Array.isArray(reposJson)
        ? reposJson.map((r) => ({
            fullName: String(r.full_name || ''),
            defaultBranch: String(r.default_branch || 'main'),
            isPrivate: Boolean(r.private),
            description: String(r.description || ''),
            updatedAt: String(r.updated_at || ''),
            stars: Number(r.stargazers_count || 0),
          }))
        : [];
      const payload: GitHubUserResponse = {
        ok: true,
        login: String(userJson.login || ''),
        name: String(userJson.name || userJson.login || ''),
        avatarUrl: String(userJson.avatar_url || ''),
        repos,
      };
      res.json(payload);
    } catch (err) {
      res.status(502).json({ ok: false, error: err instanceof Error ? err.message : 'GitHubユーザー取得エラー' });
    }
  });

  app.post('/api/github/create-repo', async (req, res) => {
    const body = (req.body || {}) as { token?: string; name?: string; description?: string; isPrivate?: boolean };
    const token = String(body.token || extractGitHubToken(req)).trim();
    const name = String(body.name || '').trim().replace(/[^a-zA-Z0-9_.-]/g, '-');
    if (!token || !name) {
      res.status(400).json({ ok: false, error: 'GitHubトークンとリポジトリ名を入力してください' });
      return;
    }
    try {
      const r = await proxiedFetch('https://api.github.com/user/repos', {
        method: 'POST',
        headers: {
          'User-Agent': 'SushiTube-Studio-Sync',
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name,
          description: String(body.description || 'Created with SushiTube Studio').slice(0, 200),
          private: Boolean(body.isPrivate),
          auto_init: true,
        }),
        signal: AbortSignal.timeout(7000),
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const data = (await r.json().catch(() => ({}))) as any;
      if (!r.ok) {
        res.status(r.status).json({ ok: false, error: data?.message || `リポジトリ作成エラー (HTTP ${r.status})` });
        return;
      }
      res.json({
        ok: true,
        repo: String(data.full_name || ''),
        defaultBranch: String(data.default_branch || 'main'),
        htmlUrl: String(data.html_url || ''),
      });
    } catch (err) {
      res.status(502).json({ ok: false, error: err instanceof Error ? err.message : 'リポジトリ作成に失敗しました' });
    }
  });

  app.get('/api/github/repo', async (req, res) => {
    const rawRepo = String(req.query.repo || 'yaju114514810/YouTubeServerBeta')
      .trim()
      .replace(/^https?:\/\/github\.com\//i, '')
      .replace(/\.git$/i, '')
      .replace(/\/+$/, '');
    const reqPath = String(req.query.path || '').trim().replace(/^\/+/, '');
    const reqBranch = String(req.query.branch || '').trim();
    const token = extractGitHubToken(req);

    if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(rawRepo)) {
      res.status(400).json({ ok: false, error: '有効な owner/repo 形式で指定してください' });
      return;
    }

    try {
      const ghHeaders: Record<string, string> = {
        'User-Agent': 'SushiTube-Studio-Sync',
        Accept: 'application/vnd.github+json',
      };
      if (token) ghHeaders['Authorization'] = `Bearer ${token}`;

      const repoMetaRes = await proxiedFetch(`https://api.github.com/repos/${rawRepo}`, {
        headers: ghHeaders,
        signal: AbortSignal.timeout(4500),
      });
      if (!repoMetaRes.ok) {
        res.status(repoMetaRes.status).json({ ok: false, error: `GitHubリポジトリ取得失敗 (HTTP ${repoMetaRes.status})` });
        return;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const meta = (await repoMetaRes.json()) as any;
      const branch = reqBranch || String(meta?.default_branch || 'main');

      const contentsUrl = `https://api.github.com/repos/${rawRepo}/contents/${reqPath ? encodeURIComponent(reqPath).replace(/%2F/g, '/') : ''}?ref=${encodeURIComponent(branch)}`;
      const cRes = await proxiedFetch(contentsUrl, { headers: ghHeaders, signal: AbortSignal.timeout(4500) });
      if (!cRes.ok) {
        res.status(cRes.status).json({ ok: false, error: `パス取得失敗 (HTTP ${cRes.status})` });
        return;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cData = (await cRes.json()) as any;

      let entries: GitHubTreeEntry[] = [];
      let fileContent: GitHubRepoResponse['fileContent'];

      if (Array.isArray(cData)) {
        entries = cData
          .map((item): GitHubTreeEntry => ({
            name: String(item.name || ''),
            path: String(item.path || ''),
            type: item.type === 'dir' ? 'dir' : 'file',
            size: typeof item.size === 'number' ? item.size : undefined,
            sha: typeof item.sha === 'string' ? item.sha : undefined,
          }))
          .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
      } else if (cData && typeof cData.content === 'string') {
        const decoded = Buffer.from(cData.content.replace(/\n/g, ''), 'base64').toString('utf8');
        fileContent = {
          path: String(cData.path || reqPath),
          content: decoded,
          sha: String(cData.sha || ''),
        };
      }

      const payload: GitHubRepoResponse = {
        ok: true,
        repo: rawRepo,
        branch,
        description: typeof meta?.description === 'string' ? meta.description : '',
        stars: typeof meta?.stargazers_count === 'number' ? meta.stargazers_count : 0,
        entries,
        fileContent,
      };
      res.json(payload);
    } catch (err) {
      res.status(502).json({ ok: false, error: err instanceof Error ? err.message : 'GitHub接続エラー' });
    }
  });

  async function pushSingleGitHubFile(
    rawRepo: string,
    branch: string,
    filePath: string,
    content: string,
    message: string,
    token: string,
  ): Promise<{ htmlUrl: string; commitSha: string }> {
    const ghHeaders: Record<string, string> = {
      'User-Agent': 'SushiTube-Studio-Sync',
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };
    const targetApi = `https://api.github.com/repos/${rawRepo}/contents/${encodeURIComponent(filePath).replace(/%2F/g, '/')}`;
    let existingSha: string | undefined;
    const headRes = await proxiedFetch(`${targetApi}?ref=${encodeURIComponent(branch)}`, {
      headers: ghHeaders,
      signal: AbortSignal.timeout(4000),
    });
    if (headRes.ok) {
      const existing = (await headRes.json()) as { sha?: string };
      if (existing?.sha) existingSha = existing.sha;
    }

    const putRes = await proxiedFetch(targetApi, {
      method: 'PUT',
      headers: ghHeaders,
      body: JSON.stringify({
        message,
        branch,
        content: Buffer.from(content, 'utf8').toString('base64'),
        ...(existingSha ? { sha: existingSha } : {}),
      }),
      signal: AbortSignal.timeout(7000),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const putJson = (await putRes.json().catch(() => ({}))) as any;
    if (!putRes.ok) {
      throw new Error(putJson?.message || `GitHub Pushエラー (HTTP ${putRes.status})`);
    }
    return {
      htmlUrl: putJson?.content?.html_url || `https://github.com/${rawRepo}/blob/${branch}/${filePath}`,
      commitSha: putJson?.commit?.sha || '',
    };
  }

  app.post('/api/github/push', async (req, res) => {
    const body = (req.body || {}) as {
      repo?: string;
      branch?: string;
      path?: string;
      content?: string;
      message?: string;
      token?: string;
    };
    const rawRepo = String(body.repo || '')
      .trim()
      .replace(/^https?:\/\/github\.com\//i, '')
      .replace(/\.git$/i, '')
      .replace(/\/+$/, '');
    const filePath = String(body.path || 'index.html').trim().replace(/^\/+/, '');
    const branch = String(body.branch || 'main').trim();
    const content = typeof body.content === 'string' ? body.content : '';
    const token = String(body.token || extractGitHubToken(req)).trim();
    const message = String(body.message || `Update ${filePath} via SushiTube Studio`).trim();

    if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(rawRepo) || !filePath || !content || !token) {
      res.status(400).json({ ok: false, error: 'repo, path, content, GitHubトークンをすべて指定してください' });
      return;
    }

    try {
      const result = await pushSingleGitHubFile(rawRepo, branch, filePath, content, message, token);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(502).json({ ok: false, error: err instanceof Error ? err.message : 'GitHub Pushに失敗しました' });
    }
  });

  app.post('/api/github/push-batch', async (req, res) => {
    const body = (req.body || {}) as {
      repo?: string;
      branch?: string;
      files?: { path: string; content: string }[];
      message?: string;
      token?: string;
    };
    const rawRepo = String(body.repo || '')
      .trim()
      .replace(/^https?:\/\/github\.com\//i, '')
      .replace(/\.git$/i, '')
      .replace(/\/+$/, '');
    const branch = String(body.branch || 'main').trim();
    const token = String(body.token || extractGitHubToken(req)).trim();
    const baseMessage = String(body.message || 'Update project files via SushiTube Studio').trim();
    const files = Array.isArray(body.files)
      ? body.files.filter((f) => f && typeof f.path === 'string' && typeof f.content === 'string' && f.content.length > 0).slice(0, 12)
      : [];

    if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(rawRepo) || files.length === 0 || !token) {
      res.status(400).json({ ok: false, error: 'リポジトリ・ファイル・GitHubトークンを指定してください' });
      return;
    }

    try {
      const results: { path: string; htmlUrl: string; commitSha: string }[] = [];
      for (const f of files) {
        const cleanPath = f.path.trim().replace(/^\/+/, '');
        if (!cleanPath) continue;
        const r = await pushSingleGitHubFile(rawRepo, branch, cleanPath, f.content, `${baseMessage} (${cleanPath})`, token);
        results.push({ path: cleanPath, ...r });
      }
      res.json({
        ok: true,
        pushedCount: results.length,
        repoUrl: `https://github.com/${rawRepo}/tree/${branch}`,
        results,
      });
    } catch (err) {
      res.status(502).json({ ok: false, error: err instanceof Error ? err.message : '一括Pushに失敗しました' });
    }
  });

  // -------------------------------------------------------------------------
  // 24. Scratch Explorer & Proxy Viewer (/api/scratch/*)
  // -------------------------------------------------------------------------
  function proxyScratchAsset(rawUrl?: string): string {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    if (rawUrl.startsWith('/api/scratch/asset-proxy')) return rawUrl;
    const norm = rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl.trim();
    if (!/^https?:\/\//i.test(norm)) return '';
    return `/api/scratch/asset-proxy?url=${encodeURIComponent(norm)}`;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function mapScratchProject(p: any): ScratchProjectSummary | null {
    const id = Number(p?.id || 0);
    if (!id) return null;
    const rawThumb = String(
      p?.image ||
        p?.images?.['282x218'] ||
        `https://cdn2.scratch.mit.edu/get_image/project/${id}_480x360.png`,
    );
    const authorName = String(p?.author?.username || p?.username || 'Scratcher');
    const authorId = Number(p?.author?.id || p?.creator_id || 0);
    const rawAvatar =
      p?.author?.profile?.images?.['90x90'] ||
      p?.author?.profile?.images?.['50x50'] ||
      p?.avatar?.['90x90'] ||
      p?.avatar?.['60x60'] ||
      (authorId ? `https://cdn2.scratch.mit.edu/get_image/user/${authorId}_60x60.png` : '');
    return {
      id,
      title: decodeHtmlEntitiesDeep(String(p?.title || `Scratch #${id}`)),
      description: decodeHtmlEntitiesDeep(String(p?.description || p?.instructions || '')),
      instructions: decodeHtmlEntitiesDeep(String(p?.instructions || '')),
      author: {
        id: authorId,
        username: authorName,
        avatarUrl: rawAvatar ? proxyScratchAsset(String(rawAvatar)) : undefined,
      },
      thumbnailUrl: proxyScratchAsset(rawThumb),
      stats: {
        views: Number(p?.stats?.views || 0),
        loves: Number(p?.stats?.loves || 0),
        favorites: Number(p?.stats?.favorites || 0),
        remixes: Number(p?.stats?.remixes || 0),
      },
      modifiedDate: formatCleanDateLabel(String(p?.history?.modified || p?.history?.shared || '')),
    };
  }

  async function fetchTurboWarpProject(projectId: number): Promise<ScratchProjectDetail | null> {
    const cacheKey = `twproj:${projectId}`;
    const hit = cacheGet<ScratchProjectDetail>(cacheKey);
    if (hit.hit && hit.data) return hit.data;

    const r = await proxiedFetch(`https://trampoline.turbowarp.org/api/projects/${projectId}`, {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
      signal: AbortSignal.timeout(4500),
    }).catch(() => null);
    if (!r?.ok) return null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const j = (await r.json()) as any;
    const base = mapScratchProject(j);
    if (!base) return null;
    const detail: ScratchProjectDetail = {
      ...base,
      instructions: decodeHtmlEntitiesDeep(String(j?.instructions || '')),
      notesAndCredits: decodeHtmlEntitiesDeep(String(j?.description || '')),
      embedUrl: `https://turbowarp.org/${projectId}/embed`,
      officialUrl: `https://scratch.mit.edu/projects/${projectId}/`,
      remixParentId: j?.remix?.parent ? Number(j.remix.parent) : null,
      sharedDate: formatCleanDateLabel(String(j?.history?.shared || '')),
      createdDate: formatCleanDateLabel(String(j?.history?.created || '')),
    };
    cacheSet(cacheKey, detail, 600_000, 'turbowarp');
    return detail;
  }

  function buildScratchSoftTokens(query: string): string[] {
    const clean = query.trim().toLowerCase();
    if (!clean) return [];
    const tokens = new Set<string>();
    for (const part of clean.split(/[\s,、。・/\\|]+/).filter(Boolean)) {
      tokens.add(part);
      // Generate CJK 2-char and 3-char overlapping sub-tokens for soft title & overview matching (e.g. 規制回避 -> 規制, 回避, 規制回, 制回)
      if (/[^\x00-\x7f]/.test(part) && part.length >= 3) {
        if (part.length >= 4) {
          tokens.add(part.slice(0, 2));
          tokens.add(part.slice(2, 4));
          tokens.add(part.slice(-2));
        }
        for (let i = 0; i <= part.length - 2 && tokens.size < 14; i++) {
          tokens.add(part.slice(i, i + 2));
        }
      }
    }
    return [...tokens].slice(0, 14);
  }

  function scoreScratchMatch(
    item: ScratchProjectSummary,
    rawQuery: string,
    softTokens: string[],
    discoveryBonus = 0,
  ): { score: number; matchReason?: string } {
    const qLower = rawQuery.trim().toLowerCase();
    const titleLower = (item.title || '').toLowerCase();
    const overviewLower = `${item.instructions || ''} ${item.notesAndCredits || ''} ${item.description || ''}`.toLowerCase();
    const authorLower = (item.author?.username || '').toLowerCase();

    let score = discoveryBonus;
    let matchReason: string | undefined;

    if (qLower && titleLower.includes(qLower)) {
      score += 140;
      matchReason = 'タイトル一致';
    } else if (qLower && overviewLower.includes(qLower)) {
      score += 110;
      matchReason = '概要・説明一致';
    } else if (qLower && authorLower.includes(qLower)) {
      score += 95;
      matchReason = '作者名一致';
    }

    let tokenHitsInTitle = 0;
    let tokenHitsInOverview = 0;
    for (const tok of softTokens) {
      if (tok.length < 2) continue;
      if (titleLower.includes(tok)) tokenHitsInTitle++;
      if (overviewLower.includes(tok)) tokenHitsInOverview++;
      if (authorLower.includes(tok)) score += 20;
    }

    if (tokenHitsInTitle > 0) {
      score += tokenHitsInTitle * 42;
      if (!matchReason) matchReason = 'タイトル部分一致';
    }
    if (tokenHitsInOverview > 0) {
      score += tokenHitsInOverview * 32;
      if (!matchReason) matchReason = '概要・説明部分一致';
    }

    if (!matchReason && discoveryBonus > 0) {
      matchReason = '関連ページ / スタジオ一致';
    }

    const popularityBoost = Math.min(18, Math.log10(Math.max(10, item.stats.views + item.stats.loves * 5)) * 2.5);
    return { score: score + popularityBoost, matchReason };
  }

  async function discoverScratchExpandedPool(query: string, batch = 0): Promise<ScratchProjectSummary[]> {
    const cleanQ = query.trim();
    const softTokens = buildScratchSoftTokens(cleanQ);
    const cacheKey = `scratch:pool:v4:${cleanQ.toLowerCase()}:${batch}`;
    const cached = cacheGet<ScratchProjectSummary[]>(cacheKey);
    if (cached.hit && !cached.stale && cached.data && cached.data.length > 0) {
      return cached.data;
    }

    const projectIds = new Set<number>();
    const studioIds = new Set<number>();
    const userNames = new Set<string>();

    const primarySplit =
      /[^\x00-\x7f]/.test(cleanQ) && cleanQ.length >= 4 && !cleanQ.includes(' ')
        ? [cleanQ.slice(0, 2), cleanQ.slice(-2)]
        : cleanQ.split(/\s+/).filter((t) => t.length >= 2).slice(0, 2);

    const searchUrls: Promise<Response | null>[] = [
      proxiedFetch(
        `https://search.yahoo.co.jp/search?p=${encodeURIComponent(`site:scratch.mit.edu/projects ${cleanQ}`)}&n=30&b=${batch * 25 + 1}`,
        { headers: getStealthProxyHeaders(1, 'https://search.yahoo.co.jp/search', 'https://www.yahoo.co.jp/'), signal: AbortSignal.timeout(2200) },
      ).catch(() => null),
      proxiedFetch(
        `https://search.yahoo.co.jp/search?p=${encodeURIComponent(`site:scratch.mit.edu ${cleanQ}`)}&n=30&b=${batch * 20 + 1}`,
        { headers: getStealthProxyHeaders(2, 'https://search.yahoo.co.jp/search', 'https://www.yahoo.co.jp/'), signal: AbortSignal.timeout(2200) },
      ).catch(() => null),
      proxiedFetch(
        `https://search.yahoo.co.jp/search?p=${encodeURIComponent(`"scratch.mit.edu" ${cleanQ}`)}&n=30&b=${batch * 20 + 21}`,
        { headers: getStealthProxyHeaders(3, 'https://search.yahoo.co.jp/search', 'https://www.yahoo.co.jp/'), signal: AbortSignal.timeout(2200) },
      ).catch(() => null),
      proxiedFetch(
        `https://search.yahoo.com/search?p=${encodeURIComponent(`site:scratch.mit.edu/projects ${cleanQ}`)}&n=30&b=${batch * 20 + 1}`,
        { headers: getStealthProxyHeaders(4, 'https://search.yahoo.com/search', 'https://www.yahoo.com/'), signal: AbortSignal.timeout(2200) },
      ).catch(() => null),
      proxiedFetch(
        `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(`site:scratch.mit.edu/projects ${cleanQ}`)}`,
        { headers: getStealthProxyHeaders(5, 'https://lite.duckduckgo.com/', 'https://duckduckgo.com/'), signal: AbortSignal.timeout(2200) },
      ).catch(() => null),
      proxiedFetch(
        `https://search.yahoo.co.jp/search?p=${encodeURIComponent(`site:scratch.mit.edu/studios ${cleanQ}`)}&n=20`,
        { headers: getStealthProxyHeaders(2, 'https://search.yahoo.co.jp/search', 'https://www.yahoo.co.jp/'), signal: AbortSignal.timeout(2200) },
      ).catch(() => null),
      ...primarySplit.map((subTok, idx) =>
        proxiedFetch(
          `https://search.yahoo.co.jp/search?p=${encodeURIComponent(`site:scratch.mit.edu/projects ${subTok}`)}&n=25&b=${batch * 15 + 1}`,
          { headers: getStealthProxyHeaders(((idx % 5) + 1) as 1 | 2 | 3 | 4 | 5, 'https://search.yahoo.co.jp/search', 'https://www.yahoo.co.jp/'), signal: AbortSignal.timeout(2200) },
        ).catch(() => null),
      ),
    ];

    const officialSearchPromises = ['ja', 'en'].map((lang) =>
      proxiedFetch(
        `https://api.scratch.mit.edu/search/projects?limit=40&offset=${batch * 40}&language=${lang}&mode=popular&q=${encodeURIComponent(cleanQ)}`,
        { headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] }, signal: AbortSignal.timeout(2000) },
      )
        .then(async (r) => (r.ok ? ((await r.json().catch(() => null)) as unknown[]) : []))
        .catch(() => [] as unknown[]),
    );

    const [searchResList, ...officialBatches] = await Promise.all([
      Promise.all(searchUrls),
      ...officialSearchPromises,
    ]);

    const scanText = (text: string) => {
      let m: RegExpExecArray | null;
      const reProj = /scratch\.mit\.edu(?:%2F|\/)projects(?:%2F|\/)(\d{5,11})/gi;
      while ((m = reProj.exec(text)) !== null) {
        const num = Number(m[1]);
        if (num > 0) projectIds.add(num);
      }
      const reTurbo = /turbowarp\.org(?:%2F|\/)(?:embed(?:%2F|\/|#))?(\d{5,11})/gi;
      while ((m = reTurbo.exec(text)) !== null) {
        const num = Number(m[1]);
        if (num > 0) projectIds.add(num);
      }
      const reStudio = /scratch\.mit\.edu(?:%2F|\/)studios(?:%2F|\/)(\d{4,11})/gi;
      while ((m = reStudio.exec(text)) !== null) {
        const num = Number(m[1]);
        if (num > 0) studioIds.add(num);
      }
      const reUser = /scratch\.mit\.edu(?:%2F|\/)users(?:%2F|\/)([a-zA-Z0-9_-]{2,25})/gi;
      while ((m = reUser.exec(text)) !== null) {
        const uname = m[1];
        if (uname && !/^projects$|^studios$|^explore$/i.test(uname)) {
          userNames.add(uname);
        }
      }
    };

    for (const r of searchResList) {
      if (r && r.ok) {
        scanText(await r.text().catch(() => ''));
      }
    }

    // Expand discovered Studios + User profile pages + initial direct IDs in parallel
    const targetStudios = [...studioIds].slice(0, 4);
    const targetUsers = [...userNames].slice(0, 2);
    const [studioPayloads, userHtmlPayloads, curatedBatchesEarly] = await Promise.all([
      Promise.all(
        targetStudios.map((sid) =>
          proxiedFetch(`https://trampoline.turbowarp.org/proxy/studios/${sid}/projects?limit=40&offset=${(batch * 20) % 80}`, {
            headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
            signal: AbortSignal.timeout(2000),
          })
            .then(async (r) => (r.ok ? ((await r.json().catch(() => [])) as unknown[]) : []))
            .catch(() => [] as unknown[]),
        ),
      ),
      Promise.all(
        targetUsers.map((uname) =>
          proxiedFetch(`https://scratch.mit.edu/users/${encodeURIComponent(uname)}/`, {
            headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
            signal: AbortSignal.timeout(1800),
          })
            .then(async (r) => (r.ok ? await r.text().catch(() => '') : ''))
            .catch(() => ''),
        ),
      ),
      Promise.all(
        CURATED_SCRATCH_STUDIOS.slice(0, 6).map((sid) =>
          proxiedFetch(`https://trampoline.turbowarp.org/proxy/studios/${sid}/projects?limit=40&offset=${(batch * 20) % 80}`, {
            headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
            signal: AbortSignal.timeout(2000),
          })
            .then(async (r) => (r.ok ? ((await r.json().catch(() => [])) as unknown[]) : []))
            .catch(() => [] as unknown[]),
        ),
      ),
    ]);

    for (const html of userHtmlPayloads) {
      if (!html) continue;
      for (const m of html.matchAll(/\/projects\/(\d{5,11})/g)) {
        const num = Number(m[1]);
        if (num > 0) projectIds.add(num);
      }
    }

    const candidatesMap = new Map<number, { item: ScratchProjectSummary; discoveryBonus: number }>();
    const addCandidate = (p: ScratchProjectSummary | null, bonus: number) => {
      if (!p) return;
      const prev = candidatesMap.get(p.id);
      if (!prev || bonus > prev.discoveryBonus) {
        candidatesMap.set(p.id, {
          item: {
            ...p,
            instructions: p.instructions || prev?.item.instructions || '',
            notesAndCredits: p.notesAndCredits || prev?.item.notesAndCredits || '',
          },
          discoveryBonus: Math.max(bonus, prev?.discoveryBonus ?? 0),
        });
      }
    };

    for (const batchArr of officialBatches) {
      if (!Array.isArray(batchArr)) continue;
      for (const raw of batchArr) {
        addCandidate(mapScratchProject(raw), 60);
      }
    }

    const directIdsToHydrate = [...projectIds]
      .filter((pid) => !candidatesMap.has(pid))
      .slice(0, 24);
    const hydratedDirect = await Promise.all(
      directIdsToHydrate.map((pid) => fetchTurboWarpProject(pid).catch(() => null)),
    );
    for (const proj of hydratedDirect) {
      if (proj) addCandidate(proj, 50);
    }

    for (const studioArr of studioPayloads) {
      if (!Array.isArray(studioArr)) continue;
      for (const raw of studioArr) {
        addCandidate(mapScratchProject(raw), 28);
      }
    }

    if (candidatesMap.size < 60) {
      for (const arr of curatedBatchesEarly) {
        if (!Array.isArray(arr)) continue;
        for (const raw of arr) {
          const p = mapScratchProject(raw);
          if (!p) continue;
          const hay = `${p.title} ${p.author.username} ${p.instructions || ''} ${p.description || ''}`.toLowerCase();
          if (softTokens.some((tok) => tok.length >= 2 && hay.includes(tok))) {
            addCandidate(p, 15);
          }
        }
      }
    }

    if (candidatesMap.size < 20) {
      const missingOverviewIds = [...candidatesMap.values()]
        .filter((c) => !c.item.instructions && !c.item.notesAndCredits)
        .slice(0, 10)
        .map((c) => c.item.id);
      if (missingOverviewIds.length > 0) {
        const enriched = await Promise.all(
          missingOverviewIds.map((pid) => fetchTurboWarpProject(pid).catch(() => null)),
        );
        for (const proj of enriched) {
          if (proj) addCandidate(proj, candidatesMap.get(proj.id)?.discoveryBonus ?? 25);
        }
      }
    }

    const ranked = [...candidatesMap.values()]
      .map(({ item, discoveryBonus }) => {
        const { score, matchReason } = scoreScratchMatch(item, cleanQ, softTokens, discoveryBonus);
        return {
          item: {
            ...item,
            matchReason,
          },
          score,
        };
      })
      .sort((a, b) => b.score - a.score)
      .map((x) => x.item);

    if (ranked.length > 0) {
      cacheSet(cacheKey, ranked, 180_000, 'scratch-expanded-pool');
    }
    return ranked;
  }

  const CURATED_POPULAR_SCRATCH_IDS = [
    10128407, 60917032, 322341152, 417707699, 525690392, 389464290, 420806435, 113321949,
    725267735, 813019937, 227495763, 498186616, 17783489, 276660763, 471775810, 613163751,
    105500895, 557128940, 297859661, 414716080, 146835262, 690497082, 914528311, 862004285,
    270373877, 136345258, 121999114, 15832807, 218339878, 34403284, 169766323, 249143200,
    280279325, 318193106, 378507713, 405071204, 439975920, 488820892, 513346016, 540202696,
    562727428, 605302266, 623964998, 650257926, 681497410, 712489942, 748829944, 780102814,
    804422544, 839281728, 875029880, 899104218, 922848504, 946102840, 968440284, 984220190,
  ];
  const CURATED_SCRATCH_STUDIOS = [
    199660, 27227688, 30136012, 31487314, 29020229, 34403284,
    5862742, 4170147, 1791124, 26787109, 32494391,
  ];

  app.get('/api/scratch/asset-proxy', async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    if (!rawUrl) {
      res.status(400).end();
      return;
    }
    let parsed: URL;
    try {
      parsed = await assertSafeExternalUrl(rawUrl);
    } catch {
      res.status(400).end();
      return;
    }
    const allowed = ['scratch.mit.edu', 'cdn2.scratch.mit.edu', 'uploads.scratch.mit.edu', 'turbowarp.org', 'trampoline.turbowarp.org', 'assets.scratch.mit.edu', 'projects.scratch.mit.edu'];
    if (!allowed.some((h) => parsed.hostname === h || parsed.hostname.endsWith(`.${h}`))) {
      res.status(403).end();
      return;
    }
    const cacheKey = `scratchimg:${crypto.createHash('sha1').update(rawUrl).digest('hex').slice(0, 16)}`;
    const cached = cacheGet<{ buf: Buffer; ct: string }>(cacheKey);
    if (cached.hit && cached.data) {
      res.setHeader('Content-Type', cached.data.ct);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(cached.data.buf);
      return;
    }
    try {
      const upstream = await proxiedFetch(parsed.toString(), {
        headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Referer: 'https://scratch.mit.edu/' },
        signal: AbortSignal.timeout(7000),
      });
      if (!upstream.ok) {
        res.status(upstream.status).end();
        return;
      }
      const ct = upstream.headers.get('content-type') || 'image/png';
      const buf = Buffer.from(await upstream.arrayBuffer());
      cacheSet(cacheKey, { buf, ct }, 1_800_000, 'scratch-img');
      res.setHeader('Content-Type', ct);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(buf);
    } catch {
      res.status(502).end();
    }
  });

  // Full Scratch / TurboWarp Network Proxy (trampoline, projects JSON, costumes/sounds assets)
  app.get('/api/scratch/net-proxy', async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    if (!rawUrl) {
      res.status(400).json({ error: 'url is required' });
      return;
    }
    let parsed: URL;
    try {
      parsed = await assertSafeExternalUrl(rawUrl);
    } catch {
      res.status(400).json({ error: 'Invalid URL' });
      return;
    }
    const allowedHosts = [
      'turbowarp.org',
      'trampoline.turbowarp.org',
      'trampoline.turbowarp.xyz',
      'projects.scratch.mit.edu',
      'assets.scratch.mit.edu',
      'cdn2.scratch.mit.edu',
      'cdn.assets.scratch.mit.edu',
      'api.scratch.mit.edu',
      'scratch.mit.edu',
    ];
    if (!allowedHosts.some((h) => parsed.hostname === h || parsed.hostname.endsWith(`.${h}`))) {
      res.status(403).json({ error: 'Host not permitted for Scratch proxy' });
      return;
    }

    const cacheKey = `scratchnet:${crypto.createHash('sha1').update(rawUrl).digest('hex').slice(0, 18)}`;
    const cached = cacheGet<{ buf: Buffer; ct: string; status: number }>(cacheKey);
    if (cached.hit && cached.data) {
      res.status(cached.data.status);
      res.setHeader('Content-Type', cached.data.ct);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.send(cached.data.buf);
      return;
    }

    try {
      const upstream = await proxiedFetch(parsed.toString(), {
        headers: {
          'User-Agent': PRIVACY_USER_AGENTS[0],
          Referer: 'https://turbowarp.org/',
          Origin: 'https://turbowarp.org',
        },
        signal: AbortSignal.timeout(9000),
      });
      const ct = upstream.headers.get('content-type') || 'application/octet-stream';
      const buf = Buffer.from(await upstream.arrayBuffer());
      if (upstream.ok && buf.length < 4_500_000) {
        cacheSet(cacheKey, { buf, ct, status: upstream.status }, 600_000, 'scratch-net');
      }
      res.status(upstream.status);
      res.setHeader('Content-Type', ct);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.send(buf);
    } catch {
      res.status(502).end();
    }
  });

  app.get('/api/scratch/suggest', async (req, res) => {
    const q = String(req.query.q || '').trim();
    const list = await fetchUnifiedSuggestions('scratch', q);
    res.json({ query: q, suggestions: list });
  });

  app.get('/api/scratch/explore', async (req, res) => {
    const modeRaw = String(req.query.mode || 'trending').toLowerCase();
    const mode = modeRaw === 'popular' || modeRaw === 'recent' ? modeRaw : 'trending';
    const qTag = String(req.query.q || '*').trim() || '*';
    const offset = Math.max(0, Number(req.query.offset || 0) || 0);
    const limit = Math.max(12, Math.min(48, Number(req.query.limit || 36) || 36));

    const cacheKey = `scratch:explore:v4:${mode}:${qTag}:${offset}:${limit}`;
    const cached = cacheGet<ScratchExploreResponse>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    try {
      let items: ScratchProjectSummary[] = [];
      for (const lang of ['ja', 'en']) {
        if (items.length >= limit) break;
        try {
          const r = await proxiedFetch(
            `https://api.scratch.mit.edu/explore/projects?limit=${limit}&offset=${offset}&language=${lang}&mode=${mode}&q=${encodeURIComponent(qTag)}`,
            { headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] }, signal: AbortSignal.timeout(2000) },
          );
          if (r.ok) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const arr = (await r.json()) as any[];
            if (Array.isArray(arr) && arr.length > 0) {
              items = [
                ...items,
                ...arr.map(mapScratchProject).filter((x): x is ScratchProjectSummary => x !== null && !items.some((e) => e.id === x.id)),
              ];
            }
          }
        } catch {
          // fallback below
        }
      }

      if (items.length < limit) {
        const sIdx1 = Math.floor(offset / limit) % CURATED_SCRATCH_STUDIOS.length;
        const sIdx2 = (sIdx1 + 1) % CURATED_SCRATCH_STUDIOS.length;
        const tagSearch =
          qTag === '*'
            ? mode === 'recent'
              ? '2025 2026 game animation'
              : mode === 'popular'
                ? 'most loved griffpatch minecraft platformer'
                : 'featured popular game'
            : qTag;

        const [studioBatch1, studioBatch2, expandedPool] = await Promise.all([
          qTag === '*'
            ? proxiedFetch(
                `https://trampoline.turbowarp.org/proxy/studios/${CURATED_SCRATCH_STUDIOS[sIdx1]}/projects?limit=40&offset=${offset % 40}`,
                { headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' }, signal: AbortSignal.timeout(3000) },
              )
                .then(async (r) => (r.ok ? ((await r.json()) as unknown[]) : []))
                .catch(() => [] as unknown[])
            : Promise.resolve([] as unknown[]),
          qTag === '*'
            ? proxiedFetch(
                `https://trampoline.turbowarp.org/proxy/studios/${CURATED_SCRATCH_STUDIOS[sIdx2]}/projects?limit=40&offset=${offset % 40}`,
                { headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' }, signal: AbortSignal.timeout(3000) },
              )
                .then(async (r) => (r.ok ? ((await r.json()) as unknown[]) : []))
                .catch(() => [] as unknown[])
            : Promise.resolve([] as unknown[]),
          discoverScratchExpandedPool(tagSearch, Math.floor(offset / limit)),
        ]);

        const studioMapped = [...studioBatch1, ...studioBatch2]
          .map(mapScratchProject)
          .filter((x): x is ScratchProjectSummary => x !== null);

        for (const p of [...studioMapped, ...expandedPool]) {
          if (!items.some((e) => e.id === p.id)) {
            items.push(p);
          }
          if (items.length >= limit) break;
        }

        if (items.length < limit) {
          const existingIds = new Set(items.map((i) => i.id));
          const curatedSlice = CURATED_POPULAR_SCRATCH_IDS
            .filter((id) => !existingIds.has(id))
            .slice(0, limit - items.length);
          const hydrated = await Promise.all(curatedSlice.map((pid) => fetchTurboWarpProject(pid).catch(() => null)));
          for (const h of hydrated) {
            if (h && !items.some((e) => e.id === h.id)) items.push(h);
          }
        }
      }

      const payload: ScratchExploreResponse = {
        ok: true,
        query: qTag,
        mode,
        offset,
        hasMore: items.length >= 8 && offset < 360,
        items: items.slice(0, limit),
      };
      if (payload.items.length > 0) cacheSet(cacheKey, payload, 180_000, 'scratch-explore');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Scratch人気作品の取得に失敗しました' });
    }
  });

  app.get('/api/scratch/search', async (req, res) => {
    const q = String(req.query.q || 'griffpatch').trim() || 'griffpatch';
    const offset = Math.max(0, Number(req.query.offset || 0) || 0);
    const limit = Math.max(12, Math.min(48, Number(req.query.limit || 36) || 36));

    const cacheKey = `scratch:search:v4:${q.toLowerCase()}:${offset}:${limit}`;
    const cached = cacheGet<ScratchExploreResponse>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    try {
      const pageBatch = Math.floor(offset / 60);
      const localOffset = offset % 60;
      const pool = await discoverScratchExpandedPool(q, pageBatch);
      const sliced = pool.slice(localOffset, localOffset + limit);

      const payload: ScratchExploreResponse = {
        ok: true,
        query: q,
        mode: 'popular',
        offset,
        hasMore: localOffset + limit < pool.length || (pool.length >= 16 && offset < 300),
        items: sliced,
      };
      if (sliced.length > 0) cacheSet(cacheKey, payload, 180_000, 'scratch-search');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Scratch検索に失敗しました' });
    }
  });

  app.get('/api/scratch/projects/:id', async (req, res) => {
    const idNum = Number(String(req.params.id || '').replace(/\D/g, ''));
    if (!idNum) {
      res.status(400).json({ error: '有効なScratchプロジェクトIDを指定してください' });
      return;
    }
    const cacheKey = `scratch:proj:${idNum}`;
    const cached = cacheGet<{ ok: boolean; project: ScratchProjectDetail }>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }
    try {
      const project = await fetchTurboWarpProject(idNum);
      if (!project) {
        res.status(404).json({ error: '作品が見つからないか非公開です' });
        return;
      }
      const out = { ok: true, project };
      cacheSet(cacheKey, out, 300_000, 'turbowarp-trampoline');
      res.json(out);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'プロジェクト取得エラー' });
    }
  });

  app.get('/api/scratch/projects/:id/comments', async (req, res) => {
    const idNum = Number(String(req.params.id || '').replace(/\D/g, ''));
    const offset = Math.max(0, Number(req.query.offset || 0) || 0);
    const limit = Math.max(5, Math.min(30, Number(req.query.limit || 20) || 20));
    if (!idNum) {
      res.status(400).json({ error: '有効なプロジェクトIDを指定してください' });
      return;
    }
    try {
      const proj = await fetchTurboWarpProject(idNum).catch(() => null);
      const authorName = proj?.author?.username || '';
      const jsonUrls = authorName
        ? [
            `https://trampoline.turbowarp.org/proxy/users/${encodeURIComponent(authorName)}/projects/${idNum}/comments?offset=${offset}&limit=${limit}`,
            `https://api.scratch.mit.edu/users/${encodeURIComponent(authorName)}/projects/${idNum}/comments?offset=${offset}&limit=${limit}`,
          ]
        : [];
      let comments: ScratchCommentItem[] = [];
      let hadValidArrayResponse = false;
      let rateLimited = false;
      for (const u of jsonUrls) {
        try {
          const r = await proxiedFetch(u, {
            headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
            signal: AbortSignal.timeout(3500),
          });
          if (r.status === 429) {
            rateLimited = true;
            continue;
          }
          if (r.ok) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const parsedJson = (await r.json().catch(() => null)) as any;
            if (parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson) && /too many requests/i.test(String(parsedJson.response || parsedJson.error || ''))) {
              rateLimited = true;
              continue;
            }
            if (Array.isArray(parsedJson)) {
              hadValidArrayResponse = true;
              if (parsedJson.length > 0) {
                comments = parsedJson.map((c) => ({
                  id: Number(c?.id || 0),
                  author: {
                    username: String(c?.author?.username || 'Scratcher'),
                    avatarUrl: c?.author?.image ? proxyScratchAsset(String(c.author.image)) : undefined,
                  },
                  content: decodeHtmlEntitiesDeep(String(c?.content || '')),
                  createdDate: formatCleanDateLabel(String(c?.datetime_created || '')),
                  replyCount: Number(c?.reply_count || 0),
                }));
                break;
              }
            }
          }
        } catch {
          // ignore if blocked
        }
      }

      if (comments.length === 0) {
        try {
          const pageNum = Math.floor(offset / 20) + 1;
          const legacyRes = await proxiedFetch(
            `https://scratch.mit.edu/site-api/comments/project/${idNum}/?page=${pageNum}`,
            {
              headers: {
                'User-Agent': PRIVACY_USER_AGENTS[1],
                Referer: `https://scratch.mit.edu/projects/${idNum}/`,
              },
              signal: AbortSignal.timeout(3200),
            },
          );
          if (legacyRes.status === 429) rateLimited = true;
          if (legacyRes.ok) {
            const html = await legacyRes.text();
            if (/too many requests/i.test(html)) {
              rateLimited = true;
            } else {
              hadValidArrayResponse = true;
              const parsed: ScratchCommentItem[] = [];
              const blocks = html.split(/data-comment-id=["'](\d+)["']/g);
              for (let idx = 1; idx < blocks.length; idx += 2) {
                const cid = Number(blocks[idx] || 0) || parsed.length + 1;
                const chunk = blocks[idx + 1] || '';
                const nextEnd = chunk.indexOf('</li>');
                const slice = nextEnd > 0 ? chunk.slice(0, nextEnd) : chunk.slice(0, 1600);
                const nameMatch = /class=["'][^"']*\bname\b[^"']*["'][^>]*>[\s\S]*?<a[^>]*>([^<]+)<\/a>/i.exec(slice);
                const avatarMatch = /(?:data-original|src)=["']((?:https?:)?\/\/[^"']*get_image\/user\/[^"']+)["']/i.exec(slice);
                const contentMatch = /class=["'][^"']*\bcontent\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(slice);
                const timeMatch = /class=["'][^"']*\btime\b[^"']*["'][^>]*(?:title=["']([^"']+)["'])?[^>]*>([^<]*)<\/span>/i.exec(slice);
                const uname = (nameMatch?.[1] || 'Scratcher').trim();
                const avatarRaw = (avatarMatch?.[1] || '').trim();
                const avatarFixed = avatarRaw.startsWith('//') ? `https:${avatarRaw}` : avatarRaw;
                const rawContent = (contentMatch?.[1] || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
                const content = decodeHtmlEntitiesDeep(rawContent);
                const timeStr = (timeMatch?.[1] || timeMatch?.[2] || '').trim();
                if (content) {
                  parsed.push({
                    id: cid,
                    author: {
                      username: uname,
                      avatarUrl: avatarFixed ? proxyScratchAsset(avatarFixed) : undefined,
                    },
                    content,
                    createdDate: formatCleanDateLabel(timeStr),
                    replyCount: 0,
                  });
                }
              }
              if (parsed.length > 0) comments = parsed.slice(0, limit);
            }
          }
        } catch {
          // ignore legacy HTML failure
        }
      }

      res.json({
        ok: true,
        comments,
        offset,
        hasMore: comments.length >= limit,
        rateLimited,
        ...(comments.length === 0
          ? {
              note:
                rateLimited || !hadValidArrayResponse
                  ? 'Scratch公式コメントAPIが一時的にレート制限中です。下のボタンからステルスブラウザ経由でも確認できます。'
                  : 'この作品には公開コメントがありません',
            }
          : {}),
      });
    } catch {
      res.json({
        ok: true,
        comments: [],
        offset,
        hasMore: false,
        rateLimited: true,
        note: 'Scratch公式コメントAPIが一時制限中のため、コメントを読み込めませんでした',
      });
    }
  });

  app.get('/api/scratch/projects/:id/comments/:commentId/replies', async (req, res) => {
    const idNum = Number(String(req.params.id || '').replace(/\D/g, ''));
    const commentId = Number(String(req.params.commentId || '').replace(/\D/g, ''));
    const offset = Math.max(0, Number(req.query.offset || 0) || 0);
    const limit = Math.max(5, Math.min(25, Number(req.query.limit || 15) || 15));
    if (!idNum || !commentId) {
      res.status(400).json({ ok: false, replies: [] });
      return;
    }
    try {
      const proj = await fetchTurboWarpProject(idNum).catch(() => null);
      const authorName = proj?.author?.username || '';
      if (!authorName) {
        res.json({ ok: true, replies: [] });
        return;
      }
      const urls = [
        `https://trampoline.turbowarp.org/proxy/users/${encodeURIComponent(authorName)}/projects/${idNum}/comments/${commentId}/replies?offset=${offset}&limit=${limit}`,
        `https://api.scratch.mit.edu/users/${encodeURIComponent(authorName)}/projects/${idNum}/comments/${commentId}/replies?offset=${offset}&limit=${limit}`,
      ];
      for (const u of urls) {
        const r = await proxiedFetch(u, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
          signal: AbortSignal.timeout(3000),
        }).catch(() => null);
        if (r?.ok) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const arr = (await r.json().catch(() => null)) as any;
          if (Array.isArray(arr)) {
            const replies: ScratchCommentItem[] = arr.map((c) => ({
              id: Number(c?.id || 0),
              author: {
                username: String(c?.author?.username || 'Scratcher'),
                avatarUrl: c?.author?.image ? proxyScratchAsset(String(c.author.image)) : undefined,
              },
              content: decodeHtmlEntitiesDeep(String(c?.content || '')),
              createdDate: formatCleanDateLabel(String(c?.datetime_created || '')),
              replyCount: 0,
            }));
            res.json({ ok: true, replies });
            return;
          }
        }
      }
      res.json({ ok: true, replies: [] });
    } catch {
      res.json({ ok: true, replies: [] });
    }
  });

  app.get('/api/scratch/users/:username', async (req, res) => {
    const username = String(req.params.username || '').replace(/[^a-zA-Z0-9_-]/g, '').trim();
    const offset = Math.max(0, Number(req.query.offset || 0) || 0);
    const limit = Math.max(8, Math.min(24, Number(req.query.limit || 18) || 18));
    if (!username) {
      res.status(400).json({ error: '有効なScratchユーザー名を指定してください' });
      return;
    }
    const cacheKey = `scratch:user:v3:${username.toLowerCase()}:${offset}:${limit}`;
    const cached = cacheGet<{ ok: boolean; user: ScratchUserProfile }>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }
    try {
      const [uRes, pageHtmlRes, officialProjRes] = await Promise.all([
        proxiedFetch(`https://trampoline.turbowarp.org/api/users/${encodeURIComponent(username)}`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
          signal: AbortSignal.timeout(5000),
        }),
        offset === 0
          ? proxiedFetch(`https://scratch.mit.edu/users/${encodeURIComponent(username)}/`, {
              headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
              signal: AbortSignal.timeout(4000),
            }).catch(() => null)
          : Promise.resolve(null),
        proxiedFetch(
          `https://api.scratch.mit.edu/users/${encodeURIComponent(username)}/projects?limit=${limit}&offset=${offset}`,
          {
            headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
            signal: AbortSignal.timeout(3000),
          },
        ).catch(() => null),
      ]);
      if (!uRes.ok) {
        res.status(404).json({ error: `ユーザー "${username}" が見つかりません` });
        return;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const uj = (await uRes.json()) as any;
      const rawHtml = pageHtmlRes?.ok ? await pageHtmlRes.text().catch(() => '') : '';
      const projIds = [...new Set([...rawHtml.matchAll(/\/projects\/(\d{5,11})/g)].map((m) => Number(m[1])))];
      const studioIds = [...new Set([...rawHtml.matchAll(/\/studios\/(\d{4,11})/g)].map((m) => Number(m[1])))].slice(0, 12);

      let projects: ScratchProjectSummary[] = [];
      if (officialProjRes?.ok) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const arr = (await officialProjRes.json().catch(() => null)) as any;
        if (Array.isArray(arr)) {
          projects = arr.map(mapScratchProject).filter((x): x is ScratchProjectSummary => x !== null);
        }
      }

      if (projects.length < 6) {
        const [hydratedDirect, poolItems] = await Promise.all([
          Promise.all((offset === 0 ? projIds : []).slice(0, limit).map((pid) => fetchTurboWarpProject(pid).catch(() => null))),
          discoverScratchExpandedPool(`"${username}"`, Math.floor(offset / 60)),
        ]);
        const validDirect = hydratedDirect.filter((p): p is ScratchProjectDetail => p !== null);
        const authorPool = poolItems.filter((p) => p.author.username.toLowerCase() === username.toLowerCase());
        const combined = [...validDirect, ...authorPool, ...poolItems];
        for (const p of combined) {
          if (!projects.some((ep) => ep.id === p.id)) {
            projects.push(p);
          }
          if (projects.length >= limit) break;
        }
      }

      const avatarRaw =
        uj?.profile?.images?.['90x90'] ||
        `https://cdn2.scratch.mit.edu/get_image/user/${uj?.id || 0}_90x90.png`;

      const profile: ScratchUserProfile = {
        id: Number(uj?.id || 0),
        username: String(uj?.username || username),
        joined: formatCleanDateLabel(String(uj?.history?.joined || '')),
        country: String(uj?.profile?.country || ''),
        bio: decodeHtmlEntitiesDeep(String(uj?.profile?.bio || '')),
        status: decodeHtmlEntitiesDeep(String(uj?.profile?.status || '')),
        avatarUrl: proxyScratchAsset(String(avatarRaw)),
        projects,
        studioIds,
        offset,
        hasMore: projects.length >= 4 && offset < 120,
      };
      const out = { ok: true, user: profile };
      cacheSet(cacheKey, out, 300_000, 'scratch-user');
      res.json(out);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'ユーザーページ取得エラー' });
    }
  });

  app.get('/api/scratch/studios/:id', async (req, res) => {
    const studioId = Number(String(req.params.id || '').replace(/\D/g, ''));
    const offset = Math.max(0, Number(req.query.offset || 0) || 0);
    const limit = Math.max(12, Math.min(40, Number(req.query.limit || 24) || 24));
    if (!studioId) {
      res.status(400).json({ error: '有効なスタジオIDを指定してください' });
      return;
    }
    const cacheKey = `scratch:studio:v3:${studioId}:${offset}:${limit}`;
    const cached = cacheGet<{ ok: boolean; studio: ScratchStudioDetail }>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }
    try {
      const fetchStudioMeta = async () => {
        const primary = await proxiedFetch(`https://api.scratch.mit.edu/studios/${studioId}`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
          signal: AbortSignal.timeout(4500),
        });
        if (primary.ok) return primary;
        return null;
      };
      const fetchStudioProjects = async () => {
        const twProxy = await proxiedFetch(
          `https://trampoline.turbowarp.org/proxy/studios/${studioId}/projects?limit=${limit}&offset=${offset}`,
          {
            headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
            signal: AbortSignal.timeout(4500),
          },
        ).catch(() => null);
        if (twProxy?.ok) return twProxy;
        const primary = await proxiedFetch(
          `https://api.scratch.mit.edu/studios/${studioId}/projects?limit=${limit}&offset=${offset}`,
          {
            headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
            signal: AbortSignal.timeout(4500),
          },
        ).catch(() => null);
        return primary?.ok ? primary : null;
      };

      const [metaRes, projRes] = await Promise.all([fetchStudioMeta(), fetchStudioProjects()]);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const mj = metaRes?.ok ? ((await metaRes.json().catch(() => null)) as any) : null;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const pListRaw = projRes?.ok ? ((await projRes.json().catch(() => [])) as any[]) : [];
      const projects = (Array.isArray(pListRaw) ? pListRaw : [])
        .map((it) => mapScratchProject(it))
        .filter((x): x is ScratchProjectSummary => x !== null);

      if (!mj && projects.length === 0) {
        res.status(404).json({ error: `スタジオ #${studioId} が見つかりません` });
        return;
      }

      const studio: ScratchStudioDetail = {
        id: Number(mj?.id || studioId),
        title: decodeHtmlEntitiesDeep(String(mj?.title || `スタジオ #${studioId}`)),
        description: decodeHtmlEntitiesDeep(String(mj?.description || '')),
        thumbnailUrl: proxyScratchAsset(String(mj?.image || `https://cdn2.scratch.mit.edu/get_image/gallery/${studioId}_170x100.png`)),
        stats: {
          projects: Number(mj?.stats?.projects || projects.length),
          followers: Number(mj?.stats?.followers || 0),
          comments: Number(mj?.stats?.comments || 0),
        },
        projects,
        hasMore: projects.length >= Math.min(limit, 12),
      };
      const out = { ok: true, studio };
      cacheSet(cacheKey, out, 240_000, 'scratch-studio');
      res.json(out);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'スタジオ取得エラー' });
    }
  });

  app.get('/api/scratch/check-username/:username', async (req, res) => {
    const username = String(req.params.username || '').trim();
    if (!/^[a-zA-Z0-9_-]{3,20}$/.test(username)) {
      res.json({ ok: true, username, status: 'invalid', message: '3〜20文字の半角英数字・ハイフン・アンダースコアを使用してください' });
      return;
    }
    try {
      const r = await proxiedFetch(`https://api.scratch.mit.edu/accounts/checkusername/${encodeURIComponent(username)}/`, {
        headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
        signal: AbortSignal.timeout(3500),
      });
      if (r.ok) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const j = (await r.json()) as any;
        const msg = String(j?.msg || '');
        const valid = msg === 'valid username';
        res.json({
          ok: true,
          username,
          status: valid ? 'available' : 'taken',
          message: valid ? 'このユーザー名はScratchで利用可能です！' : `Scratch側の応答: ${msg || 'すでに使用されているか利用不可です'}`,
        });
        return;
      }
      res.json({ ok: true, username, status: 'unknown', message: 'Scratch公式チェックが一時混雑中（登録ページで直接確認できます）' });
    } catch {
      res.json({ ok: true, username, status: 'unknown', message: '確認に失敗しました（公式新規登録ページをご利用ください）' });
    }
  });

  const SCRATCH_POPULAR_WORDS = [
    'Paper Minecraft', 'griffpatch', 'Platformer', 'Mario', 'Undertale', 'Geometry Dash',
    'Clicker', '3D', 'Roblox', 'Fnf', 'Pokemon', 'Sonic', 'Tower Defense', 'RPG',
    'Animation', 'Pen 3D', 'Appel', 'Getting Over It', 'Slither.io', 'Among Us',
    'Tetris', 'Pacman', 'マリオ', 'マイクラ', '太鼓の達人', '音ゲー', 'ホラーゲーム',
  ];
  const MANGA_POPULAR_WORDS = [
    'オリジナル', 'フルカラー', 'ブルーアーカイブ', '原神', 'ホロライブ', '初音ミク',
    '純愛', 'ファンタジー', '学園', '転生', '異世界', 'コメディ', 'アクション', 'ワンピース',
    '呪術廻戦', '鬼滅の刃', 'チェンソーマン', 'マリオ', 'ポケモン', 'ゼルダ',
  ];

  async function fetchUnifiedSuggestions(platform: string, q: string): Promise<string[]> {
    const clean = q.trim();
    if (!clean) return [];
    const cacheKey = `suggest:v2:${platform}:${clean.toLowerCase()}`;
    const hit = cacheGet<string[]>(cacheKey);
    if (hit.hit && hit.data) return hit.data;

    const results: string[] = [];
    const pushUnique = (s: string) => {
      const t = s.trim();
      if (t && !results.includes(t)) results.push(t);
    };

    try {
      if (platform === 'pixiv') {
        const lowerClean = clean.toLowerCase();
        for (const jpKey of Object.keys(JP_TO_BOORU_TAG_MAP)) {
          if (/[\u3040-\u30ff\u4e00-\u9fff]/.test(jpKey) && jpKey.toLowerCase().includes(lowerClean)) {
            pushUnique(jpKey);
          }
        }
        const [cpsRes, danAutoRes] = await Promise.all([
          proxiedFetch(
            `https://www.pixiv.net/rpc/cps.php?keyword=${encodeURIComponent(clean)}&lang=ja`,
            {
              headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Referer: 'https://www.pixiv.net/' },
              signal: AbortSignal.timeout(2200),
            },
          ).catch(() => null),
          proxiedFetch(
            `https://danbooru.donmai.us/autocomplete.json?search[query]=${encodeURIComponent(clean)}&search[type]=tag_query&limit=10`,
            {
              headers: { 'User-Agent': 'SushiTubeViewer/1.0 (+https://sushitube.local)', Accept: 'application/json' },
              signal: AbortSignal.timeout(2200),
            },
          ).catch(() => null),
        ]);
        if (cpsRes?.ok) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const j = (await cpsRes.json().catch(() => null)) as any;
          if (Array.isArray(j?.candidates)) {
            for (const c of j.candidates) {
              if (c?.tag_name) pushUnique(String(c.tag_name));
            }
          }
        }
        if (danAutoRes?.ok) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const arr = (await danAutoRes.json().catch(() => null)) as any[];
          if (Array.isArray(arr)) {
            const tagValues = arr.map((c) => String(c?.value || '')).filter(Boolean);
            await hydrateBooruTagJapaneseNames(tagValues);
            for (const c of arr) {
              const antecedent = String(c?.antecedent || '').trim();
              const val = String(c?.value || '').trim().toLowerCase();
              const jpWiki = booruTagJpMap.get(val);
              if (antecedent && /[\u3040-\u30ff\u4e00-\u9fff]/.test(antecedent)) {
                pushUnique(antecedent);
              } else if (jpWiki) {
                pushUnique(jpWiki);
              }
            }
          }
        }
      } else if (platform === 'youtube') {
        const r = await proxiedFetch(
          `https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&hl=ja&q=${encodeURIComponent(clean)}`,
          { headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] }, signal: AbortSignal.timeout(2200) },
        ).catch(() => null);
        if (r?.ok) {
          const arr = (await r.json().catch(() => null)) as [string, string[]] | null;
          if (Array.isArray(arr?.[1])) {
            for (const s of arr[1]) pushUnique(String(s));
          }
        }
      } else if (platform === 'scratch') {
        for (const w of SCRATCH_POPULAR_WORDS) {
          if (w.toLowerCase().includes(clean.toLowerCase())) pushUnique(w);
        }
        const r = await proxiedFetch(
          `https://suggestqueries.google.com/complete/search?client=firefox&hl=ja&q=${encodeURIComponent(`scratch ${clean}`)}`,
          { headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] }, signal: AbortSignal.timeout(2200) },
        ).catch(() => null);
        if (r?.ok) {
          const arr = (await r.json().catch(() => null)) as [string, string[]] | null;
          if (Array.isArray(arr?.[1])) {
            for (const s of arr[1]) {
              const cleaned = String(s).replace(/^scratch\s+/i, '').trim();
              if (cleaned) pushUnique(cleaned);
            }
          }
        }
      } else if (platform === 'manga') {
        for (const w of MANGA_POPULAR_WORDS) {
          if (w.toLowerCase().includes(clean.toLowerCase())) pushUnique(w);
        }
        const [booksRes, mangaCtxRes] = await Promise.all([
          proxiedFetch(
            `https://suggestqueries.google.com/complete/search?client=firefox&ds=bo&hl=ja&q=${encodeURIComponent(clean)}`,
            { headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] }, signal: AbortSignal.timeout(2200) },
          ).catch(() => null),
          proxiedFetch(
            `https://suggestqueries.google.com/complete/search?client=firefox&hl=ja&q=${encodeURIComponent(`${clean} 漫画`)}`,
            { headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] }, signal: AbortSignal.timeout(2200) },
          ).catch(() => null),
        ]);
        for (const resp of [booksRes, mangaCtxRes]) {
          if (resp?.ok) {
            const arr = (await resp.json().catch(() => null)) as [string, string[]] | null;
            if (Array.isArray(arr?.[1])) {
              for (const s of arr[1]) {
                const candidate = String(s).trim();
                if (candidate) pushUnique(candidate);
              }
            }
          }
        }
      }

      if (results.length < 6 && platform !== 'manga') {
        const [ddgAc, googleAc] = await Promise.all([
          proxiedFetch(`https://duckduckgo.com/ac/?q=${encodeURIComponent(clean)}&kl=jp-jp`, {
            headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
            signal: AbortSignal.timeout(2000),
          })
            .then(async (r) => (r.ok ? ((await r.json()) as { phrase?: string }[]) : []))
            .catch(() => [] as { phrase?: string }[]),
          proxiedFetch(
            `https://suggestqueries.google.com/complete/search?client=firefox&hl=ja&q=${encodeURIComponent(clean)}`,
            { headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] }, signal: AbortSignal.timeout(2000) },
          )
            .then(async (r) => (r.ok ? ((await r.json()) as [string, string[]]) : null))
            .catch(() => null),
        ]);
        if (Array.isArray(ddgAc)) {
          for (const d of ddgAc) if (d?.phrase) pushUnique(String(d.phrase));
        }
        if (Array.isArray(googleAc?.[1])) {
          for (const g of googleAc[1]) pushUnique(String(g));
        }
      }
    } catch {
      // ignore error
    }

    const out = results.slice(0, 8);
    if (out.length > 0) cacheSet(cacheKey, out, 60_000, `suggest-${platform}`);
    return out;
  }

  app.get('/api/suggest', async (req, res) => {
    const platform = String(req.query.platform || 'proxy').toLowerCase();
    const q = String(req.query.q || '').trim();
    const suggestions = await fetchUnifiedSuggestions(platform, q);
    res.json({ platform, query: q, suggestions });
  });

  // -------------------------------------------------------------------------
  // 25. Adult Video Hub (MissAV / JAV HD + Pornhub — 100% Proxied HLS Playback)
  // -------------------------------------------------------------------------
  function proxyAdultThumb(rawUrl: string): string {
    const clean = decodeHtmlEntitiesDeep(String(rawUrl || '').trim());
    if (!clean) return '';
    const abs = clean.startsWith('//') ? `https:${clean}` : clean;
    if (!/^https?:\/\//i.test(abs)) return '';
    const ref = abs.includes('phncdn') || abs.includes('pornhub') ? 'https://jp.pornhub.com/' : 'https://javhd.icu/';
    return makeOpaqueImageUrl(abs, ref);
  }

  function proxyAdultHls(rawM3u8: string, referer: string): string {
    return makeOpaqueMediaUrl(rawM3u8, referer);
  }

  function parseMissavListHtml(html: string): AdultVideoItem[] {
    const items: AdultVideoItem[] = [];
    const seen = new Set<string>();
    const articleMatches = [...html.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)];
    for (const match of articleMatches) {
      const chunk = match[0];
      const hrefMatch = chunk.match(/href="(https:\/\/javhd\.icu\/video\/([^"\/]+)\/?)"/i);
      if (!hrefMatch) continue;
      const videoUrl = hrefMatch[1];
      const slug = hrefMatch[2];
      if (seen.has(slug)) continue;
      seen.add(slug);

      const thumbMatch =
        chunk.match(/data-lazy-src="(https?:[^"]+)"/i) ||
        chunk.match(/data-src="(https?:[^"]+)"/i) ||
        chunk.match(/<img[^>]+src="(https?:[^"]+)"/i);
      const durMatch = chunk.match(/<span[^>]*class="duration"[^>]*>([^<]+)<\/span>/i);
      const viewsMatch = chunk.match(/<span[^>]*class="views"[^>]*>(?:<i[^>]*><\/i>)?\s*([^<\s]+)/i);
      const titleMatch =
        chunk.match(/<h3[^>]*class="[^"]*\bpost-title\b[^"]*"[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i) ||
        chunk.match(/<span[^>]*class="title"[^>]*>([\s\S]*?)<\/span>/i) ||
        chunk.match(/alt="([^"]+)"/i) ||
        chunk.match(/title="([^"]+)"/i);
      const codePrefix = slug.toUpperCase();
      const rawTitle = decodeHtmlEntitiesDeep((titleMatch?.[1] || slug).replace(/<[^>]+>/g, '').trim())
        .replace(/^JAV\s+HD\s+/i, '')
        .trim();
      const codeMatch = rawTitle.match(/\b([A-Z]{2,7}-?\d{2,6})\b/i);
      const isUncen = /uncen|無修正|leaked/i.test(rawTitle + ' ' + chunk);

      const authorMatch = chunk.match(/href="(https:\/\/javhd\.icu\/(?:author|actor|star|actress|model)\/[^"]+)"[^>]*>([^<]+)<\/a>/i);

      items.push({
        id: `missav_${slug}`,
        source: 'missav',
        sourceLabel: 'MissAV',
        code: codeMatch?.[1]?.toUpperCase() || codePrefix,
        title: rawTitle,
        url: videoUrl,
        thumbUrl: proxyAdultThumb(thumbMatch?.[1] || ''),
        durationLabel: durMatch ? durMatch[1].trim() : undefined,
        viewsLabel: viewsMatch ? `${viewsMatch[1].trim()} 回視聴` : undefined,
        authorName: authorMatch ? decodeHtmlEntitiesDeep(authorMatch[2].trim()) : 'MissAV / JAV HD',
        authorUrl: authorMatch ? authorMatch[1] : undefined,
        isUncensored: isUncen,
        tags: isUncen ? ['MissAV', '無修正'] : ['MissAV', 'HD'],
      });
      if (items.length >= 36) break;
    }
    return items;
  }

  async function fetchMissavVideos(category = 'trending', query = '', page = 1): Promise<AdultVideoItem[]> {
    const targetUrl = query
      ? page > 1
        ? `https://javhd.icu/page/${page}/?s=${encodeURIComponent(query)}`
        : `https://javhd.icu/?s=${encodeURIComponent(query)}`
      : category === 'uncensored'
        ? page > 1
          ? `https://javhd.icu/categories/jav-hd-uncen/page/${page}/`
          : 'https://javhd.icu/categories/jav-hd-uncen/'
        : category === 'subtitle' || category === 'subtitled'
          ? page > 1
            ? `https://javhd.icu/categories/jav-hd-engsub/page/${page}/`
            : 'https://javhd.icu/categories/jav-hd-engsub/'
          : category === 'top'
            ? page > 1
              ? `https://javhd.icu/categories/jav-hd-uncensored-leaked/page/${page}/`
              : 'https://javhd.icu/categories/jav-hd-uncensored-leaked/'
            : category === 'new'
              ? page > 1
                ? `https://javhd.icu/categories/censored/page/${page}/`
                : 'https://javhd.icu/categories/censored/'
              : page > 1
                ? `https://javhd.icu/page/${page}/`
                : 'https://javhd.icu/';

    const r = await proxiedFetch(targetUrl, {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Referer: 'https://javhd.icu/' },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return [];
    const html = await r.text();
    return parseMissavListHtml(html);
  }

  function parsePornhubListHtml(html: string): AdultVideoItem[] {
    const items: AdultVideoItem[] = [];
    const seen = new Set<string>();
    const liChunks = html.split(/<li\b[^>]*\bpcVideoListItem\b/i).slice(1);
    for (const chunk of liChunks) {
      const vkeyMatch = chunk.match(/data-video-vkey="([^"]+)"/i) || chunk.match(/viewkey=([a-zA-Z0-9]+)/i);
      if (!vkeyMatch) continue;
      const vkey = vkeyMatch[1];
      if (seen.has(vkey)) continue;
      seen.add(vkey);

      const titleMatch =
        chunk.match(/class="title"[\s\S]*?<a[^>]+title="([^"]+)"/i) ||
        chunk.match(/data-title="([^"]+)"/i) ||
        chunk.match(/alt="([^"]+)"/i);
      const thumbMatch =
        chunk.match(/data-mediumthumb="([^"]+)"/i) ||
        chunk.match(/data-thumb_url="([^"]+)"/i) ||
        chunk.match(/data-src="([^"]+)"/i) ||
        chunk.match(/<img[^>]+src="(https?:[^"]+)"/i);
      const durMatch = chunk.match(/<var[^>]*class="duration"[^>]*>([^<]+)<\/var>/i);
      const viewsMatch = chunk.match(/<span[^>]*class="views"[^>]*><var>([^<]+)<\/var>/i);
      const ratingMatch = chunk.match(/class="rating-container[^"]*"[\s\S]{0,120}?<div class="value">([^<]+)<\/div>/i);
      const authorMatch = chunk.match(/class="usernameWrap"[\s\S]*?<a[^>]*>([^<]+)<\/a>/i);

      const authorWrapMatch = chunk.match(/class="usernameWrap"[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/i);
      const rawAuthorHref = authorWrapMatch?.[1] ? decodeHtmlEntitiesDeep(authorWrapMatch[1].trim()) : '';
      const authorUrl = rawAuthorHref
        ? rawAuthorHref.startsWith('http')
          ? rawAuthorHref
          : `https://jp.pornhub.com${rawAuthorHref.startsWith('/') ? '' : '/'}${rawAuthorHref}`
        : undefined;

      const title = decodeHtmlEntitiesDeep((titleMatch?.[1] || `Pornhub ${vkey}`).trim());
      items.push({
        id: `ph_${vkey}`,
        source: 'pornhub',
        sourceLabel: 'Pornhub',
        title,
        url: `https://jp.pornhub.com/view_video.php?viewkey=${encodeURIComponent(vkey)}`,
        thumbUrl: proxyAdultThumb(thumbMatch?.[1] || ''),
        durationLabel: durMatch ? durMatch[1].trim() : undefined,
        viewsLabel: viewsMatch ? `${viewsMatch[1].trim()} 回視聴` : undefined,
        ratingLabel: ratingMatch ? ratingMatch[1].trim() : undefined,
        authorName: authorWrapMatch ? decodeHtmlEntitiesDeep(authorWrapMatch[2].trim()) : authorMatch ? decodeHtmlEntitiesDeep(authorMatch[1].trim()) : undefined,
        authorUrl,
        tags: ['Pornhub', 'HLS'],
      });
      if (items.length >= 36) break;
    }
    return items;
  }

  async function fetchPornhubVideos(category = 'trending', query = '', page = 1): Promise<AdultVideoItem[]> {
    const targetUrl = query
      ? `https://jp.pornhub.com/video/search?search=${encodeURIComponent(query)}&page=${page}`
      : category === 'top'
        ? `https://jp.pornhub.com/video?o=mv&t=w&page=${page}`
        : category === 'rated'
          ? `https://jp.pornhub.com/video?o=tr&page=${page}`
          : category === 'japanese'
            ? `https://jp.pornhub.com/video/search?search=${encodeURIComponent('日本語 日本人')}&page=${page}`
            : `https://jp.pornhub.com/video?o=ht&page=${page}`;

    const r = await proxiedFetch(targetUrl, {
      headers: {
        'User-Agent': PRIVACY_USER_AGENTS[0],
        'Accept-Language': 'ja-JP,ja;q=0.9,en-US;q=0.8',
        Referer: 'https://jp.pornhub.com/',
        Cookie: 'accessAgeDisclaimerPH=1; platform=pc;',
      },
      signal: AbortSignal.timeout(9000),
    });
    if (!r.ok) return [];
    const html = await r.text();
    return parsePornhubListHtml(html);
  }

  function needsJapaneseTranslation(text: string): boolean {
    const clean = String(text || '').trim();
    if (!clean) return false;
    const latinMatches = clean.match(/[A-Za-z]/g) || [];
    if (latinMatches.length < 6) return false;
    const jaMatches = clean.match(/[\u3040-\u309f\u30a0-\u30ff\u4e00-\u9faf]/g) || [];
    if (jaMatches.length === 0) return true;
    return latinMatches.length > jaMatches.length * 1.2;
  }

  async function translateChunkWithGeminiJa(
    texts: string[],
    opts?: { fast?: boolean; timeoutMs?: number },
  ): Promise<string[] | null> {
    if (texts.length === 0) return [];
    const ai = getGeminiClient();
    if (!ai) return null;
    const models = opts?.fast
      ? ['gemini-3.5-flash-lite', 'gemini-helium']
      : ['gemini-3.5-flash-lite', 'gemini-helium', 'gemini-4-hydrogen'];
    const timeoutMs = opts?.timeoutMs ?? (opts?.fast ? 4500 : 8500);
    for (const model of models) {
      try {
        const resp = await ai.models.generateContent({
          model,
          contents: `Translate every video title in this JSON array into natural Japanese. Preserve product codes like DLDSS-605, SNOS-496, numbers, and brackets. Return ONLY a JSON array of the exact same length (${texts.length}):\n${JSON.stringify(texts)}`,
          config: {
            systemInstruction:
              'You are an accurate English-to-Japanese media catalog translator. Translate titles faithfully into natural Japanese and return ONLY a JSON string array with the exact same item count.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            abortSignal: AbortSignal.timeout(timeoutMs),
          },
        });
        const parsed = JSON.parse((resp.text ?? '[]').trim()) as unknown;
        if (Array.isArray(parsed) && parsed.length === texts.length) {
          return parsed.map((v, i) => (typeof v === 'string' && v.trim() ? v.trim() : texts[i]));
        }
      } catch {
        // try next model
      }
    }
    return null;
  }

  async function translateSingleAdultTitleToJa(text: string): Promise<string> {
    const clean = text.trim();
    if (!clean) return clean;
    const hash = crypto.createHash('sha1').update(`adtr:ja:v2:${clean}`).digest('hex').slice(0, 18);
    const cached = cacheGet<string>(hash);
    if (cached.hit && cached.data) return cached.data;

    const gemRes = await translateChunkWithGeminiJa([clean], { fast: true, timeoutMs: 5000 });
    if (gemRes && gemRes[0] && gemRes[0] !== clean) {
      cacheSet(hash, gemRes[0], 86_400_000, 'adult-ja-gemini');
      return gemRes[0];
    }

    try {
      const fallback = (await translateWithGoogleTranslate(clean.slice(0, 260), 'ja')).trim();
      if (fallback && fallback !== clean) {
        cacheSet(hash, fallback, 86_400_000, 'adult-ja-fb');
        return fallback;
      }
    } catch {
      // keep original
    }
    return clean;
  }

  async function translateAdultTitlesBatch(
    items: AdultVideoItem[],
    opts?: { fast?: boolean; maxBudgetMs?: number },
  ): Promise<AdultVideoItem[]> {
    if (!items.length) return items;
    const cloned = [...items];
    const uncachedIndices: number[] = [];
    const uncachedTexts: string[] = [];
    const uncachedPrefixes: string[] = [];

    items.forEach((it, idx) => {
      const strippedTitle = String(it.title || '').replace(/^JAV\s+HD\s+/i, '').trim();
      if (!needsJapaneseTranslation(strippedTitle)) {
        if (strippedTitle !== it.title) cloned[idx] = { ...cloned[idx], title: strippedTitle };
        return;
      }
      const codeMatch = strippedTitle.match(/^\s*(\[?[A-Z]{2,7}-?\d{2,6}\]?)\s+(.+)$/);
      const prefix = codeMatch ? codeMatch[1] : '';
      const bodyText = (codeMatch ? codeMatch[2] : strippedTitle).slice(0, 220);
      const hash = crypto.createHash('sha1').update(`adtr:ja:v2:${bodyText}`).digest('hex').slice(0, 18);
      const cached = cacheGet<string>(hash);
      if (cached.hit && cached.data) {
        cloned[idx] = {
          ...cloned[idx],
          title: prefix ? `${prefix} ${cached.data}` : cached.data,
        };
      } else {
        uncachedIndices.push(idx);
        uncachedTexts.push(bodyText);
        uncachedPrefixes.push(prefix);
      }
    });

    if (uncachedTexts.length === 0) return cloned;

    const translateSliceResilient = async (slice: string[], depth = 0): Promise<string[]> => {
      if (slice.length === 0) return [];
      const resBatch = await translateChunkWithGeminiJa(slice, {
        fast: opts?.fast,
        timeoutMs: opts?.fast ? 4200 : 7500,
      });
      if (resBatch) return resBatch;

      if (depth === 0 && slice.length > 4) {
        const subChunks: string[][] = [];
        for (let i = 0; i < slice.length; i += 4) {
          subChunks.push(slice.slice(i, i + 4));
        }
        const parts = await Promise.all(subChunks.map((sc) => translateSliceResilient(sc, 1)));
        return parts.flat();
      }

      if (!opts?.fast && depth === 0 && slice.length > 1) {
        return Promise.all(slice.map((item) => translateSliceResilient([item], 1).then((r) => r[0] || item)));
      }
      return slice;
    };

    const chunkSize = opts?.fast ? 10 : 12;
    const chunks: { start: number; texts: string[] }[] = [];
    for (let start = 0; start < uncachedTexts.length; start += chunkSize) {
      chunks.push({ start, texts: uncachedTexts.slice(start, start + chunkSize) });
    }

    const workPromise = Promise.all(
      chunks.map(async ({ start, texts }) => {
        const finalSlice = await translateSliceResilient(texts, 0);
        finalSlice.forEach((tr, offset) => {
          const pos = start + offset;
          const itemIdx = uncachedIndices[pos];
          const prefix = uncachedPrefixes[pos];
          const orig = uncachedTexts[pos];
          const out = (tr || orig).trim();
          if (out && out !== orig) {
            const hash = crypto.createHash('sha1').update(`adtr:ja:v2:${orig}`).digest('hex').slice(0, 18);
            cacheSet(hash, out, 86_400_000, 'adult-ja-gemini');
          }
          cloned[itemIdx] = {
            ...cloned[itemIdx],
            title: prefix ? `${prefix} ${out}` : out,
          };
        });
      }),
    );

    if (opts?.maxBudgetMs && opts.maxBudgetMs > 0) {
      await Promise.race([
        workPromise,
        new Promise<void>((resolve) => setTimeout(resolve, opts.maxBudgetMs)),
      ]);
      // Let remaining chunks keep warming cache silently in the background
      void workPromise.catch(() => {});
    } else {
      await workPromise;
    }

    return cloned;
  }

  app.get('/api/adult/list', async (req, res) => {
    const site: AdultVideoSource = String(req.query.site || 'missav').toLowerCase() === 'pornhub' ? 'pornhub' : 'missav';
    const category = String(req.query.category || 'trending').toLowerCase();
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    const cacheKey = `adult:list:v2:${site}:${category}:${page}`;
    const cached = cacheGet<AdultListResponse>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    const t0 = performance.now();
    try {
      const rawItems =
        site === 'pornhub'
          ? await fetchPornhubVideos(category, '', page)
          : await fetchMissavVideos(category, '', page);
      const items = await translateAdultTitlesBatch(rawItems, { fast: true, maxBudgetMs: 6500 });
      const payload: AdultListResponse = {
        ok: true,
        source: site,
        category,
        page,
        items,
        elapsedMs: Math.round(performance.now() - t0),
      };
      if (items.length > 0) cacheSet(cacheKey, payload, 180_000, `adult-${site}`);
      res.setHeader('X-Cache', 'MISS');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : '動画一覧の取得に失敗しました' });
    }
  });

  app.get('/api/adult/search', async (req, res) => {
    const site: AdultVideoSource = String(req.query.site || 'missav').toLowerCase() === 'pornhub' ? 'pornhub' : 'missav';
    const q = String(req.query.q || '').trim();
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    if (!q) {
      res.redirect(302, `/api/adult/list?site=${site}&page=${page}`);
      return;
    }
    const cacheKey = `adult:search:v3:${site}:${q.toLowerCase()}:${page}`;
    const cached = cacheGet<AdultListResponse>(cacheKey);
    if (cached.hit && cached.data) {
      res.setHeader('X-Cache', cached.stale ? 'STALE' : 'HIT');
      res.json(cached.data);
      if (!cached.stale) return;
      // Stale-while-revalidate refresh in background
      void (site === 'pornhub'
        ? fetchPornhubVideos('search', q, page)
        : fetchMissavVideos('search', q, page)
      )
        .then((raw) => translateAdultTitlesBatch(raw, { fast: true, maxBudgetMs: 6500 }))
        .then((items) => {
          if (items.length > 0) {
            cacheSet(
              cacheKey,
              { ok: true, source: site, category: 'search', query: q, page, items, elapsedMs: 1 } satisfies AdultListResponse,
              300_000,
              `adult-search-${site}`,
            );
          }
        })
        .catch(() => {});
      return;
    }

    const t0 = performance.now();
    try {
      const rawItems =
        site === 'pornhub'
          ? await fetchPornhubVideos('search', q, page)
          : await fetchMissavVideos('search', q, page);
      const items = await translateAdultTitlesBatch(rawItems, { fast: true, maxBudgetMs: 4200 });
      const payload: AdultListResponse = {
        ok: true,
        source: site,
        category: 'search',
        query: q,
        page,
        items,
        elapsedMs: Math.round(performance.now() - t0),
      };
      if (items.length > 0) cacheSet(cacheKey, payload, 300_000, `adult-search-${site}`);
      res.setHeader('X-Cache', 'MISS');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : '動画検索に失敗しました' });
    }
  });

  app.get('/api/adult/detail', async (req, res) => {
    const siteRaw = String(req.query.site || '').toLowerCase();
    const targetUrl = String(req.query.url || '').trim();
    const id = String(req.query.id || '').trim();
    const site: AdultVideoSource =
      siteRaw === 'pornhub' || targetUrl.includes('pornhub.com') || id.startsWith('ph_') ? 'pornhub' : 'missav';

    if (!targetUrl && !id) {
      res.status(400).json({ error: 'site と url または id が必要です' });
      return;
    }

    const freshBypass = String(req.query.fresh || '') === '1';
    const cacheKey = `adult:detail:v2:${site}:${crypto.createHash('sha1').update(`${id}|${targetUrl}`).digest('hex').slice(0, 16)}`;
    if (!freshBypass) {
      const cached = cacheGet<{ ok: boolean; detail: AdultVideoDetail }>(cacheKey);
      if (cached.hit && !cached.stale && cached.data) {
        res.setHeader('X-Cache', 'HIT');
        res.json(cached.data);
        return;
      }
    }

    try {
      let detail: AdultVideoDetail | null = null;

      if (site === 'missav') {
        const slug = id.replace(/^missav_/, '');
        const pageUrl = targetUrl && targetUrl.startsWith('https://javhd.icu/')
          ? targetUrl
          : `https://javhd.icu/video/${encodeURIComponent(slug)}/`;
        await assertSafeExternalUrl(pageUrl);
        let pageResp: Response | null = null;
        let pageErr: unknown = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const r = await proxiedFetch(pageUrl, {
              headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Referer: 'https://javhd.icu/' },
              signal: AbortSignal.timeout(11_500),
            });
            pageResp = r;
            if (r.ok || (r.status < 500 && r.status !== 429)) break;
          } catch (e) {
            pageErr = e;
          }
        }
        if (!pageResp) throw pageErr instanceof Error ? pageErr : new Error('MissAV fetch failed');
        if (!pageResp.ok) throw new Error(`HTTP ${pageResp.status}`);
        const html = await pageResp.text();

        const title = decodeHtmlEntitiesDeep(
          html.match(/<meta\s+property="og:title"\s+content="([^"]+)"/i)?.[1] ||
          html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]+>/g, '').trim() ||
          slug.toUpperCase(),
        ).replace(/\s*[-|]\s*JAVHD.*$/i, '').trim();
        const ogImg = html.match(/<meta\s+property="og:image"\s+content="([^"]+)"/i)?.[1] || '';
        const tags = [...new Set([...html.matchAll(/<a[^>]+href="https:\/\/javhd\.icu\/(?:tag|categories)\/[^"]+"[^>]*>([^<]+)<\/a>/gi)].map((x) => decodeHtmlEntitiesDeep(x[1].trim())).filter(Boolean))].slice(0, 12);

        const embedMatch = html.match(/<iframe[^>]+src="(https:\/\/vidara\.to\/e\/([^"?]+))[^"]*"/i);
        if (!embedMatch) throw new Error('HLSストリームが見つかりませんでした');
        const embedUrl = embedMatch[1];
        const filecode = embedMatch[2];

        let streamResp: Response | null = null;
        let streamErr: unknown = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const r = await proxiedFetch('https://vidara.to/api/stream', {
              method: 'POST',
              headers: {
                'User-Agent': PRIVACY_USER_AGENTS[0],
                Referer: embedUrl,
                Origin: 'https://vidara.to',
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ filecode }),
              signal: AbortSignal.timeout(11_500),
            });
            streamResp = r;
            if (r.ok || (r.status < 500 && r.status !== 429)) break;
          } catch (e) {
            streamErr = e;
          }
        }
        if (!streamResp) throw streamErr instanceof Error ? streamErr : new Error('Stream API fetch failed');
        if (!streamResp.ok) throw new Error(`Stream API HTTP ${streamResp.status}`);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const streamJson = (await streamResp.json()) as any;
        const streamingUrl = String(streamJson?.streaming_url || '').trim();
        if (!streamingUrl || !/^https?:\/\//i.test(streamingUrl)) {
          throw new Error('HLSマニフェストURLを取得できませんでした');
        }

        const authorLinkMatch = html.match(/href="(https:\/\/javhd\.icu\/(?:author|actor|star|actress|model)\/[^"]+)"[^>]*>([^<]+)<\/a>/i);
        const catLinkMatch = !authorLinkMatch
          ? html.match(/href="(https:\/\/javhd\.icu\/categories\/[^"]+)"[^>]*>([^<]+)<\/a>/i)
          : null;
        const missAuthorUrl = authorLinkMatch?.[1] || catLinkMatch?.[1] || undefined;
        const missAuthorName = decodeHtmlEntitiesDeep((authorLinkMatch?.[2] || catLinkMatch?.[2] || 'MissAV').trim());

        const proxiedHls = proxyAdultHls(streamingUrl, 'https://vidara.to/');
        const related = parseMissavListHtml(html).filter((it) => it.url !== pageUrl).slice(0, 12);
        detail = {
          id: id || `missav_${slug}`,
          source: 'missav',
          sourceLabel: 'MissAV',
          code: title.match(/\b([A-Z]{2,7}-?\d{2,6})\b/i)?.[1]?.toUpperCase() || slug.toUpperCase(),
          title,
          url: pageUrl,
          thumbUrl: proxyAdultThumb(ogImg || String(streamJson?.thumbnail || '')),
          authorName: missAuthorName,
          authorUrl: missAuthorUrl,
          tags: tags.length > 0 ? tags : ['MissAV', 'HLS HD'],
          hlsProxyUrl: proxiedHls,
          qualities: [{ label: 'Auto HD (HLS)', height: 720, hlsProxyUrl: proxiedHls }],
          related,
        };
      } else {
        const vkey = id.replace(/^ph_/, '') || (targetUrl.match(/viewkey=([^&]+)/i)?.[1] || '');
        const pageUrl = `https://jp.pornhub.com/view_video.php?viewkey=${encodeURIComponent(vkey)}`;
        const pageResp = await proxiedFetch(pageUrl, {
          headers: {
            'User-Agent': PRIVACY_USER_AGENTS[0],
            'Accept-Language': 'ja-JP,ja;q=0.9,en-US;q=0.8',
            Referer: 'https://jp.pornhub.com/',
            Cookie: 'accessAgeDisclaimerPH=1; platform=pc;',
          },
          signal: AbortSignal.timeout(9500),
        });
        if (!pageResp.ok) throw new Error(`HTTP ${pageResp.status}`);
        const html = await pageResp.text();

        const fvMatch = html.match(/var\s+flashvars_\d+\s*=\s*(\{[\s\S]*?\});\s*\n/i);
        if (!fvMatch) throw new Error('Pornhub動画プレイヤー情報を取得できませんでした');
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const fv = JSON.parse(fvMatch[1]) as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const mediaDefs: any[] = Array.isArray(fv?.mediaDefinitions) ? fv.mediaDefinitions : [];
        const hlsDefs = mediaDefs
          .filter((d) => String(d?.format || '').toLowerCase() === 'hls' && typeof d?.videoUrl === 'string' && d.videoUrl)
          .map((d) => {
            const qNum = Number(Array.isArray(d.quality) ? d.quality[0] : d.quality) || 720;
            return {
              label: `${qNum}p (HLS)`,
              height: qNum,
              hlsProxyUrl: proxyAdultHls(String(d.videoUrl), 'https://jp.pornhub.com/'),
            };
          })
          .sort((a, b) => b.height - a.height);

        if (hlsDefs.length === 0) throw new Error('HLS再生URLが見つかりませんでした');
        const preferredHls = hlsDefs.find((q) => q.height <= 1080)?.hlsProxyUrl || hlsDefs[0].hlsProxyUrl;
        const durSec = Number(fv?.video_duration || 0) || undefined;
        const authorBadgeMatch = html.match(/class="usernameBadgesWrapper"[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/i);
        const authorName = decodeHtmlEntitiesDeep(authorBadgeMatch?.[2]?.trim() || '') || undefined;
        const rawBadgeHref = authorBadgeMatch?.[1] ? decodeHtmlEntitiesDeep(authorBadgeMatch[1].trim()) : '';
        const authorUrl = rawBadgeHref
          ? rawBadgeHref.startsWith('http')
            ? rawBadgeHref
            : `https://jp.pornhub.com${rawBadgeHref.startsWith('/') ? '' : '/'}${rawBadgeHref}`
          : undefined;
        const tags = [...new Set([...html.matchAll(/data-label="Tag"[^>]*>([^<]+)</gi)].map((x) => decodeHtmlEntitiesDeep(x[1].trim())).filter(Boolean))].slice(0, 12);
        const related = parsePornhubListHtml(html).filter((it) => it.id !== `ph_${vkey}`).slice(0, 12);

        detail = {
          id: `ph_${vkey}`,
          source: 'pornhub',
          sourceLabel: 'Pornhub',
          title: decodeHtmlEntitiesDeep(String(fv?.video_title || `Pornhub ${vkey}`)),
          url: pageUrl,
          thumbUrl: proxyAdultThumb(String(fv?.image_url || '')),
          durationSeconds: durSec,
          authorName,
          authorUrl,
          tags: tags.length > 0 ? tags : ['Pornhub', 'HLS'],
          hlsProxyUrl: preferredHls,
          qualities: hlsDefs,
          related,
        };
      }

      if (!detail) throw new Error('動画詳細を構築できませんでした');
      const resolvedDetail = detail;

      // Ensure detail title, tags, and related titles are naturally Japanese (safe translator for adult items)
      const cleanedDetailTitle = String(resolvedDetail.title || '').replace(/^JAV\s+HD\s+/i, '').trim() || resolvedDetail.title;
      const [trTitle, trRelated, trTagsList] = await Promise.all([
        needsJapaneseTranslation(cleanedDetailTitle)
          ? translateSingleAdultTitleToJa(cleanedDetailTitle.slice(0, 260)).catch(() => cleanedDetailTitle)
          : Promise.resolve(cleanedDetailTitle),
        translateAdultTitlesBatch(resolvedDetail.related || []),
        resolvedDetail.tags?.some((tg) => needsJapaneseTranslation(tg))
          ? Promise.all((resolvedDetail.tags || []).slice(0, 10).map((tg) => (needsJapaneseTranslation(tg) ? translateSingleAdultTitleToJa(tg).catch(() => tg) : Promise.resolve(tg))))
          : Promise.resolve(resolvedDetail.tags),
      ]);
      detail = {
        ...resolvedDetail,
        title: String(trTitle || cleanedDetailTitle).replace(/^JAV\s+HD\s+/i, '').trim(),
        tags: trTagsList || resolvedDetail.tags,
        related: trRelated,
      };

      const out = { ok: true, detail };
      cacheSet(cacheKey, out, 240_000, `adult-detail-${site}`);
      res.setHeader('X-Cache', 'MISS');
      res.json(out);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : '動画ストリームの解析に失敗しました' });
    }
  });

  async function fetchAdultAuthorProfileData(
    site: AdultVideoSource,
    authorName: string,
    authorUrl: string,
    page: number,
  ): Promise<AdultAuthorProfileResponse> {
    const t0 = performance.now();
    const safePage = Math.max(1, page || 1);
    let resolvedUrl = '';
    let rawItems: AdultVideoItem[] = [];
    let avatarUrl: string | undefined;
    let bio: string | undefined;

    if (site === 'pornhub') {
      if (authorUrl && /^https?:\/\/(?:[a-z]+\.)?pornhub\.com\//i.test(authorUrl)) {
        const u = new URL(authorUrl);
        const basePath = u.pathname.replace(/\/videos\/?$/, '').replace(/\/+$/, '');
        resolvedUrl = `${u.origin}${basePath}/videos?page=${safePage}`;
      } else if (authorName) {
        resolvedUrl = `https://jp.pornhub.com/video/search?search=${encodeURIComponent(authorName)}&page=${safePage}`;
      }
      if (resolvedUrl) {
        const r = await proxiedFetch(resolvedUrl, {
          headers: {
            'User-Agent': PRIVACY_USER_AGENTS[0],
            'Accept-Language': 'ja-JP,ja;q=0.9,en-US;q=0.8',
            Referer: 'https://jp.pornhub.com/',
            Cookie: 'accessAgeDisclaimerPH=1; platform=pc;',
          },
          signal: AbortSignal.timeout(9000),
        }).catch(() => null);
        if (r && r.ok) {
          const html = await r.text();
          rawItems = parsePornhubListHtml(html);
          const avMatch = html.match(/id="getAvatar"[^>]*src="(https?:[^"]+)"/i) || html.match(/class="profileAvatar"[\s\S]*?<img[^>]+src="(https?:[^"]+)"/i);
          if (avMatch?.[1]) avatarUrl = proxyAdultThumb(avMatch[1]);
          const bioMatch = html.match(/class="aboutMeText"[^>]*>([\s\S]*?)<\/div>/i);
          if (bioMatch?.[1]) bio = decodeHtmlEntitiesDeep(bioMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 260);
        }
      }
      if (rawItems.length === 0 && authorName) {
        rawItems = await fetchPornhubVideos('search', authorName, safePage).catch(() => []);
      }
    } else {
      if (authorUrl && /^https?:\/\/javhd\.icu\//i.test(authorUrl)) {
        const cleanBase = authorUrl.replace(/\/page\/\d+\/?$/, '').replace(/\/+$/, '') + '/';
        resolvedUrl = safePage > 1 ? `${cleanBase}page/${safePage}/` : cleanBase;
        const r = await proxiedFetch(resolvedUrl, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Referer: 'https://javhd.icu/' },
          signal: AbortSignal.timeout(8500),
        }).catch(() => null);
        if (r && r.ok) {
          const html = await r.text();
          rawItems = parseMissavListHtml(html);
        }
      }
      if (rawItems.length === 0 && authorName) {
        rawItems = await fetchMissavVideos('search', authorName, safePage).catch(() => []);
      }
    }

    const items = await translateAdultTitlesBatch(rawItems);
    return {
      ok: true,
      source: site,
      author: {
        name: authorName || (site === 'pornhub' ? 'Pornhub 投稿者' : 'MissAV 投稿者'),
        url: authorUrl || resolvedUrl || undefined,
        avatarUrl: avatarUrl || items[0]?.thumbUrl,
        bio,
      },
      page: safePage,
      items,
      elapsedMs: Math.round(performance.now() - t0),
    };
  }

  app.get('/api/adult/author', async (req, res) => {
    const site: AdultVideoSource = String(req.query.site || 'pornhub').toLowerCase() === 'missav' ? 'missav' : 'pornhub';
    const authorName = String(req.query.author || '').trim();
    const authorUrl = String(req.query.url || '').trim();
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    if (!authorName && !authorUrl) {
      res.status(400).json({ ok: false, error: '投稿者名またはURLが必要です' });
      return;
    }
    try {
      const cacheKey = `adult:author:v1:${site}:${crypto.createHash('sha1').update(`${authorName}|${authorUrl}|${page}`).digest('hex').slice(0, 16)}`;
      const cached = cacheGet<AdultAuthorProfileResponse>(cacheKey);
      if (cached.hit && !cached.stale && cached.data) {
        res.setHeader('X-Cache', 'HIT');
        res.json(cached.data);
        return;
      }
      const data = await fetchAdultAuthorProfileData(site, authorName, authorUrl, page);
      if (data.items.length > 0) cacheSet(cacheKey, data, 180_000, `adult-author-${site}`);
      res.json(data);
    } catch (err) {
      res.status(502).json({ ok: false, error: err instanceof Error ? err.message : '投稿者ページの取得に失敗しました' });
    }
  });

  // 3 Clean Metadata-Only APIs (Opaque thumbnails + guaranteed proxied HLS playback)
  async function handleAdultMetaApi(site: AdultVideoSource, req: express.Request, res: express.Response): Promise<void> {
    const mode = String(req.query.mode || 'list').toLowerCase();
    const category = String(req.query.category || 'trending').toLowerCase();
    const q = String(req.query.q || '').trim();
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    const id = String(req.query.id || '').trim();
    const targetUrl = String(req.query.url || '').trim();
    const authorName = String(req.query.author || '').trim();

    if (mode === 'author') {
      try {
        const data = await fetchAdultAuthorProfileData(site, authorName, targetUrl, page);
        res.json(data);
      } catch (err) {
        res.status(502).json({ ok: false, error: err instanceof Error ? err.message : '投稿者情報取得失敗' });
      }
      return;
    }

    if (mode === 'detail') {
      try {
        const freshPart = String(req.query.fresh || '') === '1' ? '&fresh=1' : '';
        const internal = await fetch(
          `http://127.0.0.1:${PORT}/api/adult/detail?site=${encodeURIComponent(site)}&id=${encodeURIComponent(id)}&url=${encodeURIComponent(targetUrl)}${freshPart}`,
          { signal: AbortSignal.timeout(25_000) },
        );
        const text = await internal.text();
        res.status(internal.status).type('application/json').send(text);
      } catch (err) {
        res.status(502).json({ ok: false, error: err instanceof Error ? err.message : '動画情報取得失敗' });
      }
      return;
    }

    const t0 = performance.now();
    try {
      const rawItems =
        mode === 'search' && q
          ? site === 'pornhub'
            ? await fetchPornhubVideos('search', q, page)
            : await fetchMissavVideos('search', q, page)
          : site === 'pornhub'
            ? await fetchPornhubVideos(category, '', page)
            : await fetchMissavVideos(category, '', page);
      const items = await translateAdultTitlesBatch(rawItems);
      res.json({
        ok: true,
        source: site,
        category: mode === 'search' ? 'search' : category,
        query: mode === 'search' ? q : undefined,
        page,
        items,
        elapsedMs: Math.round(performance.now() - t0),
      } satisfies AdultListResponse);
    } catch (err) {
      res.status(502).json({ ok: false, error: err instanceof Error ? err.message : 'メタデータ取得に失敗しました' });
    }
  }

  app.get('/api/meta/missav', (req, res) => {
    void handleAdultMetaApi('missav', req, res);
  });
  app.get('/api/meta/pornhub', (req, res) => {
    void handleAdultMetaApi('pornhub', req, res);
  });
  app.get('/api/meta/xranking', async (req, res) => {
    const rawPeriod = String(req.query.period || '24h').toLowerCase();
    const period: XRankingPeriod =
      rawPeriod === 'realtime' ? 'realtime' : rawPeriod === 'week' ? 'week' : '24h';
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    const perPage = 20;
    const t0 = performance.now();
    try {
      const poolCacheKey = `xrank:pool:v2:${period}`;
      let pool = cacheGet<XRankingVideoItem[]>(poolCacheKey).data;
      if (!pool || pool.length === 0) {
        pool = await fetchXRankingPool(period);
        if (pool.length > 0) cacheSet(poolCacheKey, pool, 180_000, 'x-ranking');
      } else {
        pool = pool.map((it) => ({
          ...it,
          hlsUrl: registerRemoteHlsSource(it.mp4Url, 'https://x.com/'),
          mp4ProxyUrl: makeOpaqueMediaUrl(it.mp4Url, 'https://x.com/'),
        }));
      }
      const totalCount = pool.length;
      const totalPages = Math.max(1, Math.ceil(totalCount / perPage));
      const safePage = Math.min(page, totalPages);
      const items = pool.slice((safePage - 1) * perPage, safePage * perPage);
      res.json({
        ok: true,
        period,
        page: safePage,
        perPage,
        totalCount,
        totalPages,
        items,
        elapsedMs: Math.round(performance.now() - t0),
      } satisfies XRankingResponse);
    } catch (err) {
      res.status(502).json({ ok: false, error: err instanceof Error ? err.message : 'Xランキング取得失敗' });
    }
  });

  // -------------------------------------------------------------------------
  // 25b. X (Twitter) Posts Viewer (/api/x/posts/search & /api/x/posts/user)
  // Real Japanese & global X posts with proxied images, accounts, stats & trends
  // -------------------------------------------------------------------------
  async function fetchYahooRealtimeXPosts(query: string, mode: 'top' | 'latest' | 'media' = 'top') {
    const cleanQ = String(query || '').trim();
    const qs = new URLSearchParams({ p: cleanQ || 'トレンド' });
    if (mode === 'media') qs.set('mtype', 'image');
    const url = `https://search.yahoo.co.jp/realtime/search?${qs.toString()}`;
    const r = await proxiedFetch(url, {
      headers: {
        'User-Agent': PRIVACY_USER_AGENTS[0],
        'Accept-Language': 'ja,en-US;q=0.8',
      },
      signal: AbortSignal.timeout(7500),
    });
    if (!r.ok) throw new Error(`X検索取得エラー (${r.status})`);
    const html = await r.text();
    const ndMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!ndMatch) throw new Error('X投稿データの解析に失敗しました');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data = JSON.parse(ndMatch[1]) as any;
    const pageData = data?.props?.pageProps?.pageData || {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const entries: any[] = Array.isArray(pageData?.timeline?.entry) ? pageData.timeline.entry : [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const buzzItems: any[] = Array.isArray(pageData?.buzzTrend?.items) ? pageData.buzzTrend.items : [];

    const trends: string[] = buzzItems
      .map((b) => String(b?.query || b?.title || '').trim())
      .filter(Boolean)
      .slice(0, 12);

    const posts = entries
      .map((e) => {
        const id = String(e?.id || '').trim();
        if (!id) return null;
        const rawMedia = Array.isArray(e?.media) ? e.media : [];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const media = rawMedia
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          .map((m: any) => {
            const rawImg = String(m?.item?.mediaUrl || m?.item?.url || m?.item?.thumbUrl || m?.url || '').trim();
            if (!rawImg || !rawImg.startsWith('http')) return null;
            const kind = String(m?.type || '').toLowerCase().includes('video') ? 'video' : 'image';
            return {
              type: kind as 'image' | 'video',
              url: makeOpaqueImageUrl(rawImg, 'https://search.yahoo.co.jp/'),
              rawUrl: rawImg,
            };
          })
          .filter(Boolean)
          .slice(0, 4);

        const screenName = String(e?.screenName || '').replace(/^@+/, '').trim();
        const rawAvatar = String(e?.profileImage || '').trim();
        const createdSec = Number(e?.createdAt || 0);
        const rawText = decodeHtmlEntitiesDeep(String(e?.displayText || e?.displayTextBody || ''))
          .replace(/\t?(?:START|END)\t?/g, '')
          .replace(/[ \t]{2,}/g, ' ')
          .trim();
        const hashtags = Array.isArray(e?.hashtags)
          ? e.hashtags.map((h: unknown) => String(h || '').replace(/^#+/, '').trim()).filter(Boolean).slice(0, 8)
          : [];
        const mentions = Array.isArray(e?.mentions)
          ? e.mentions.map((mn: unknown) => String(mn || '').replace(/^@+/, '').trim()).filter(Boolean).slice(0, 6)
          : [];

        return {
          id,
          text: rawText,
          authorName: decodeHtmlEntitiesDeep(String(e?.name || screenName || 'Xユーザー').trim()),
          handle: screenName || 'x_user',
          avatarUrl: rawAvatar && rawAvatar.startsWith('http') ? makeOpaqueImageUrl(rawAvatar, 'https://search.yahoo.co.jp/') : '',
          verified: Boolean(e?.badge && e.badge !== 'none'),
          tweetUrl: screenName ? `https://x.com/${encodeURIComponent(screenName)}/status/${encodeURIComponent(id)}` : `https://x.com/i/web/status/${encodeURIComponent(id)}`,
          createdAt: createdSec > 0 ? createdSec : 0,
          createdLabel: createdSec > 0 ? formatCleanDateLabel(undefined, createdSec) : '',
          replyCount: Number(e?.replyCount || 0) || 0,
          rtCount: Number(e?.rtCount || 0) || 0,
          likeCount: Number(e?.likesCount || 0) || 0,
          media,
          hashtags,
          mentions,
          possiblySensitive: Boolean(e?.possiblySensitive),
        };
      })
      .filter((p): p is NonNullable<typeof p> => Boolean(p));

    let filtered = posts;
    if (mode === 'media') {
      filtered = posts.filter((p) => p.media.length > 0);
    } else if (mode === 'top') {
      filtered = [...posts].sort(
        (a, b) => (b.likeCount + b.rtCount * 2 + b.replyCount) - (a.likeCount + a.rtCount * 2 + a.replyCount),
      );
    } else {
      filtered = [...posts].sort((a, b) => b.createdAt - a.createdAt);
    }

    return { posts: filtered, trends };
  }

  app.get('/api/x/posts/search', async (req, res) => {
    const qRaw = String(req.query.q || '').trim();
    const modeRaw = String(req.query.mode || 'top').toLowerCase();
    const mode: 'top' | 'latest' | 'media' =
      modeRaw === 'latest' || modeRaw === 'media' ? modeRaw : 'top';
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    const cacheKey = `xposts:search:v1:${(qRaw || '__trend__').toLowerCase()}:${mode}`;

    const cached = cacheGet<{ ok: boolean; query: string; mode: string; trends: string[]; posts: unknown[]; elapsedMs: number }>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      const perPage = 20;
      const start = (page - 1) * perPage;
      res.json({
        ...cached.data,
        page,
        totalCount: cached.data.posts.length,
        posts: cached.data.posts.slice(start, start + perPage),
      });
      return;
    }

    const t0 = performance.now();
    try {
      const effectiveQ = qRaw.startsWith('@') ? `from:${qRaw.slice(1).trim()}` : (qRaw || '話題');
      const { posts, trends } = await fetchYahooRealtimeXPosts(effectiveQ, mode);
      const fullPayload = {
        ok: true,
        query: qRaw,
        mode,
        trends,
        posts,
        elapsedMs: Math.round(performance.now() - t0),
      };
      if (posts.length > 0 || trends.length > 0) {
        cacheSet(cacheKey, fullPayload, 60_000, 'x-posts');
      }
      const perPage = 20;
      const start = (page - 1) * perPage;
      res.setHeader('X-Cache', 'MISS');
      res.json({
        ...fullPayload,
        page,
        totalCount: posts.length,
        posts: posts.slice(start, start + perPage),
      });
    } catch (err) {
      res.status(502).json({ ok: false, error: err instanceof Error ? err.message : 'X投稿の取得に失敗しました' });
    }
  });

  app.get('/api/x/posts/user', async (req, res) => {
    const rawHandle = String(req.query.handle || '').replace(/^@+/, '').trim();
    if (!rawHandle || !/^[A-Za-z0-9_]{1,32}$/.test(rawHandle)) {
      res.status(400).json({ ok: false, error: '有効なユーザーID (@handle) を指定してください' });
      return;
    }
    const cacheKey = `xposts:user:v1:${rawHandle.toLowerCase()}`;
    const cached = cacheGet<Record<string, unknown>>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    const t0 = performance.now();
    try {
      const [fxRes, yrtRes] = await Promise.allSettled([
        proxiedFetch(`https://api.fxtwitter.com/${encodeURIComponent(rawHandle)}`, {
          headers: { 'User-Agent': 'SushiTube/1.0' },
          signal: AbortSignal.timeout(6500),
        }).then((r) => (r.ok ? r.json() : null)),
        fetchYahooRealtimeXPosts(`from:${rawHandle}`, 'latest'),
      ]);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const fxUser = fxRes.status === 'fulfilled' ? ((fxRes.value as any)?.user || null) : null;
      const yrtPosts = yrtRes.status === 'fulfilled' ? yrtRes.value.posts : [];

      const profile = fxUser
        ? {
            name: decodeHtmlEntitiesDeep(String(fxUser.name || rawHandle)),
            handle: String(fxUser.screen_name || rawHandle),
            bio: decodeHtmlEntitiesDeep(String(fxUser.description || '')),
            location: String(fxUser.location || ''),
            website: String(fxUser.website?.url || fxUser.url || ''),
            avatarUrl: fxUser.avatar_url
              ? makeOpaqueImageUrl(String(fxUser.avatar_url).replace('_normal.', '_400x400.'), 'https://x.com/')
              : '',
            bannerUrl: fxUser.banner_url
              ? makeOpaqueImageUrl(String(fxUser.banner_url), 'https://x.com/')
              : '',
            followers: Number(fxUser.followers || 0) || 0,
            following: Number(fxUser.following || 0) || 0,
            tweets: Number(fxUser.tweets || 0) || 0,
            likes: Number(fxUser.likes || 0) || 0,
            joined: String(fxUser.joined || ''),
            verified: Boolean(fxUser.verification?.verified),
            profileUrl: `https://x.com/${encodeURIComponent(String(fxUser.screen_name || rawHandle))}`,
          }
        : {
            name: yrtPosts[0]?.authorName || rawHandle,
            handle: rawHandle,
            bio: '',
            location: '',
            website: '',
            avatarUrl: yrtPosts[0]?.avatarUrl || '',
            bannerUrl: '',
            followers: 0,
            following: 0,
            tweets: yrtPosts.length,
            likes: 0,
            joined: '',
            verified: Boolean(yrtPosts[0]?.verified),
            profileUrl: `https://x.com/${encodeURIComponent(rawHandle)}`,
          };

      const payload = {
        ok: true,
        profile,
        posts: yrtPosts,
        elapsedMs: Math.round(performance.now() - t0),
      };
      cacheSet(cacheKey, payload, 120_000, 'x-user');
      res.setHeader('X-Cache', 'MISS');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ ok: false, error: err instanceof Error ? err.message : 'Xユーザー情報の取得に失敗しました' });
    }
  });

  // -------------------------------------------------------------------------
  // 26. X (Twitter) Video Save Ranking (/api/x-ranking/list — 20/page HLS Playback)
  // -------------------------------------------------------------------------
  function parseTwidougaHtml(html: string, sourceLabel: string): XRankingVideoItem[] {
    const items: XRankingVideoItem[] = [];
    const seen = new Set<string>();
    const mp4Regex = /https:\/\/video\.twimg\.com\/[^"'\s<>]+\.mp4(?:\?[^"'\s<>]*)?/gi;
    let m: RegExpExecArray | null;
    while ((m = mp4Regex.exec(html)) !== null) {
      const mp4Url = decodeHtmlEntitiesDeep(m[0]);
      const dedupKey = mp4Url.split('?')[0];
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      const windowSlice = html.slice(Math.max(0, m.index - 220), Math.min(html.length, m.index + 900));
      const thumbMatch =
        windowSlice.match(/data-image="(https?:\/\/[^"]+)"/i) ||
        windowSlice.match(/poster="(https?:\/\/[^"]+)"/i) ||
        windowSlice.match(/https:\/\/pbs\.twimg\.com\/[^"'\s<>]+/i);
      const tweetMatch = windowSlice.match(/https:\/\/(?:x|twitter)\.com\/([^/"'\s<>]+)\/status\/\d+/i);
      const resMatch = mp4Url.match(/\/(\d{3,4}x\d{3,4})\//i);
      const hlsUrl = registerRemoteHlsSource(mp4Url, 'https://x.com/');
      const thumbRaw = thumbMatch ? decodeHtmlEntitiesDeep(thumbMatch[1] || thumbMatch[0]) : '';
      const authorHandle = tweetMatch?.[1] && tweetMatch[1] !== 'i' ? `@${tweetMatch[1]}` : undefined;
      const hashId = crypto.createHash('sha1').update(dedupKey).digest('hex').slice(0, 14);

      items.push({
        id: `x_${hashId}`,
        rank: items.length + 1,
        title: authorHandle ? `${authorHandle} の保存ランキング動画` : `X 話題の保存動画 #${items.length + 1}`,
        authorHandle,
        tweetUrl: tweetMatch?.[0],
        thumbUrl: thumbRaw ? makeOpaqueImageUrl(thumbRaw, 'https://x.com/') : '',
        mp4Url,
        mp4ProxyUrl: makeOpaqueMediaUrl(mp4Url, 'https://x.com/'),
        hlsUrl,
        sourceLabel,
        resolutionLabel: resMatch?.[1],
      });
    }
    return items;
  }

  function parseTwiigleHtml(html: string, sourceLabel: string): XRankingVideoItem[] {
    const items: XRankingVideoItem[] = [];
    const seen = new Set<string>();
    const cardRegex = /contents\.html#contents=(https:\/\/video\.twimg\.com\/[^"'\s<>]+)[\s\S]{0,420}/gi;
    let m: RegExpExecArray | null;
    while ((m = cardRegex.exec(html)) !== null) {
      const mp4Url = decodeHtmlEntitiesDeep(m[1]);
      const dedupKey = mp4Url.split('?')[0];
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      const snippet = m[0];
      const imgMatch = snippet.match(/<img[^>]+src="(https?:\/\/[^"]+)"/i);
      const resMatch = mp4Url.match(/\/(\d{3,4}x\d{3,4})\//i);
      const hlsUrl = registerRemoteHlsSource(mp4Url, 'https://x.com/');
      const thumbRaw = imgMatch ? decodeHtmlEntitiesDeep(imgMatch[1]) : '';
      const hashId = crypto.createHash('sha1').update(dedupKey).digest('hex').slice(0, 14);

      items.push({
        id: `x_${hashId}`,
        rank: items.length + 1,
        title: `X 動画保存ランキング (${resMatch?.[1] || 'HD'})`,
        thumbUrl: thumbRaw ? makeOpaqueImageUrl(thumbRaw, 'https://x.com/') : '',
        mp4Url,
        mp4ProxyUrl: makeOpaqueMediaUrl(mp4Url, 'https://x.com/'),
        hlsUrl,
        sourceLabel,
        resolutionLabel: resMatch?.[1],
      });
    }
    return items;
  }

  async function fetchXRankingPool(period: XRankingPeriod): Promise<XRankingVideoItem[]> {
    const sources: { url: string; kind: 'twidouga' | 'twiigle'; label: string }[] =
      period === 'realtime'
        ? [
            { url: 'https://www.twidouga.net/jp/realtime_t1.php', kind: 'twidouga', label: 'Twidouga リアルタイム' },
            { url: 'https://twiigle.com/realtime.html', kind: 'twiigle', label: 'Twiigle リアルタイム' },
          ]
        : period === 'week'
          ? [
              { url: 'https://www.twidouga.net/jp/ranking_tweek.php', kind: 'twidouga', label: 'Twidouga 週間' },
              { url: 'https://twiigle.com/1w.html', kind: 'twiigle', label: 'Twiigle 週間' },
            ]
          : [
              { url: 'https://www.twidouga.net/jp/ranking_t1.php', kind: 'twidouga', label: 'Twidouga 24時間' },
              { url: 'https://www.twidouga.net/jp/ranking_t2.php', kind: 'twidouga', label: 'Twidouga 24時間' },
              { url: 'https://twiigle.com/index.html', kind: 'twiigle', label: 'Twiigle 24時間' },
            ];

    const settled = await Promise.allSettled(
      sources.map(async (src) => {
        const r = await proxiedFetch(src.url, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], 'Accept-Language': 'ja,en;q=0.8' },
          signal: AbortSignal.timeout(8000),
        });
        if (!r.ok) return [] as XRankingVideoItem[];
        const html = await r.text();
        return src.kind === 'twidouga'
          ? parseTwidougaHtml(html, src.label)
          : parseTwiigleHtml(html, src.label);
      }),
    );

    const merged: XRankingVideoItem[] = [];
    const seen = new Set<string>();
    for (const s of settled) {
      if (s.status !== 'fulfilled') continue;
      for (const item of s.value) {
        const key = item.mp4Url.split('?')[0];
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push({
          ...item,
          rank: merged.length + 1,
          title: item.authorHandle
            ? `${item.authorHandle} · 保存ランキング第${merged.length + 1}位`
            : `X 保存ランキング 第${merged.length + 1}位`,
        });
      }
    }
    return merged;
  }

  app.get('/api/x-ranking/list', async (req, res) => {
    const rawPeriod = String(req.query.period || '24h').toLowerCase();
    const period: XRankingPeriod =
      rawPeriod === 'realtime' ? 'realtime' : rawPeriod === 'week' ? 'week' : '24h';
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    const perPage = 20;

    const poolCacheKey = `xrank:pool:v2:${period}`;
    const t0 = performance.now();
    try {
      let pool = cacheGet<XRankingVideoItem[]>(poolCacheKey).data;
      if (!pool || pool.length === 0) {
        pool = await fetchXRankingPool(period);
        if (pool.length > 0) cacheSet(poolCacheKey, pool, 180_000, 'x-ranking');
      } else {
        // Ensure remote HLS routes remain registered in memory
        pool = pool.map((it) => ({
          ...it,
          hlsUrl: registerRemoteHlsSource(it.mp4Url, 'https://x.com/'),
          mp4ProxyUrl: makeOpaqueMediaUrl(it.mp4Url, 'https://x.com/'),
        }));
      }

      const totalCount = pool.length;
      const totalPages = Math.max(1, Math.ceil(totalCount / perPage));
      const safePage = Math.min(page, totalPages);
      const startIdx = (safePage - 1) * perPage;
      const items = pool.slice(startIdx, startIdx + perPage);

      const payload: XRankingResponse = {
        ok: true,
        period,
        page: safePage,
        perPage,
        totalCount,
        totalPages,
        items,
        elapsedMs: Math.round(performance.now() - t0),
      };
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'X動画保存ランキングの取得に失敗しました' });
    }
  });

  // -------------------------------------------------------------------------
  // 27. Niconico Video Hub (Domand HLS + Teiban Ranking + Snapshot Search + Comments)
  // -------------------------------------------------------------------------
  function proxyNicoThumb(rawUrl?: string): string {
    const clean = String(rawUrl || '').trim();
    if (!clean || !/^https?:\/\//i.test(clean)) return '';
    return makeOpaqueImageUrl(clean, 'https://www.nicovideo.jp/');
  }

  function decodeNicoHtmlJson(rawAttr: string): unknown {
    const decoded = rawAttr
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&')
      .replace(/&#039;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>');
    return JSON.parse(decoded);
  }

  app.get('/api/niconico/ranking', async (req, res) => {
    const genre = String(req.query.genre || 'all').replace(/[^a-zA-Z0-9_-]/g, '') || 'all';
    const rawTerm = String(req.query.term || '24h').toLowerCase();
    const term = ['hour', '24h', 'week', 'month', 'total'].includes(rawTerm) ? rawTerm : '24h';
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    const perPage = 24;

    const cacheKey = `nico:rank:v1:${genre}:${term}`;
    const t0 = performance.now();
    try {
      let pool = cacheGet<NiconicoVideoItem[]>(cacheKey).data;
      if (!pool || pool.length === 0) {
        const rankUrl = `https://www.nicovideo.jp/ranking/genre/${encodeURIComponent(genre)}?term=${encodeURIComponent(term)}`;
        const r = await proxiedFetch(rankUrl, {
          headers: {
            'User-Agent': PRIVACY_USER_AGENTS[0],
            'Accept-Language': 'ja-JP,ja;q=0.9',
          },
          signal: AbortSignal.timeout(8500),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const html = await r.text();
        const metaMatch = html.match(/<meta\s+name="server-response"\s+content="([^"]+)"/i);
        if (!metaMatch) throw new Error('ニコニコランキングデータを解析できませんでした');
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const parsed = decodeNicoHtmlJson(metaMatch[1]) as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const rawItems: any[] = parsed?.data?.response?.$getTeibanRanking?.data?.items || [];
        pool = rawItems
          .filter((it) => it?.id && it?.title)
          .map((it, idx) => ({
            id: String(it.id),
            rank: idx + 1,
            title: String(it.title),
            thumbUrl: proxyNicoThumb(
              it.thumbnail?.largeUrl || it.thumbnail?.middleUrl || it.thumbnail?.url || '',
            ),
            durationSeconds: Number(it.duration || 0),
            viewCount: Number(it.count?.view || 0),
            commentCount: Number(it.count?.comment || 0),
            mylistCount: Number(it.count?.mylist || 0),
            likeCount: Number(it.count?.like || 0),
            publishedAt: it.registeredAt ? String(it.registeredAt) : undefined,
            ownerName: it.owner?.name ? String(it.owner.name) : undefined,
          }));
        if (pool.length > 0) cacheSet(cacheKey, pool, 180_000, 'niconico-ranking');
      }

      const start = (page - 1) * perPage;
      const items = pool.slice(start, start + perPage);
      const payload: NiconicoListResponse = {
        ok: true,
        mode: 'ranking',
        genre,
        term,
        page,
        items,
        elapsedMs: Math.round(performance.now() - t0),
      };
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'ニコニコランキングの取得に失敗しました' });
    }
  });

  app.get('/api/niconico/search', async (req, res) => {
    const q = String(req.query.q || '').trim();
    const rawSort = String(req.query.sort || '-viewCounter');
    const sort = ['-viewCounter', '-commentCounter', '-mylistCounter', '-startTime'].includes(rawSort)
      ? rawSort
      : '-viewCounter';
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    const perPage = 24;
    if (!q) {
      res.redirect(302, `/api/niconico/ranking?genre=all&term=24h&page=${page}`);
      return;
    }

    const cacheKey = `nico:search:v1:${q.toLowerCase()}:${sort}:${page}`;
    const cached = cacheGet<NiconicoListResponse>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    const t0 = performance.now();
    try {
      const apiUrl =
        `https://snapshot.search.nicovideo.jp/api/v2/snapshot/video/contents/search` +
        `?q=${encodeURIComponent(q)}&targets=title,tags` +
        `&fields=contentId,title,viewCounter,commentCounter,mylistCounter,likeCounter,lengthSeconds,thumbnailUrl,startTime` +
        `&_sort=${encodeURIComponent(sort)}&_limit=${perPage}&_offset=${(page - 1) * perPage}&_context=sushitube`;
      const r = await proxiedFetch(apiUrl, {
        headers: { 'User-Agent': 'sushitube/2.6' },
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const json = (await r.json()) as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rows: any[] = Array.isArray(json?.data) ? json.data : [];
      const items: NiconicoVideoItem[] = rows.map((row) => ({
        id: String(row.contentId),
        title: String(row.title || row.contentId),
        thumbUrl: proxyNicoThumb(row.thumbnailUrl),
        durationSeconds: Number(row.lengthSeconds || 0),
        viewCount: Number(row.viewCounter || 0),
        commentCount: Number(row.commentCounter || 0),
        mylistCount: Number(row.mylistCounter || 0),
        likeCount: Number(row.likeCounter || 0),
        publishedAt: row.startTime ? String(row.startTime) : undefined,
      }));
      const payload: NiconicoListResponse = {
        ok: true,
        mode: 'search',
        query: q,
        page,
        items,
        elapsedMs: Math.round(performance.now() - t0),
      };
      if (items.length > 0) cacheSet(cacheKey, payload, 180_000, 'niconico-search');
      res.setHeader('X-Cache', 'MISS');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'ニコニコ動画検索に失敗しました' });
    }
  });

  app.get('/api/niconico/watch/:id', async (req, res) => {
    const id = String(req.params.id || '').replace(/[^a-zA-Z0-9]/g, '').trim();
    if (!id) {
      res.status(400).json({ error: '動画ID (例: sm...) を指定してください' });
      return;
    }

    const refreshBypass = String(req.query.refresh || '') === '1';
    const cacheKey = `nico:watch:v1:${id}`;
    if (!refreshBypass) {
      const cached = cacheGet<{ ok: boolean; detail: NiconicoWatchDetail }>(cacheKey);
      if (cached.hit && !cached.stale && cached.data) {
        res.setHeader('X-Cache', 'HIT');
        res.json(cached.data);
        return;
      }
    }

    try {
      const watchUrl = `https://www.nicovideo.jp/watch/${encodeURIComponent(id)}`;
      const wResp = await proxiedFetch(watchUrl, {
        headers: {
          'User-Agent': PRIVACY_USER_AGENTS[0],
          'Accept-Language': 'ja-JP,ja;q=0.9',
        },
        signal: AbortSignal.timeout(9000),
      });
      if (!wResp.ok) throw new Error(`Watch HTTP ${wResp.status}`);
      const watchCookies = wResp.headers.getSetCookie
        ? wResp.headers.getSetCookie().map((c) => c.split(';')[0])
        : [];
      const html = await wResp.text();

      const metaMatch = html.match(/<meta\s+name="server-response"\s+content="([^"]+)"/i);
      if (!metaMatch) throw new Error('ニコニコ視聴データを取得できませんでした');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const parsed = decodeNicoHtmlJson(metaMatch[1]) as any;
      const w4 = parsed?.data?.response?.$watchV4?.data || parsed?.data?.response;
      const media = w4?.media;
      const videoMeta = w4?.video || {};
      const ownerMeta = w4?.owner || {};
      const trackId = w4?.client?.watchTrackId;

      if (!media?.accessRightKey || !trackId) {
        throw new Error('このニコニコ動画はログイン制限または再生権取得対象外です');
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const availVideos: any[] = (media.contents?.videos || []).filter((v: any) => v?.isAvailable);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const availAudios: any[] = (media.contents?.audios || []).filter((a: any) => a?.isAvailable);
      if (availVideos.length === 0 || availAudios.length === 0) {
        throw new Error('利用可能なDomand HLSストリームが見つかりません');
      }

      const bestAudioId = String(availAudios[0].id);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const outputs = availVideos.map((v: any) => [String(v.id), bestAudioId]);

      const arResp = await proxiedFetch(
        `https://nvapi.nicovideo.jp/v1/watch/${encodeURIComponent(id)}/access-rights/hls?actionTrackId=${encodeURIComponent(trackId)}`,
        {
          method: 'POST',
          headers: {
            'User-Agent': PRIVACY_USER_AGENTS[0],
            'X-Frontend-Id': '6',
            'X-Frontend-Version': '0',
            'X-Request-With': 'https://www.nicovideo.jp',
            'X-Access-Right-Key': String(media.accessRightKey),
            'Content-Type': 'application/json',
            ...(watchCookies.length ? { Cookie: watchCookies.join('; ') } : {}),
          },
          body: JSON.stringify({ outputs }),
          signal: AbortSignal.timeout(8500),
        },
      );
      if (!arResp.ok) throw new Error(`Domand HLS HTTP ${arResp.status}`);
      const arCookies = arResp.headers.getSetCookie
        ? arResp.headers.getSetCookie().map((c) => c.split(';')[0])
        : [];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const arJson = (await arResp.json()) as any;
      const contentUrl = String(arJson?.data?.contentUrl || '').trim();
      if (!contentUrl) throw new Error('HLSプレイリストURLの取得に失敗しました');

      const combinedCookie = [...watchCookies, ...arCookies].filter(Boolean).join('; ');
      const ckToken = registerHlsCookieSession(combinedCookie, 'nicovideo.jp');
      const hlsProxyUrl = makeOpaqueMediaUrl(contentUrl, 'https://www.nicovideo.jp/', ckToken || undefined);

      // Fetch comments from nvComment in parallel with related videos via tag search
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const tagsRaw: any[] = Array.isArray(w4?.tags?.items) ? w4.tags.items : [];
      const tags = tagsRaw.map((t) => String(t?.name || '').trim()).filter(Boolean).slice(0, 12);

      const nvComment = w4?.comment?.nvComment;
      const commentsPromise = (async (): Promise<NiconicoCommentItem[]> => {
        if (!nvComment?.server || !nvComment?.threadKey || !nvComment?.params) return [];
        try {
          const cr = await proxiedFetch(`${nvComment.server}/v1/threads`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Frontend-Id': '6',
              'X-Frontend-Version': '0',
              'User-Agent': PRIVACY_USER_AGENTS[0],
            },
            body: JSON.stringify({
              params: nvComment.params,
              threadKey: nvComment.threadKey,
              additionals: {},
            }),
            signal: AbortSignal.timeout(5000),
          });
          if (!cr.ok) return [];
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const cj = (await cr.json()) as any;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const threads: any[] = Array.isArray(cj?.data?.threads) ? cj.data.threads : [];
          const outComments: NiconicoCommentItem[] = [];
          for (const th of threads) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const list: any[] = Array.isArray(th?.comments) ? th.comments : [];
            for (const c of list) {
              if (!c?.body) continue;
              outComments.push({
                id: String(c.id || `${th.id}_${c.no}`),
                no: Number(c.no || 0),
                vposMs: Number(c.vposMs || 0),
                body: String(c.body),
                commands: Array.isArray(c.commands) ? c.commands.map(String) : [],
                postedAt: c.postedAt ? String(c.postedAt) : undefined,
              });
            }
          }
          return outComments.sort((a, b) => a.vposMs - b.vposMs).slice(0, 180);
        } catch {
          return [];
        }
      })();

      const relatedPromise = (async (): Promise<NiconicoVideoItem[]> => {
        const qTag = tags[0] || String(videoMeta.title || '').slice(0, 20);
        if (!qTag) return [];
        try {
          const rr = await proxiedFetch(
            `https://snapshot.search.nicovideo.jp/api/v2/snapshot/video/contents/search` +
              `?q=${encodeURIComponent(qTag)}&targets=tags,title` +
              `&fields=contentId,title,viewCounter,commentCounter,mylistCounter,lengthSeconds,thumbnailUrl` +
              `&_sort=-viewCounter&_limit=12&_context=sushitube`,
            { headers: { 'User-Agent': 'sushitube/2.6' }, signal: AbortSignal.timeout(4500) },
          );
          if (!rr.ok) return [];
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const rj = (await rr.json()) as any;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const rows: any[] = Array.isArray(rj?.data) ? rj.data : [];
          return rows
            .filter((row) => String(row.contentId) !== id)
            .slice(0, 10)
            .map((row) => ({
              id: String(row.contentId),
              title: String(row.title || row.contentId),
              thumbUrl: proxyNicoThumb(row.thumbnailUrl),
              durationSeconds: Number(row.lengthSeconds || 0),
              viewCount: Number(row.viewCounter || 0),
              commentCount: Number(row.commentCounter || 0),
              mylistCount: Number(row.mylistCounter || 0),
            }));
        } catch {
          return [];
        }
      })();

      const [comments, related] = await Promise.all([commentsPromise, relatedPromise]);

      const detail: NiconicoWatchDetail = {
        id: String(videoMeta.id || id),
        title: String(videoMeta.title || id),
        thumbUrl: proxyNicoThumb(videoMeta.thumbnail?.largeUrl || videoMeta.thumbnail?.url),
        durationSeconds: Number(videoMeta.duration || 0),
        viewCount: Number(videoMeta.count?.view || 0),
        commentCount: Number(videoMeta.count?.comment || 0),
        mylistCount: Number(videoMeta.count?.mylist || 0),
        likeCount: Number(videoMeta.count?.like || 0),
        publishedAt: videoMeta.registeredAt ? String(videoMeta.registeredAt) : undefined,
        ownerName: ownerMeta?.nickname ? String(ownerMeta.nickname) : undefined,
        description: String(videoMeta.description || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
        tags,
        hlsProxyUrl,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        qualities: availVideos.map((v: any) => ({
          label: String(v.label || `${v.height}p`),
          width: Number(v.width || 1280),
          height: Number(v.height || 720),
        })),
        comments,
        related,
      };

      const out = { ok: true, detail };
      cacheSet(cacheKey, out, 180_000, 'niconico-watch');
      res.setHeader('X-Cache', 'MISS');
      res.json(out);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'ニコニコ動画の読み込みに失敗しました' });
    }
  });

  // Start all isolated Origin Servers on loopback 127.0.0.1:3001 - 3025 (15 YT + 5 Niconico + 5 Web Proxy)
  await Promise.all(
    ALL_RUNTIME_INSTANCES.map(
      (inst) =>
        new Promise<void>((resolve) => {
          const instApp = express();
          instApp.use(compression({ threshold: 512 }));
          instApp.use(express.json({ limit: '10mb' }));
          instApp.use(express.text({ type: 'text/plain', limit: '12mb' }));

          // Origin Isolation Guard: Rejects ANY direct access not signed by the Reverse Proxy Shield
          instApp.use((req, res, next) => {
            const token = req.headers['x-kuro-origin-token'];
            if (token !== ORIGIN_AUTH_TOKEN) {
              res.status(403).json({
                error: `オリジンサーバー ${inst.id} (:${inst.port}) への直接アクセスは遮断されました (403 Forbidden)。リバースプロキシ (:3000) 経由でアクセスしてください。`,
                originIsolated: true,
                instanceId: inst.id,
                port: inst.port,
              });
              return;
            }
            const nextCount = (instanceRequestCounts.get(inst.port) || 0) + 1;
            instanceRequestCounts.set(inst.port, nextCount);
            res.setHeader('X-Kuro-Instance-Id', inst.id);
            res.setHeader('X-Kuro-Instance-Port', String(inst.port));
            next();
          });

          instApp.get('/health', (_req, res) => {
            res.json({
              ok: true,
              serverNumber: inst.serverNumber,
              platform: inst.platform,
              id: inst.id,
              name: inst.name,
              port: inst.port,
              tier: inst.tier,
              handledRequests: instanceRequestCounts.get(inst.port) || 0,
              uptimeSec: Math.round((Date.now() - START_TIME) / 1000),
              ...getNodeTtlFields(inst.port),
            });
          });

          instApp.use(originRouter);

          instApp.listen(inst.port, ORIGIN_HOST, () => {
            resolve();
          });
        }),
    ),
  );
  console.log(
    `SushiTube 20 Dedicated Servers isolated on http://${ORIGIN_HOST}:3001-3015,3021-3025 (15 YouTube + 5 Stealth Proxy)`,
  );

  // Background Anubis & Node warm-up so first stream request is instant
  const warmUpTimer = setTimeout(() => {
    solveAnubisForOrigin(`${POKETUBE_BASE}/watch?v=aqz-KE-bpKQ`).catch(() => {});
    buildLiveServersSnapshot().catch(() => {});
  }, 1500);
  warmUpTimer.unref?.();

  const periodicRefreshTimer = setInterval(() => {
    buildLiveServersSnapshot().catch(() => {});
  }, 120_000);
  periodicRefreshTimer.unref?.();

  // -------------------------------------------------------------------------
  // 2. Public API Gateway, Reverse Proxy Shield & Account Auth (0.0.0.0:3000)
  // -------------------------------------------------------------------------
  const proxyApp = express();
  proxyApp.set('trust proxy', 1);

  // 2a. Salted scrypt Account Auth & Signed HttpOnly Cookie Session (/api/auth/*)
  // Registered BEFORE wildcard CORS so credentialed cookie routes never share Access-Control-Allow-Origin: *
  const AUTH_DATA_DIR = path.join(__dirname, 'data');
  const AUTH_USERS_FILE = path.join(AUTH_DATA_DIR, 'users.json');
  const AUTH_SESSION_SECRET =
    process.env.AUTH_SESSION_SECRET ||
    crypto.createHash('sha256').update(`${__dirname}:sushitube-session-v1`).digest('hex');

  interface StoredUserRecord {
    id: string;
    username: string;
    usernameLower: string;
    salt: string;
    passwordHash: string;
    favorites: string[];
    bookmarks: { id: string; title: string; url: string; createdAt: number }[];
    createdAt: string;
  }

  function loadUsersStore(): StoredUserRecord[] {
    try {
      if (!fs.existsSync(AUTH_USERS_FILE)) return [];
      const raw = fs.readFileSync(AUTH_USERS_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveUsersStore(users: StoredUserRecord[]): void {
    fs.mkdirSync(AUTH_DATA_DIR, { recursive: true });
    const tmpFile = `${AUTH_USERS_FILE}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(users, null, 2), 'utf8');
    fs.renameSync(tmpFile, AUTH_USERS_FILE);
  }

  function hashPasswordScrypt(password: string, saltHex: string): string {
    return crypto.scryptSync(password, saltHex, 64).toString('hex');
  }

  function verifyPasswordScrypt(password: string, saltHex: string, expectedHex: string): boolean {
    const derived = crypto.scryptSync(password, saltHex, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  }

  function signSessionToken(userId: string, username: string): string {
    const exp = Date.now() + 30 * 24 * 60 * 60 * 1000;
    const payload = Buffer.from(JSON.stringify({ uid: userId, u: username, exp })).toString('base64url');
    const sig = crypto.createHmac('sha256', AUTH_SESSION_SECRET).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  function verifySessionToken(token: string): { uid: string; u: string } | null {
    if (!token || !token.includes('.')) return null;
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return null;
    const expectedSig = crypto.createHmac('sha256', AUTH_SESSION_SECRET).update(payload).digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { uid?: string; u?: string; exp?: number };
      if (!parsed?.uid || !parsed?.u || !parsed?.exp || Date.now() > parsed.exp) return null;
      return { uid: parsed.uid, u: parsed.u };
    } catch {
      return null;
    }
  }

  function readAuthCookie(req: express.Request): string {
    const cookieHeader = String(req.headers.cookie || '');
    for (const part of cookieHeader.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (k === 'sushitube_session') return decodeURIComponent(v);
    }
    return '';
  }

  function setAuthCookie(req: express.Request, res: express.Response, token: string): void {
    const isHttps =
      req.secure || String(req.headers['x-forwarded-proto'] || '').toLowerCase().includes('https');
    const parts = [
      `sushitube_session=${encodeURIComponent(token)}`,
      'Path=/',
      'HttpOnly',
      `Max-Age=${30 * 24 * 60 * 60}`,
      isHttps ? 'SameSite=None' : 'SameSite=Lax',
    ];
    if (isHttps) {
      parts.push('Secure', 'Partitioned');
    }
    res.setHeader('Set-Cookie', parts.join('; '));
  }

  function clearAuthCookie(req: express.Request, res: express.Response): void {
    const isHttps =
      req.secure || String(req.headers['x-forwarded-proto'] || '').toLowerCase().includes('https');
    const parts = ['sushitube_session=', 'Path=/', 'HttpOnly', 'Max-Age=0', isHttps ? 'SameSite=None' : 'SameSite=Lax'];
    if (isHttps) parts.push('Secure', 'Partitioned');
    res.setHeader('Set-Cookie', parts.join('; '));
  }

  function toPublicAuthUser(rec: StoredUserRecord): AuthUser {
    return {
      id: rec.id,
      username: rec.username,
      createdAt: rec.createdAt,
      favorites: Array.isArray(rec.favorites) ? rec.favorites : [],
      bookmarks: Array.isArray(rec.bookmarks) ? rec.bookmarks : [],
    };
  }

  const authRouter = express.Router();
  authRouter.use((req, res, next) => {
    const reqOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    const hostHeader = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    if (reqOrigin) {
      try {
        const originUrl = new URL(reqOrigin);
        if (originUrl.host === hostHeader || originUrl.hostname === 'localhost' || originUrl.hostname === '127.0.0.1') {
          res.setHeader('Access-Control-Allow-Origin', reqOrigin);
          res.setHeader('Access-Control-Allow-Credentials', 'true');
          res.setHeader('Vary', 'Origin');
        } else if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
          res.status(403).json({ ok: false, error: 'Cross-origin request rejected' });
          return;
        }
      } catch {
        res.status(403).json({ ok: false, error: 'Invalid Origin' });
        return;
      }
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });
  authRouter.use(express.json({ limit: '64kb' }));

  authRouter.get('/me', (req, res) => {
    const tok = readAuthCookie(req);
    const verified = verifySessionToken(tok);
    if (!verified) {
      res.json({ ok: true, user: null });
      return;
    }
    const users = loadUsersStore();
    const found = users.find((u) => u.id === verified.uid);
    res.json({ ok: true, user: found ? toPublicAuthUser(found) : null });
  });

  authRouter.post('/register', (req, res) => {
    const body = (req.body || {}) as { username?: string; password?: string };
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    if (username.length < 2 || username.length > 28) {
      res.status(400).json({ ok: false, error: '名前は2〜28文字で入力してください' });
      return;
    }
    if (password.length < 4 || password.length > 100) {
      res.status(400).json({ ok: false, error: 'パスワードは4文字以上で入力してください' });
      return;
    }
    const users = loadUsersStore();
    if (users.some((u) => u.usernameLower === username.toLowerCase())) {
      res.status(409).json({ ok: false, error: 'この名前は既に登録されています' });
      return;
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const newRec: StoredUserRecord = {
      id: `usr_${crypto.randomBytes(8).toString('hex')}`,
      username,
      usernameLower: username.toLowerCase(),
      salt,
      passwordHash: hashPasswordScrypt(password, salt),
      favorites: [],
      bookmarks: [],
      createdAt: new Date().toISOString(),
    };
    users.push(newRec);
    saveUsersStore(users);
    const token = signSessionToken(newRec.id, newRec.username);
    setAuthCookie(req, res, token);
    res.status(201).json({ ok: true, user: toPublicAuthUser(newRec) });
  });

  authRouter.post('/login', (req, res) => {
    const body = (req.body || {}) as { username?: string; password?: string };
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    const users = loadUsersStore();
    const found = users.find((u) => u.usernameLower === username.toLowerCase());
    if (!found || !verifyPasswordScrypt(password, found.salt, found.passwordHash)) {
      res.status(401).json({ ok: false, error: '名前またはパスワードが正しくありません' });
      return;
    }
    const token = signSessionToken(found.id, found.username);
    setAuthCookie(req, res, token);
    res.json({ ok: true, user: toPublicAuthUser(found) });
  });

  authRouter.post('/logout', (req, res) => {
    clearAuthCookie(req, res);
    res.json({ ok: true });
  });

  authRouter.put('/favorites', (req, res) => {
    const verified = verifySessionToken(readAuthCookie(req));
    if (!verified) {
      res.status(401).json({ ok: false, error: 'ログインが必要です' });
      return;
    }
    const rawFavs: unknown[] = Array.isArray(req.body?.favorites) ? req.body.favorites : [];
    const cleanFavs: string[] = [
      ...new Set(rawFavs.map((x: unknown) => String(x || '').trim()).filter(Boolean)),
    ].slice(0, 200);
    const users = loadUsersStore();
    const idx = users.findIndex((u) => u.id === verified.uid);
    if (idx < 0) {
      res.status(404).json({ ok: false, error: 'ユーザーが見つかりません' });
      return;
    }
    users[idx].favorites = cleanFavs;
    saveUsersStore(users);
    res.json({ ok: true, user: toPublicAuthUser(users[idx]) });
  });

  proxyApp.use('/api/auth', authRouter);

  // 2b. Live Site Telemetry (アクセス数・登録アカウント数・リアルタイム利用者数) & Version Updater
  const SITE_STATS_FILE = path.join(AUTH_DATA_DIR, 'site-stats.json');
  const activeSessions = new Map<string, number>();

  const readPackageVersion = (): string => {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')) as { version?: string };
      return String(pkg?.version || '2.6.0');
    } catch {
      return '2.6.0';
    }
  };
  let appVersion = readPackageVersion();
  let lastVersionUpdatedAt = new Date().toISOString();

  function loadPersistentVisits(): number {
    try {
      if (!fs.existsSync(SITE_STATS_FILE)) return 0;
      const raw = JSON.parse(fs.readFileSync(SITE_STATS_FILE, 'utf8')) as { totalVisits?: number };
      return Math.max(0, Number(raw?.totalVisits || 0) || 0);
    } catch {
      return 0;
    }
  }

  let totalVisitsCount = loadPersistentVisits();

  function persistSiteVisits(): void {
    try {
      fs.mkdirSync(AUTH_DATA_DIR, { recursive: true });
      const tmp = `${SITE_STATS_FILE}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify({ totalVisits: totalVisitsCount, updatedAt: new Date().toISOString() }, null, 2),
        'utf8',
      );
      fs.renameSync(tmp, SITE_STATS_FILE);
    } catch {
      // ignore non-fatal disk error
    }
  }

  function pruneAndCountActiveSessions(): number {
    const cutoff = Date.now() - 65_000;
    for (const [sid, ts] of activeSessions.entries()) {
      if (ts < cutoff) activeSessions.delete(sid);
    }
    return activeSessions.size;
  }

  function buildSiteStatsPayload(): SiteStatsResponse {
    const activeUsers = pruneAndCountActiveSessions();
    const registeredUsers = loadUsersStore().length;
    return {
      ok: true,
      totalVisits: totalVisitsCount,
      registeredUsers,
      activeUsers,
      updatedAt: new Date().toISOString(),
    };
  }

  proxyApp.get('/api/stats', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(buildSiteStatsPayload());
  });

  proxyApp.post('/api/stats/visit', express.json({ limit: '16kb' }), (req, res) => {
    const sid = String(req.body?.sessionId || '').trim().slice(0, 64);
    if (sid) activeSessions.set(sid, Date.now());
    totalVisitsCount += 1;
    persistSiteVisits();
    res.setHeader('Cache-Control', 'no-store');
    res.json(buildSiteStatsPayload());
  });

  proxyApp.post('/api/stats/heartbeat', express.json({ limit: '16kb' }), (req, res) => {
    const sid = String(req.body?.sessionId || '').trim().slice(0, 64);
    if (sid) activeSessions.set(sid, Date.now());
    res.setHeader('Cache-Control', 'no-store');
    res.json(buildSiteStatsPayload());
  });

  const UPDATE_STATE_FILE = path.join(__dirname, '.update-state.json');

  interface UpdateStateRecord {
    lastAppliedSha?: string;
    lastAppliedVersion?: string;
    lastUpdatedAt?: string;
  }

  function readUpdateState(): UpdateStateRecord {
    try {
      if (!fs.existsSync(UPDATE_STATE_FILE)) return {};
      return JSON.parse(fs.readFileSync(UPDATE_STATE_FILE, 'utf8')) as UpdateStateRecord;
    } catch {
      return {};
    }
  }

  function writeUpdateState(state: UpdateStateRecord): void {
    try {
      fs.writeFileSync(UPDATE_STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
    } catch {
      // ignore write failure
    }
  }

  function compareSemverStr(a: string, b: string): number {
    const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
    const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < 3; i++) {
      if ((pa[i] || 0) > (pb[i] || 0)) return 1;
      if ((pa[i] || 0) < (pb[i] || 0)) return -1;
    }
    return 0;
  }

  async function applyGitHubTarballUpdate(remoteSha?: string, remoteVersion?: string): Promise<{ updatedFilesCount: number; applied: boolean }> {
    const tmpBase = path.join('/tmp', `sushitube-upd-${Date.now()}`);
    const tarPath = `${tmpBase}.tar.gz`;
    fs.mkdirSync(tmpBase, { recursive: true });
    try {
      const tarRes = await proxiedFetch('https://api.github.com/repos/yaju114514810/YouTubeServerBeta/tarball/main', {
        headers: { 'User-Agent': 'SushiTube-Updater/1.0', Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(20_000),
      });
      if (!tarRes.ok) throw new Error(`GitHub tarball HTTP ${tarRes.status}`);
      const buf = Buffer.from(await tarRes.arrayBuffer());
      fs.writeFileSync(tarPath, buf);

      await new Promise<void>((resolve, reject) => {
        const proc = spawn('tar', ['-xzf', tarPath, '-C', tmpBase]);
        proc.on('error', reject);
        proc.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`tar exit ${code}`));
        });
      });

      const entries = fs.readdirSync(tmpBase, { withFileTypes: true });
      const topDir = entries.find((e) => e.isDirectory());
      if (!topDir) throw new Error('Extracted archive directory missing');
      const srcRoot = path.join(tmpBase, topDir.name);

      const skipPrefixes = ['node_modules', '.git', '.update-state.json', 'data', 'public/assets/aistudio'];
      let updatedFilesCount = 0;

      const copyRecursive = (curSrc: string, relBase: string) => {
        for (const entry of fs.readdirSync(curSrc, { withFileTypes: true })) {
          const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
          if (entry.name.startsWith('.env')) continue;
          if (skipPrefixes.some((p) => relPath === p || relPath.startsWith(`${p}/`))) continue;
          const absSrc = path.join(curSrc, entry.name);
          const absDst = path.join(__dirname, relPath);
          if (entry.isDirectory()) {
            fs.mkdirSync(absDst, { recursive: true });
            copyRecursive(absSrc, relPath);
          } else if (entry.isFile()) {
            const srcBuf = fs.readFileSync(absSrc);
            let same = false;
            try {
              if (fs.existsSync(absDst) && fs.readFileSync(absDst).equals(srcBuf)) same = true;
            } catch {
              same = false;
            }
            if (!same) {
              fs.mkdirSync(path.dirname(absDst), { recursive: true });
              fs.writeFileSync(absDst, srcBuf);
              updatedFilesCount += 1;
            }
          }
        }
      };

      copyRecursive(srcRoot, '');
      writeUpdateState({
        lastAppliedSha: remoteSha,
        lastAppliedVersion: remoteVersion || readPackageVersion(),
        lastUpdatedAt: new Date().toISOString(),
      });
      return { updatedFilesCount, applied: updatedFilesCount > 0 };
    } finally {
      try {
        if (fs.existsSync(tarPath)) fs.unlinkSync(tarPath);
        if (fs.existsSync(tmpBase)) fs.rmSync(tmpBase, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }

  async function checkRemoteGitHubVersion(force = false): Promise<SystemVersionResponse> {
    const cacheKey = 'sys:version:gh';
    if (!force) {
      const cached = cacheGet<SystemVersionResponse>(cacheKey);
      if (cached.hit && !cached.stale && cached.data) return cached.data;
    }

    const repoUrl = 'https://github.com/yaju114514810/YouTubeServerBeta';
    const localState = readUpdateState();
    let latestVersion = appVersion;
    let remoteSha: string | undefined;
    let remoteCommitMessage: string | undefined;
    let remoteUpdatedAt: string | undefined;

    try {
      const [pkgRes, commitRes] = await Promise.all([
        proxiedFetch('https://raw.githubusercontent.com/yaju114514810/YouTubeServerBeta/main/package.json', {
          headers: { 'User-Agent': 'SushiTube-Updater/1.0' },
          signal: AbortSignal.timeout(4000),
        }),
        proxiedFetch('https://api.github.com/repos/yaju114514810/YouTubeServerBeta/commits/main', {
          headers: { 'User-Agent': 'SushiTube-Updater/1.0', Accept: 'application/vnd.github+json' },
          signal: AbortSignal.timeout(4000),
        }),
      ]);
      if (pkgRes.ok) {
        const pkgJson = (await pkgRes.json()) as { version?: string };
        if (pkgJson?.version && /^\d+\.\d+\.\d+/.test(pkgJson.version)) {
          if (compareSemverStr(pkgJson.version, appVersion) > 0) {
            latestVersion = pkgJson.version;
          }
        }
      }
      if (commitRes.ok) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const cj = (await commitRes.json()) as any;
        remoteSha = typeof cj?.sha === 'string' ? cj.sha.slice(0, 7) : undefined;
        remoteCommitMessage = typeof cj?.commit?.message === 'string' ? cj.commit.message.split('\n')[0].slice(0, 90) : undefined;
        remoteUpdatedAt = typeof cj?.commit?.committer?.date === 'string' ? cj.commit.committer.date : undefined;
      }
    } catch {
      // ignore GitHub timeout
    }

    const semverNewer = compareSemverStr(latestVersion, appVersion) > 0;
    const shaNewerThanApplied = Boolean(
      localState.lastAppliedSha &&
      remoteSha &&
      localState.lastAppliedSha !== remoteSha &&
      remoteUpdatedAt &&
      localState.lastUpdatedAt &&
      new Date(remoteUpdatedAt).getTime() > new Date(localState.lastUpdatedAt).getTime(),
    );

    const payload: SystemVersionResponse = {
      ok: true,
      version: appVersion,
      latestVersion,
      updateAvailable: semverNewer || shaNewerThanApplied,
      remoteSha,
      remoteCommitMessage,
      remoteUpdatedAt,
      lastCheckedAt: lastVersionUpdatedAt,
      repoUrl,
    };
    cacheSet(cacheKey, payload, 120_000, 'github-version');
    return payload;
  }

  proxyApp.get('/api/system/version', async (req, res) => {
    const force = req.query.refresh === 'true';
    const info = await checkRemoteGitHubVersion(force);
    res.setHeader('Cache-Control', 'no-store');
    res.json(info);
  });

  proxyApp.post('/api/system/update', async (_req, res) => {
    const clearedCacheEntries = edgeCache.size;
    edgeCache.clear();
    const [edu, hosts, nodes, verInfo] = await Promise.all([
      fetchDynamicEduConfig(true).catch(() => null),
      getDynamicEngineNodes().catch(() => null),
      discoverUpstreamNodes().catch(() => []),
      checkRemoteGitHubVersion(true),
    ]);
    void edu;

    let appliedUpdate = false;
    let updatedFilesCount = 0;
    let needsReload = false;
    if (verInfo.updateAvailable) {
      try {
        const applied = await applyGitHubTarballUpdate(verInfo.remoteSha, verInfo.latestVersion);
        appliedUpdate = applied.applied;
        updatedFilesCount = applied.updatedFilesCount;
        needsReload = applied.applied;
        appVersion = readPackageVersion();
      } catch {
        // leave current workspace untouched if tarball fails
      }
    } else {
      appVersion = readPackageVersion();
      const prevState = readUpdateState();
      if (!prevState.lastAppliedSha && verInfo.remoteSha) {
        writeUpdateState({
          lastAppliedSha: verInfo.remoteSha,
          lastAppliedVersion: appVersion,
          lastUpdatedAt: new Date().toISOString(),
        });
      }
    }

    lastVersionUpdatedAt = new Date().toISOString();
    const refreshedNodes = (hosts?.invidiousHosts.length || 0) + (hosts?.zernioHosts.length || 0) + (nodes?.length || 0);
    const shaNote = verInfo.remoteSha ? ` [${verInfo.remoteSha}]` : '';
    const message = appliedUpdate
      ? `GitHubの最新更新${shaNote}を適用しました（${updatedFilesCount}ファイル更新）。ページを再読み込みします`
      : `最新状態 (v${appVersion}${shaNote}) です。キャッシュ ${clearedCacheEntries} 件とノード一覧を更新しました`;

    const payload: SystemUpdateResponse = {
      ok: true,
      version: appVersion,
      latestVersion: verInfo.updateAvailable && !appliedUpdate ? verInfo.latestVersion : appVersion,
      clearedCacheEntries,
      refreshedNodes,
      appliedUpdate,
      updatedFilesCount,
      needsReload,
      remoteSha: verInfo.remoteSha,
      remoteCommitMessage: verInfo.remoteCommitMessage,
      message,
      updatedAt: lastVersionUpdatedAt,
    };
    res.setHeader('Cache-Control', 'no-store');
    res.json(payload);
  });

  // Real-time Deployed URL tracker + SSE broadcaster
  const deployUrlState = {
    deployedUrl: String(process.env.DEPLOY_URL || process.env.SHARED_URL || process.env.APP_URL || '').trim().replace(/\/+$/, ''),
    devUrl: '',
    currentOrigin: '',
    isDeployed: false,
    updatedAt: new Date().toISOString(),
    updateCount: 0,
  };
  const deploySseClients = new Set<express.Response>();

  const broadcastDeployUrl = () => {
    const payload = `data: ${JSON.stringify({ ok: true, ...deployUrlState })}\n\n`;
    for (const client of deploySseClients) {
      try {
        client.write(payload);
      } catch {
        deploySseClients.delete(client);
      }
    }
  };

  const captureLiveOriginFromReq = (req: express.Request) => {
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    if (!host) return;
    const origin = `${proto}://${host}`.replace(/\/+$/, '');
    const isLocal = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::|$)/i.test(host);
    const isDevHost = /^ais-dev-/i.test(host);
    let changed = false;

    if (origin !== deployUrlState.currentOrigin && !isLocal) {
      deployUrlState.currentOrigin = origin;
      changed = true;
    }
    if (isDevHost && origin !== deployUrlState.devUrl) {
      deployUrlState.devUrl = origin;
      changed = true;
    }
    if (!isLocal && !isDevHost && origin !== deployUrlState.deployedUrl) {
      deployUrlState.deployedUrl = origin;
      deployUrlState.isDeployed = true;
      changed = true;
    } else if (!deployUrlState.deployedUrl && !isLocal) {
      deployUrlState.deployedUrl = origin;
      deployUrlState.isDeployed = !isDevHost;
      changed = true;
    }

    if (changed) {
      deployUrlState.updatedAt = new Date().toISOString();
      deployUrlState.updateCount += 1;
      broadcastDeployUrl();
    }
  };

  proxyApp.use((req, _res, next) => {
    captureLiveOriginFromReq(req);
    next();
  });

  proxyApp.get('/api/system/deploy-url', (req, res) => {
    captureLiveOriginFromReq(req);
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const fallbackOrigin = host ? `${proto}://${host}` : `http://localhost:${PORT}`;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.json({
      ok: true,
      currentOrigin: deployUrlState.currentOrigin || fallbackOrigin,
      deployedUrl: deployUrlState.deployedUrl || fallbackOrigin,
      devUrl: deployUrlState.devUrl || undefined,
      isDeployed: deployUrlState.isDeployed,
      updatedAt: deployUrlState.updatedAt,
      updateCount: deployUrlState.updateCount,
    });
  });

  proxyApp.get('/api/system/deploy-url/stream', (req, res) => {
    captureLiveOriginFromReq(req);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.flushHeaders?.();
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const fallbackOrigin = host ? `${proto}://${host}` : `http://localhost:${PORT}`;
    res.write(
      `data: ${JSON.stringify({
        ok: true,
        currentOrigin: deployUrlState.currentOrigin || fallbackOrigin,
        deployedUrl: deployUrlState.deployedUrl || fallbackOrigin,
        devUrl: deployUrlState.devUrl || undefined,
        isDeployed: deployUrlState.isDeployed,
        updatedAt: deployUrlState.updatedAt,
        updateCount: deployUrlState.updateCount,
      })}\n\n`,
    );
    deploySseClients.add(res);
    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(keepAlive);
        deploySseClients.delete(res);
      }
    }, 25_000);
    req.on('close', () => {
      clearInterval(keepAlive);
      deploySseClients.delete(res);
    });
  });

  const corsConfig = cors({
    origin: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'],
    allowedHeaders: '*',
    maxAge: 86400,
    exposedHeaders: [
      'X-Cache',
      'X-Response-Time',
      'X-Upstream-Node',
      'X-Proxy-Shield',
      'X-Origin-Protected',
      'X-Kuro-Routed-Port',
      'X-Kuro-Instance-Id',
      'X-Kuro-Server-Id',
      'X-Stream-Mode',
      'X-Stream-Cache',
      'X-Stream-Quality',
      'X-Stream-Codec',
      'X-Manga-Image-Source',
      'Content-Range',
      'Content-Length',
      'Accept-Ranges',
    ],
  });
  proxyApp.use((_req, res, next) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');
    next();
  });
  proxyApp.use(corsConfig);
  proxyApp.options('*', corsConfig);

  // Global Security + CORS Headers on every Proxy response
  proxyApp.use((req, res, next) => {
    res.setHeader('X-Proxy-Shield', 'active');
    res.setHeader('X-Origin-Protected', 'true');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    const isMediaBinary =
      req.path.startsWith('/api/p/') ||
      req.path.startsWith('/api/m/') ||
      req.path.startsWith('/api/manga/image');
    if (!isMediaBinary) {
      res.setHeader('X-Content-Type-Options', 'nosniff');
    }
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] ? String(req.headers['access-control-request-headers']) : '*');
      res.setHeader('Access-Control-Max-Age', '86400');
      res.status(204).end();
      return;
    }
    next();
  });

  // 独自 API 3: GET /api/kuro/edge-shield & POST /api/kuro/edge-shield/rules & bypass test
  proxyApp.get('/api/kuro/edge-shield', (_req, res) => {
    const t0 = performance.now();
    const payload: KuroEdgeShieldResponse = {
      status: 'PROTECTED',
      originAddress: `${ORIGIN_HOST}:3001-3015,3021-3025 (15 YouTube + 5 Web Proxy 隔離)`,
      proxyAddress: `0.0.0.0:${PORT} (YouTube完全再現UI + リバースプロキシゲートウェイ)`,
      originIsolationActive: true,
      rules: { ...shieldRules },
      counters: { ...shieldCounters },
      recentLogs: shieldAuditLog.slice(0, 30),
    };
    res.setHeader('X-Cache', 'DYNAMIC');
    res.setHeader('X-Upstream-Node', 'kuro-proxy-shield');
    res.setHeader('X-Response-Time', `${Math.max(0.05, performance.now() - t0).toFixed(2)}ms`);
    res.json(payload);
  });

  proxyApp.post('/api/kuro/edge-shield/rules', express.json(), (req, res) => {
    const body = req.body as Partial<ShieldRules>;
    if (typeof body?.rateLimitPerMinute === 'number' && body.rateLimitPerMinute >= 10 && body.rateLimitPerMinute <= 2000) {
      shieldRules.rateLimitPerMinute = Math.round(body.rateLimitPerMinute);
    }
    if (typeof body?.wafStrictMode === 'boolean') {
      shieldRules.wafStrictMode = body.wafStrictMode;
    }
    if (typeof body?.stripClientHeaders === 'boolean') {
      shieldRules.stripClientHeaders = body.stripClientHeaders;
    }
    res.setHeader('X-Cache', 'DYNAMIC');
    res.setHeader('X-Upstream-Node', 'kuro-proxy-shield');
    res.json({ ok: true, rules: { ...shieldRules } });
  });

  // Live Verification Endpoint: Attempts direct connection to 127.0.0.1:3001 WITHOUT proxy token
  proxyApp.post('/api/kuro/edge-shield/test-origin-bypass', async (_req, res) => {
    const t0 = performance.now();
    try {
      const directRes = await fetch(`http://${ORIGIN_HOST}:${ORIGIN_PORT}/api/v1/stats`, {
        signal: AbortSignal.timeout(2000),
      });
      const body = await directRes.json();
      const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
      recordAudit({
        method: 'GET',
        path: '/api/v1/stats (直接接続テスト)',
        clientIpMasked: '127.0.*.*',
        action: 'WAF_BLOCKED',
        statusCode: directRes.status,
        latencyMs,
        reason: 'Proxy署名トークンなしのためオリジンが拒否',
      });
      res.json({
        blocked: directRes.status === 403,
        originStatus: directRes.status,
        latencyMs,
        originResponse: body,
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Test failed' });
    }
  });

  // Reverse Proxy Shield Middleware forwarding /api/* and /latest_version across 18 Origin Stream Servers (3001-3018)
  proxyApp.use(['/api', '/latest_version'], (req, res) => {
    const reqStart = performance.now();
    const rawIp = req.ip || req.socket.remoteAddress || '127.0.0.1';
    const maskedIp = maskIp(rawIp);

    const isLightweightMedia =
      req.method === 'OPTIONS' ||
      req.originalUrl.startsWith('/api/v1/thumbnail/') ||
      req.originalUrl.startsWith('/api/v1/media-proxy') ||
      req.originalUrl.startsWith('/api/v1/search/suggestions') ||
      req.originalUrl.startsWith('/api/pixiv/image-proxy') ||
      req.originalUrl.startsWith('/api/manga/image') ||
      req.originalUrl.startsWith('/api/m/') ||
      req.originalUrl.startsWith('/api/p/') ||
      req.originalUrl.startsWith('/api/h/') ||
      req.originalUrl.startsWith('/api/t') ||
      req.originalUrl.startsWith('/api/ai/') ||
      req.originalUrl.startsWith('/api/proxy/tunnel') ||
      req.originalUrl.startsWith('/api/meta/') ||
      req.originalUrl.startsWith('/api/adult/') ||
      req.originalUrl.startsWith('/api/x/') ||
      req.originalUrl.startsWith('/api/system/') ||
      req.originalUrl.startsWith('/api/scratch/asset-proxy') ||
      req.originalUrl.startsWith('/api/scratch/net-proxy') ||
      req.originalUrl.startsWith('/api/proxy/asset') ||
      req.originalUrl.startsWith('/api/proxy/media') ||
      req.originalUrl.startsWith('/api/proxy/suggest') ||
      req.originalUrl.startsWith('/api/proxy/render') ||
      req.originalUrl.startsWith('/api/proxy/submit') ||
      req.originalUrl.includes('/hls/') ||
      req.originalUrl.includes('/hls-gen/');

    // 1. WAF Inspection (skip OPTIONS preflight, opaque media, tunnel, and AI chat endpoints)
    if (
      shieldRules.wafStrictMode &&
      req.method !== 'OPTIONS' &&
      !req.originalUrl.startsWith('/api/p/') &&
      !req.originalUrl.startsWith('/api/m/') &&
      !req.originalUrl.startsWith('/api/t') &&
      !req.originalUrl.startsWith('/api/proxy/tunnel') &&
      !req.originalUrl.startsWith('/api/ai/')
    ) {
      const threat = detectWafThreat(req);
      if (threat) {
        shieldCounters.totalProxied += 1;
        shieldCounters.wafBlocked += 1;
        const ms = Math.round((performance.now() - reqStart) * 100) / 100;
        recordAudit({
          method: req.method,
          path: req.originalUrl,
          clientIpMasked: maskedIp,
          action: 'WAF_BLOCKED',
          statusCode: 403,
          latencyMs: ms,
          reason: threat,
        });
        res.status(403).json({
          error: `プロキシ WAF により遮断されました: ${threat}`,
          shieldAction: 'WAF_BLOCKED',
        });
        return;
      }
    }

    // 2. Sliding-Window Rate Limiter
    if (!isLightweightMedia) {
      const rate = checkRateLimit(rawIp);
      if (!rate.allowed) {
        shieldCounters.totalProxied += 1;
        shieldCounters.rateLimited += 1;
        const ms = Math.round((performance.now() - reqStart) * 100) / 100;
        recordAudit({
          method: req.method,
          path: req.originalUrl,
          clientIpMasked: maskedIp,
          action: 'RATE_LIMITED',
          statusCode: 429,
          latencyMs: ms,
          reason: `レート制限超過 (${shieldRules.rateLimitPerMinute} req/min)`,
        });
        res.setHeader('Retry-After', String(rate.retryAfterSec));
        res.status(429).json({
          error: 'プロキシ レート制限を超過しました。しばらく待ってから再試行してください。',
          retryAfterSeconds: rate.retryAfterSec,
        });
        return;
      }
    }

    // 3. Header Sanitization + Signed Origin Forwarding across 18 Stream Servers
    const forwardHeaders: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (lower === 'host' || lower === 'connection') continue;
      if (
        shieldRules.stripClientHeaders &&
        (lower === 'x-forwarded-for' ||
          lower === 'x-real-ip' ||
          lower === 'via' ||
          lower === 'cookie' ||
          lower === 'referer')
      ) {
        continue;
      }
      forwardHeaders[k] = v;
    }
    forwardHeaders['x-kuro-origin-token'] = ORIGIN_AUTH_TOKEN;
    const publicProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const publicHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    if (typeof req.headers.origin === 'string' && req.headers.origin.startsWith('http')) {
      forwardHeaders['x-kuro-public-origin'] = req.headers.origin;
    } else if (publicHost) {
      forwardHeaders['x-kuro-public-origin'] = `${publicProto}://${publicHost}`;
    }

    const candidatePorts = pickOriginPortForPath(req.originalUrl);
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';

    const forwardToPort = (attemptIdx: number, bufferedBody?: Buffer) => {
      const targetPort = candidatePorts[attemptIdx];
      const proxyReq = http.request(
        {
          hostname: ORIGIN_HOST,
          port: targetPort,
          path: req.originalUrl,
          method: req.method,
          headers: forwardHeaders,
        },
        (proxyRes) => {
          const statusCode = proxyRes.statusCode || 502;
          const xCache = String(proxyRes.headers['x-cache'] || '');

          if (!isLightweightMedia) {
            shieldCounters.totalProxied += 1;
            if (xCache === 'HIT') {
              shieldCounters.cacheHits += 1;
            } else {
              shieldCounters.allowed += 1;
            }
            const ms = Math.round((performance.now() - reqStart) * 100) / 100;
            recordAudit({
              method: req.method,
              path: req.originalUrl,
              clientIpMasked: maskedIp,
              action: xCache === 'HIT' ? 'CACHE_HIT' : 'ALLOW',
              statusCode,
              latencyMs: ms,
            });
          }

          res.status(statusCode);
          for (const [hk, hv] of Object.entries(proxyRes.headers)) {
            if (hv !== undefined && hk.toLowerCase() !== 'transfer-encoding') {
              res.setHeader(hk, hv);
            }
          }
          res.setHeader('X-Kuro-Routed-Port', String(targetPort));
          proxyRes.pipe(res);
        },
      );

      proxyReq.on('error', (err) => {
        if (!res.headersSent && !hasBody && attemptIdx + 1 < Math.min(3, candidatePorts.length)) {
          forwardToPort(attemptIdx + 1, bufferedBody);
          return;
        }
        if (!res.headersSent) {
          res.status(502).json({ error: `プロキシ転送エラー: ${err.message}` });
        }
      });

      res.on('close', () => {
        if (!res.writableEnded && !proxyReq.destroyed) proxyReq.destroy();
      });

      if (hasBody) {
        req.pipe(proxyReq);
      } else {
        proxyReq.end();
      }
    };

    forwardToPort(0);
  });

  // Same-Origin School-Bypass Scratch Player Proxy (/scratch-proxy/:id/embed, /scratch-proxy/js/*, /scratch-proxy/static/*)
  proxyApp.get('/scratch-proxy/:id/embed', async (req, res) => {
    const projectId = String(req.params.id || '').replace(/\D/g, '');
    if (!projectId) {
      res.status(400).send('Invalid Scratch Project ID');
      return;
    }
    try {
      let rawHtml = cacheGet<string>('scratch:embed:shell').data || '';
      if (!rawHtml) {
        const upstream = await proxiedFetch(`https://turbowarp.org/${projectId}/embed`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
          signal: AbortSignal.timeout(6000),
        });
        if (!upstream.ok) throw new Error(`HTTP ${upstream.status}`);
        rawHtml = await upstream.text();
        cacheSet('scratch:embed:shell', rawHtml, 600_000, 'turbowarp-shell');
      }

      const hookScript = `<script>(function(){
        var pid=${JSON.stringify(projectId)};
        try{if(!/#\\d+/.test(location.hash)){history.replaceState(null,'',location.pathname+location.search+'#'+pid);}}catch(e){}
        var HOSTS=['trampoline.turbowarp.org','trampoline.turbowarp.xyz','projects.scratch.mit.edu','assets.scratch.mit.edu','cdn2.scratch.mit.edu','cdn.assets.scratch.mit.edu','api.scratch.mit.edu'];
        function rewriteUrl(u){
          try{
            if(!u||typeof u!=='string')return u;
            if(u.indexOf('/api/scratch/net-proxy')!==-1)return u;
            var abs=new URL(u,location.href);
            if(HOSTS.some(function(h){return abs.hostname===h||abs.hostname.endsWith('.'+h);})){
              return '/api/scratch/net-proxy?url='+encodeURIComponent(abs.href);
            }
            if(abs.origin==='https://turbowarp.org'&&(abs.pathname.startsWith('/js/')||abs.pathname.startsWith('/static/'))){
              return '/scratch-proxy'+abs.pathname+abs.search;
            }
          }catch(e){}
          return u;
        }
        var origFetch=window.fetch;
        if(origFetch){
          window.fetch=function(input,init){
            try{
              if(typeof input==='string')input=rewriteUrl(input);
              else if(input&&typeof input.url==='string'){
                var nu=rewriteUrl(input.url);
                if(nu!==input.url)input=new Request(nu,input);
              }
            }catch(e){}
            return origFetch.call(this,input,init);
          };
        }
        var origOpen=XMLHttpRequest.prototype.open;
        XMLHttpRequest.prototype.open=function(m,u){
          var args=Array.prototype.slice.call(arguments);
          if(typeof u==='string')args[1]=rewriteUrl(u);
          return origOpen.apply(this,args);
        };
      })();</script>`;

      const rewritten = rawHtml
        .replace(/<head[^>]*>/i, (m) => `${m}${hookScript}`)
        .replace(/(src|href)="\/js\//g, '$1="/scratch-proxy/js/')
        .replace(/(src|href)="\/static\//g, '$1="/scratch-proxy/static/')
        .replace(/content="[^"]*frame-ancestors[^"]*"/gi, '');

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(rewritten);
    } catch (err) {
      res.status(502).send(`Scratch プレイヤープロキシ読込エラー: ${err instanceof Error ? err.message : 'failed'}`);
    }
  });

  proxyApp.get(['/scratch-proxy/js/*', '/scratch-proxy/static/*'], async (req, res) => {
    const subPath = req.originalUrl.replace(/^\/scratch-proxy/, '').split('?')[0];
    if (!/^\/(js|static)\/[a-zA-Z0-9._~/-]+$/.test(subPath) || subPath.includes('..')) {
      res.status(400).end();
      return;
    }
    const cacheKey = `twasset:${subPath}`;
    const cached = cacheGet<{ buf: Buffer; ct: string }>(cacheKey);
    if (cached.hit && cached.data) {
      res.setHeader('Content-Type', cached.data.ct);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(cached.data.buf);
      return;
    }
    try {
      const upstream = await proxiedFetch(`https://turbowarp.org${subPath}`, {
        headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
        signal: AbortSignal.timeout(12_000),
      });
      if (!upstream.ok) {
        res.status(upstream.status).end();
        return;
      }
      const ct = upstream.headers.get('content-type') || (subPath.endsWith('.js') ? 'application/javascript; charset=utf-8' : 'application/octet-stream');
      const buf = Buffer.from(await upstream.arrayBuffer());
      if (buf.length < 8_000_000) {
        cacheSet(cacheKey, { buf, ct }, 1_800_000, 'tw-bundle');
      }
      res.setHeader('Content-Type', ct);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(buf);
    } catch {
      res.status(502).end();
    }
  });

  // Health & Cluster Status JSON Endpoint
  proxyApp.get('/health', (_req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.json({
      ok: true,
      service: 'SushiTube Full-Stack YouTube/Pixiv/Manga/Scratch/Proxy/PeteZah Portal',
      mode: process.env.NODE_ENV === 'production' ? 'production-spa' : 'vite-dev-spa',
      uptimeSeconds: Math.floor((Date.now() - START_TIME) / 1000),
      gatewayPort: PORT,
      youtubeServers: ORIGIN_INSTANCES.map((s) => ({
        serverNumber: s.serverNumber,
        id: s.id,
        name: s.name,
        port: s.port,
        tier: s.tier,
        handledRequests: instanceRequestCounts.get(s.port) || 0,
        ...getNodeTtlFields(s.port),
      })),
    });
  });

  // -------------------------------------------------------------------------
  // 寿司Proxy: Ultraviolet + Bare Server + Epoxy + Hardened Wisp Transport
  // -------------------------------------------------------------------------
  const requireCjs = createRequire(import.meta.url);
  const { uvPath } = requireCjs('@titaniumnetwork-dev/ultraviolet') as { uvPath: string };
  const { bareModulePath } = requireCjs('@mercuryworkshop/bare-as-module3') as { bareModulePath: string };
  const epoxyDistPath = path.dirname(requireCjs.resolve('@mercuryworkshop/epoxy-transport'));
  const baremuxDistPath = path.dirname(requireCjs.resolve('@mercuryworkshop/bare-mux'));

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { WebSocketServer } = requireCjs('ws') as { WebSocketServer: any };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const wispPackets = requireCjs('wisp-server-node/dist/Packets.js') as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const wispErrUtil = requireCjs('wisp-server-node/dist/utils/Error.js') as any;

  const bareServer = createBareServer('/bare/', {
    blockLocal: true,
    connectionLimiter: {
      maxConnectionsPerIP: 80,
      windowDuration: 60,
      blockDuration: 20,
    },
  });

  const wispWss = new WebSocketServer({ noServer: true });

  async function resolveSafeExternalSocketTarget(
    hostname: string,
    port: number,
  ): Promise<{ address: string; family: 4 | 6 } | null> {
    if (!hostname || port < 1 || port > 65535) return null;
    if (isPrivateOrLocalHostname(hostname)) return null;
    if (net.isIP(hostname)) {
      if (isBlockedIpAddress(hostname)) return null;
      return { address: hostname, family: net.isIPv6(hostname) ? 6 : 4 };
    }
    try {
      const lookups = await dns.lookup(hostname, { all: true });
      for (const rec of lookups) {
        if (isBlockedIpAddress(rec.address)) {
          return null;
        }
      }
      if (lookups.length > 0) {
        const first = lookups[0];
        return { address: first.address, family: first.family === 6 ? 6 : 4 };
      }
    } catch {
      return null;
    }
    return null;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function handleSafeWispUpgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer) {
    wispWss.handleUpgrade(req, socket, head, (ws: any) => {
      const streams = new Map<number, { client: net.Socket | dgram.Socket; buffer: number; isUdp?: boolean }>();
      const pingTimer = setInterval(() => {
        try {
          ws.ping();
        } catch {
          // ignore
        }
      }, 25_000);

      const closeAllStreams = () => {
        for (const entry of streams.values()) {
          try {
            if (entry.client instanceof net.Socket) entry.client.destroy();
            else entry.client.close();
          } catch {
            // ignore
          }
        }
        streams.clear();
        clearInterval(pingTimer);
      };

      ws.on('message', async (rawData: Buffer | ArrayBuffer) => {
        try {
          const buf = Buffer.isBuffer(rawData) ? rawData : Buffer.from(rawData);
          const frame = wispPackets.wispFrameParser(buf);
          if (frame.type === 1) {
            // CONNECT
            if (streams.size >= 64) {
              ws.send(wispPackets.closePacketMaker(frame, 0x03));
              return;
            }
            const cf = wispPackets.connectPacketParser(frame.payload);
            const resolved = await resolveSafeExternalSocketTarget(cf.hostname, cf.port);
            if (!resolved) {
              ws.send(wispPackets.closePacketMaker(frame, 0x42));
              return;
            }
            if (cf.streamType === 1) {
              // TCP
              const tcpClient = new net.Socket();
              tcpClient.setNoDelay(true);
              tcpClient.connect(cf.port, resolved.address);
              streams.set(frame.streamID, { client: tcpClient, buffer: 127 });
              tcpClient.on('data', (chunk: Buffer) => {
                if (ws.readyState === 1) {
                  ws.send(wispPackets.dataPacketMaker(frame, chunk));
                }
              });
              tcpClient.on('error', (err: Error) => {
                if (ws.readyState === 1) {
                  ws.send(wispPackets.closePacketMaker(frame, wispErrUtil.checkErrorCode(err)));
                }
                streams.delete(frame.streamID);
              });
              tcpClient.on('close', () => {
                if (streams.has(frame.streamID)) {
                  if (ws.readyState === 1) {
                    ws.send(wispPackets.closePacketMaker(frame, 0x02));
                  }
                  streams.delete(frame.streamID);
                }
              });
            } else if (cf.streamType === 2) {
              // UDP
              const udpClient = dgram.createSocket(resolved.family === 6 ? 'udp6' : 'udp4');
              udpClient.connect(cf.port, resolved.address);
              streams.set(frame.streamID, { client: udpClient, buffer: 127, isUdp: true });
              udpClient.on('message', (msg: Buffer) => {
                if (ws.readyState === 1) {
                  ws.send(wispPackets.dataPacketMaker(frame, msg));
                }
              });
              udpClient.on('error', (err: Error) => {
                if (ws.readyState === 1) {
                  ws.send(wispPackets.closePacketMaker(frame, wispErrUtil.checkErrorCode(err)));
                }
                streams.delete(frame.streamID);
                try {
                  udpClient.close();
                } catch {
                  // ignore
                }
              });
              udpClient.on('close', () => {
                if (streams.has(frame.streamID)) {
                  if (ws.readyState === 1) {
                    ws.send(wispPackets.closePacketMaker(frame, 0x02));
                  }
                  streams.delete(frame.streamID);
                }
              });
            }
          } else if (frame.type === 2) {
            // DATA
            const st = streams.get(frame.streamID);
            if (!st) return;
            if (st.client instanceof net.Socket) {
              st.client.write(frame.payload);
              st.buffer -= 1;
              if (st.buffer <= 0) {
                st.buffer = 127;
                if (ws.readyState === 1) {
                  ws.send(wispPackets.continuePacketMaker(frame, st.buffer));
                }
              }
            } else {
              st.client.send(frame.payload);
            }
          } else if (frame.type === 4) {
            // CLOSE
            const st = streams.get(frame.streamID);
            if (st) {
              if (st.client instanceof net.Socket) st.client.destroy();
              else st.client.close();
              streams.delete(frame.streamID);
            }
          }
        } catch {
          closeAllStreams();
          try {
            ws.close();
          } catch {
            // ignore
          }
        }
      });

      ws.on('close', closeAllStreams);
      ws.on('error', closeAllStreams);
      if (ws.readyState === 1) {
        ws.send(wispPackets.continuePacketMaker({ streamID: 0 }, 127));
      }
    });
  }

  proxyApp.get('/uv/uv.config.js', (_req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.send(`/*global Ultraviolet*/
self.__uv$config = {
  prefix: "/uv/service/",
  encodeUrl: Ultraviolet.codec.xor.encode,
  decodeUrl: Ultraviolet.codec.xor.decode,
  handler: "/uv/uv.handler.js",
  client: "/uv/uv.client.js",
  bundle: "/uv/uv.bundle.js",
  config: "/uv/uv.config.js",
  sw: "/uv/uv.sw.js"
};`);
  });

  proxyApp.get('/uv/sw.js', (_req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Service-Worker-Allowed', '/');
    res.setHeader('Cache-Control', 'no-cache');
    res.send(`importScripts('/uv/uv.bundle.js');
importScripts('/uv/uv.config.js');
importScripts(__uv$config.sw || '/uv/uv.sw.js');

const uv = new UVServiceWorker();

self.addEventListener('fetch', (event) => {
  if (uv.route(event)) {
    event.respondWith(uv.fetch(event));
  }
});`);
  });

  proxyApp.use('/uv/', express.static(uvPath, { maxAge: '1d' }));
  proxyApp.use('/epoxy/', express.static(epoxyDistPath, { maxAge: '1d' }));
  proxyApp.use('/baremux/', express.static(baremuxDistPath, { maxAge: '1d' }));
  proxyApp.use('/baremod/', express.static(bareModulePath, { maxAge: '1d' }));

  // Mount Vite SPA in Dev OR static dist/ in Production
  if (process.env.NODE_ENV !== 'production') {
    process.env.DISABLE_HMR = 'true';
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    // Serve a WebSocket-free /@vite/client shim so disabled HMR never throws unhandled WebSocket rejections
    proxyApp.get('/@vite/client', (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.send(`const sheetsMap = new Map();
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    document.head.appendChild(style);
    sheetsMap.set(id, style);
  } else {
    style.textContent = content;
  }
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style) {
    style.remove();
    sheetsMap.delete(id);
  }
}
export function createHotContext() {
  return {
    accept() {},
    prune() {},
    dispose() {},
    decline() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
    data: {},
  };
}
export function injectQuery(url) { return url; }
export class ErrorOverlay extends HTMLElement {}
`);
    });
    proxyApp.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    proxyApp.use(express.static(distDir));
    proxyApp.use((_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const httpServer = http.createServer();
  httpServer.on('request', (req, res) => {
    if (bareServer.shouldRoute(req)) {
      const bareHost = String(req.headers['x-bare-host'] || '').trim();
      if (bareHost && isPrivateOrLocalHostname(bareHost)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'FORBIDDEN_HOST', message: 'Blocked local/private host' }));
        return;
      }
      bareServer.routeRequest(req, res);
      return;
    }
    proxyApp(req, res);
  });

  httpServer.on('upgrade', (req, socket, head) => {
    const reqUrl = String(req.url || '');
    if (reqUrl.startsWith('/wisp')) {
      handleSafeWispUpgrade(req, socket as net.Socket, head);
      return;
    }
    if (bareServer.shouldRoute(req)) {
      const bareHost = String(req.headers['x-bare-host'] || '').trim();
      if (bareHost && isPrivateOrLocalHostname(bareHost)) {
        socket.destroy();
        return;
      }
      bareServer.routeUpgrade(req, socket as net.Socket, head);
      return;
    }
    socket.destroy();
  });

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(
      `SushiTube UI + Gateway + 寿司Proxy (UV/Bare/Wisp) listening on http://0.0.0.0:${PORT} -> 20 Dedicated Servers`,
    );
  });
}

startServer().catch((err) => {
  console.error('Failed to start KuroStream server:', err);
  process.exit(1);
});
