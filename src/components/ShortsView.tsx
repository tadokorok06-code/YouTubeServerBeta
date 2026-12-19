import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Loader2,
  MessageSquareText,
  Pause,
  Play,
  RefreshCw,
  Search,
  Share2,
  ThumbsUp,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type {
  CommentsResponse,
  FastResolveStreamResponse,
  SearchVideoItem,
  SushiHybridResponse,
  VideoResponse,
} from '../types/invidious';
import {
  fetchVideoCached,
  formatCompactNumber,
  probeApi,
  toProxyImageUrl,
} from '../lib/api';
import { toggleFavoriteYouTubeVideo, useFavorites } from '../lib/favorites';
import { formatSafeDate } from '../lib/dateFormat';
import {
  attachFastHlsVideo,
  BackgroundPreplayPool,
  type FastAttachHandle,
} from '../lib/fastPlayback';
import {
  createTurboHlsLoader,
  raceHlsResolvers,
} from '../lib/youtubeHlsBridge';

interface ShortsViewProps {
  onSelectVideo: (videoId: string) => void;
  onSelectChannel?: (channelId: string) => void;
  initialVideoId?: string;
  initialQuery?: string;
  onBack?: () => void;
}

const SHORTS_CATEGORIES = [
  { id: 'all', label: 'すべて', query: '' },
  { id: 'trending', label: '人気', query: '人気 ショート' },
  { id: 'music', label: '音楽', query: '音楽歌ってみた ショート' },
  { id: 'gaming', label: 'ゲーム', query: 'ゲーム実況 クリップ' },
  { id: 'comedy', label: 'バラエティ', query: 'おもしろ 検証' },
] as const;

interface ResolvedShortHls {
  url: string;
  useBridgeLoader: boolean;
}

