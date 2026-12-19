import { useEffect, useState } from 'react';
import { ChevronRight, RefreshCw, Sparkles, Trash2 } from 'lucide-react';
import type { PersonalizedFeedResponse, SearchVideoItem } from '../types/invidious';
import {
  formatCompactNumber,
  preloadNextVideos,
  probeApi,
  toProxyImageUrl,
} from '../lib/api';
import { useAppSettings } from '../lib/appSettings';
import { translateTexts } from '../lib/translator';
import { clearWatchHistory, getWatchHistory } from '../lib/watchHistory';
import { VideoCard } from './VideoCard';
import { ShortsView } from './ShortsView';

interface ExplorerViewProps {
  externalSearchQuery?: string;
  initialCategory?: string;
  onClearExternalSearch?: () => void;
  onSelectVideo: (videoId: string) => void;
  onSelectChannel: (channelId: string) => void;
}

const CATEGORIES = [
  { id: 'Recommended', label: 'すべて / おすすめ' },
  { id: 'Shorts', label: 'ショート' },
  { id: '4K', label: '4K UHD' },
  { id: 'Default', label: '急上昇' },
  { id: 'Music', label: '音楽' },
  { id: 'Gaming', label: 'ゲーム' },
  { id: 'Tech', label: 'テクノロジー' },
] as const;

const REGIONS = [
  { id: 'JP', label: '日本 (JP)' },
  { id: 'US', label: '米国 (US)' },
  { id: 'GB', label: '英国 (GB)' },
  { id: 'DE', label: 'ドイツ (DE)' },
] as const;

const SORT_OPTIONS = [
  { id: 'relevance', label: '関連度順' },
  { id: 'view_count', label: '視聴回数順' },
  { id: 'upload_date', label: 'アップロード日順' },
  { id: 'rating', label: '評価順' },
] as const;

function ShortsBadgeIcon({ className = 'h-6 w-6' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <path
        fill="#ff0033"
        d="M17.77 10.32l-1.2-.5L18 9.06c1.84-.96 2.53-3.23 1.56-5.06s-3.24-2.53-5.07-1.56L6 6.94c-1.29.68-2.07 2.04-2 3.49.07 1.42.93 2.67 2.22 3.25.03.01 1.2.5 1.2.5L6 14.93c-1.83.97-2.53 3.24-1.56 5.07.97 1.83 3.24 2.53 5.07 1.56l8.5-4.5c1.29-.68 2.06-2.04 1.99-3.49-.07-1.42-.94-2.68-2.23-3.25z"
      />
      <path fill="#ffffff" d="M10 14.65v-5.3L15 12l-5 2.65z" />
    </svg>
  );
}

function getShortThumbUrl(item: SearchVideoItem): string {
  const raw =
    item.videoThumbnails?.find((t) => t.quality === 'high' || t.quality === 'medium')?.url ||
    item.videoThumbnails?.[0]?.url ||
    `https://i.ytimg.com/vi/${item.videoId}/oar2.jpg`;
  return toProxyImageUrl(raw);
}

