import { useCallback, useEffect, useRef, useState } from 'react';
import type Hls from 'hls.js';
import {
  ChevronLeft,
  ChevronRight,
  Clock,
  Eye,
  Film,
  Flame,
  Loader2,
  Maximize2,
  Minimize2,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type {
  AdultAuthorProfileResponse,
  AdultListResponse,
  AdultVideoDetail,
  AdultVideoItem,
  AdultVideoSource,
} from '../types/invidious';
import { nextOpaqueImageFallbackUrl, probeApi } from '../lib/api';
import { postOpaqueTunnelJson } from '../lib/tunnelClient';
import {
  attachFastHlsVideo,
  BackgroundPreplayPool,
  type FastAttachHandle,
} from '../lib/fastPlayback';

const SITE_OPTIONS: { id: AdultVideoSource; label: string; subtitle: string }[] = [
  { id: 'missav', label: 'MissAV', subtitle: '日本語字幕 · 無修正 · 高画質HLS' },
  { id: 'pornhub', label: 'Pornhub', subtitle: '日本語チャンネル · トレンド · HLS再生' },
];

const CATEGORIES_BY_SITE: Record<AdultVideoSource, { id: string; label: string }[]> = {
  missav: [
    { id: 'trending', label: '人気・トレンド' },
    { id: 'new', label: '新作リリース' },
    { id: 'top', label: '高評価ランキング' },
    { id: 'uncensored', label: '無修正・流出' },
    { id: 'subtitle', label: '日本語字幕' },
  ],
  pornhub: [
    { id: 'trending', label: '人気急上昇' },
    { id: 'top', label: '週間トップ' },
    { id: 'rated', label: '高評価' },
    { id: 'japanese', label: '日本語・日本人' },
  ],
};

function makeSvgThumbFallback(title: string, siteLabel: string): string {
  const safeTitle = title.slice(0, 28).replace(/[<>&"']/g, '');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#18181f"/><stop offset="100%" stop-color="#0b0b0f"/></linearGradient></defs><rect width="640" height="360" fill="url(#g)"/><text x="32" y="54" fill="#ff3366" font-family="sans-serif" font-size="22" font-weight="700">${siteLabel}</text><text x="32" y="210" fill="#e4e4e7" font-family="sans-serif" font-size="26" font-weight="700">${safeTitle}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function AdultVideoView() {
  const [site, setSite] = useState<AdultVideoSource>('missav');
  const [category, setCategory] = useState<string>('trending');
  const [searchInput, setSearchInput] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [page, setPage] = useState(1);

  const [items, setItems] = useState<AdultVideoItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Active Theater HLS Player State
  const [selectedItem, setSelectedItem] = useState<AdultVideoItem | null>(null);
  const [detail, setDetail] = useState<AdultVideoDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [selectedQualityUrl, setSelectedQualityUrl] = useState<string>('');
  const [buffering, setBuffering] = useState(false);
  const [autoMuted, setAutoMuted] = useState(false);
  const [isTheaterExpanded, setIsTheaterExpanded] = useState(false);

  // Author/Uploader Works Page State
  const [authorView, setAuthorView] = useState<{ site: AdultVideoSource; name: string; url?: string } | null>(null);
  const [authorProfile, setAuthorProfile] = useState<AdultAuthorProfileResponse | null>(null);
  const [authorLoading, setAuthorLoading] = useState(false);
  const [authorPage, setAuthorPage] = useState(1);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsInstanceRef = useRef<Hls | null>(null);
  const attachRef = useRef<FastAttachHandle | null>(null);
  const bgPoolRef = useRef<BackgroundPreplayPool | null>(null);
  const detailCacheRef = useRef<Map<string, AdultVideoDetail>>(new Map());
  const theaterTopRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bgPoolRef.current = new BackgroundPreplayPool(2);
    return () => {
      attachRef.current?.destroy();
      bgPoolRef.current?.dispose();
    };
  }, []);

  const loadList = useCallback(
    async (targetSite: AdultVideoSource, cat: string, q: string, p: number) => {
      setLoading(true);
      setError(null);
      try {
        const cleanQ = q.trim();
        let listItems: AdultVideoItem[] = [];
        try {
          const tun = await postOpaqueTunnelJson<AdultListResponse>(
            cleanQ ? 'adult-search' : 'adult-list',
            { site: targetSite, category: cat, q: cleanQ, page: p },
            25_000,
          );
          listItems = tun.items || [];
        } catch {
          const endpoint = cleanQ
            ? `/api/meta/${encodeURIComponent(targetSite)}?mode=search&q=${encodeURIComponent(cleanQ)}&page=${p}`
            : `/api/meta/${encodeURIComponent(targetSite)}?mode=list&category=${encodeURIComponent(cat)}&page=${p}`;
          const res = await probeApi<AdultListResponse>(endpoint);
          listItems = res.data.items || [];
        }
        setItems(listItems);
      } catch (err) {
        setError(err instanceof Error ? err.message : '動画一覧の取得に失敗しました');
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  const openAuthorPage = useCallback(
    async (targetSite: AdultVideoSource, name: string, url?: string, pg = 1) => {
      if (!name && !url) return;
      setAuthorView({ site: targetSite, name: name || '投稿者', url });
      setAuthorPage(pg);
      setAuthorLoading(true);
      setSelectedItem(null);
      setDetail(null);
      window.scrollTo({ top: 0, behavior: 'smooth' });
      try {
        let profileData: AdultAuthorProfileResponse;
        try {
          profileData = await postOpaqueTunnelJson<AdultAuthorProfileResponse>(
            'adult-author',
            { site: targetSite, author: name, url: url || '', page: pg },
            25_000,
          );
        } catch {
          const qs = new URLSearchParams({ mode: 'author', page: String(pg) });
          if (name) qs.set('author', name);
          if (url) qs.set('url', url);
          const res = await probeApi<AdultAuthorProfileResponse>(
            `/api/meta/${encodeURIComponent(targetSite)}?${qs.toString()}`,
          );
          profileData = res.data;
        }
        setAuthorProfile(profileData);
      } catch {
        setAuthorProfile({
          ok: true,
          source: targetSite,
          author: { name: name || '投稿者', url },
          page: pg,
          items: [],
          elapsedMs: 0,
        });
      } finally {
        setAuthorLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    void loadList(site, category, activeQuery, page);
  }, [site, category, activeQuery, page, loadList]);

  const fetchDetailCached = useCallback(
    async (item: AdultVideoItem): Promise<AdultVideoDetail | null> => {
      const cacheKey = `${item.source}:${item.id}`;
      const cached = detailCacheRef.current.get(cacheKey);
      if (cached) return cached;
      try {
        let det: AdultVideoDetail | null = null;
        try {
          const tun = await postOpaqueTunnelJson<{ ok: boolean; detail: AdultVideoDetail }>(
            'adult-detail',
            { site: item.source, id: item.id, url: item.url },
            25_000,
          );
          det = tun.detail || null;
        } catch {
          const res = await probeApi<{ ok: boolean; detail: AdultVideoDetail }>(
            `/api/meta/${encodeURIComponent(item.source)}?mode=detail&id=${encodeURIComponent(item.id)}&url=${encodeURIComponent(item.url)}`,
          );
          det = res.data?.detail || null;
        }
        if (det) {
          detailCacheRef.current.set(cacheKey, det);
          return det;
        }
      } catch {
        // ignore prefetch errors
      }
      return null;
    },
    [],
  );

  const openVideo = useCallback(
    async (item: AdultVideoItem) => {
      setSelectedItem(item);
      setDetailError(null);
      setDetailLoading(true);
      setAutoMuted(false);
      setSelectedQualityUrl('');
      window.setTimeout(() => {
        theaterTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 60);

      try {
        const cacheKey = `${item.source}:${item.id}`;
        let resolved = detailCacheRef.current.get(cacheKey) || null;
        if (!resolved) {
          try {
            const tun = await postOpaqueTunnelJson<{ ok: boolean; detail: AdultVideoDetail }>(
              'adult-detail',
              { site: item.source, id: item.id, url: item.url },
              25_000,
            );
            resolved = tun.detail || null;
          } catch {
            const res = await probeApi<{ ok: boolean; detail: AdultVideoDetail }>(
              `/api/meta/${encodeURIComponent(item.source)}?mode=detail&id=${encodeURIComponent(item.id)}&url=${encodeURIComponent(item.url)}`,
            );
            resolved = res.data?.detail || null;
          }
          if (!resolved) {
            throw new Error('HLSストリームを取得できませんでした');
          }
          detailCacheRef.current.set(cacheKey, resolved);
        }
        setDetail(resolved);
        setSelectedQualityUrl(resolved.qualities?.[0]?.hlsProxyUrl || resolved.hlsProxyUrl || '');

        // Pre-warm the next item (related[0] or next card in grid) silently in the background
        const listIdx = items.findIndex((x) => x.id === item.id && x.source === item.source);
        const nextCandidate =
          resolved.related?.[0] ||
          (listIdx >= 0 && listIdx + 1 < items.length ? items[listIdx + 1] : null);
        if (nextCandidate) {
          void fetchDetailCached(nextCandidate).then((nextDet) => {
            if (nextDet?.hlsProxyUrl) {
              bgPoolRef.current?.warm(
                `${nextCandidate.source}:${nextCandidate.id}`,
                nextDet.hlsProxyUrl,
                true,
              );
            }
          });
        }
      } catch (err) {
        setDetail(null);
        setDetailError(
          err instanceof Error ? err.message : '動画ストリームの取得に失敗しました',
        );
      } finally {
        setDetailLoading(false);
      }
    },
    [fetchDetailCached, items],
  );

  // Attach HLS player with instant 2-second buffer trigger whenever active stream URL changes
  useEffect(() => {
    attachRef.current?.destroy();
    attachRef.current = null;
    hlsInstanceRef.current = null;

    const streamUrl = selectedQualityUrl || detail?.hlsProxyUrl || '';
    if (!videoRef.current || !streamUrl || !selectedItem) return;

    setBuffering(true);
    setDetailError(null);
    const orderedQualities = [...(detail?.qualities || [])].sort((a, b) => {
      // Prefer 720p first on fallback so slow school proxies play instantaneously
      const score = (h: number) => (h === 720 ? 0 : h === 480 ? 1 : h === 1080 ? 2 : 3);
      return score(a.height || 0) - score(b.height || 0);
    });
    const fallbacks = [
      ...orderedQualities.map((q) => q.hlsProxyUrl),
      detail?.hlsProxyUrl || '',
    ].filter((u, idx, arr) => Boolean(u) && u !== streamUrl && arr.indexOf(u) === idx);
    let retriedFresh = false;
    attachRef.current = attachFastHlsVideo({
      video: videoRef.current,
      src: streamUrl,
      isHls: true,
      fallbackUrls: fallbacks,
      minBufferTriggerSeconds: 0.35,
      stallTimeoutMs: 10_000,
      autoPlay: true,
      onHlsInstance: (hls) => {
        hlsInstanceRef.current = hls;
      },
      onAutoMuted: () => setAutoMuted(true),
      onInstantStarted: () => setBuffering(false),
      onFatalError: (msg) => {
        if (!retriedFresh && selectedItem) {
          retriedFresh = true;
          const cacheKey = `${selectedItem.source}:${selectedItem.id}`;
          detailCacheRef.current.delete(cacheKey);
          void postOpaqueTunnelJson<{ ok: boolean; detail: AdultVideoDetail }>(
            'adult-detail',
            { site: selectedItem.source, id: selectedItem.id, url: selectedItem.url, fresh: true },
            25_000,
          )
            .catch(() =>
              probeApi<{ ok: boolean; detail: AdultVideoDetail }>(
                `/api/meta/${encodeURIComponent(selectedItem.source)}?mode=detail&id=${encodeURIComponent(selectedItem.id)}&url=${encodeURIComponent(selectedItem.url)}&fresh=1`,
              ).then((res) => res.data),
            )
            .then((r) => {
              if (r?.detail?.hlsProxyUrl) {
                detailCacheRef.current.set(cacheKey, r.detail);
                setDetail(r.detail);
                setSelectedQualityUrl(r.detail.hlsProxyUrl);
              } else {
                setBuffering(false);
                setDetailError(`HLS再生エラー: ${msg}`);
              }
            })
            .catch(() => {
              setBuffering(false);
              setDetailError(`HLS再生エラー: ${msg}`);
            });
          return;
        }
        setBuffering(false);
        setDetailError(`HLS再生エラー: ${msg}`);
      },
    });

    return () => {
      attachRef.current?.destroy();
      attachRef.current = null;
      hlsInstanceRef.current = null;
    };
  }, [selectedQualityUrl, detail?.hlsProxyUrl, selectedItem]);

  const handleSelectSite = (nextSite: AdultVideoSource) => {
    if (nextSite === site) return;
    setSite(nextSite);
    setCategory(CATEGORIES_BY_SITE[nextSite][0].id);
    setPage(1);
    setActiveQuery('');
    setSearchInput('');
    setAuthorView(null);
    setAuthorProfile(null);
  };

  const activeCategories = CATEGORIES_BY_SITE[site];
  const activeSiteMeta = SITE_OPTIONS.find((s) => s.id === site) || SITE_OPTIONS[0];

  return (
    <div className="flex flex-col gap-5">
      {/* Header & Source Bar */}
      <section className="flex flex-col gap-4 rounded-2xl border border-zinc-200 dark:border-[#27272e] bg-white dark:bg-[#15151a] p-4 sm:p-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-rose-600 text-white shrink-0">
              <Flame className="h-5 w-5" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="font-display text-lg sm:text-xl font-extrabold tracking-tight text-[#0f0f0f] dark:text-white">
                  MissAV &amp; Pornhub HLS プレイヤー
                </h1>
                <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-600 dark:text-emerald-400">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  <span>完全プロキシ · HLS高速再生</span>
                </span>
              </div>
              <p className="text-xs text-[#606060] dark:text-[#9ca3af]">
                {activeSiteMeta.subtitle}
              </p>
            </div>
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              setActiveQuery(searchInput.trim());
              setPage(1);
            }}
            className="flex w-full lg:max-w-md gap-2"
          >
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[#71717a]" />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder={`${activeSiteMeta.label} で女優名・品番・キーワード検索...`}
                className="h-10 w-full rounded-xl border border-zinc-200 dark:border-[#303038] bg-zinc-50 dark:bg-[#101014] pl-9 pr-8 text-xs text-[#0f0f0f] dark:text-white focus:border-rose-500 focus:outline-none"
              />
              {searchInput && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchInput('');
                    setActiveQuery('');
                    setPage(1);
                  }}
                  aria-label="クリア"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#71717a] hover:text-[#0f0f0f] dark:hover:text-white"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            <button
              type="submit"
              className="h-10 rounded-xl bg-rose-600 px-4 text-xs font-semibold text-white hover:bg-rose-700 whitespace-nowrap shrink-0"
            >
              検索
            </button>
            <button
              type="button"
              onClick={() => void loadList(site, category, activeQuery, page)}
              aria-label="再読み込み"
              className="flex h-10 w-10 items-center justify-center rounded-xl border border-zinc-200 dark:border-[#303038] bg-zinc-50 dark:bg-[#1c1c23] shrink-0"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </form>
        </div>

        {/* Site Tabs + Category Strip */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-zinc-200/70 dark:border-[#26262e]">
          <div className="flex items-center gap-1 rounded-xl bg-zinc-100 dark:bg-[#1f1f26] p-1">
            {SITE_OPTIONS.map((opt) => {
              const active = site === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => handleSelectSite(opt.id)}
                  className={`min-h-[38px] rounded-lg px-4 text-xs font-bold transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-rose-600 text-white shadow-xs'
                      : 'text-[#52525b] dark:text-[#a1a1aa] hover:text-[#0f0f0f] dark:hover:text-white'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
            {activeCategories.map((cat) => {
              const active = !activeQuery && category === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => {
                    setActiveQuery('');
                    setSearchInput('');
                    setCategory(cat.id);
                    setPage(1);
                  }}
                  className={`min-h-[36px] rounded-lg px-3.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-[#0f0f0f] text-white dark:bg-white dark:text-[#0f0f0f]'
                      : 'bg-zinc-100 dark:bg-[#222229] text-[#52525b] dark:text-[#b4b4be] hover:text-[#0f0f0f] dark:hover:text-white'
                  }`}
                >
                  {cat.label}
                </button>
              );
            })}
          </div>
        </div>
      </section>

      {/* Active Theater HLS Player */}
      {selectedItem && (
        <section
          ref={theaterTopRef}
          className="rounded-2xl border border-zinc-200 dark:border-[#2a2a33] bg-white dark:bg-[#141418] p-4 sm:p-5 flex flex-col gap-4 shadow-lg"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-zinc-200/70 dark:border-[#26262e]">
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <Film className="h-4 w-4 text-rose-500 shrink-0" />
              <h2 className="truncate text-sm sm:text-base font-bold text-[#0f0f0f] dark:text-white">
                {detail?.title || selectedItem.title}
              </h2>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {detail?.qualities && detail.qualities.length > 0 && (
                <select
                  value={selectedQualityUrl}
                  onChange={(e) => setSelectedQualityUrl(e.target.value)}
                  aria-label="画質選択"
                  className="h-9 rounded-lg border border-zinc-200 dark:border-[#32323c] bg-zinc-50 dark:bg-[#1e1e26] px-2.5 text-xs font-semibold text-[#0f0f0f] dark:text-white focus:outline-none"
                >
                  {detail.qualities.map((q) => (
                    <option key={q.hlsProxyUrl} value={q.hlsProxyUrl}>
                      {q.label}
                    </option>
                  ))}
                </select>
              )}

              {autoMuted && (
                <button
                  type="button"
                  onClick={() => {
                    if (videoRef.current) {
                      videoRef.current.muted = false;
                      setAutoMuted(false);
                    }
                  }}
                  className="flex h-9 items-center gap-1 rounded-lg bg-amber-500 px-3 text-xs font-bold text-black whitespace-nowrap"
                >
                  <VolumeX className="h-3.5 w-3.5" />
                  <span>音声をオン</span>
                </button>
              )}

              {!autoMuted && videoRef.current && (
                <button
                  type="button"
                  onClick={() => {
                    if (videoRef.current) {
                      videoRef.current.muted = !videoRef.current.muted;
                      setAutoMuted(videoRef.current.muted);
                    }
                  }}
                  aria-label="ミュート切替"
                  className="flex h-9 w-9 items-center justify-center rounded-lg border border-zinc-200 dark:border-[#303038] hover:bg-zinc-100 dark:hover:bg-[#23232b]"
                >
                  <Volume2 className="h-4 w-4" />
                </button>
              )}

              <button
                type="button"
                onClick={() => setIsTheaterExpanded((v) => !v)}
                className="flex h-9 items-center gap-1 rounded-lg border border-zinc-200 dark:border-[#303038] px-3 text-xs font-semibold hover:bg-zinc-100 dark:hover:bg-[#23232b] whitespace-nowrap"
              >
                {isTheaterExpanded ? (
                  <Minimize2 className="h-3.5 w-3.5" />
                ) : (
                  <Maximize2 className="h-3.5 w-3.5" />
                )}
                <span className="hidden sm:inline">{isTheaterExpanded ? '標準' : '大画面'}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setSelectedItem(null);
                  setDetail(null);
                }}
                aria-label="プレイヤーを閉じる"
                className="flex h-9 w-9 items-center justify-center rounded-lg bg-zinc-100 dark:bg-[#23232b] hover:bg-rose-500/15 hover:text-rose-500"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div
            className={`grid gap-5 items-start ${
              isTheaterExpanded ? 'grid-cols-1' : 'grid-cols-1 lg:grid-cols-[minmax(0,1fr)_320px]'
            }`}
          >
            {/* Video Stage + Info */}
            <div className="flex flex-col gap-3 min-w-0">
              <div className="relative aspect-video w-full overflow-hidden rounded-xl bg-black">
                <video
                  ref={videoRef}
                  controls
                  playsInline
                  preload="auto"
                  poster={detail?.thumbUrl || selectedItem.thumbUrl}
                  onPlaying={() => setBuffering(false)}
                  onWaiting={() => setBuffering(true)}
                  className="h-full w-full object-contain bg-black"
                />
                {detailLoading ? (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/80 text-xs text-zinc-300">
                    <Loader2 className="h-6 w-6 animate-spin text-rose-500" />
                    <span>HLSマニフェストを高速解析中...</span>
                  </div>
                ) : detailError ? (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/88 p-6 text-center text-white">
                    <p className="text-sm text-zinc-200">{detailError}</p>
                    <button
                      type="button"
                      onClick={() => void openVideo(selectedItem)}
                      className="min-h-[40px] rounded-xl bg-rose-600 px-5 text-xs font-bold text-white"
                    >
                      再取得して再生
                    </button>
                  </div>
                ) : buffering ? (
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/25">
                    <Loader2 className="h-7 w-7 animate-spin text-white/90" />
                  </div>
                ) : null}
              </div>

              {/* Clean Metadata Row */}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[#606060] dark:text-[#a1a1aa] tabular-nums">
                <span className="font-bold text-rose-600 dark:text-rose-400">
                  {detail?.sourceLabel || selectedItem.sourceLabel}
                </span>
                {selectedItem.code && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono font-semibold text-[#0f0f0f] dark:text-white">
                      {selectedItem.code}
                    </span>
                  </>
                )}
                {(detail?.authorName || selectedItem.authorName) && (
                  <>
                    <span aria-hidden="true">·</span>
                    <button
                      type="button"
                      onClick={() =>
                        void openAuthorPage(
                          detail?.source || selectedItem.source,
                          detail?.authorName || selectedItem.authorName || '',
                          detail?.authorUrl || selectedItem.authorUrl,
                          1,
                        )
                      }
                      className="font-semibold text-rose-500 hover:underline"
                    >
                      {detail?.authorName || selectedItem.authorName} の投稿一覧を見る
                    </button>
                  </>
                )}
                {(detail?.durationLabel || selectedItem.durationLabel) && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="inline-flex items-center gap-1">
                      <Clock className="h-3.5 w-3.5" />
                      {detail?.durationLabel || selectedItem.durationLabel}
                    </span>
                  </>
                )}
                {(detail?.viewsLabel || selectedItem.viewsLabel) && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="inline-flex items-center gap-1">
                      <Eye className="h-3.5 w-3.5" />
                      {detail?.viewsLabel || selectedItem.viewsLabel}
                    </span>
                  </>
                )}
              </div>

              {(detail?.tags?.length || selectedItem.tags?.length) ? (
                <p className="text-xs leading-relaxed text-[#52525b] dark:text-[#b4b4be] truncate">
                  {(detail?.tags?.length ? detail.tags : selectedItem.tags).slice(0, 8).join(' · ')}
                </p>
              ) : null}
            </div>

            {/* Related Videos Strip */}
            <aside className="flex flex-col gap-2.5 max-h-[480px] overflow-y-auto kuro-scroll pr-1">
              <div className="flex items-center justify-between text-xs font-bold text-[#0f0f0f] dark:text-white">
                <span className="flex items-center gap-1.5">
                  <Sparkles className="h-3.5 w-3.5 text-rose-500" />
                  <span>関連動画</span>
                </span>
              </div>
              {(detail?.related && detail.related.length > 0 ? detail.related : items.slice(0, 8))
                .filter((r) => r.id !== selectedItem.id)
                .slice(0, 8)
                .map((rel) => (
                  <button
                    key={`${rel.source}-${rel.id}`}
                    type="button"
                    onClick={() => void openVideo(rel)}
                    className="flex items-center gap-2.5 rounded-xl p-1.5 text-left hover:bg-zinc-100 dark:hover:bg-[#1f1f27] transition-colors"
                  >
                    <img
                      src={rel.thumbUrl}
                      alt={rel.title}
                      loading="lazy"
                      referrerPolicy="no-referrer"
                      onError={(e) => {
                        const el = e.currentTarget;
                        const next = nextOpaqueImageFallbackUrl(el.getAttribute('src') || el.src);
                        if (next) {
                          el.src = next;
                        } else if (!el.src.startsWith('data:')) {
                          el.src = makeSvgThumbFallback(rel.title, rel.sourceLabel);
                        }
                      }}
                      className="h-16 w-28 rounded-lg object-cover bg-zinc-900 shrink-0"
                    />
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-bold text-[#0f0f0f] dark:text-white line-clamp-2 leading-snug">
                        {rel.title}
                      </p>
                      <p className="mt-1 text-[11px] text-[#71717a] truncate tabular-nums">
                        {[rel.durationLabel, rel.viewsLabel].filter(Boolean).join(' · ') || rel.sourceLabel}
                      </p>
                    </div>
                  </button>
                ))}
            </aside>
          </div>
        </section>
      )}

      {/* Author / Uploader Works Page Banner */}
      {authorView && (
        <section className="flex flex-col gap-3 rounded-2xl border border-rose-500/30 bg-rose-500/5 dark:bg-rose-950/20 p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              {authorProfile?.author?.avatarUrl ? (
                <img
                  src={authorProfile.author.avatarUrl}
                  alt={authorView.name}
                  referrerPolicy="no-referrer"
                  className="h-12 w-12 rounded-full object-cover bg-zinc-900 shrink-0 ring-2 ring-rose-500/40"
                />
              ) : (
                <div className="flex h-12 w-12 items-center justify-center rounded-full bg-rose-600 text-white font-bold shrink-0">
                  {authorView.name.charAt(0).toUpperCase()}
                </div>
              )}
              <div className="min-w-0">
                <h2 className="text-base sm:text-lg font-extrabold text-[#0f0f0f] dark:text-white truncate">
                  {authorProfile?.author?.name || authorView.name}
                </h2>
                <p className="text-xs text-[#606060] dark:text-[#a1a1aa] tabular-nums">
                  {authorView.site === 'pornhub' ? 'Pornhub' : 'MissAV'} 投稿者ページ · {authorProfile?.items?.length || 0} 件表示（ページ {authorPage}）
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                setAuthorView(null);
                setAuthorProfile(null);
              }}
              className="flex h-9 items-center gap-1 rounded-xl bg-zinc-900 dark:bg-white px-4 text-xs font-bold text-white dark:text-black hover:opacity-90 shrink-0"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              <span>一覧に戻る</span>
            </button>
          </div>
          {authorProfile?.author?.bio && (
            <p className="text-xs leading-relaxed text-[#52525b] dark:text-zinc-300 line-clamp-3">
              {authorProfile.author.bio}
            </p>
          )}
        </section>
      )}

      {/* Video Grid */}
      {(authorView ? authorLoading : loading) ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {Array.from({ length: 12 }).map((_, i) => (
            <div key={i} className="flex flex-col gap-2">
              <div className="aspect-video w-full rounded-xl bg-zinc-200 dark:bg-[#222229] animate-pulse" />
              <div className="h-4 w-4/5 rounded bg-zinc-200 dark:bg-[#222229] animate-pulse" />
              <div className="h-3 w-1/2 rounded bg-zinc-100 dark:bg-[#1c1c22] animate-pulse" />
            </div>
          ))}
        </div>
      ) : !authorView && error && items.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-zinc-200 dark:border-[#27272e] bg-zinc-50 dark:bg-[#15151a] py-16 text-center">
          <p className="text-sm text-[#606060] dark:text-[#aaaaaa]">{error}</p>
          <button
            type="button"
            onClick={() => void loadList(site, category, activeQuery, page)}
            className="min-h-[42px] rounded-xl bg-rose-600 px-5 text-xs font-bold text-white"
          >
            再読み込み
          </button>
        </div>
      ) : (authorView ? (authorProfile?.items || []) : items).length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-zinc-200 dark:border-[#27272e] bg-zinc-50 dark:bg-[#15151a] py-16 text-center">
          <p className="text-sm text-[#606060] dark:text-[#aaaaaa]">
            動画が見つかりませんでした。検索ワードやカテゴリを変更してみてください。
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-x-4 gap-y-6">
          {(authorView ? (authorProfile?.items || []) : items).map((item) => {
            const isSelected =
              selectedItem?.id === item.id && selectedItem?.source === item.source;
            return (
              <article
                key={`${item.source}-${item.id}`}
                className="group flex flex-col gap-2"
              >
                <button
                  type="button"
                  onClick={() => void openVideo(item)}
                  className={`relative aspect-video w-full overflow-hidden rounded-xl bg-zinc-900 text-left border transition-colors ${
                    isSelected
                      ? 'border-rose-500 ring-2 ring-rose-500/30'
                      : 'border-zinc-200/80 dark:border-[#2a2a32] group-hover:border-rose-500/60'
                  }`}
                >
                  <img
                    src={item.thumbUrl}
                    alt={item.title}
                    loading="lazy"
                    referrerPolicy="no-referrer"
                    onError={(e) => {
                      const el = e.currentTarget;
                      const next = nextOpaqueImageFallbackUrl(el.getAttribute('src') || el.src);
                      if (next) {
                        el.src = next;
                      } else if (!el.src.startsWith('data:')) {
                        el.src = makeSvgThumbFallback(item.title, item.sourceLabel);
                      }
                    }}
                    className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
                  />

                  {item.durationLabel && (
                    <span className="pointer-events-none absolute right-2 bottom-2 rounded-md bg-black/80 px-1.5 py-0.5 font-mono text-[11px] font-bold text-white tabular-nums">
                      {item.durationLabel}
                    </span>
                  )}

                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/0 group-hover:bg-black/25 transition-colors">
                    <span className="flex h-11 w-11 items-center justify-center rounded-full bg-rose-600/90 text-white opacity-0 group-hover:opacity-100 transition-opacity shadow-lg">
                      <Play className="h-5 w-5 fill-current ml-0.5" />
                    </span>
                  </div>
                </button>

                <div className="flex flex-col gap-0.5 px-0.5">
                  <button
                    type="button"
                    onClick={() => void openVideo(item)}
                    title={item.title}
                    className="text-left text-[13px] sm:text-sm font-bold leading-snug text-[#0f0f0f] dark:text-[#f2f2f6] hover:text-rose-500 line-clamp-2"
                  >
                    {item.title}
                  </button>
                  <div className="flex items-center gap-1.5 text-[11px] text-[#606060] dark:text-[#9c9ca6] truncate tabular-nums">
                    <span>{item.sourceLabel}</span>
                    {item.authorName && (
                      <>
                        <span aria-hidden="true">·</span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void openAuthorPage(item.source, item.authorName || '', item.authorUrl, 1);
                          }}
                          className="truncate hover:text-rose-500 hover:underline font-medium"
                        >
                          {item.authorName}
                        </button>
                      </>
                    )}
                    {item.viewsLabel && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="truncate">{item.viewsLabel}</span>
                      </>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Pagination */}
      {!(authorView ? authorLoading : loading) && (authorView ? (authorProfile?.items || []) : items).length > 0 && (
        <div className="flex items-center justify-center gap-3 pt-2">
          <button
            type="button"
            disabled={(authorView ? authorPage : page) <= 1}
            onClick={() => {
              if (authorView) {
                const nextP = Math.max(1, authorPage - 1);
                void openAuthorPage(authorView.site, authorView.name, authorView.url, nextP);
              } else {
                setPage((p) => Math.max(1, p - 1));
              }
            }}
            className="flex h-11 items-center gap-1 rounded-xl bg-zinc-100 dark:bg-[#222229] px-5 text-xs font-semibold text-[#0f0f0f] dark:text-white disabled:opacity-40 whitespace-nowrap"
          >
            <ChevronLeft className="h-4 w-4" />
            <span>前へ</span>
          </button>
          <span className="font-mono text-xs font-semibold text-[#606060] dark:text-[#aaaaaa] tabular-nums">
            ページ {authorView ? authorPage : page}
          </span>
          <button
            type="button"
            onClick={() => {
              if (authorView) {
                void openAuthorPage(authorView.site, authorView.name, authorView.url, authorPage + 1);
              } else {
                setPage((p) => p + 1);
              }
            }}
            className="flex h-11 items-center gap-1 rounded-xl bg-zinc-100 dark:bg-[#222229] px-5 text-xs font-semibold text-[#0f0f0f] dark:text-white whitespace-nowrap"
          >
            <span>次へ</span>
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
      )}
    </div>
  );
}
