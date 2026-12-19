import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Award,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Flame,
  Heart,
  RefreshCw,
  Rows3,
  ShieldCheck,
  Sparkles,
  TrendingUp,
  Trophy,
  X,
} from 'lucide-react';
import type {
  MangaContentFilter,
  MangaDetail,
  MangaItem,
  MangaListResponse,
  MangaRankingCategory,
  MangaSource,
} from '../types/invidious';
import {
  IMAGE_PROXY_CDN_LIST,
  nextServerMangaFallbackUrl,
  probeApi,
  toServerProxiedImageUrl,
} from '../lib/api';
import { postOpaqueTunnelJson } from '../lib/tunnelClient';
import { useAppSettings } from '../lib/appSettings';
import { formatSafeDate } from '../lib/dateFormat';
import { toggleFavoriteManga, useFavorites } from '../lib/favorites';
import { translateTagsMap, translateTexts } from '../lib/translator';
import { PredictiveSearchInput } from './PredictiveSearchInput';

interface MangaViewProps {
  externalSearchQuery?: string;
  initialMangaRef?: { id: string; source: MangaSource } | null;
}

const RANKING_MODES: {
  id: MangaRankingCategory;
  label: string;
  icon: typeof Flame;
}[] = [
  { id: 'latest', label: '新着・最新', icon: Sparkles },
  { id: 'trending', label: '急上昇', icon: TrendingUp },
  { id: 'top', label: 'トップランキング', icon: Trophy },
  { id: 'rated', label: '高評価', icon: Award },
];

const CONTENT_FILTERS: { id: MangaContentFilter; label: string }[] = [
  { id: 'all', label: 'すべて (一般Raw + エロ漫画)' },
  { id: 'general', label: '一般漫画Raw' },
  { id: 'adult', label: 'エロ漫画・同人 (R-18)' },
];

const SOURCES: { id: 'all' | MangaSource; label: string }[] = [
  { id: 'all', label: '全サイト' },
  { id: 'raw', label: '漫画Raw' },
  { id: 'momonga', label: 'モモンガッ' },
  { id: 'doujinsmart', label: '同人スマート' },
];

const QUICK_TAGS = [
  '葬送のフリーレン',
  'ワンピース',
  '呪術廻戦',
  'オリジナル',
  'フルカラー',
  'ブルーアーカイブ',
  '原神',
  '純愛',
] as const;

