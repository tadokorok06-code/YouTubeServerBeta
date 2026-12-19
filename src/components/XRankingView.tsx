import { useCallback, useEffect, useRef, useState } from 'react';
import type Hls from 'hls.js';
import {
  ChevronLeft,
  ChevronRight,
  Clock,
  ExternalLink,
  Flame,
  Loader2,
  Maximize2,
  Minimize2,
  Play,
  RefreshCw,
  ShieldCheck,
  TrendingUp,
  Volume2,
  VolumeX,
  X,
  Zap,
} from 'lucide-react';
import type {
  XRankingPeriod,
  XRankingResponse,
  XRankingVideoItem,
} from '../types/invidious';
import { nextOpaqueImageFallbackUrl, probeApi } from '../lib/api';
import {
  attachFastHlsVideo,
  BackgroundPreplayPool,
  type FastAttachHandle,
} from '../lib/fastPlayback';

const PERIOD_TABS: { id: XRankingPeriod; label: string; icon: typeof Flame }[] = [
  { id: '24h', label: '24時間ランキング', icon: Flame },
  { id: 'realtime', label: 'リアルタイム', icon: Zap },
  { id: 'week', label: '週間ランキング', icon: TrendingUp },
];

function makeXSvgFallback(rank: number, handle?: string): string {
  const label = (handle || `RANK #${rank}`).slice(0, 24).replace(/[<>&"']/g, '');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360"><defs><linearGradient id="xg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#111827"/><stop offset="100%" stop-color="#09090b"/></linearGradient></defs><rect width="640" height="360" fill="url(#xg)"/><text x="32" y="54" fill="#38bdf8" font-family="sans-serif" font-size="22" font-weight="700">X 動画保存ランキング #${rank}</text><text x="32" y="205" fill="#f4f4f5" font-family="sans-serif" font-size="26" font-weight="700">${label}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function XRankingView() {
  const [period, setPeriod] = useState<XRankingPeriod>('24h');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<XRankingResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedItem, setSelectedItem] = useState<XRankingVideoItem | null>(null);
  const [buffering, setBuffering] = useState(false);
  const [playerError, setPlayerError] = useState<string | null>(null);
  const [autoMuted, setAutoMuted] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const attachRef = useRef<FastAttachHandle | null>(null);
  const bgPoolRef = useRef<BackgroundPreplayPool | null>(null);
  const playerTopRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bgPoolRef.current = new BackgroundPreplayPool(2);
    return () => {
      attachRef.current?.destroy();
      bgPoolRef.current?.dispose();
    };
  }, []);

  const loadRanking = useCallback(async (p: XRankingPeriod, pg: number) => {
    setLoading(true);
    setError(null);
    try {
      const res = await probeApi<XRankingResponse>(
        `/api/meta/xranking?period=${encodeURIComponent(p)}&page=${pg}`,
      );
      setData(res.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'X動画保存ランキングの取得に失敗しました');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRanking(period, page);
  }, [period, page, loadRanking]);

  const items = data?.items || [];

  const openVideo = useCallback(
    (item: XRankingVideoItem) => {
      setSelectedItem(item);
      setPlayerError(null);
      setAutoMuted(false);
      window.setTimeout(() => {
        playerTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 40);

      // Silently warm adjacent video in HLS background pool
      const idx = items.findIndex((it) => it.id === item.id);
      const nextItem = idx >= 0 && idx + 1 < items.length ? items[idx + 1] : null;
      if (nextItem?.hlsUrl) {
        bgPoolRef.current?.warm(`xrank:${nextItem.id}`, nextItem.hlsUrl, true);
      }
    },
    [items],
  );

  // Attach HLS-only player whenever selectedItem changes
  useEffect(() => {
    attachRef.current?.destroy();
    attachRef.current = null;
    hlsRef.current = null;

    if (!videoRef.current || !selectedItem?.hlsUrl) return;

    setBuffering(true);
    setPlayerError(null);
    const mp4Fallback = selectedItem.mp4ProxyUrl
      ? [selectedItem.mp4ProxyUrl.includes('?') ? `${selectedItem.mp4ProxyUrl}&type=mp4` : `${selectedItem.mp4ProxyUrl}?type=mp4`]
      : [];
    attachRef.current = attachFastHlsVideo({
      video: videoRef.current,
      src: selectedItem.hlsUrl,
      isHls: true,
      fallbackUrls: mp4Fallback,
      minBufferTriggerSeconds: 0.4,
      stallTimeoutMs: 6500,
      autoPlay: true,
      onHlsInstance: (hls) => {
        hlsRef.current = hls;
      },
      onAutoMuted: () => setAutoMuted(true),
      onInstantStarted: () => setBuffering(false),
      onFatalError: (msg) => {
        setBuffering(false);
        setPlayerError(`再生エラー: ${msg}`);
      },
    });

    return () => {
      attachRef.current?.destroy();
      attachRef.current = null;
      hlsRef.current = null;
    };
  }, [selectedItem]);

  const totalPages = data?.totalPages || 1;
  const currentPage = data?.page || page;
  const totalCount = data?.totalCount || 0;
  const perPage = data?.perPage || 20;
  const startIndex = totalCount > 0 ? (currentPage - 1) * perPage + 1 : 0;
  const endIndex = totalCount > 0 ? Math.min(currentPage * perPage, totalCount) : 0;

  const selectedIndex = selectedItem
    ? items.findIndex((it) => it.id === selectedItem.id)
    : -1;

  // Compute compact pagination buttons around current page
  const pageNumbers: number[] = [];
  const maxVisiblePages = 7;
  let startP = Math.max(1, currentPage - Math.floor(maxVisiblePages / 2));
  const endP = Math.min(totalPages, startP + maxVisiblePages - 1);
  if (endP - startP + 1 < maxVisiblePages) {
    startP = Math.max(1, endP - maxVisiblePages + 1);
  }
  for (let pNum = startP; pNum <= endP; pNum += 1) {
    pageNumbers.push(pNum);
  }

  return (
    <div className="flex flex-col gap-5">
      {/* Header & Period Switcher */}
      <section className="flex flex-col gap-4 rounded-2xl border border-zinc-200 dark:border-[#27272e] bg-white dark:bg-[#15151a] p-4 sm:p-5">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-[#0f0f0f] dark:bg-white text-white dark:text-[#0f0f0f] font-black text-lg shrink-0">
              𝕏
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="font-display text-lg sm:text-xl font-extrabold tracking-tight text-[#0f0f0f] dark:text-white">
                  X (Twitter) 動画保存ランキング
                </h1>
                <span className="inline-flex items-center gap-1 text-xs font-semibold text-sky-600 dark:text-sky-400">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  <span>HLS再生 · 20件ごと表示</span>
                </span>
              </div>
              <p className="text-xs text-[#606060] dark:text-[#9ca3af]">
                人気の保存動画を直近20件ごとにページ分けしてHLSストリーミング再生
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void loadRanking(period, currentPage)}
              disabled={loading}
              className="flex h-10 items-center gap-1.5 rounded-xl border border-zinc-200 dark:border-[#303038] bg-zinc-50 dark:bg-[#1c1c23] px-3.5 text-xs font-semibold text-[#0f0f0f] dark:text-white hover:bg-zinc-100 dark:hover:bg-[#25252e] whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>ランキング更新</span>
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-zinc-200/70 dark:border-[#26262e]">
          <div className="flex items-center gap-1 rounded-xl bg-zinc-100 dark:bg-[#1f1f26] p-1 overflow-x-auto no-scrollbar">
            {PERIOD_TABS.map((tab) => {
              const Icon = tab.icon;
              const active = period === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => {
                    if (period !== tab.id) {
                      setPeriod(tab.id);
                      setPage(1);
                      setSelectedItem(null);
                    }
                  }}
                  className={`flex min-h-[38px] items-center gap-1.5 rounded-lg px-3.5 text-xs font-bold transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-[#0f0f0f] text-white dark:bg-white dark:text-[#0f0f0f] shadow-xs'
                      : 'text-[#52525b] dark:text-[#a1a1aa] hover:text-[#0f0f0f] dark:hover:text-white'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2 text-xs text-[#606060] dark:text-[#9ca3af] tabular-nums">
            <Clock className="h-3.5 w-3.5 shrink-0" />
            {totalCount > 0 ? (
              <span>
                全 {totalCount} 件中 {startIndex}〜{endIndex} 位（{currentPage} / {totalPages} ページ）
              </span>
            ) : (
              <span>直近20件ごとに表示</span>
            )}
          </div>
        </div>
      </section>

      {/* Active HLS Theater Player */}
      {selectedItem && (
        <section
          ref={playerTopRef}
          className="rounded-2xl border border-zinc-200 dark:border-[#27272e] bg-[#0b0b0f] text-white overflow-hidden shadow-xl"
        >
          <div
            className={`relative mx-auto w-full bg-black ${
              expanded ? 'max-w-none' : 'max-w-4xl'
            }`}
          >
            <video
              ref={videoRef}
              controls
              playsInline
              className="w-full max-h-[75vh] aspect-video bg-black"
            />
            {buffering && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/35">
                <Loader2 className="h-10 w-10 animate-spin text-white/90" />
              </div>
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
                className="absolute left-3 top-3 flex items-center gap-1.5 rounded-full bg-black/75 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-black/90 backdrop-blur-sm"
              >
                <VolumeX className="h-3.5 w-3.5 text-sky-400" />
                <span>音声をオンにする</span>
              </button>
            )}
          </div>

          {playerError && (
            <div className="border-t border-red-500/30 bg-red-950/50 px-4 py-2.5 text-xs text-red-200">
              {playerError}
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-t border-white/10 bg-[#121218] px-4 py-3.5">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400 tabular-nums">
                <span className="font-bold text-sky-400">第 {selectedItem.rank} 位</span>
                <span aria-hidden="true">·</span>
                <span>{selectedItem.sourceLabel}</span>
                {selectedItem.resolutionLabel && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{selectedItem.resolutionLabel}</span>
                  </>
                )}
                <span aria-hidden="true">·</span>
                <span>HLS再生</span>
              </div>
              <h2 className="mt-0.5 text-sm sm:text-base font-bold text-white truncate">
                {selectedItem.title}
              </h2>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  if (videoRef.current) {
                    const nextMuted = !videoRef.current.muted;
                    videoRef.current.muted = nextMuted;
                    setAutoMuted(nextMuted);
                  }
                }}
                aria-label="ミュート切替"
                className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/10 hover:bg-white/20 text-white"
              >
                {autoMuted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
              </button>

              <button
                type="button"
                onClick={() => setExpanded((e) => !e)}
                aria-label="プレイヤーサイズ切替"
                className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/10 hover:bg-white/20 text-white"
              >
                {expanded ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
              </button>

              <button
                type="button"
                disabled={selectedIndex <= 0}
                onClick={() => {
                  if (selectedIndex > 0) openVideo(items[selectedIndex - 1]);
                }}
                className="flex h-9 items-center gap-1 rounded-xl bg-white/10 px-3 text-xs font-semibold text-white hover:bg-white/20 disabled:opacity-35 whitespace-nowrap"
              >
                <ChevronLeft className="h-4 w-4" />
                <span>前の順位</span>
              </button>

              <button
                type="button"
                disabled={selectedIndex < 0 || selectedIndex >= items.length - 1}
                onClick={() => {
                  if (selectedIndex >= 0 && selectedIndex + 1 < items.length) {
                    openVideo(items[selectedIndex + 1]);
                  }
                }}
                className="flex h-9 items-center gap-1 rounded-xl bg-white/10 px-3 text-xs font-semibold text-white hover:bg-white/20 disabled:opacity-35 whitespace-nowrap"
              >
                <span>次の順位</span>
                <ChevronRight className="h-4 w-4" />
              </button>

              {selectedItem.tweetUrl && (
                <a
                  href={selectedItem.tweetUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex h-9 items-center gap-1 rounded-xl bg-sky-500/20 px-3 text-xs font-semibold text-sky-300 hover:bg-sky-500/30 whitespace-nowrap"
                >
                  <span>元投稿</span>
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              )}

              <button
                type="button"
                onClick={() => setSelectedItem(null)}
                aria-label="プレイヤーを閉じる"
                className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/10 hover:bg-red-600/80 text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Error State */}
      {error && (
        <div className="rounded-2xl border border-red-300 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 p-4 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-3">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => void loadRanking(period, currentPage)}
            className="rounded-lg bg-red-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-red-700 whitespace-nowrap"
          >
            再試行
          </button>
        </div>
      )}

      {/* Ranking Grid (20 items per page) */}
      {loading && items.length === 0 ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
          {Array.from({ length: 12 }).map((_, i) => (
            <div
              key={`x-skel-${i}`}
              className="rounded-2xl border border-zinc-200 dark:border-[#26262d] bg-white dark:bg-[#15151a] overflow-hidden animate-pulse"
            >
              <div className="aspect-video w-full bg-zinc-200 dark:bg-[#22222a]" />
              <div className="p-3 space-y-2">
                <div className="h-3.5 w-3/4 rounded bg-zinc-200 dark:bg-[#22222a]" />
                <div className="h-3 w-1/2 rounded bg-zinc-200 dark:bg-[#22222a]" />
              </div>
            </div>
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-2xl border border-zinc-200 dark:border-[#26262d] bg-white dark:bg-[#15151a] p-10 text-center text-sm text-[#606060] dark:text-[#9ca3af]">
          この期間のランキング動画を読み込めませんでした。上の「ランキング更新」をお試しください。
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
          {items.map((item) => {
            const isSelected = selectedItem?.id === item.id;
            const fallbackSrc = makeXSvgFallback(item.rank, item.authorHandle);
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => openVideo(item)}
                className={`group flex flex-col text-left rounded-2xl border overflow-hidden transition-all bg-white dark:bg-[#15151a] ${
                  isSelected
                    ? 'border-sky-500 ring-2 ring-sky-500/30'
                    : 'border-zinc-200 dark:border-[#26262d] hover:border-zinc-400 dark:hover:border-[#3e3e48]'
                }`}
              >
                <div className="relative aspect-video w-full bg-zinc-950 overflow-hidden">
                  <img
                    src={item.thumbUrl || fallbackSrc}
                    alt={item.title}
                    loading="lazy"
                    referrerPolicy="no-referrer"
                    onError={(e) => {
                      const img = e.currentTarget;
                      const curSrc = img.getAttribute('src') || img.src;
                      const next = nextOpaqueImageFallbackUrl(curSrc);
                      if (next) {
                        img.src = next;
                        return;
                      }
                      if (img.dataset.fallbackApplied === '1') return;
                      img.dataset.fallbackApplied = '1';
                      img.src = fallbackSrc;
                    }}
                    className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                  />

                  <span
                    className={`absolute left-2.5 top-2.5 flex h-7 min-w-[28px] items-center justify-center rounded-lg px-2 font-mono text-xs font-extrabold tabular-nums shadow-md ${
                      item.rank === 1
                        ? 'bg-amber-400 text-black'
                        : item.rank === 2
                          ? 'bg-zinc-200 text-black'
                          : item.rank === 3
                            ? 'bg-amber-700 text-white'
                            : 'bg-black/75 text-white'
                    }`}
                  >
                    #{item.rank}
                  </span>

                  <span className="absolute right-2.5 bottom-2.5 rounded bg-black/80 px-1.5 py-0.5 font-mono text-[10px] font-bold text-white tabular-nums">
                    {item.resolutionLabel ? `${item.resolutionLabel} · HLS` : 'HLS'}
                  </span>

                  <div className="absolute inset-0 flex items-center justify-center bg-black/0 group-hover:bg-black/30 transition-colors">
                    <div className="flex h-11 w-11 items-center justify-center rounded-full bg-black/75 text-white opacity-0 group-hover:opacity-100 transition-opacity shadow-lg">
                      <Play className="h-5 w-5 fill-current ml-0.5" />
                    </div>
                  </div>
                </div>

                <div className="flex flex-col gap-1 p-3">
                  <h3 className="text-xs sm:text-sm font-bold text-[#0f0f0f] dark:text-white line-clamp-2 leading-snug group-hover:text-sky-600 dark:group-hover:text-sky-400 transition-colors">
                    {item.title}
                  </h3>
                  <div className="flex items-center gap-1.5 text-[11px] text-[#606060] dark:text-[#9ca3af] truncate">
                    <span className="truncate">
                      {item.authorHandle || item.sourceLabel}
                    </span>
                    {item.authorHandle && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="truncate">{item.sourceLabel}</span>
                      </>
                    )}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* 20-Item Per-Page Pagination Controls */}
      {totalPages > 1 && (
        <nav
          aria-label="ランキングページ切替"
          className="flex flex-wrap items-center justify-center gap-1.5 pt-2"
        >
          <button
            type="button"
            disabled={currentPage <= 1 || loading}
            onClick={() => {
              setPage(Math.max(1, currentPage - 1));
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
            className="flex h-10 items-center gap-1 rounded-xl border border-zinc-200 dark:border-[#2e2e36] bg-white dark:bg-[#16161c] px-3 text-xs font-semibold text-[#0f0f0f] dark:text-white hover:bg-zinc-100 dark:hover:bg-[#22222b] disabled:opacity-40 whitespace-nowrap"
          >
            <ChevronLeft className="h-4 w-4" />
            <span>前の20件</span>
          </button>

          {pageNumbers.map((pNum) => {
            const active = pNum === currentPage;
            return (
              <button
                key={`xrank-p-${pNum}`}
                type="button"
                disabled={loading}
                onClick={() => {
                  setPage(pNum);
                  window.scrollTo({ top: 0, behavior: 'smooth' });
                }}
                className={`flex h-10 min-w-[40px] items-center justify-center rounded-xl px-2.5 font-mono text-xs font-bold tabular-nums transition-colors ${
                  active
                    ? 'bg-[#0f0f0f] text-white dark:bg-white dark:text-[#0f0f0f]'
                    : 'border border-zinc-200 dark:border-[#2e2e36] bg-white dark:bg-[#16161c] text-[#52525b] dark:text-[#a1a1aa] hover:bg-zinc-100 dark:hover:bg-[#22222b]'
                }`}
              >
                {pNum}
              </button>
            );
          })}

          <button
            type="button"
            disabled={currentPage >= totalPages || loading}
            onClick={() => {
              setPage(Math.min(totalPages, currentPage + 1));
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
            className="flex h-10 items-center gap-1 rounded-xl border border-zinc-200 dark:border-[#2e2e36] bg-white dark:bg-[#16161c] px-3 text-xs font-semibold text-[#0f0f0f] dark:text-white hover:bg-zinc-100 dark:hover:bg-[#22222b] disabled:opacity-40 whitespace-nowrap"
          >
            <span>次の20件</span>
            <ChevronRight className="h-4 w-4" />
          </button>
        </nav>
      )}
    </div>
  );
}