export function ExplorerView({
  externalSearchQuery = '',
  initialCategory,
  onClearExternalSearch,
  onSelectVideo,
  onSelectChannel,
}: ExplorerViewProps) {
  const [category, setCategory] = useState<string>(
    () => initialCategory || (getWatchHistory().length > 0 ? 'Recommended' : '4K'),
  );
  const [region, setRegion] = useState<string>('JP');
  const [sortBy, setSortBy] = useState<string>('relevance');
  const [settings] = useAppSettings();
  const [videos, setVideos] = useState<SearchVideoItem[]>([]);
  const [shorts, setShorts] = useState<SearchVideoItem[]>([]);
  const [selectedShortId, setSelectedShortId] = useState<string | null>(null);
  const [translatedTitles, setTranslatedTitles] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [algoMeta, setAlgoMeta] = useState<{
    basisTopics: string[];
    basisAuthors: string[];
    summary: string;
    historyCount: number;
  } | null>(null);

  useEffect(() => {
    if (initialCategory) {
      setCategory(initialCategory);
      if (initialCategory !== 'Shorts') setSelectedShortId(null);
    }
  }, [initialCategory]);

  // If user searches from global header while watching Shorts inline, return to unified search view
  useEffect(() => {
    if (externalSearchQuery.trim()) {
      setSelectedShortId(null);
      if (category === 'Shorts') setCategory('Recommended');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalSearchQuery]);

  const loadShortsShelf = async (searchTerm: string, cat: string) => {
    if (cat === 'Shorts') return;
    try {
      const qs = new URLSearchParams({ limit: '12' });
      const catHint =
        searchTerm.trim() ||
        (cat === 'Music'
          ? '音楽 ショート'
          : cat === 'Gaming'
            ? 'ゲーム ショート'
            : cat === 'Tech'
              ? 'テック ガジェット ショート'
              : '');
      if (catHint) qs.set('q', catHint);
      const res = await probeApi<SearchVideoItem[] | { ok?: boolean; items?: SearchVideoItem[] }>(
        `/api/v1/shorts?${qs.toString()}`,
      );
      const list = Array.isArray(res.data)
        ? res.data
        : Array.isArray(res.data?.items)
          ? res.data.items
          : [];
      setShorts(list.slice(0, 12));
    } catch {
      // Keep existing shelf silent if unavailable
    }
  };

  const loadFeed = async (
    searchTerm: string,
    cat: string,
    reg: string,
    sort: string,
    refresh = false,
  ) => {
    if (cat === 'Shorts') {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    void loadShortsShelf(searchTerm, cat);
    try {
      if (!searchTerm.trim() && cat === 'Recommended') {
        const history = getWatchHistory().slice(0, 25);
        const res = await probeApi<PersonalizedFeedResponse>('/api/v1/recommendations/feed', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ history, region: reg }),
        });
        const feedItems = res.data.items || [];
        setVideos(feedItems);
        preloadNextVideos(feedItems.slice(0, 3).map((v) => v.videoId));
        setAlgoMeta({
          basisTopics: res.data.basisTopics || [],
          basisAuthors: res.data.basisAuthors || [],
          summary: res.data.algorithmSummary || '',
          historyCount: history.length,
        });
        return;
      }

      setAlgoMeta(null);
      const endpoint = searchTerm.trim()
        ? `/api/v1/search?q=${encodeURIComponent(searchTerm.trim())}&type=video&sort_by=${encodeURIComponent(sort)}${refresh ? '&refresh=true' : ''}`
        : `/api/v1/trending?type=${encodeURIComponent(cat)}&region=${encodeURIComponent(reg)}${refresh ? '&refresh=true' : ''}`;

      const res = await probeApi<SearchVideoItem[]>(endpoint);
      setVideos(res.data || []);
      preloadNextVideos((res.data || []).slice(0, 3).map((v) => v.videoId));
    } catch (err) {
      setError(err instanceof Error ? err.message : '動画一覧の取得に失敗しました');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadFeed(externalSearchQuery, category, region, sortBy);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalSearchQuery, category, region, sortBy]);

  useEffect(() => {
    if (!settings.autoTranslateEnabled || !settings.translateTitles || videos.length === 0) {
      setTranslatedTitles({});
      return;
    }
    let cancelled = false;
    translateTexts(
      videos.map((v) => v.title),
      settings.targetLang,
    ).then((translated) => {
      if (cancelled) return;
      const map: Record<string, string> = {};
      videos.forEach((v, idx) => {
        if (translated[idx] && translated[idx] !== v.title) {
          map[v.videoId] = translated[idx];
        }
      });
      setTranslatedTitles(map);
    });
    return () => {
      cancelled = true;
    };
  }, [videos, settings.autoTranslateEnabled, settings.translateTitles, settings.targetLang]);

  const handleResetHistory = () => {
    clearWatchHistory();
    loadFeed('', 'Recommended', region, sortBy, true);
  };

  // Inline YouTube Shorts viewer when user clicks a Short card or the "ショート" chip
  if (selectedShortId || category === 'Shorts') {
    return (
      <ShortsView
        initialVideoId={selectedShortId || undefined}
        initialQuery={externalSearchQuery.trim() || undefined}
        onBack={() => {
          setSelectedShortId(null);
          if (category === 'Shorts') setCategory('Recommended');
        }}
        onSelectVideo={(vid) => {
          setSelectedShortId(null);
          onSelectVideo(vid);
        }}
        onSelectChannel={(cid) => {
          setSelectedShortId(null);
          onSelectChannel(cid);
        }}
      />
    );
  }

  const topVideos = videos.slice(0, 8);
  const restVideos = videos.slice(8);

  const renderShortsShelf = () => {
    if (shorts.length === 0) return null;
    return (
      <section className="my-2 border-y border-zinc-200 dark:border-[#272727] py-5">
        <div className="mb-3.5 flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setCategory('Shorts')}
            className="flex items-center gap-2 text-left group"
          >
            <ShortsBadgeIcon className="h-6 w-6 shrink-0" />
            <h2 className="text-[19px] font-bold tracking-tight text-[#0f0f0f] dark:text-[#f1f1f1] group-hover:text-[#ff0033] transition-colors">
              ショート
            </h2>
          </button>
          <button
            type="button"
            onClick={() => setCategory('Shorts')}
            className="flex items-center gap-1 rounded-full px-3 py-1.5 text-[13px] font-semibold text-[#0f0f0f] dark:text-[#f1f1f1] hover:bg-[#f2f2f2] dark:hover:bg-[#272727] transition-colors whitespace-nowrap shrink-0"
          >
            <span>すべて見る</span>
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>

        <div className="flex gap-3.5 overflow-x-auto pb-2 no-scrollbar snap-x snap-mandatory">
          {shorts.map((s) => (
            <button
              key={`shelf-${s.videoId}`}
              type="button"
              onClick={() => setSelectedShortId(s.videoId)}
              className="group flex w-[160px] sm:w-[184px] lg:w-[200px] shrink-0 snap-start flex-col gap-2 text-left"
            >
              <div className="relative aspect-[9/16] w-full overflow-hidden rounded-xl bg-[#f2f2f2] dark:bg-[#272727]">
                <img
                  src={getShortThumbUrl(s)}
                  alt={s.title}
                  loading="lazy"
                  decoding="async"
                  referrerPolicy="no-referrer"
                  onError={(e) => {
                    const el = e.currentTarget;
                    if (!el.dataset.fb) {
                      el.dataset.fb = '1';
                      el.src = toProxyImageUrl(`https://i.ytimg.com/vi/${s.videoId}/hqdefault.jpg`);
                    }
                  }}
                  className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
                />
                <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/35 via-transparent to-transparent opacity-0 group-hover:opacity-100 transition-opacity" />
              </div>
              <div className="flex flex-col gap-0.5 px-0.5">
                <p className="text-[14px] font-semibold leading-snug text-[#0f0f0f] dark:text-[#f1f1f1] line-clamp-2 group-hover:text-[#ff0033] transition-colors">
                  {s.title}
                </p>
                {s.viewCount > 0 && (
                  <p className="text-[12px] text-[#606060] dark:text-[#aaaaaa] tabular-nums">
                    {formatCompactNumber(s.viewCount)}回視聴
                  </p>
                )}
              </div>
            </button>
          ))}
        </div>
      </section>
    );
  };

  return (
    <div className="flex flex-col gap-5">
      {/* YouTube Sticky Category Chip Strip */}
      <div className="sticky top-14 sm:top-16 z-20 -mx-3 sm:-mx-6 bg-[#ffffff]/95 dark:bg-[#0f0f0f]/95 backdrop-blur-sm px-3 sm:px-6 py-2.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 overflow-x-auto no-scrollbar">
          {CATEGORIES.map((cat) => {
            const active = !externalSearchQuery.trim() && category === cat.id;
            return (
              <button
                key={cat.id}
                type="button"
                onClick={() => {
                  if (externalSearchQuery.trim() && onClearExternalSearch) {
                    onClearExternalSearch();
                  }
                  setSelectedShortId(null);
                  setCategory(cat.id);
                }}
                className={`flex items-center gap-1.5 min-h-[38px] rounded-lg px-3.5 py-1.5 text-[13px] font-medium transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'bg-[#0f0f0f] text-white dark:bg-[#f1f1f1] dark:text-[#0f0f0f]'
                    : 'bg-[#f2f2f2] text-[#0f0f0f] hover:bg-[#e5e5e5] dark:bg-[#272727] dark:text-[#f1f1f1] dark:hover:bg-[#3f3f3f]'
                }`}
              >
                {cat.id === 'Shorts' && <ShortsBadgeIcon className="h-4 w-4" />}
                <span>{cat.label}</span>
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {externalSearchQuery.trim() ? (
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value)}
              aria-label="並び替え"
              className="h-10 rounded-lg border border-zinc-200 dark:border-[#303030] bg-[#f2f2f2] dark:bg-[#272727] px-3 text-xs font-medium text-[#0f0f0f] dark:text-[#f1f1f1] focus:outline-none"
            >
              {SORT_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          ) : (
            <select
              value={region}
              onChange={(e) => setRegion(e.target.value)}
              aria-label="地域選択"
              className="h-10 rounded-lg border border-zinc-200 dark:border-[#303030] bg-[#f2f2f2] dark:bg-[#272727] px-3 text-xs font-medium text-[#0f0f0f] dark:text-[#f1f1f1] focus:outline-none"
            >
              {REGIONS.map((reg) => (
                <option key={reg.id} value={reg.id}>
                  {reg.label}
                </option>
              ))}
            </select>
          )}

          <button
            type="button"
            onClick={() => loadFeed(externalSearchQuery, category, region, sortBy, true)}
            title="フィードを更新"
            className="flex h-10 items-center gap-1.5 rounded-lg bg-[#f2f2f2] dark:bg-[#272727] px-3.5 text-xs font-medium text-[#0f0f0f] dark:text-[#f1f1f1] hover:bg-[#e5e5e5] dark:hover:bg-[#3f3f3f] transition-colors whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>更新</span>
          </button>
        </div>
      </div>

      {/* Personalized Feed Subtle Row */}
      {!externalSearchQuery.trim() && category === 'Recommended' && algoMeta && algoMeta.historyCount > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[#f2f2f2] dark:bg-[#1f1f1f] px-4 py-2.5 text-xs text-[#606060] dark:text-[#aaaaaa]">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <Sparkles className="h-3.5 w-3.5 text-[#ff0033] shrink-0" />
            <span className="font-medium text-[#0f0f0f] dark:text-[#f1f1f1]">
              あなたへのおすすめ最適化
            </span>
            {algoMeta.basisTopics.length > 0 && (
              <span className="truncate">· {algoMeta.basisTopics.slice(0, 4).join(' · ')}</span>
            )}
          </div>
          <button
            type="button"
            onClick={handleResetHistory}
            className="flex items-center gap-1 text-xs font-medium text-[#606060] dark:text-[#aaaaaa] hover:text-[#0f0f0f] dark:hover:text-white transition-colors whitespace-nowrap shrink-0"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>履歴をリセット</span>
          </button>
        </div>
      )}

      {/* Active Search Result Heading */}
      {externalSearchQuery.trim() && (
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-[#0f0f0f] dark:text-[#f1f1f1]">
            「{externalSearchQuery}」の検索結果
          </h2>
          {onClearExternalSearch && (
            <button
              type="button"
              onClick={onClearExternalSearch}
              className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline whitespace-nowrap shrink-0"
            >
              動画一覧に戻る
            </button>
          )}
        </div>
      )}

      {/* Error */}
      {error && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/20 p-4">
          <p className="text-sm font-medium text-red-700 dark:text-red-400">{error}</p>
          <button
            type="button"
            onClick={() => loadFeed(externalSearchQuery, category, region, sortBy, true)}
            className="rounded-full bg-[#ff0033] px-4 py-1.5 text-xs font-semibold text-white hover:opacity-90"
          >
            再試行
          </button>
        </div>
      )}

      {/* Loading Skeleton (YouTube Grid) */}
      {loading && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-x-4 gap-y-8">
          {Array.from({ length: 12 }).map((_, i) => (
            <div key={i} className="flex flex-col gap-3">
              <div className="aspect-video w-full rounded-xl bg-[#f2f2f2] dark:bg-[#272727] animate-pulse" />
              <div className="flex gap-3">
                <div className="h-9 w-9 shrink-0 rounded-full bg-[#f2f2f2] dark:bg-[#272727] animate-pulse" />
                <div className="flex flex-1 flex-col gap-2">
                  <div className="h-4 w-5/6 rounded bg-[#f2f2f2] dark:bg-[#272727] animate-pulse" />
                  <div className="h-3 w-1/2 rounded bg-[#f2f2f2] dark:bg-[#272727] animate-pulse" />
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Empty */}
      {!loading && !error && videos.length === 0 && shorts.length === 0 && (
        <div className="flex flex-col items-center justify-center gap-3 rounded-xl bg-[#f2f2f2] dark:bg-[#1f1f1f] py-16 px-6 text-center">
          <p className="text-sm font-semibold text-[#0f0f0f] dark:text-[#f1f1f1]">
            動画が見つかりませんでした
          </p>
          <p className="text-xs text-[#606060] dark:text-[#aaaaaa]">
            別のキーワードをお試しいただくか、急上昇・4Kフィードへお戻りください。
          </p>
          {onClearExternalSearch && (
            <button
              type="button"
              onClick={onClearExternalSearch}
              className="mt-1 rounded-full bg-[#0f0f0f] dark:bg-[#f1f1f1] px-4 py-2 text-xs font-semibold text-white dark:text-[#0f0f0f]"
            >
              動画一覧に戻る
            </button>
          )}
        </div>
      )}

      {/* Official YouTube Unified Feed: Top 8 Regular Videos -> Shorts Shelf -> Remaining Videos */}
      {!loading && !error && (videos.length > 0 || shorts.length > 0) && (
        <>
          {topVideos.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-x-4 gap-y-8">
              {topVideos.map((v, idx) => (
                <VideoCard
                  key={`${v.videoId}-${idx}`}
                  video={v}
                  displayTitle={translatedTitles[v.videoId]}
                  onSelectVideo={onSelectVideo}
                  onSelectChannel={onSelectChannel}
                />
              ))}
            </div>
          )}

          {renderShortsShelf()}

          {restVideos.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-x-4 gap-y-8">
              {restVideos.map((v, idx) => (
                <VideoCard
                  key={`${v.videoId}-r-${idx}`}
                  video={v}
                  displayTitle={translatedTitles[v.videoId]}
                  onSelectVideo={onSelectVideo}
                  onSelectChannel={onSelectChannel}
                />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