export function MangaView({ externalSearchQuery = '', initialMangaRef }: MangaViewProps) {
  const [settings, updateSettings] = useAppSettings();
  const favorites = useFavorites();

  const [rankingMode, setRankingMode] = useState<MangaRankingCategory>('trending');
  const [contentFilter, setContentFilter] = useState<MangaContentFilter>('all');
  const [source, setSource] = useState<'all' | MangaSource>('all');
  const [queryInput, setQueryInput] = useState(externalSearchQuery || '');
  const [activeQuery, setActiveQuery] = useState(externalSearchQuery || '');
  const [page, setPage] = useState(1);

  const [items, setItems] = useState<MangaItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [brokenThumbs, setBrokenThumbs] = useState<Record<string, boolean>>({});

  // Auto-translated titles & tags (optional user translation settings)
  const [translatedTitles, setTranslatedTitles] = useState<Record<string, string>>({});
  const [translatedTags, setTranslatedTags] = useState<Record<string, string>>({});

  // Ad-Free Fast Manga Reader Modal
  const [readerItem, setReaderItem] = useState<MangaItem | null>(null);
  const [readerDetail, setReaderDetail] = useState<MangaDetail | null>(null);
  const [readerLoading, setReaderLoading] = useState(false);
  const [readerError, setReaderError] = useState<string | null>(null);
  const [readerMode, setReaderMode] = useState<'vertical' | 'paged'>('paged');
  const [pageIdx, setPageIdx] = useState(0);
  const [failedPages, setFailedPages] = useState<Record<number, boolean>>({});
  const [pageRetryNonce, setPageRetryNonce] = useState<Record<number, number>>({});
  const [pageDataUrls, setPageDataUrls] = useState<Record<number, string>>({});
  const recoveringPageRef = useRef<Set<number>>(new Set());
  const recoveryActiveCountRef = useRef<number>(0);
  const recoveryQueueRef = useRef<Array<{ idx: number; rawSrc: string; isManual: boolean }>>([]);
  const tunnelNeededRef = useRef<boolean>(false);
  const readerPagesRef = useRef<string[]>([]);

  const pumpRecoveryQueue = () => {
    while (recoveryActiveCountRef.current < 3 && recoveryQueueRef.current.length > 0) {
      const task = recoveryQueueRef.current.shift()!;
      recoveryActiveCountRef.current += 1;
      void (async () => {
        try {
          const data = await postOpaqueTunnelJson<{ ok?: boolean; dataUrl?: string }>(
            'manga-image',
            { src: task.rawSrc },
            24_000,
          );
          if (data?.ok && data?.dataUrl && data.dataUrl.startsWith('data:image/')) {
            tunnelNeededRef.current = true;
            setPageDataUrls((prev) => ({ ...prev, [task.idx]: data.dataUrl! }));
            setFailedPages((prev) => ({ ...prev, [task.idx]: false }));
            // Silently warm the next page via base64 tunnel when school image proxy requires it
            const nextIdx = task.idx + 1;
            const nextRaw = readerPagesRef.current[nextIdx];
            if (nextRaw && !recoveringPageRef.current.has(nextIdx) && nextIdx - task.idx === 1) {
              recoverPageViaTunnel(nextIdx, nextRaw, false);
            }
            return;
          }
        } catch {
          // try one quick retry on manual clicks or active page
          if (task.isManual) {
            try {
              const retryData = await postOpaqueTunnelJson<{ ok?: boolean; dataUrl?: string }>(
                'manga-image',
                { src: task.rawSrc },
                24_000,
              );
              if (retryData?.ok && retryData?.dataUrl && retryData.dataUrl.startsWith('data:image/')) {
                setPageDataUrls((prev) => ({ ...prev, [task.idx]: retryData.dataUrl! }));
                setFailedPages((prev) => ({ ...prev, [task.idx]: false }));
                return;
              }
            } catch {
              // fall through
            }
          }
        } finally {
          recoveringPageRef.current.delete(task.idx);
          recoveryActiveCountRef.current = Math.max(0, recoveryActiveCountRef.current - 1);
          pumpRecoveryQueue();
        }
        if (task.isManual) {
          setFailedPages((prev) => ({ ...prev, [task.idx]: true }));
        }
      })();
    }
  };

  const recoverPageViaTunnel = (idx: number, rawSrc: string, isManual = true) => {
    if (!rawSrc || recoveringPageRef.current.has(idx)) return;
    recoveringPageRef.current.add(idx);
    recoveryQueueRef.current.push({ idx, rawSrc, isManual });
    pumpRecoveryQueue();
  };

  useEffect(() => {
    if (externalSearchQuery.trim()) {
      setQueryInput(externalSearchQuery);
      setActiveQuery(externalSearchQuery);
      setPage(1);
    }
  }, [externalSearchQuery]);

  const loadFeed = async (
    src: 'all' | MangaSource,
    mode: MangaRankingCategory,
    content: MangaContentFilter,
    q: string,
    p: number,
  ) => {
    setLoading(true);
    setError(null);
    setBrokenThumbs({});
    try {
      let listItems: MangaItem[] = [];
      let tunOk = false;
      for (let attempt = 0; attempt < 2 && !tunOk; attempt++) {
        try {
          const tun = await postOpaqueTunnelJson<MangaListResponse>(
            q.trim() ? 'manga-search' : 'manga-list',
            {
              source: src,
              mode,
              content,
              q: q.trim(),
              page: p,
            },
            24_000,
          );
          listItems = tun.items || [];
          tunOk = true;
        } catch {
          if (attempt === 0) await new Promise((r) => window.setTimeout(r, 250));
        }
      }
      if (!tunOk) {
        const endpoint = q.trim()
          ? `/api/manga/search?source=${encodeURIComponent(src)}&content=${encodeURIComponent(content)}&q=${encodeURIComponent(q.trim())}&page=${p}`
          : `/api/manga/list?source=${encodeURIComponent(src)}&mode=${encodeURIComponent(mode)}&content=${encodeURIComponent(content)}&page=${p}`;
        const res = await probeApi<MangaListResponse>(endpoint);
        listItems = res.data.items || [];
      }
      setItems(listItems);
    } catch (err) {
      setError(err instanceof Error ? err.message : '漫画一覧の取得に失敗しました。再試行してください。');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadFeed(source, rankingMode, contentFilter, activeQuery, page);
  }, [source, rankingMode, contentFilter, activeQuery, page]);

  // Optional translation when user has autoTranslateEnabled turned on
  useEffect(() => {
    if (!settings.autoTranslateEnabled || items.length === 0) {
      setTranslatedTitles({});
      setTranslatedTags({});
      return;
    }
    let cancelled = false;
    if (settings.translateTitles) {
      translateTexts(
        items.map((it) => it.title),
        settings.targetLang,
      ).then((trs) => {
        if (cancelled) return;
        const map: Record<string, string> = {};
        items.forEach((it, idx) => {
          if (trs[idx] && trs[idx] !== it.title) map[it.id] = trs[idx];
        });
        setTranslatedTitles(map);
      });
    }
    const allTags = items.flatMap((it) => it.tags || []);
    if (allTags.length > 0) {
      translateTagsMap(allTags, settings.targetLang).then((tMap) => {
        if (!cancelled) setTranslatedTags(tMap);
      });
    }
    return () => {
      cancelled = true;
    };
  }, [items, settings.autoTranslateEnabled, settings.translateTitles, settings.targetLang]);

  const openReader = async (item: MangaItem, chapterUrl?: string) => {
    setReaderItem(item);
    if (!chapterUrl) {
      setReaderDetail(null);
    }
    setReaderError(null);
    setReaderLoading(true);
    setPageIdx(0);
    setFailedPages({});
    setPageRetryNonce({});
    setPageDataUrls({});
    recoveringPageRef.current.clear();
    recoveryQueueRef.current = [];
    tunnelNeededRef.current = false;
    readerPagesRef.current = [];
    try {
      let detailData: MangaDetail | null = null;
      let tunOk = false;
      for (let attempt = 0; attempt < 2 && !tunOk; attempt++) {
        try {
          const tun = await postOpaqueTunnelJson<{ ok: boolean; detail: MangaDetail }>(
            'manga-detail',
            {
              source: item.source,
              url: item.url,
              id: item.id,
              chapterUrl: chapterUrl || '',
            },
            26_000,
          );
          detailData = tun.detail || null;
          tunOk = true;
        } catch {
          if (attempt === 0) await new Promise((r) => window.setTimeout(r, 250));
        }
      }
      if (!tunOk) {
        const chParam = chapterUrl ? `&chapterUrl=${encodeURIComponent(chapterUrl)}` : '';
        const res = await probeApi<{ ok: boolean; detail: MangaDetail }>(
          `/api/manga/detail?source=${encodeURIComponent(item.source)}&url=${encodeURIComponent(item.url)}&id=${encodeURIComponent(item.id)}${chParam}`,
        );
        detailData = res.data.detail || null;
      }
      readerPagesRef.current = detailData?.pages || [];
      setReaderDetail(detailData);
      if (!detailData?.pages?.length) {
        setReaderError('この作品のページ画像を抽出できませんでした。別作品または別話をお試しください。');
      }
    } catch (err) {
      setReaderError(err instanceof Error ? err.message : '漫画データの取得に失敗しました。再試行してください。');
    } finally {
      setReaderLoading(false);
    }
  };

  useEffect(() => {
    if (initialMangaRef?.id) {
      const found = items.find((it) => it.id === initialMangaRef.id);
      if (found) openReader(found);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialMangaRef]);

  // Preload next 3 reader pages in paged mode (and silently tunnel-prefetch if direct images were blocked)
  useEffect(() => {
    if (!readerDetail?.pages?.length) return;
    readerPagesRef.current = readerDetail.pages;
    if (tunnelNeededRef.current) {
      for (let offset = 0; offset <= 2; offset++) {
        const targetIdx = pageIdx + offset;
        const targetRaw = readerDetail.pages[targetIdx];
        if (targetRaw && !pageDataUrls[targetIdx]) {
          recoverPageViaTunnel(targetIdx, targetRaw, false);
        }
      }
      return;
    }
    for (let offset = 1; offset <= 3; offset++) {
      const next = readerDetail.pages[pageIdx + offset];
      if (next) {
        const preload = new Image();
        preload.referrerPolicy = 'no-referrer';
        preload.src = toServerProxiedImageUrl(next, settings.imageProxyCdn);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readerDetail, pageIdx, settings.imageProxyCdn]);

  // Keyboard support inside reader
  useEffect(() => {
    if (!readerItem) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setReaderItem(null);
      } else if (readerMode === 'paged' && readerDetail?.pages?.length) {
        if (e.key === 'ArrowRight' || e.key === ' ') {
          e.preventDefault();
          setPageIdx((p) => Math.min(readerDetail.pages.length - 1, p + 1));
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          setPageIdx((p) => Math.max(0, p - 1));
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [readerItem, readerMode, readerDetail]);

  const submitSearch = (term?: string) => {
    const clean = (term ?? queryInput).trim();
    setQueryInput(clean);
    setActiveQuery(clean);
    setPage(1);
  };

  const handleSelectContentFilter = (next: MangaContentFilter) => {
    setContentFilter(next);
    if (next === 'general') setSource('raw');
    else if (next === 'adult' && source === 'raw') setSource('all');
    setPage(1);
  };

  const handleSelectSource = (next: 'all' | MangaSource) => {
    setSource(next);
    if (next === 'raw' && contentFilter === 'adult') {
      setContentFilter('all');
    } else if ((next === 'momonga' || next === 'doujinsmart') && contentFilter === 'general') {
      setContentFilter('all');
    }
    setPage(1);
  };

  const displayReaderTitle = useMemo(() => {
    if (readerDetail?.title && settings.autoTranslateEnabled && translatedTitles[readerItem?.id || '']) {
      return translatedTitles[readerItem?.id || ''];
    }
    return readerDetail?.title || (readerItem ? translatedTitles[readerItem.id] || readerItem.title : '');
  }, [readerDetail, readerItem, translatedTitles, settings.autoTranslateEnabled]);

  const isRankingView = !activeQuery.trim() && rankingMode !== 'latest';
  const showTopSpotlight = isRankingView && page === 1 && items.length >= 3;
  const topSpotlightItems = showTopSpotlight ? items.slice(0, 3) : [];
  const shelfItems = showTopSpotlight ? items.slice(3) : items;

  const activeModeLabel =
    RANKING_MODES.find((m) => m.id === rankingMode)?.label || '新着・最新';

  return (
    <div className="flex flex-col gap-5">
      {/* Header Control Bar */}
      <section className="flex flex-col gap-4 rounded-2xl border border-zinc-200/90 dark:border-[#282830] bg-white dark:bg-[#16161a] p-4 sm:p-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <Flame className="h-5 w-5 text-[#ff0033] shrink-0" />
              <h1 className="font-display text-xl sm:text-2xl font-extrabold tracking-tight text-[#0f0f0f] dark:text-white">
                漫画ライブラリ &amp; ランキング
              </h1>
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[#606060] dark:text-[#9c9ca6]">
              <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400 font-medium">
                <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                広告除去プロキシ
              </span>
              <span aria-hidden="true">·</span>
              <span>漫画Raw 日本語検索対応</span>
              <span aria-hidden="true">·</span>
              <span>一般Raw &amp; エロ漫画ランキング収録</span>
            </div>
          </div>

          <PredictiveSearchInput
            platform="manga"
            value={queryInput}
            onChange={setQueryInput}
            onSubmit={(term) => submitSearch(term)}
            onClear={() => {
              setActiveQuery('');
              setPage(1);
            }}
            placeholder="日本語タイトル・作家・サークル・タグで検索..."
            wrapperClassName="relative w-full lg:max-w-md"
            formClassName="flex h-11 w-full items-center rounded-xl border border-zinc-300 dark:border-[#32323a] bg-[#f8f8f9] dark:bg-[#111114] overflow-hidden focus-within:border-[#ff0033]"
            submitClassName="flex h-11 items-center gap-1.5 bg-[#ff0033] px-5 text-xs sm:text-sm font-semibold text-white hover:opacity-90 shrink-0 whitespace-nowrap"
          />
        </div>

        {/* Ranking Modes + Content Scope Switcher */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-zinc-200/70 dark:border-[#26262e]">
          {/* Ranking Tabs */}
          <div
            role="tablist"
            aria-label="ランキング切替"
            className="flex items-center gap-1 rounded-xl bg-zinc-100 dark:bg-[#1f1f25] p-1 overflow-x-auto no-scrollbar"
          >
            {RANKING_MODES.map((m) => {
              const Icon = m.icon;
              const isSelected = !activeQuery && rankingMode === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  onClick={() => {
                    setActiveQuery('');
                    setQueryInput('');
                    setRankingMode(m.id);
                    setPage(1);
                  }}
                  className={`flex min-h-[38px] items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs sm:text-[13px] font-semibold transition-colors whitespace-nowrap shrink-0 ${
                    isSelected
                      ? 'bg-white dark:bg-[#2d2d36] text-[#0f0f0f] dark:text-white shadow-xs'
                      : 'text-[#606060] dark:text-[#a2a2ad] hover:text-[#0f0f0f] dark:hover:text-white'
                  }`}
                >
                  <Icon className={`h-3.5 w-3.5 ${isSelected ? 'text-[#ff0033]' : ''}`} />
                  <span>{m.label}</span>
                </button>
              );
            })}
          </div>

          {/* Content Scope Filter (General vs Adult R-18 vs All) */}
          <div className="flex items-center gap-1 rounded-xl bg-zinc-100 dark:bg-[#1f1f25] p-1 overflow-x-auto no-scrollbar">
            {CONTENT_FILTERS.map((cf) => {
              const active = contentFilter === cf.id;
              return (
                <button
                  key={cf.id}
                  type="button"
                  onClick={() => handleSelectContentFilter(cf.id)}
                  className={`min-h-[38px] rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-[#0f0f0f] text-white dark:bg-[#f1f1f1] dark:text-[#0f0f0f]'
                      : 'text-[#606060] dark:text-[#a2a2ad] hover:text-[#0f0f0f] dark:hover:text-white'
                  }`}
                >
                  {cf.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Source Selector + Quick Tags + CDN Switcher */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 pt-2 border-t border-zinc-100 dark:border-[#23232a]">
          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
            {SOURCES.map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => handleSelectSource(s.id)}
                className={`min-h-[36px] rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                  source === s.id
                    ? 'bg-[#ff0033] text-white'
                    : 'bg-zinc-100 dark:bg-[#23232a] text-[#55555e] dark:text-[#bcbcc6] hover:text-[#0f0f0f] dark:hover:text-white'
                }`}
              >
                {s.label}
              </button>
            ))}

            <span className="mx-1 h-4 w-px bg-zinc-200 dark:bg-[#2e2e36] shrink-0" aria-hidden="true" />

            {QUICK_TAGS.map((tag) => (
              <button
                key={tag}
                type="button"
                onClick={() => submitSearch(tag)}
                className={`min-h-[34px] rounded-lg px-2.5 py-1 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                  activeQuery === tag
                    ? 'bg-[#0f0f0f] text-white dark:bg-white dark:text-black'
                    : 'bg-zinc-100 dark:bg-[#222229] text-[#45454d] dark:text-[#c8c8d2] hover:bg-zinc-200/80 dark:hover:bg-[#2d2d36]'
                }`}
              >
                {tag}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <div className="flex items-center gap-1 rounded-xl bg-zinc-100 dark:bg-[#222229] p-1 text-[11px]">
              {IMAGE_PROXY_CDN_LIST.map((cdn) => (
                <button
                  key={cdn.id}
                  type="button"
                  onClick={() => {
                    setBrokenThumbs({});
                    updateSettings({ imageProxyCdn: cdn.id });
                  }}
                  className={`min-h-[32px] rounded-lg px-2.5 font-semibold transition-colors whitespace-nowrap ${
                    settings.imageProxyCdn === cdn.id
                      ? 'bg-[#ff0033] text-white'
                      : 'text-[#606060] dark:text-[#a2a2ad] hover:text-[#0f0f0f] dark:hover:text-white'
                  }`}
                >
                  {cdn.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => loadFeed(source, rankingMode, contentFilter, activeQuery, page)}
              aria-label="再読み込み"
              className="flex h-10 w-10 items-center justify-center rounded-xl bg-zinc-100 dark:bg-[#222229] text-[#0f0f0f] dark:text-white hover:bg-zinc-200 dark:hover:bg-[#2c2c35] shrink-0"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>
      </section>

      {error && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/20 p-4">
          <p className="text-sm font-medium text-red-700 dark:text-red-400">{error}</p>
          <button
            type="button"
            onClick={() => loadFeed(source, rankingMode, contentFilter, activeQuery, page)}
            className="min-h-[40px] rounded-xl bg-[#ff0033] px-5 text-xs font-semibold text-white whitespace-nowrap"
          >
            再試行
          </button>
        </div>
      )}

      {/* Grid Skeleton */}
      {loading && (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4 sm:gap-5">
          {Array.from({ length: 15 }).map((_, i) => (
            <div key={i} className="flex flex-col gap-2">
              <div className="aspect-[3/4] w-full rounded-xl bg-zinc-200/70 dark:bg-[#23232a] animate-pulse" />
              <div className="h-4 w-4/5 rounded bg-zinc-200/70 dark:bg-[#23232a] animate-pulse" />
              <div className="h-3 w-1/2 rounded bg-zinc-200/70 dark:bg-[#23232a] animate-pulse" />
            </div>
          ))}
        </div>
      )}

      {/* Empty State */}
      {!loading && !error && items.length === 0 && (
        <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-zinc-200 dark:border-[#282830] bg-zinc-50 dark:bg-[#16161a] py-16 px-6 text-center">
          <BookOpen className="h-8 w-8 text-[#ff0033]" />
          <p className="text-sm font-semibold text-[#0f0f0f] dark:text-white">
            該当する作品が見つかりませんでした
          </p>
          <p className="text-xs text-[#606060] dark:text-[#aaaaaa]">
            別の作品名（日本語・英語どちらでも可）または別カテゴリーをお試しください。
          </p>
        </div>
      )}

      {/* Top 3 Ranking Spotlight */}
      {!loading && showTopSpotlight && (
        <section className="flex flex-col gap-3">
          <div className="flex items-baseline justify-between gap-2 px-0.5">
            <h2 className="font-display text-base sm:text-lg font-bold text-[#0f0f0f] dark:text-white">
              {activeModeLabel} TOP 3
            </h2>
            <span className="text-xs text-[#606060] dark:text-[#9c9ca6]">
              {contentFilter === 'adult'
                ? 'エロ漫画・同人誌'
                : contentFilter === 'general'
                  ? '一般・漫画Raw'
                  : '一般漫画Raw & エロ漫画総合'}
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {topSpotlightItems.map((item, idx) => {
              const rankNum = item.rank || idx + 1;
              const isFav = favorites.mangaItems.some((m) => m.id === item.id);
              const displayTitle = translatedTitles[item.id] || item.title;
              const cleanDate = formatSafeDate(item.dateLabel);
              const rankColor =
                rankNum === 1
                  ? 'text-amber-500'
                  : rankNum === 2
                    ? 'text-zinc-400'
                    : 'text-orange-500';

              return (
                <article
                  key={`top-${item.id}`}
                  className="group flex items-stretch gap-3.5 rounded-2xl border border-zinc-200/90 dark:border-[#282830] bg-white dark:bg-[#16161a] p-3 transition-transform duration-150 hover:-translate-y-0.5"
                >
                  <button
                    type="button"
                    onClick={() => openReader(item)}
                    className="relative w-24 sm:w-28 aspect-[3/4] overflow-hidden rounded-xl bg-zinc-100 dark:bg-[#202026] shrink-0"
                  >
                    {!brokenThumbs[item.id] ? (
                      <img
                        key={`top-${item.id}-${settings.imageProxyCdn}`}
                        src={toServerProxiedImageUrl(item.coverUrl, settings.imageProxyCdn)}
                        alt={displayTitle}
                        referrerPolicy="no-referrer"
                        onError={(e) => {
                          const el = e.currentTarget;
                          const next = nextServerMangaFallbackUrl(
                            item.coverUrl,
                            el.getAttribute('src') || el.src,
                            settings.imageProxyCdn,
                          );
                          if (next) el.src = next;
                          else setBrokenThumbs((prev) => ({ ...prev, [item.id]: true }));
                        }}
                        className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.04]"
                      />
                    ) : (
                      <div className="flex h-full w-full items-center justify-center p-2 text-center text-[11px] text-[#606060] dark:text-[#aaaaaa]">
                        <BookOpen className="h-5 w-5 opacity-60" />
                      </div>
                    )}
                  </button>

                  <div className="flex flex-1 min-w-0 flex-col justify-between py-0.5">
                    <div className="flex flex-col gap-1">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className={`font-mono text-2xl font-extrabold tabular-nums leading-none ${rankColor}`}>
                          {String(rankNum).padStart(2, '0')}
                        </span>
                        <span className="text-[11px] font-medium text-[#606060] dark:text-[#9c9ca6] truncate">
                          {item.sourceLabel}
                          {item.isAdult ? ' · R-18' : ''}
                        </span>
                      </div>

                      <button
                        type="button"
                        onClick={() => openReader(item)}
                        title={displayTitle}
                        className="text-left text-sm font-bold leading-snug text-[#0f0f0f] dark:text-white hover:text-[#ff0033] line-clamp-2 mt-0.5"
                      >
                        {displayTitle}
                      </button>

                      {item.originalTitle && item.originalTitle !== displayTitle && (
                        <p className="truncate text-[11px] text-[#787882] dark:text-[#868692]">
                          {item.originalTitle}
                        </p>
                      )}
                    </div>

                    <div className="flex items-center justify-between gap-2 pt-2">
                      <span className="text-[11px] text-[#606060] dark:text-[#9c9ca6] truncate tabular-nums">
                        {[item.ratingLabel, cleanDate, item.tags[0]].filter(Boolean).slice(0, 2).join(' · ') || '今すぐ閲覧可能'}
                      </span>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleFavoriteManga(item);
                          }}
                          aria-label={isFav ? 'お気に入り解除' : 'お気に入りに追加'}
                          className="flex h-9 w-9 items-center justify-center rounded-lg bg-zinc-100 dark:bg-[#222229] hover:bg-zinc-200 dark:hover:bg-[#2c2c35]"
                        >
                          <Heart
                            className={`h-4 w-4 ${
                              isFav ? 'fill-[#ff0033] text-[#ff0033]' : 'text-zinc-600 dark:text-zinc-300'
                            }`}
                          />
                        </button>
                        <button
                          type="button"
                          onClick={() => openReader(item)}
                          className="h-9 rounded-lg bg-[#ff0033] px-3 text-xs font-semibold text-white hover:opacity-90 whitespace-nowrap"
                        >
                          読む
                        </button>
                      </div>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}

      {/* Main Manga Bookshelf Grid */}
      {!loading && shelfItems.length > 0 && (
        <section className="flex flex-col gap-3">
          <div className="flex items-baseline justify-between gap-2 px-0.5">
            <h2 className="font-display text-base sm:text-lg font-bold text-[#0f0f0f] dark:text-white">
              {activeQuery
                ? `「${activeQuery}」の検索結果`
                : showTopSpotlight
                  ? `${activeModeLabel} 4位〜`
                  : activeModeLabel}
            </h2>
            <span className="font-mono text-xs text-[#606060] dark:text-[#9c9ca6] tabular-nums">
              {items.length}作品 · ページ {page}
            </span>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-x-4 gap-y-6">
            {shelfItems.map((item, idx) => {
              const isFav = favorites.mangaItems.some((m) => m.id === item.id);
              const cleanDate = formatSafeDate(item.dateLabel);
              const displayTitle = translatedTitles[item.id] || item.title;
              const rankBadge = isRankingView ? item.rank || (showTopSpotlight ? idx + 4 : idx + 1) : null;
              const metaParts = [
                item.sourceLabel,
                item.isAdult ? 'R-18' : null,
                item.ratingLabel || cleanDate || null,
              ].filter(Boolean);

              return (
                <article
                  key={item.id}
                  className="group flex flex-col gap-2 transition-transform duration-150 hover:-translate-y-0.5"
                >
                  <div className="relative aspect-[3/4] w-full overflow-hidden rounded-xl bg-zinc-100 dark:bg-[#1e1e24] border border-zinc-200/80 dark:border-[#2a2a32]">
                    <button
                      type="button"
                      onClick={() => openReader(item)}
                      className="h-full w-full block text-left"
                    >
                      {!brokenThumbs[item.id] ? (
                        <img
                          key={`${item.id}-${settings.imageProxyCdn}`}
                          src={toServerProxiedImageUrl(item.coverUrl, settings.imageProxyCdn)}
                          alt={displayTitle}
                          loading="lazy"
                          referrerPolicy="no-referrer"
                          onError={(e) => {
                            const el = e.currentTarget;
                            const next = nextServerMangaFallbackUrl(
                              item.coverUrl,
                              el.getAttribute('src') || el.src,
                              settings.imageProxyCdn,
                            );
                            if (next) {
                              el.src = next;
                            } else {
                              setBrokenThumbs((prev) => ({ ...prev, [item.id]: true }));
                            }
                          }}
                          className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
                        />
                      ) : (
                        <div className="flex h-full w-full flex-col items-center justify-center gap-2 p-3 text-center text-xs text-[#606060] dark:text-[#aaaaaa]">
                          <BookOpen className="h-6 w-6 opacity-60" />
                          <span className="line-clamp-3">{displayTitle}</span>
                        </div>
                      )}

                      {/* Subtle Hover Scrim */}
                      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-1/3 bg-gradient-to-t from-black/75 via-black/30 to-transparent opacity-0 transition-opacity duration-150 group-hover:opacity-100 flex items-end justify-start p-3">
                        <span className="text-xs font-semibold text-white">リーダーで開く</span>
                      </div>
                    </button>

                    {/* Clean Rank Indicator in Ranking Mode */}
                    {rankBadge !== null && (
                      <div className="pointer-events-none absolute top-2 left-2 rounded-md bg-black/80 px-2 py-0.5 font-mono text-xs font-bold text-white tabular-nums">
                        #{rankBadge}
                      </div>
                    )}

                    {/* Touch-friendly Favorite Button */}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleFavoriteManga(item);
                      }}
                      aria-label={isFav ? 'お気に入り解除' : 'お気に入りに追加'}
                      className="absolute top-2 right-2 flex h-10 w-10 items-center justify-center rounded-full bg-white/90 dark:bg-black/75 shadow-sm transition-transform hover:scale-105"
                    >
                      <Heart
                        className={`h-4 w-4 ${
                          isFav ? 'fill-[#ff0033] text-[#ff0033]' : 'text-zinc-700 dark:text-zinc-200'
                        }`}
                      />
                    </button>
                  </div>

                  {/* Clean Unboxed Typography Below Cover */}
                  <div className="flex flex-col gap-0.5 px-0.5">
                    <button
                      type="button"
                      onClick={() => openReader(item)}
                      title={displayTitle}
                      className="text-left text-[13px] sm:text-sm font-bold leading-snug text-[#0f0f0f] dark:text-[#f2f2f6] hover:text-[#ff0033] line-clamp-2"
                    >
                      {displayTitle}
                    </button>

                    {item.originalTitle && item.originalTitle !== displayTitle && (
                      <p className="truncate text-[11px] text-[#787882] dark:text-[#868692]">
                        {item.originalTitle}
                      </p>
                    )}

                    <div className="flex items-center justify-between gap-2 text-[11px] text-[#606060] dark:text-[#9a9aa4] tabular-nums pt-0.5">
                      <span className="truncate">{metaParts.join(' · ')}</span>
                      {item.tags[0] && (
                        <span className="shrink-0 truncate max-w-[45%]">
                          {translatedTags[item.tags[0]] || item.tags[0]}
                        </span>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}

      {/* Pagination */}
      {!loading && items.length > 0 && (
        <div className="flex items-center justify-center gap-3 pt-2">
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            className="flex h-11 items-center gap-1 rounded-xl bg-zinc-100 dark:bg-[#222229] px-5 text-xs font-semibold text-[#0f0f0f] dark:text-white disabled:opacity-40 whitespace-nowrap"
          >
            <ChevronLeft className="h-4 w-4" />
            <span>前へ</span>
          </button>
          <span className="font-mono text-xs font-semibold text-[#606060] dark:text-[#aaaaaa] tabular-nums">
            ページ {page}
          </span>
          <button
            type="button"
            onClick={() => setPage((p) => p + 1)}
            className="flex h-11 items-center gap-1 rounded-xl bg-zinc-100 dark:bg-[#222229] px-5 text-xs font-semibold text-[#0f0f0f] dark:text-white whitespace-nowrap"
          >
            <span>次へ</span>
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Ad-Free Fullscreen Manga Reader Modal */}
      {readerItem && (
        <div
          className="fixed inset-0 z-50 flex flex-col bg-black/95 text-white"
          role="dialog"
          aria-modal="true"
          aria-label={displayReaderTitle}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-[#121212] px-4 py-2.5">
            <div className="flex items-center gap-3 min-w-0 flex-1">
              <span className="text-xs font-bold text-[#ff0033] shrink-0">
                {readerItem.sourceLabel}
              </span>
              <h3 className="truncate text-sm sm:text-base font-bold">{displayReaderTitle}</h3>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {readerDetail?.chapters && readerDetail.chapters.length > 0 && (
                <select
                  value={readerDetail.activeChapterUrl || readerDetail.chapters[0].url}
                  onChange={(e) => openReader(readerItem, e.target.value)}
                  aria-label="話数・チャプター選択"
                  className="h-9 max-w-[180px] rounded-lg bg-zinc-800 px-3 text-xs font-semibold text-white border border-zinc-700 focus:outline-none"
                >
                  {readerDetail.chapters.map((ch) => (
                    <option key={ch.url} value={ch.url}>
                      {ch.title}
                    </option>
                  ))}
                </select>
              )}

              {readerDetail?.pages?.length ? (
                <span className="font-mono text-xs text-zinc-300 tabular-nums px-2">
                  {readerMode === 'paged'
                    ? `${pageIdx + 1} / ${readerDetail.pages.length} ページ`
                    : `全 ${readerDetail.pages.length} ページ`}
                </span>
              ) : null}

              <div className="flex items-center rounded-lg bg-zinc-800 p-1 text-xs">
                <button
                  type="button"
                  onClick={() => setReaderMode('paged')}
                  className={`flex min-h-[34px] items-center gap-1 rounded-md px-3 font-semibold whitespace-nowrap ${
                    readerMode === 'paged' ? 'bg-white text-black' : 'text-zinc-300'
                  }`}
                >
                  <Columns2 className="h-3.5 w-3.5" />
                  <span>ページ送り</span>
                </button>
                <button
                  type="button"
                  onClick={() => setReaderMode('vertical')}
                  className={`flex min-h-[34px] items-center gap-1 rounded-md px-3 font-semibold whitespace-nowrap ${
                    readerMode === 'vertical' ? 'bg-white text-black' : 'text-zinc-300'
                  }`}
                >
                  <Rows3 className="h-3.5 w-3.5" />
                  <span>縦スクロール</span>
                </button>
              </div>

              <button
                type="button"
                onClick={() => toggleFavoriteManga(readerItem)}
                className="flex h-10 w-10 items-center justify-center rounded-lg bg-zinc-800 hover:bg-zinc-700"
                aria-label="お気に入り"
              >
                <Heart
                  className={`h-4 w-4 ${
                    favorites.mangaItems.some((m) => m.id === readerItem.id)
                      ? 'fill-[#ff0033] text-[#ff0033]'
                      : 'text-white'
                  }`}
                />
              </button>

              <button
                type="button"
                onClick={() => setReaderItem(null)}
                className="flex h-10 w-10 items-center justify-center rounded-lg bg-zinc-800 hover:bg-zinc-700"
                aria-label="リーダーを閉じる"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
          </div>

          <div className="relative flex-1 overflow-y-auto kuro-scroll flex flex-col items-center">
            {readerLoading && (
              <div className="flex flex-1 items-center justify-center font-mono text-xs text-zinc-400">
                広告を除去してページ画像を高速読み込み中...
              </div>
            )}

            {readerError && !readerLoading && (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                <p className="text-sm text-red-400">{readerError}</p>
                <button
                  type="button"
                  onClick={() => openReader(readerItem)}
                  className="min-h-[44px] rounded-xl bg-white px-5 text-xs font-semibold text-black"
                >
                  再試行
                </button>
              </div>
            )}

            {!readerLoading && readerDetail && readerDetail.pages.length > 0 && readerMode === 'paged' && (
              <div className="relative flex h-full w-full items-center justify-center select-none p-2 sm:p-4">
                <button
                  type="button"
                  aria-label="前のページ"
                  disabled={pageIdx <= 0}
                  onClick={() => setPageIdx((p) => Math.max(0, p - 1))}
                  className="absolute inset-y-0 left-0 z-10 w-1/4 flex items-center justify-start pl-3 sm:pl-6 disabled:opacity-0 group"
                >
                  <span className="flex h-12 w-12 items-center justify-center rounded-full bg-black/60 text-white group-hover:bg-black/85">
                    <ChevronLeft className="h-6 w-6" />
                  </span>
                </button>

                {failedPages[pageIdx] ? (
                  <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-zinc-800 bg-zinc-900/90 px-8 py-12 text-center">
                    <p className="text-sm font-medium text-zinc-200">
                      p.{pageIdx + 1} の読み込みに失敗しました（プロキシ再取得で復旧できます）
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        setFailedPages((prev) => ({ ...prev, [pageIdx]: false }));
                        setPageRetryNonce((prev) => ({
                          ...prev,
                          [pageIdx]: (prev[pageIdx] || 0) + 1,
                        }));
                      }}
                      className="flex min-h-[40px] items-center gap-2 rounded-xl bg-[#ff0033] px-5 text-xs font-bold text-white hover:opacity-90"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      <span>プロキシ経由で再読み込み</span>
                    </button>
                  </div>
                ) : (
                  <img
                    key={`${readerDetail.pages[pageIdx]}-${settings.imageProxyCdn}-${pageRetryNonce[pageIdx] || 0}-${pageDataUrls[pageIdx] ? 'b64' : 'url'}`}
                    src={(() => {
                      if (pageDataUrls[pageIdx]) return pageDataUrls[pageIdx];
                      const base = toServerProxiedImageUrl(readerDetail.pages[pageIdx], settings.imageProxyCdn);
                      const n = pageRetryNonce[pageIdx];
                      return n ? `${base}${base.includes('?') ? '&' : '?'}_retry=${n}` : base;
                    })()}
                    alt={`${displayReaderTitle} - p.${pageIdx + 1}`}
                    decoding="async"
                    referrerPolicy="no-referrer"
                    onError={(e) => {
                      const el = e.currentTarget;
                      if ((el.getAttribute('src') || '').startsWith('data:image/')) {
                        setFailedPages((prev) => ({ ...prev, [pageIdx]: true }));
                        return;
                      }
                      const raw = readerDetail.pages[pageIdx];
                      const next = nextServerMangaFallbackUrl(
                        raw,
                        el.getAttribute('src') || el.src,
                        settings.imageProxyCdn,
                      );
                      if (next && !tunnelNeededRef.current) {
                        // Also kick off background tunnel recovery in case proxy blocks /api/m/ completely
                        if (next.includes('fb=2')) recoverPageViaTunnel(pageIdx, raw, false);
                        el.src = next;
                      } else {
                        recoverPageViaTunnel(pageIdx, raw, true);
                      }
                    }}
                    className="max-h-[calc(100vh-110px)] w-auto max-w-full object-contain"
                  />
                )}

                <button
                  type="button"
                  aria-label="次のページ"
                  disabled={pageIdx >= readerDetail.pages.length - 1}
                  onClick={() =>
                    setPageIdx((p) => Math.min(readerDetail.pages.length - 1, p + 1))
                  }
                  className="absolute inset-y-0 right-0 z-10 w-1/4 flex items-center justify-end pr-3 sm:pr-6 disabled:opacity-0 group"
                >
                  <span className="flex h-12 w-12 items-center justify-center rounded-full bg-black/60 text-white group-hover:bg-black/85">
                    <ChevronRight className="h-6 w-6" />
                  </span>
                </button>
              </div>
            )}

            {/* Related Manga Shown on Final Page of Paged Mode */}
            {!readerLoading &&
              readerDetail &&
              readerMode === 'paged' &&
              readerDetail.pages.length > 0 &&
              pageIdx >= readerDetail.pages.length - 1 &&
              readerDetail.related &&
              readerDetail.related.length > 0 && (
                <section className="w-full max-w-5xl border-t border-zinc-800 bg-[#0d0d10] px-4 py-6">
                  <div className="mb-4 flex items-center justify-between">
                    <h4 className="text-sm sm:text-base font-bold text-white">
                      読み終わりました · 関連するおすすめ漫画
                    </h4>
                    <span className="text-xs text-zinc-400 tabular-nums">
                      {readerDetail.related.length} 作品
                    </span>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-3">
                    {readerDetail.related.map((rel) => (
                      <button
                        key={`rel-pg-${rel.id}`}
                        type="button"
                        onClick={() => openReader(rel)}
                        className="group flex flex-col gap-1.5 text-left"
                      >
                        <div className="relative aspect-[3/4] w-full overflow-hidden rounded-lg bg-zinc-900 border border-zinc-800 group-hover:border-[#ff0033]">
                          <img
                            src={toServerProxiedImageUrl(rel.coverUrl, settings.imageProxyCdn)}
                            alt={rel.title}
                            loading="lazy"
                            referrerPolicy="no-referrer"
                            onError={(e) => {
                              const el = e.currentTarget;
                              const next = nextServerMangaFallbackUrl(
                                rel.coverUrl,
                                el.getAttribute('src') || el.src,
                                settings.imageProxyCdn,
                              );
                              if (next) el.src = next;
                            }}
                            className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
                          />
                        </div>
                        <p className="text-[11px] font-semibold leading-snug text-zinc-200 group-hover:text-[#ff0033] line-clamp-2">
                          {rel.title}
                        </p>
                      </button>
                    ))}
                  </div>
                </section>
              )}

            {!readerLoading && readerDetail && readerDetail.pages.length > 0 && readerMode === 'vertical' && (
              <div className="flex w-full max-w-3xl flex-col items-center gap-2 py-4 px-2">
                {readerDetail.pages.map((src, idx) =>
                  failedPages[idx] ? (
                    <div
                      key={`fail-${idx}`}
                      className="flex w-full flex-col items-center justify-center gap-2 rounded-xl border border-zinc-800 bg-zinc-900/90 py-10 text-center"
                    >
                      <p className="text-xs text-zinc-300">p.{idx + 1} の画像を取得できませんでした</p>
                      <button
                        type="button"
                        onClick={() => {
                          setFailedPages((prev) => ({ ...prev, [idx]: false }));
                          setPageRetryNonce((prev) => ({
                            ...prev,
                            [idx]: (prev[idx] || 0) + 1,
                          }));
                        }}
                        className="flex min-h-[38px] items-center gap-1.5 rounded-lg bg-[#ff0033] px-4 text-xs font-bold text-white"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        <span>プロキシで再取得</span>
                      </button>
                    </div>
                  ) : (
                    <img
                      key={`${src}-${idx}-${settings.imageProxyCdn}-${pageRetryNonce[idx] || 0}-${pageDataUrls[idx] ? 'b64' : 'url'}`}
                      src={(() => {
                        if (pageDataUrls[idx]) return pageDataUrls[idx];
                        const base = toServerProxiedImageUrl(src, settings.imageProxyCdn);
                        const n = pageRetryNonce[idx];
                        return n ? `${base}${base.includes('?') ? '&' : '?'}_retry=${n}` : base;
                      })()}
                      alt={`Page ${idx + 1}`}
                      loading="lazy"
                      decoding="async"
                      referrerPolicy="no-referrer"
                      onError={(e) => {
                        const el = e.currentTarget;
                        if ((el.getAttribute('src') || '').startsWith('data:image/')) {
                          setFailedPages((prev) => ({ ...prev, [idx]: true }));
                          return;
                        }
                        const next = nextServerMangaFallbackUrl(
                          src,
                          el.getAttribute('src') || el.src,
                          settings.imageProxyCdn,
                        );
                        if (next && !tunnelNeededRef.current) {
                          el.src = next;
                        } else {
                          recoverPageViaTunnel(idx, src, true);
                        }
                      }}
                      className="w-full h-auto rounded bg-zinc-900"
                    />
                  ),
                )}

                {/* Related Manga Shown After Finishing Vertical Scroll Reading */}
                {readerDetail.related && readerDetail.related.length > 0 && (
                  <section className="mt-8 w-full rounded-2xl border border-zinc-800 bg-[#111115] p-5">
                    <div className="mb-4 flex items-center justify-between">
                      <h4 className="text-sm sm:text-base font-bold text-white">
                        次の作品を読む · 関連するおすすめ漫画
                      </h4>
                      <span className="text-xs text-zinc-400 tabular-nums">
                        {readerDetail.related.length} 作品
                      </span>
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
                      {readerDetail.related.map((rel) => (
                        <button
                          key={`rel-vt-${rel.id}`}
                          type="button"
                          onClick={() => openReader(rel)}
                          className="group flex flex-col gap-1.5 text-left"
                        >
                          <div className="relative aspect-[3/4] w-full overflow-hidden rounded-lg bg-zinc-900 border border-zinc-800 group-hover:border-[#ff0033]">
                            <img
                              src={toServerProxiedImageUrl(rel.coverUrl, settings.imageProxyCdn)}
                              alt={rel.title}
                              loading="lazy"
                              referrerPolicy="no-referrer"
                              onError={(e) => {
                                const el = e.currentTarget;
                                const next = nextServerMangaFallbackUrl(
                                  rel.coverUrl,
                                  el.getAttribute('src') || el.src,
                                  settings.imageProxyCdn,
                                );
                                if (next) el.src = next;
                              }}
                              className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
                            />
                          </div>
                          <p className="text-xs font-semibold leading-snug text-zinc-200 group-hover:text-[#ff0033] line-clamp-2">
                            {rel.title}
                          </p>
                        </button>
                      ))}
                    </div>
                  </section>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