export function ShortsView({
  onSelectVideo,
  onSelectChannel,
  initialVideoId,
  initialQuery = '',
  onBack,
}: ShortsViewProps) {
  const favorites = useFavorites();
  const [category, setCategory] = useState<string>('all');
  const [searchInput, setSearchInput] = useState(initialQuery);
  const [activeQuery, setActiveQuery] = useState(initialQuery);
  const [items, setItems] = useState<SearchVideoItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [currentIdx, setCurrentIdx] = useState(0);
  const [muted, setMuted] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [buffering, setBuffering] = useState(true);
  const [streamFailed, setStreamFailed] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [progressPct, setProgressPct] = useState(0);
  const [copiedShare, setCopiedShare] = useState(false);

  const [metaById, setMetaById] = useState<Record<string, VideoResponse>>({});
  const [commentsById, setCommentsById] = useState<Record<string, CommentsResponse>>({});
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [loadingComments, setLoadingComments] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const attachRef = useRef<FastAttachHandle | null>(null);
  const bgPoolRef = useRef<BackgroundPreplayPool | null>(null);
  const detailCacheRef = useRef<Map<string, ResolvedShortHls>>(new Map());
  const touchStartYRef = useRef<number | null>(null);
  const wheelLockUntilRef = useRef<number>(0);

  useEffect(() => {
    bgPoolRef.current = new BackgroundPreplayPool(3);
    return () => {
      attachRef.current?.destroy();
      bgPoolRef.current?.dispose();
    };
  }, []);

  const loadShorts = useCallback(async (q: string, catId: string) => {
    setLoading(true);
    setError(null);
    setCurrentIdx(0);
    setProgressPct(0);
    try {
      const catMeta = SHORTS_CATEGORIES.find((c) => c.id === catId);
      const effectiveQ = q.trim() || catMeta?.query || '';
      const qs = new URLSearchParams();
      if (effectiveQ) qs.set('q', effectiveQ);
      qs.set('limit', '28');
      const res = await probeApi<SearchVideoItem[] | { ok?: boolean; items?: SearchVideoItem[] }>(
        `/api/v1/shorts?${qs.toString()}`,
      );
      const rawList = Array.isArray(res.data)
        ? res.data
        : Array.isArray(res.data?.items)
          ? res.data.items
          : [];
      let list = [...rawList];
      if (initialVideoId && initialVideoId.trim() && !q.trim()) {
        const targetIdx = list.findIndex((it) => it.videoId === initialVideoId);
        if (targetIdx > 0) {
          const [chosen] = list.splice(targetIdx, 1);
          list.unshift(chosen);
        } else if (targetIdx === -1) {
          list.unshift({
            type: 'video',
            videoId: initialVideoId,
            title: 'ショート動画',
            author: '',
            authorId: '',
            authorUrl: '',
            description: '',
            descriptionHtml: '',
            viewCount: 0,
            viewCountText: '',
            published: 0,
            lengthSeconds: 0,
            publishedText: '',
            liveNow: false,
            videoThumbnails: [],
          });
        }
      }
      setItems(list);
      if (list.length > 0) {
        // Kick off instant HLS resolution for first Short and next Short right away
        const firstId = list[0].videoId;
        void raceHlsResolvers(firstId, false).then((bridgeRes) => {
          if (bridgeRes?.url && !bridgeRes.url.includes('/api/v1/stream/hls-gen/')) {
            detailCacheRef.current.set(firstId, { url: bridgeRes.url, useBridgeLoader: true });
          }
        }).catch(() => {});
        if (list[1]?.videoId) {
          const secondId = list[1].videoId;
          void raceHlsResolvers(secondId, false).then((bridgeRes) => {
            if (bridgeRes?.url && !bridgeRes.url.includes('/api/v1/stream/hls-gen/')) {
              detailCacheRef.current.set(secondId, { url: bridgeRes.url, useBridgeLoader: true });
            }
          }).catch(() => {});
        }
      } else {
        setError('ショート動画が見つかりませんでした。検索ワードを変更してください。');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ショート動画の取得に失敗しました');
    } finally {
      setLoading(false);
    }
  }, [initialVideoId]);

  useEffect(() => {
    void loadShorts(activeQuery, category);
  }, [activeQuery, category, loadShorts]);

  const activeShort = items[currentIdx] || null;

  // Ultra-fast HLS-only resolver: race bridge + fast-resolve + sushi with Promise.any instead of blocking on slowest
  const resolveHlsOnly = useCallback(async (videoId: string): Promise<ResolvedShortHls> => {
    const cached = detailCacheRef.current.get(videoId);
    if (cached) return cached;

    const tryBridge = async (): Promise<ResolvedShortHls> => {
      const bridgeRes = await raceHlsResolvers(videoId, false);
      if (bridgeRes?.url && !bridgeRes.url.includes('/api/v1/stream/hls-gen/')) {
        return { url: bridgeRes.url, useBridgeLoader: true };
      }
      throw new Error('no bridge hls');
    };
    const tryFast = async (): Promise<ResolvedShortHls> => {
      const r = await probeApi<FastResolveStreamResponse>(`/api/v1/stream/fast-resolve/${encodeURIComponent(videoId)}`);
      if (r.data?.hlsProxyUrl && !r.data.hlsProxyUrl.includes('/api/v1/stream/hls-gen/')) {
        return { url: r.data.hlsProxyUrl, useBridgeLoader: false };
      }
      throw new Error('no fast hls');
    };
    const trySushi = async (): Promise<ResolvedShortHls> => {
      const r = await probeApi<SushiHybridResponse>(`/api/sushi/v1/video/${encodeURIComponent(videoId)}`);
      if (r.data?.hlsProxyUrl && !r.data.hlsProxyUrl.includes('/api/v1/stream/hls-gen/')) {
        return { url: r.data.hlsProxyUrl, useBridgeLoader: false };
      }
      throw new Error('no sushi hls');
    };

    try {
      const winner = await Promise.any([tryBridge(), tryFast(), trySushi()]);
      detailCacheRef.current.set(videoId, winner);
      return winner;
    } catch {
      // fall through to cached video detail or HLS generator
    }

    try {
      const vid = await fetchVideoCached(videoId, false);
      if (vid.data?.hlsProxyUrl) {
        const resolved: ResolvedShortHls = { url: vid.data.hlsProxyUrl, useBridgeLoader: false };
        detailCacheRef.current.set(videoId, resolved);
        return resolved;
      }
    } catch {
      // fall back to server HLS generator below
    }

    const genFallback: ResolvedShortHls = {
      url: `/api/v1/stream/hls-gen/${encodeURIComponent(videoId)}/index.m3u8`,
      useBridgeLoader: false,
    };
    detailCacheRef.current.set(videoId, genFallback);
    return genFallback;
  }, []);

  // Fetch uploader avatar, like count, and comments in background for active Short & prefetch N+1
  useEffect(() => {
    if (!activeShort) return;
    const vidId = activeShort.videoId;
    let cancelled = false;

    if (!metaById[vidId]) {
      fetchVideoCached(vidId, false)
        .then((res) => {
          if (!cancelled && res.data) {
            setMetaById((prev) => (prev[vidId] ? prev : { ...prev, [vidId]: res.data }));
          }
        })
        .catch(() => {});
    }

    if (!commentsById[vidId]) {
      setLoadingComments(true);
      probeApi<CommentsResponse>(`/api/v1/comments/${encodeURIComponent(vidId)}`)
        .then((res) => {
          if (!cancelled && res.data) {
            setCommentsById((prev) => ({ ...prev, [vidId]: res.data }));
          }
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled) setLoadingComments(false);
        });
    }

    // Prefetch metadata and comments for the next 2 Shorts (+1 and +2) in parallel
    for (const offset of [1, 2]) {
      const nextShort = items[currentIdx + offset];
      if (!nextShort) continue;
      if (!metaById[nextShort.videoId]) {
        fetchVideoCached(nextShort.videoId, false)
          .then((res) => {
            if (!cancelled && res.data) {
              setMetaById((prev) => (prev[nextShort.videoId] ? prev : { ...prev, [nextShort.videoId]: res.data }));
            }
          })
          .catch(() => {});
      }
      if (!commentsById[nextShort.videoId]) {
        probeApi<CommentsResponse>(`/api/v1/comments/${encodeURIComponent(nextShort.videoId)}`)
          .then((res) => {
            if (!cancelled && res.data) {
              setCommentsById((prev) => (prev[nextShort.videoId] ? prev : { ...prev, [nextShort.videoId]: res.data }));
            }
          })
          .catch(() => {});
      }
    }

    return () => {
      cancelled = true;
    };
  }, [activeShort, currentIdx, items, metaById, commentsById]);

  // Attach HLS stream with silent instant playback and background pre-warming
  useEffect(() => {
    attachRef.current?.destroy();
    attachRef.current = null;

    if (!activeShort) return;
    let cancelled = false;
    setBuffering(true);
    setStreamFailed(false);
    setIsPaused(false);
    setProgressPct(0);

    // Prioritize immediate next Short (+1) for instant background playback readiness, then warm +2
    const nextPrimary = items[currentIdx + 1];
    const nextSecondary = items[currentIdx + 2];
    const warmShort = (target: SearchVideoItem) =>
      resolveHlsOnly(target.videoId).then((nextHls) => {
        if (cancelled) return;
        const nextLoader = nextHls.useBridgeLoader ? createTurboHlsLoader() : undefined;
        bgPoolRef.current?.warm(target.videoId, nextHls.url, true, nextLoader);
        if (!nextHls.useBridgeLoader && nextHls.url.startsWith('/api/')) {
          void fetch(nextHls.url, { signal: AbortSignal.timeout(8000) }).catch(() => {});
        }
      });

    if (nextPrimary) {
      void warmShort(nextPrimary).finally(() => {
        if (!cancelled && nextSecondary) {
          void warmShort(nextSecondary);
        }
      });
    } else if (nextSecondary) {
      void warmShort(nextSecondary);
    }

    const startPlayback = async () => {
      const hlsStream = await resolveHlsOnly(activeShort.videoId);
      if (cancelled || !videoRef.current) return;

      videoRef.current.muted = muted;
      const customLoader = hlsStream.useBridgeLoader ? createTurboHlsLoader() : undefined;

      attachRef.current = attachFastHlsVideo({
        video: videoRef.current,
        src: hlsStream.url,
        isHls: true,
        hlsLoader: customLoader,
        fallbackUrls: [`/api/v1/stream/hls-gen/${encodeURIComponent(activeShort.videoId)}/index.m3u8`],
        minBufferTriggerSeconds: 0.15,
        stallTimeoutMs: 4500,
        autoPlay: true,
        onAutoMuted: () => setMuted(true),
        onInstantStarted: () => setBuffering(false),
        onFatalError: () => {
          const genUrl = `/api/v1/stream/hls-gen/${encodeURIComponent(activeShort.videoId)}/index.m3u8`;
          if (videoRef.current && hlsStream.url !== genUrl) {
            detailCacheRef.current.set(activeShort.videoId, { url: genUrl, useBridgeLoader: false });
            attachRef.current?.destroy();
            attachRef.current = attachFastHlsVideo({
              video: videoRef.current,
              src: genUrl,
              isHls: true,
              minBufferTriggerSeconds: 0.15,
              stallTimeoutMs: 4500,
              autoPlay: true,
              onAutoMuted: () => setMuted(true),
              onInstantStarted: () => setBuffering(false),
              onFatalError: () => {
                setBuffering(false);
                setStreamFailed(true);
              },
            });
          } else {
            setBuffering(false);
            setStreamFailed(true);
          }
        },
      });
    };

    void startPlayback();
    return () => {
      cancelled = true;
      attachRef.current?.destroy();
      attachRef.current = null;
    };
  }, [activeShort, currentIdx, items, muted, resolveHlsOnly, retryNonce]);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.muted = muted;
    }
  }, [muted]);

  const goNext = useCallback(() => {
    setCurrentIdx((idx) => (idx + 1 < items.length ? idx + 1 : idx));
  }, [items.length]);

  const goPrev = useCallback(() => {
    setCurrentIdx((idx) => (idx > 0 ? idx - 1 : 0));
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        goNext();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        goPrev();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [goNext, goPrev]);

  const handleTogglePlayPause = () => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      v.play().catch(() => {});
      setIsPaused(false);
    } else {
      v.pause();
      setIsPaused(true);
    }
  };

  const handleShare = () => {
    if (!activeShort) return;
    const shareUrl = `https://www.youtube.com/shorts/${activeShort.videoId}`;
    navigator.clipboard?.writeText(shareUrl).then(() => {
      setCopiedShare(true);
      window.setTimeout(() => setCopiedShare(false), 1800);
    });
  };

  const activeFav = activeShort
    ? favorites.youtubeVideos.some((v) => v.videoId === activeShort.videoId)
    : false;

  const activeThumb = activeShort
    ? toProxyImageUrl(
        activeShort.videoThumbnails?.[0]?.url ||
          `/api/v1/thumbnail/${encodeURIComponent(activeShort.videoId)}/hqdefault`,
      )
    : '';

  const activeMeta = activeShort ? metaById[activeShort.videoId] : undefined;
  const activeCommentsData = activeShort ? commentsById[activeShort.videoId] : undefined;
  const activeAuthorName = activeMeta?.author || activeShort?.author || 'YouTube';
  const activeAuthorId = activeMeta?.authorId || activeShort?.authorId || '';
  const activeAuthorAvatar = activeMeta?.authorThumbnails?.[0]?.url
    ? toProxyImageUrl(activeMeta.authorThumbnails[0].url)
    : activeShort?.authorThumbnails?.[0]?.url
      ? toProxyImageUrl(activeShort.authorThumbnails[0].url)
      : '';
  const activeLikeCount = typeof activeMeta?.likeCount === 'number' && activeMeta.likeCount > 0 ? activeMeta.likeCount : 0;
  const activeCommentCount = activeCommentsData?.commentCount ?? activeCommentsData?.comments?.length ?? 0;
  const authorInitial = activeAuthorName.trim().charAt(0).toUpperCase();

  return (
    <div className="flex flex-col gap-4">
      {/* YouTube Shorts Official-Style Minimal Top Chip & Search Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 overflow-x-auto no-scrollbar py-0.5">
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              className="flex h-9 items-center gap-1.5 rounded-full bg-[#f2f2f2] dark:bg-[#272727] px-3.5 text-[13px] font-medium text-[#0f0f0f] dark:text-[#f1f1f1] hover:bg-[#e5e5e5] dark:hover:bg-[#3f3f3f] transition-colors whitespace-nowrap shrink-0"
            >
              <ArrowLeft className="h-4 w-4" />
              <span>YouTubeに戻る</span>
            </button>
          )}
          {SHORTS_CATEGORIES.map((cat) => {
            const active = category === cat.id && !activeQuery;
            return (
              <button
                key={cat.id}
                type="button"
                onClick={() => {
                  setActiveQuery('');
                  setSearchInput('');
                  setCategory(cat.id);
                }}
                className={`h-9 rounded-lg px-3.5 text-[13px] font-medium transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'bg-[#0f0f0f] text-white dark:bg-[#f1f1f1] dark:text-[#0f0f0f]'
                    : 'bg-[#f2f2f2] dark:bg-[#272727] text-[#0f0f0f] dark:text-[#f1f1f1] hover:bg-[#e5e5e5] dark:hover:bg-[#3f3f3f]'
                }`}
              >
                {cat.label}
              </button>
            );
          })}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            setActiveQuery(searchInput.trim());
          }}
          className="flex w-full sm:w-auto sm:min-w-[280px] items-center gap-1.5"
        >
          <div className="relative flex-1">
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="ショートを検索"
              className="h-9 w-full rounded-full border border-zinc-300 dark:border-[#303030] bg-white dark:bg-[#121212] pl-4 pr-8 text-xs text-[#0f0f0f] dark:text-white focus:border-blue-500 focus:outline-none"
            />
            {searchInput && (
              <button
                type="button"
                onClick={() => {
                  setSearchInput('');
                  setActiveQuery('');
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
            aria-label="検索"
            className="flex h-9 w-11 items-center justify-center rounded-full border border-zinc-300 dark:border-[#303030] bg-[#f8f8f8] dark:bg-[#222222] hover:bg-[#f0f0f0] dark:hover:bg-[#303030] shrink-0"
          >
            <Search className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => void loadShorts(activeQuery, category)}
            aria-label="再読み込み"
            className="flex h-9 w-9 items-center justify-center rounded-full hover:bg-[#f2f2f2] dark:hover:bg-[#272727] shrink-0"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </form>
      </div>

      {loading ? (
        <div className="flex h-[calc(100vh-12rem)] min-h-[520px] items-center justify-center">
          <div className="aspect-[9/16] h-[min(78vh,720px)] rounded-2xl bg-zinc-200 dark:bg-[#1e1e1e] animate-pulse flex items-center justify-center">
            <Loader2 className="h-8 w-8 animate-spin text-[#ff0033]" />
          </div>
        </div>
      ) : error && items.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-3 rounded-2xl bg-[#f8f8f8] dark:bg-[#181818] py-20 text-center">
          <p className="text-sm text-[#606060] dark:text-[#aaaaaa]">{error}</p>
          <button
            type="button"
            onClick={() => void loadShorts(activeQuery, category)}
            className="min-h-[40px] rounded-full bg-[#ff0033] px-5 text-xs font-semibold text-white"
          >
            再読み込み
          </button>
        </div>
      ) : activeShort ? (
        <div
          onWheel={(e) => {
            const now = Date.now();
            if (now < wheelLockUntilRef.current) return;
            if (e.deltaY > 45) {
              wheelLockUntilRef.current = now + 500;
              goNext();
            } else if (e.deltaY < -45) {
              wheelLockUntilRef.current = now + 500;
              goPrev();
            }
          }}
          className="relative flex min-h-[calc(100vh-11rem)] items-center justify-center py-1"
        >
          {/* Official YouTube Shorts Center Stage: 9:16 Video + Tightly Attached Action Column */}
          <div className="flex items-end justify-center gap-3 sm:gap-4">
            <div
              onTouchStart={(e) => {
                touchStartYRef.current = e.touches[0].clientY;
              }}
              onTouchEnd={(e) => {
                if (touchStartYRef.current === null) return;
                const dy = e.changedTouches[0].clientY - touchStartYRef.current;
                touchStartYRef.current = null;
                if (dy < -48) goNext();
                else if (dy > 48) goPrev();
              }}
              className="relative aspect-[9/16] h-[min(81vh,750px)] w-auto max-w-[calc(100vw-5.5rem)] sm:max-w-full overflow-hidden rounded-2xl bg-black shadow-2xl select-none"
            >
              <video
                ref={videoRef}
                key={`${activeShort.videoId}-${retryNonce}`}
                poster={activeThumb}
                playsInline
                loop
                preload="auto"
                onClick={handleTogglePlayPause}
                onPlaying={() => setBuffering(false)}
                onWaiting={() => setBuffering(true)}
                onTimeUpdate={(e) => {
                  const v = e.currentTarget;
                  if (v.duration && Number.isFinite(v.duration)) {
                    setProgressPct(Math.min(100, (v.currentTime / v.duration) * 100));
                  }
                }}
                className="h-full w-full object-cover cursor-pointer"
              />

              {/* Top Controls Bar Inside Video (Authentic YouTube Shorts Top Buttons) */}
              <div className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-between p-3 bg-gradient-to-b from-black/55 to-transparent">
                <div className="pointer-events-auto flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleTogglePlayPause}
                    aria-label={isPaused ? '再生' : '一時停止'}
                    className="flex h-10 w-10 items-center justify-center rounded-full bg-black/45 text-white hover:bg-black/70 transition-colors"
                  >
                    {isPaused ? <Play className="h-5 w-5 fill-current ml-0.5" /> : <Pause className="h-5 w-5" />}
                  </button>
                  <button
                    type="button"
                    onClick={() => setMuted((m) => !m)}
                    aria-label={muted ? 'ミュート解除' : 'ミュート'}
                    className="flex h-10 w-10 items-center justify-center rounded-full bg-black/45 text-white hover:bg-black/70 transition-colors"
                  >
                    {muted ? <VolumeX className="h-5 w-5" /> : <Volume2 className="h-5 w-5" />}
                  </button>
                </div>
              </div>

              {/* Clean Centered Spinner Only (No Buffer Telemetry Text) */}
              {buffering && !streamFailed && (
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/15">
                  <Loader2 className="h-9 w-9 animate-spin text-white/90 drop-shadow" />
                </div>
              )}

              {isPaused && !buffering && !streamFailed && (
                <button
                  type="button"
                  onClick={handleTogglePlayPause}
                  aria-label="再生"
                  className="absolute inset-0 flex items-center justify-center bg-black/15"
                >
                  <span className="flex h-16 w-16 items-center justify-center rounded-full bg-black/65 text-white">
                    <Play className="h-8 w-8 fill-current ml-0.5" />
                  </span>
                </button>
              )}

              {streamFailed && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/80 p-5 text-center text-white">
                  <p className="text-xs leading-relaxed text-zinc-200">
                    HLSストリームを読み込めませんでした。
                  </p>
                  <div className="flex flex-wrap justify-center gap-2">
                    <button
                      type="button"
                      onClick={() => setRetryNonce((n) => n + 1)}
                      className="min-h-[40px] rounded-full bg-white px-4 text-xs font-semibold text-black"
                    >
                      再試行
                    </button>
                    <button
                      type="button"
                      onClick={() => onSelectVideo(activeShort.videoId)}
                      className="min-h-[40px] rounded-full bg-[#ff0033] px-4 text-xs font-semibold text-white"
                    >
                      動画ページで開く
                    </button>
                  </div>
                </div>
              )}

              {/* Bottom Channel Avatar + Handle + Title Overlay (Authentic YouTube Shorts Scrim) */}
              <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 via-black/40 to-transparent px-4 pt-12 pb-4 text-white">
                <div className="pointer-events-auto flex items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => activeAuthorId && onSelectChannel?.(activeAuthorId)}
                    className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-full bg-[#ff0033] text-xs font-bold text-white shadow-sm ring-1 ring-white/25"
                  >
                    {activeAuthorAvatar ? (
                      <img
                        src={activeAuthorAvatar}
                        alt={activeAuthorName}
                        referrerPolicy="no-referrer"
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      authorInitial
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => activeAuthorId && onSelectChannel?.(activeAuthorId)}
                    className="text-[13px] font-semibold text-white hover:underline truncate max-w-[160px]"
                  >
                    @{activeAuthorName}
                  </button>
                  {activeAuthorId && (
                    <button
                      type="button"
                      onClick={() => onSelectChannel?.(activeAuthorId)}
                      className="h-8 rounded-full bg-white px-3.5 text-xs font-semibold text-[#0f0f0f] hover:bg-zinc-200 transition-colors whitespace-nowrap shrink-0"
                    >
                      チャンネル
                    </button>
                  )}
                </div>

                <h2 className="mt-2.5 text-[14px] font-medium leading-snug line-clamp-2 drop-shadow-sm">
                  {activeShort.title}
                </h2>
              </div>

              {/* YouTube Signature Red Progress Bar Along Bottom Edge */}
              <div className="absolute inset-x-0 bottom-0 h-[3px] bg-white/25">
                <div
                  className="h-full bg-[#ff0033] transition-[width] duration-150"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
            </div>

            {/* Right-Side Stacked Circular Action Rail (Official YouTube Shorts Layout) */}
            <div className="flex flex-col items-center gap-4 pb-3 shrink-0">
              <div className="flex flex-col items-center gap-1">
                <button
                  type="button"
                  onClick={() =>
                    toggleFavoriteYouTubeVideo({
                      videoId: activeShort.videoId,
                      title: activeShort.title,
                      author: activeShort.author,
                      authorId: activeShort.authorId,
                      lengthSeconds: activeShort.lengthSeconds,
                      viewCount: activeShort.viewCount,
                      viewCountText: activeShort.viewCountText || '',
                      videoThumbnails: activeShort.videoThumbnails || [],
                    })
                  }
                  aria-label="高評価 / 保存"
                  className={`flex h-12 w-12 items-center justify-center rounded-full transition-colors ${
                    activeFav
                      ? 'bg-[#0f0f0f] text-white dark:bg-white dark:text-[#0f0f0f]'
                      : 'bg-[#f2f2f2] dark:bg-[#272727] text-[#0f0f0f] dark:text-white hover:bg-[#e5e5e5] dark:hover:bg-[#3f3f3f]'
                  }`}
                >
                  <ThumbsUp className={`h-5 w-5 ${activeFav ? 'fill-current' : ''}`} />
                </button>
                <span className="text-[11px] font-medium text-[#0f0f0f] dark:text-[#f1f1f1] tabular-nums">
                  {activeLikeCount > 0 ? formatCompactNumber(activeLikeCount) : '高評価'}
                </span>
              </div>

              <div className="flex flex-col items-center gap-1">
                <button
                  type="button"
                  onClick={() => setCommentsOpen((o) => !o)}
                  aria-label="コメントを開く"
                  className={`flex h-12 w-12 items-center justify-center rounded-full transition-colors ${
                    commentsOpen
                      ? 'bg-[#0f0f0f] text-white dark:bg-white dark:text-[#0f0f0f]'
                      : 'bg-[#f2f2f2] dark:bg-[#272727] text-[#0f0f0f] dark:text-white hover:bg-[#e5e5e5] dark:hover:bg-[#3f3f3f]'
                  }`}
                >
                  <MessageSquareText className="h-5 w-5" />
                </button>
                <span className="text-[11px] font-medium text-[#0f0f0f] dark:text-[#f1f1f1] tabular-nums">
                  {activeCommentCount > 0 ? formatCompactNumber(activeCommentCount) : 'コメント'}
                </span>
              </div>

              <div className="flex flex-col items-center gap-1">
                <button
                  type="button"
                  onClick={handleShare}
                  aria-label="共有リンクをコピー"
                  className="flex h-12 w-12 items-center justify-center rounded-full bg-[#f2f2f2] dark:bg-[#272727] text-[#0f0f0f] dark:text-white hover:bg-[#e5e5e5] dark:hover:bg-[#3f3f3f] transition-colors"
                >
                  {copiedShare ? (
                    <Check className="h-5 w-5 text-emerald-500" />
                  ) : (
                    <Share2 className="h-5 w-5" />
                  )}
                </button>
                <span className="text-[11px] font-medium text-[#0f0f0f] dark:text-[#f1f1f1]">
                  {copiedShare ? 'コピー済' : '共有'}
                </span>
              </div>

              <div className="flex flex-col items-center gap-1">
                <button
                  type="button"
                  onClick={() => onSelectVideo(activeShort.videoId)}
                  aria-label="通常プレイヤーで開く"
                  className="flex h-12 w-12 items-center justify-center rounded-full bg-[#f2f2f2] dark:bg-[#272727] text-[#0f0f0f] dark:text-white hover:bg-[#e5e5e5] dark:hover:bg-[#3f3f3f] transition-colors"
                >
                  <ExternalLink className="h-5 w-5" />
                </button>
                <span className="text-[11px] font-medium text-[#0f0f0f] dark:text-[#f1f1f1]">
                  通常再生
                </span>
              </div>
            </div>
          </div>

          {/* Slide-over Shorts Comments Drawer */}
          {commentsOpen && (
            <div className="fixed inset-y-0 right-0 z-40 flex w-full max-w-[380px] flex-col border-l border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#0f0f0f] shadow-2xl md:static md:ml-4 md:h-[min(81vh,750px)] md:w-[340px] md:rounded-2xl md:border md:shadow-xl overflow-hidden">
              <div className="flex items-center justify-between border-b border-zinc-200 dark:border-zinc-800 px-4 py-3">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-bold text-[#0f0f0f] dark:text-white">コメント</h3>
                  {activeCommentCount > 0 && (
                    <span className="text-xs text-[#606060] dark:text-[#aaaaaa] tabular-nums">
                      {formatCompactNumber(activeCommentCount)}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setCommentsOpen(false)}
                  aria-label="コメントを閉じる"
                  className="flex h-8 w-8 items-center justify-center rounded-full hover:bg-[#f2f2f2] dark:hover:bg-[#272727]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="flex-1 overflow-y-auto p-4 space-y-4">
                {loadingComments && !activeCommentsData ? (
                  <div className="flex items-center justify-center py-12">
                    <Loader2 className="h-6 w-6 animate-spin text-[#ff0033]" />
                  </div>
                ) : activeCommentsData?.comments?.length ? (
                  activeCommentsData.comments.map((cm) => {
                    const av = cm.authorThumbnails?.[0]?.url ? toProxyImageUrl(cm.authorThumbnails[0].url) : '';
                    return (
                      <div key={cm.commentId} className="flex gap-2.5 text-left">
                        <div className="h-8 w-8 shrink-0 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800 flex items-center justify-center text-xs font-bold">
                          {av ? (
                            <img src={av} alt={cm.author} referrerPolicy="no-referrer" className="h-full w-full object-cover" />
                          ) : (
                            (cm.author || '?').charAt(0).toUpperCase()
                          )}
                        </div>
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex items-baseline gap-2">
                            <span className="text-xs font-semibold text-[#0f0f0f] dark:text-white truncate">
                              {cm.author}
                            </span>
                            {cm.publishedText && formatSafeDate(cm.publishedText) && (
                              <span className="text-[11px] text-[#606060] dark:text-[#aaaaaa] shrink-0">
                                {formatSafeDate(cm.publishedText)}
                              </span>
                            )}
                          </div>
                          <p className="text-xs leading-relaxed text-[#0f0f0f] dark:text-zinc-200 whitespace-pre-wrap break-words">
                            {cm.content}
                          </p>
                          {cm.likeCount > 0 && (
                            <div className="flex items-center gap-1 text-[11px] text-[#606060] dark:text-[#aaaaaa] tabular-nums">
                              <ThumbsUp className="h-3 w-3" />
                              <span>{formatCompactNumber(cm.likeCount)}</span>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })
                ) : (
                  <p className="py-10 text-center text-xs text-[#606060] dark:text-[#aaaaaa]">
                    コメントはまだありません
                  </p>
                )}
              </div>
            </div>
          )}

          {/* Right-Edge Floating Navigation Arrows (Official YouTube Shorts Style) */}
          <div className="hidden md:flex fixed right-6 top-1/2 -translate-y-1/2 flex-col items-center gap-3 z-20">
            <button
              type="button"
              disabled={currentIdx <= 0}
              onClick={goPrev}
              aria-label="前のショート"
              className="flex h-12 w-12 items-center justify-center rounded-full bg-[#f2f2f2] dark:bg-[#272727] text-[#0f0f0f] dark:text-white hover:bg-[#e5e5e5] dark:hover:bg-[#3f3f3f] disabled:opacity-30 shadow-md transition-colors"
            >
              <ChevronUp className="h-6 w-6" />
            </button>
            <button
              type="button"
              disabled={currentIdx >= items.length - 1}
              onClick={goNext}
              aria-label="次のショート"
              className="flex h-12 w-12 items-center justify-center rounded-full bg-[#f2f2f2] dark:bg-[#272727] text-[#0f0f0f] dark:text-white hover:bg-[#e5e5e5] dark:hover:bg-[#3f3f3f] disabled:opacity-30 shadow-md transition-colors"
            >
              <ChevronDown className="h-6 w-6" />
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
