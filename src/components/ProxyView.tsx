import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Bookmark,
  ExternalLink,
  FileText,
  Film,
  Globe,
  Home,
  Image as ImageIcon,
  Loader2,
  Lock,
  Maximize2,
  Minimize2,
  Plus,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Star,
  X,
} from 'lucide-react';
import type {
  ProxyInspectResponse,
  ProxySearchResponse,
  ProxySearchResult,
  ProxyServerNode,
  ProxyServerNumber,
} from '../types/invidious';
import { probeApi, toProxyImageUrl } from '../lib/api';
import { useAppSettings } from '../lib/appSettings';
import {
  removeProxyBookmark,
  toggleProxyBookmark,
  useFavorites,
} from '../lib/favorites';
import { translateTexts } from '../lib/translator';
import { PredictiveSearchInput } from './PredictiveSearchInput';

interface ProxyViewProps {
  externalQuery?: string;
  initialUrl?: string;
}

interface BrowserTab {
  id: string;
  title: string;
  mode: 'home' | 'search' | 'browse';
  viewMode: 'rendered' | 'reader';
  omnibox: string;
  history: string[];
  histIdx: number;
  searchQuery: string;
  searchResults: ProxySearchResult[];
  searchPage: number;
  searchHasMore: boolean;
  loadingMoreSearch: boolean;
  searchElapsedMs: number | null;
  searchError: string | null;
  searchLoading: boolean;
  inspectData: ProxyInspectResponse | null;
  inspectLoading: boolean;
  translatedInspectText: string | null;
  iframeNonce: number;
}

const STARTER_QUICK_SITES = [
  {
    title: 'Wikipedia 日本語',
    host: 'ja.wikipedia.org',
    url: 'https://ja.wikipedia.org/wiki/%E3%83%A1%E3%82%A4%E3%83%B3%E3%83%9A%E3%83%BC%E3%82%B8',
  },
  { title: 'Yahoo! JAPAN', host: 'www.yahoo.co.jp', url: 'https://www.yahoo.co.jp/' },
  { title: 'GitHub Trending', host: 'github.com', url: 'https://github.com/trending' },
  { title: 'NHK NEWS WEB', host: 'www3.nhk.or.jp', url: 'https://www3.nhk.or.jp/news/' },
  { title: 'Pixiv', host: 'www.pixiv.net', url: 'https://www.pixiv.net/' },
  { title: 'ニコニコ動画', host: 'www.nicovideo.jp', url: 'https://www.nicovideo.jp/' },
] as const;

function extractHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return '';
  }
}

function formatDisplayBreadcrumb(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const segs = u.pathname
      .split('/')
      .filter(Boolean)
      .slice(0, 3)
      .map((s) => decodeURIComponent(s));
    return segs.length > 0 ? `${u.hostname} › ${segs.join(' › ')}` : u.hostname;
  } catch {
    return rawUrl;
  }
}

function getProxiedFaviconUrl(rawUrl: string, serverNum: ProxyServerNumber): string {
  const host = extractHostname(rawUrl);
  if (!host) return '';
  return toProxyImageUrl(
    `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=32`,
    serverNum,
  );
}

function createEmptyTab(id: string): BrowserTab {
  return {
    id,
    title: '新しいタブ',
    mode: 'home',
    viewMode: 'rendered',
    omnibox: '',
    history: [],
    histIdx: -1,
    searchQuery: '',
    searchResults: [],
    searchPage: 1,
    searchHasMore: false,
    loadingMoreSearch: false,
    searchElapsedMs: null,
    searchError: null,
    searchLoading: false,
    inspectData: null,
    inspectLoading: false,
    translatedInspectText: null,
    iframeNonce: 0,
  };
}

export function ProxyView({ externalQuery = '', initialUrl }: ProxyViewProps) {
  const [settings] = useAppSettings();
  const favorites = useFavorites();

  const [servers, setServers] = useState<ProxyServerNode[]>([]);
  const [serverNum, setServerNum] = useState<ProxyServerNumber>(2);

  const tabCounterRef = useRef(1);
  const [tabs, setTabs] = useState<BrowserTab[]>(() => [createEmptyTab('tab-1')]);
  const [activeTabId, setActiveTabId] = useState<string>('tab-1');

  const [heroQuery, setHeroQuery] = useState('');

  const [translatedResults, setTranslatedResults] = useState<
    Record<string, { title?: string; snippet?: string }>
  >({});

  const [isFullscreen, setIsFullscreen] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isFullscreen) {
        setIsFullscreen(false);
        if (document.fullscreenElement) {
          document.exitFullscreen().catch(() => {});
        }
      }
    };
    const onFsChange = () => {
      if (!document.fullscreenElement) {
        setIsFullscreen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('fullscreenchange', onFsChange);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('fullscreenchange', onFsChange);
    };
  }, [isFullscreen]);

  const toggleFullscreen = () => {
    const next = !isFullscreen;
    setIsFullscreen(next);
    if (next && containerRef.current?.requestFullscreen) {
      containerRef.current.requestFullscreen().catch(() => {});
    } else if (!next && document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    }
  };

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) || tabs[0],
    [tabs, activeTabId],
  );

  const activeUrl =
    activeTab && activeTab.histIdx >= 0 ? activeTab.history[activeTab.histIdx] || '' : '';

  const updateTabById = (id: string, updater: (t: BrowserTab) => BrowserTab) => {
    setTabs((prev) => prev.map((t) => (t.id === id ? updater(t) : t)));
  };

  useEffect(() => {
    probeApi<{ ok: boolean; servers: ProxyServerNode[] }>('/api/proxy/servers')
      .then((res) => setServers(res.data.servers || []))
      .catch(() => {});
  }, []);

  const runDdgSearchInTab = async (
    tabId: string,
    query: string,
    srv = serverNum,
    page = 1,
  ) => {
    const clean = query.trim();
    if (!clean) return;
    const isLoadMore = page > 1;
    updateTabById(tabId, (t) => ({
      ...t,
      mode: 'search',
      title: `検索: ${clean}`,
      omnibox: clean,
      searchQuery: clean,
      searchLoading: !isLoadMore,
      loadingMoreSearch: isLoadMore,
      searchError: null,
    }));

    try {
      const res = await probeApi<ProxySearchResponse>(
        `/api/proxy/search?q=${encodeURIComponent(clean)}&srv=${srv}&page=${page}`,
      );
      const incoming = res.data.results || [];
      updateTabById(tabId, (t) => {
        const merged = isLoadMore
          ? [
              ...t.searchResults,
              ...incoming.filter((r) => !t.searchResults.some((e) => e.url === r.url)),
            ]
          : incoming;
        return {
          ...t,
          searchResults: merged,
          searchPage: res.data.page ?? page,
          searchHasMore: res.data.hasMore ?? incoming.length >= 6,
          searchElapsedMs: res.data.elapsedMs,
          searchLoading: false,
          loadingMoreSearch: false,
        };
      });
    } catch (err) {
      updateTabById(tabId, (t) => ({
        ...t,
        searchError: err instanceof Error ? err.message : 'DuckDuckGo 検索に失敗しました',
        searchLoading: false,
        loadingMoreSearch: false,
      }));
    }
  };

  const openProxyUrlInTab = (tabId: string, rawUrl: string) => {
    let target = rawUrl.trim();
    if (!target) return;
    if (!/^https?:\/\//i.test(target)) target = `https://${target}`;

    const hostLabel = extractHostname(target) || target;
    updateTabById(tabId, (t) => {
      const sliced = t.history.slice(0, t.histIdx + 1);
      const nextHistory = sliced[sliced.length - 1] === target ? sliced : [...sliced, target];
      return {
        ...t,
        mode: 'browse',
        title: hostLabel,
        omnibox: target,
        history: nextHistory,
        histIdx: nextHistory.length - 1,
        inspectData: null,
        translatedInspectText: null,
        iframeNonce: t.iframeNonce + 1,
      };
    });
  };

  useEffect(() => {
    if (initialUrl) {
      openProxyUrlInTab(activeTab.id, initialUrl);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialUrl]);

  useEffect(() => {
    const clean = externalQuery.trim();
    if (!clean) return;
    if (/^https?:\/\//i.test(clean)) {
      openProxyUrlInTab(activeTab.id, clean);
    } else {
      runDdgSearchInTab(activeTab.id, clean);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalQuery]);

  // Auto-translate search result titles/snippets when enabled
  useEffect(() => {
    const results = activeTab?.searchResults || [];
    if (!settings.autoTranslateEnabled || results.length === 0) {
      setTranslatedResults({});
      return;
    }
    let cancelled = false;
    const top = results.slice(0, 15);
    const texts: string[] = [];
    top.forEach((r) => {
      texts.push(r.title);
      texts.push(r.snippet || '');
    });
    translateTexts(texts, settings.targetLang).then((out) => {
      if (cancelled) return;
      const map: Record<string, { title?: string; snippet?: string }> = {};
      top.forEach((r, idx) => {
        const trTitle = out[idx * 2];
        const trSnip = out[idx * 2 + 1];
        if ((trTitle && trTitle !== r.title) || (trSnip && trSnip !== r.snippet)) {
          map[r.url] = {
            title: trTitle !== r.title ? trTitle : undefined,
            snippet: trSnip !== r.snippet ? trSnip : undefined,
          };
        }
      });
      setTranslatedResults(map);
    });
    return () => {
      cancelled = true;
    };
  }, [activeTab?.id, activeTab?.searchResults, settings.autoTranslateEnabled, settings.targetLang]);

  // Fetch clean reader view when user switches active tab to reader mode
  useEffect(() => {
    if (!activeTab || activeTab.mode !== 'browse' || !activeUrl || activeTab.viewMode !== 'reader') {
      return;
    }
    if (activeTab.inspectData?.url === activeUrl) return;

    const targetTabId = activeTab.id;
    let cancelled = false;
    updateTabById(targetTabId, (t) => ({
      ...t,
      inspectLoading: true,
      translatedInspectText: null,
    }));

    probeApi<ProxyInspectResponse>(
      `/api/proxy/inspect?srv=${serverNum}&url=${encodeURIComponent(activeUrl)}`,
    )
      .then((res) => {
        if (cancelled) return;
        updateTabById(targetTabId, (t) => ({
          ...t,
          inspectData: res.data,
          title: res.data.title || t.title,
          inspectLoading: false,
        }));
        if (settings.autoTranslateEnabled && res.data.textExcerpt) {
          const excerpt = res.data.textExcerpt.slice(0, 2200);
          translateTexts([excerpt], settings.targetLang).then(([tr]) => {
            if (!cancelled && tr && tr !== excerpt) {
              updateTabById(targetTabId, (t) => ({ ...t, translatedInspectText: tr }));
            }
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          updateTabById(targetTabId, (t) => ({
            ...t,
            inspectData: null,
            inspectLoading: false,
          }));
        }
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab?.id, activeTab?.mode, activeTab?.viewMode, activeUrl, serverNum, settings.autoTranslateEnabled, settings.targetLang]);

  const handleSubmitTerm = (override?: string, targetTabId = activeTab.id) => {
    const raw = (override ?? activeTab.omnibox).trim();
    if (!raw) return;
    const looksLikeUrl =
      /^https?:\/\//i.test(raw) ||
      (!raw.includes(' ') && /^[a-z0-9.-]+\.[a-z]{2,}(\/.*)?$/i.test(raw));
    if (looksLikeUrl) {
      openProxyUrlInTab(targetTabId, raw);
    } else {
      runDdgSearchInTab(targetTabId, raw);
    }
  };

  const handleAddTab = () => {
    tabCounterRef.current += 1;
    const id = `tab-${tabCounterRef.current}`;
    setTabs((prev) => [...prev, createEmptyTab(id)]);
    setActiveTabId(id);
    setHeroQuery('');
  };

  const handleCloseTab = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setTabs((prev) => {
      if (prev.length === 1) {
        const fresh = createEmptyTab(prev[0].id);
        return [fresh];
      }
      const idx = prev.findIndex((t) => t.id === id);
      const next = prev.filter((t) => t.id !== id);
      if (activeTabId === id) {
        const fallback = next[Math.max(0, idx - 1)] || next[0];
        if (fallback) setActiveTabId(fallback.id);
      }
      return next;
    });
  };

  const handleBackInTab = () => {
    if (!activeTab) return;
    if (activeTab.mode === 'browse' && activeTab.histIdx > 0) {
      const nextIdx = activeTab.histIdx - 1;
      const prevUrl = activeTab.history[nextIdx];
      updateTabById(activeTab.id, (t) => ({
        ...t,
        histIdx: nextIdx,
        omnibox: prevUrl,
        title: extractHostname(prevUrl) || prevUrl,
        inspectData: null,
        translatedInspectText: null,
      }));
    } else if (activeTab.mode === 'browse' && activeTab.searchResults.length > 0) {
      updateTabById(activeTab.id, (t) => ({
        ...t,
        mode: 'search',
        omnibox: t.searchQuery,
        title: `検索: ${t.searchQuery}`,
      }));
    } else if (activeTab.mode !== 'home') {
      updateTabById(activeTab.id, (t) => ({
        ...t,
        mode: 'home',
        title: '新しいタブ',
        omnibox: '',
      }));
    }
  };

  const handleForwardInTab = () => {
    if (!activeTab) return;
    if (activeTab.histIdx < activeTab.history.length - 1) {
      const nextIdx = activeTab.histIdx + 1;
      const nextUrl = activeTab.history[nextIdx];
      updateTabById(activeTab.id, (t) => ({
        ...t,
        mode: 'browse',
        histIdx: nextIdx,
        omnibox: nextUrl,
        title: extractHostname(nextUrl) || nextUrl,
        inspectData: null,
        translatedInspectText: null,
      }));
    }
  };

  const canGoBack = activeTab.mode !== 'home';
  const canGoForward = activeTab.histIdx < activeTab.history.length - 1;

  const isBookmarked = activeUrl
    ? favorites.proxyBookmarks.some((b) => b.url === activeUrl)
    : false;

  const iframeSrc = activeUrl
    ? `/api/proxy/render?srv=${serverNum}&url=${encodeURIComponent(activeUrl)}&_n=${activeTab.iframeNonce}`
    : '';

  const serverOptions =
    servers.length > 0
      ? servers
      : [
          { serverNumber: 1 as const, profileLabel: '1号機 · 超高速', latencyMs: null },
          { serverNumber: 2 as const, profileLabel: '2号機 · Bot回避', latencyMs: null },
          { serverNumber: 3 as const, profileLabel: '3号機 · 高互換', latencyMs: null },
          { serverNumber: 4 as const, profileLabel: '4号機 · モバイル', latencyMs: null },
          { serverNumber: 5 as const, profileLabel: '5号機 · メディア・動画対応', latencyMs: null },
        ];

  return (
    <div
      ref={containerRef}
      className={
        isFullscreen
          ? 'fixed inset-0 z-50 flex flex-col overflow-hidden bg-white dark:bg-[#121215]'
          : 'flex flex-col overflow-hidden rounded-2xl border border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#161618] shadow-sm'
      }
    >
      {/* 1. Authentic Browser Tab Strip */}
      <div className="flex items-center gap-1 overflow-x-auto no-scrollbar border-b border-zinc-200 dark:border-[#27272a] bg-[#eceef2] dark:bg-[#111113] px-2.5 pt-2">
        {tabs.map((tab) => {
          const isCurrent = tab.id === activeTab.id;
          const tabUrl = tab.histIdx >= 0 ? tab.history[tab.histIdx] : '';
          const faviconSrc =
            tab.mode === 'browse' && tabUrl ? getProxiedFaviconUrl(tabUrl, serverNum) : '';

          return (
            <div
              key={tab.id}
              role="tab"
              aria-selected={isCurrent}
              onClick={() => setActiveTabId(tab.id)}
              className={`group flex h-10 min-w-[130px] max-w-[220px] flex-1 cursor-pointer items-center gap-2 rounded-t-xl px-3 text-xs transition-colors select-none ${
                isCurrent
                  ? 'bg-white dark:bg-[#1e1e22] text-[#0f0f0f] dark:text-white font-semibold shadow-xs border-x border-t border-zinc-200/80 dark:border-[#2e2e34]'
                  : 'text-[#606060] dark:text-[#9ca3af] hover:bg-white/60 dark:hover:bg-[#19191d]'
              }`}
            >
              {faviconSrc ? (
                <img
                  src={faviconSrc}
                  alt=""
                  loading="lazy"
                  className="h-4 w-4 rounded-xs shrink-0"
                  onError={(e) => {
                    e.currentTarget.style.display = 'none';
                  }}
                />
              ) : tab.mode === 'search' ? (
                <Search className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
              ) : (
                <Globe className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
              )}

              <span className="truncate flex-1">{tab.title}</span>

              <button
                type="button"
                onClick={(e) => handleCloseTab(tab.id, e)}
                aria-label="タブを閉じる"
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[#606060] hover:bg-zinc-200 dark:text-[#9ca3af] dark:hover:bg-[#32323a]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          );
        })}

        <button
          type="button"
          onClick={handleAddTab}
          aria-label="新しいタブを開く"
          title="新しいタブ"
          className="mb-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[#606060] dark:text-[#aaaaaa] hover:bg-white/70 dark:hover:bg-[#232328]"
        >
          <Plus className="h-4 w-4" />
        </button>
      </div>

      {/* 2. Authentic Browser Navigation Bar + Omnibox + Server Selector */}
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-200 dark:border-[#27272a] bg-white dark:bg-[#1e1e22] px-3 py-2.5">
        {/* Back / Forward / Reload / Home */}
        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            disabled={!canGoBack}
            onClick={handleBackInTab}
            aria-label="戻る"
            className="flex h-10 w-10 items-center justify-center rounded-full hover:bg-[#f2f2f2] dark:hover:bg-[#2b2b31] disabled:opacity-30 transition-colors"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <button
            type="button"
            disabled={!canGoForward}
            onClick={handleForwardInTab}
            aria-label="進む"
            className="flex h-10 w-10 items-center justify-center rounded-full hover:bg-[#f2f2f2] dark:hover:bg-[#2b2b31] disabled:opacity-30 transition-colors"
          >
            <ArrowRight className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => {
              if (activeTab.mode === 'browse' && activeUrl) {
                updateTabById(activeTab.id, (t) => ({ ...t, iframeNonce: t.iframeNonce + 1 }));
              } else if (activeTab.mode === 'search' && activeTab.searchQuery) {
                runDdgSearchInTab(activeTab.id, activeTab.searchQuery);
              }
            }}
            aria-label="再読み込み"
            className="flex h-10 w-10 items-center justify-center rounded-full hover:bg-[#f2f2f2] dark:hover:bg-[#2b2b31] transition-colors"
          >
            <RefreshCw className={`h-4 w-4 ${activeTab.searchLoading ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={() =>
              updateTabById(activeTab.id, (t) => ({
                ...t,
                mode: 'home',
                title: '新しいタブ',
                omnibox: '',
              }))
            }
            aria-label="スタートページ"
            className="flex h-10 w-10 items-center justify-center rounded-full hover:bg-[#f2f2f2] dark:hover:bg-[#2b2b31] transition-colors"
          >
            <Home className="h-4 w-4" />
          </button>
        </div>

        {/* Browser Omnibox with Real-Time Predictive Suggest */}
        <PredictiveSearchInput
          platform="proxy"
          value={activeTab.omnibox}
          onChange={(v) => updateTabById(activeTab.id, (t) => ({ ...t, omnibox: v }))}
          onSubmit={(term) => handleSubmitTerm(term)}
          hideSubmitButton={true}
          wrapperClassName="relative flex-1 min-w-[200px]"
          formClassName="flex h-10 w-full items-center rounded-full border border-zinc-200 dark:border-[#34343c] bg-[#f1f3f4] dark:bg-[#121215] px-3 focus-within:border-blue-500 focus-within:bg-white dark:focus-within:bg-[#0f0f12] transition-colors"
          inputClassName="h-full flex-1 min-w-0 bg-transparent text-xs sm:text-[13px] text-[#0f0f0f] dark:text-white focus:outline-none"
          leadingIcon={
            activeTab.mode === 'browse' ? (
              <Lock className="mr-2 h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            ) : (
              <Search className="mr-2 h-3.5 w-3.5 text-[#606060] dark:text-[#9ca3af] shrink-0" />
            )
          }
          extraRightSlot={
            activeTab.mode === 'browse' && activeUrl ? (
              <button
                type="button"
                onClick={() =>
                  toggleProxyBookmark({
                    title: activeTab.inspectData?.title || extractHostname(activeUrl) || activeUrl,
                    url: activeUrl,
                  })
                }
                aria-label="ブックマークに追加"
                title={isBookmarked ? 'ブックマーク済み' : 'ブックマークに追加'}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full hover:bg-zinc-200 dark:hover:bg-[#2a2a30]"
              >
                <Star
                  className={`h-4 w-4 ${
                    isBookmarked
                      ? 'fill-amber-500 text-amber-500'
                      : 'text-[#606060] dark:text-[#aaaaaa]'
                  }`}
                />
              </button>
            ) : undefined
          }
          placeholder="DuckDuckGo で検索、または URL を入力..."
        />

        {/* Page Render Mode & 3-Server Profile Selector */}
        <div className="flex items-center gap-2 shrink-0">
          {activeTab.mode === 'browse' && activeUrl && (
            <div className="flex items-center rounded-full bg-[#f1f3f4] dark:bg-[#28282e] p-0.5 text-xs">
              <button
                type="button"
                onClick={() =>
                  updateTabById(activeTab.id, (t) => ({ ...t, viewMode: 'rendered' }))
                }
                className={`min-h-[34px] rounded-full px-3 font-semibold transition-colors ${
                  activeTab.viewMode === 'rendered'
                    ? 'bg-white dark:bg-[#121215] text-[#0f0f0f] dark:text-white shadow-xs'
                    : 'text-[#606060] dark:text-[#aaaaaa]'
                }`}
              >
                サイト表示
              </button>
              <button
                type="button"
                onClick={() =>
                  updateTabById(activeTab.id, (t) => ({ ...t, viewMode: 'reader' }))
                }
                className={`flex min-h-[34px] items-center gap-1 rounded-full px-3 font-semibold transition-colors ${
                  activeTab.viewMode === 'reader'
                    ? 'bg-white dark:bg-[#121215] text-[#0f0f0f] dark:text-white shadow-xs'
                    : 'text-[#606060] dark:text-[#aaaaaa]'
                }`}
              >
                <FileText className="h-3.5 w-3.5" />
                <span>テキスト・動画</span>
              </button>
            </div>
          )}

          <div className="flex items-center gap-1.5 rounded-full border border-zinc-200 dark:border-[#34343c] bg-[#f8f8f8] dark:bg-[#141417] px-3 h-10">
            <Server className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
            <select
              value={serverNum}
              onChange={(e) => setServerNum(Number(e.target.value) as ProxyServerNumber)}
              aria-label="プロキシサーバー選択"
              className="bg-transparent text-xs font-semibold text-[#0f0f0f] dark:text-white focus:outline-none"
            >
              {serverOptions.map((srv) => (
                <option key={srv.serverNumber} value={srv.serverNumber}>
                  {srv.profileLabel}
                  {srv.latencyMs !== null ? ` (${srv.latencyMs}ms)` : ''}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            onClick={toggleFullscreen}
            title={isFullscreen ? '全画面を終了 (ESC)' : '全画面表示'}
            aria-label={isFullscreen ? '全画面を終了' : '全画面表示'}
            className={`flex h-10 items-center gap-1.5 rounded-full px-3.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
              isFullscreen
                ? 'bg-blue-600 text-white hover:bg-blue-700'
                : 'border border-zinc-200 dark:border-[#34343c] bg-[#f8f8f8] dark:bg-[#141417] text-[#0f0f0f] dark:text-white hover:bg-[#e5e5e5] dark:hover:bg-[#27272e]'
            }`}
          >
            {isFullscreen ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            <span>{isFullscreen ? '全画面終了' : '全画面'}</span>
          </button>
        </div>
      </div>

      {/* 3. Browser Bookmark Bar */}
      {favorites.proxyBookmarks.length > 0 && (
        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar border-b border-zinc-200 dark:border-[#27272a] bg-[#f9fafb] dark:bg-[#18181b] px-3 py-1.5">
          <Bookmark className="h-3.5 w-3.5 text-amber-500 shrink-0 mr-1" />
          {favorites.proxyBookmarks.map((bm) => {
            const bmFavicon = getProxiedFaviconUrl(bm.url, serverNum);
            return (
              <div
                key={bm.url}
                className="group flex items-center gap-1 rounded-lg hover:bg-zinc-200/70 dark:hover:bg-[#2a2a30] pl-2 pr-1 py-1 text-xs shrink-0 transition-colors"
              >
                <button
                  type="button"
                  onClick={() => openProxyUrlInTab(activeTab.id, bm.url)}
                  className="flex items-center gap-1.5 font-medium text-[#0f0f0f] dark:text-[#e5e5e5] max-w-[160px] truncate min-h-[28px]"
                >
                  {bmFavicon && (
                    <img
                      src={bmFavicon}
                      alt=""
                      loading="lazy"
                      className="h-3.5 w-3.5 rounded-xs shrink-0"
                      onError={(e) => {
                        e.currentTarget.style.display = 'none';
                      }}
                    />
                  )}
                  <span className="truncate">{bm.title}</span>
                </button>
                <button
                  type="button"
                  onClick={() => removeProxyBookmark(bm.url)}
                  aria-label="ブックマーク削除"
                  className="flex h-5 w-5 items-center justify-center rounded-full text-[#606060] opacity-70 hover:text-red-500 hover:opacity-100"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* 4. Active Tab Body */}
      <div className={isFullscreen ? 'flex-1 min-h-0 flex flex-col bg-white dark:bg-[#121215] overflow-y-auto' : 'min-h-[68vh] bg-white dark:bg-[#121215]'}>
        {/* Mode A: Authentic Search Engine Start Page */}
        {activeTab.mode === 'home' && (
          <div className="mx-auto flex max-w-3xl flex-col items-center justify-center gap-8 px-4 py-12 sm:py-16">
            <div className="flex flex-col items-center gap-2 text-center">
              <div className="flex items-center gap-2.5 text-emerald-600 dark:text-emerald-400 text-xs font-semibold">
                <ShieldCheck className="h-4 w-4" />
                <span>ステルスプロキシ {serverNum}号機 · 画像プロキシ保護 · スクリプト遮断</span>
              </div>
              <h2 className="font-display text-2xl sm:text-3xl font-extrabold tracking-tight text-[#0f0f0f] dark:text-white">
                Stealth Web &amp; DuckDuckGo
              </h2>
              <p className="text-xs sm:text-sm text-[#606060] dark:text-[#9ca3af]">
                キーワード検索またはURL入力で、画像やページをプロキシ経由で安全に表示します
              </p>
            </div>

            <PredictiveSearchInput
              platform="proxy"
              value={heroQuery}
              onChange={setHeroQuery}
              onSubmit={(term) => {
                const target = (term ?? heroQuery).trim();
                if (target) handleSubmitTerm(target);
              }}
              placeholder="検索ワード または https://example.com を入力..."
              submitLabel="検索 / 移動"
              showSubmitIcon={false}
              wrapperClassName="relative w-full max-w-2xl"
              formClassName="flex h-13 w-full items-center rounded-full border border-zinc-300 dark:border-[#34343c] bg-[#f8f9fa] dark:bg-[#1a1a1f] shadow-sm focus-within:border-blue-500 focus-within:bg-white dark:focus-within:bg-[#0f0f12] overflow-hidden"
              inputClassName="h-full flex-1 min-w-0 bg-transparent px-3 text-sm text-[#0f0f0f] dark:text-white focus:outline-none"
              submitClassName="flex h-full items-center gap-1.5 bg-blue-600 px-6 text-xs sm:text-sm font-semibold text-white hover:bg-blue-700 transition-colors shrink-0"
              leadingIcon={<Search className="ml-4 h-4 w-4 text-[#606060] dark:text-[#9ca3af] shrink-0" />}
            />

            {/* Speed Dial Site Tiles (with Proxied Real Favicons) */}
            <div className="w-full max-w-2xl flex flex-col gap-3">
              <h3 className="text-xs font-bold uppercase tracking-wider text-[#606060] dark:text-[#9ca3af] px-1">
                よく使うサイト (プロキシ経由で開く)
              </h3>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                {STARTER_QUICK_SITES.map((site) => (
                  <button
                    key={site.url}
                    type="button"
                    onClick={() => openProxyUrlInTab(activeTab.id, site.url)}
                    className="group flex min-h-[74px] items-center gap-3 rounded-2xl border border-zinc-200 dark:border-[#2a2a30] bg-white dark:bg-[#19191e] p-3.5 text-left hover:border-blue-500 transition-all hover:shadow-xs"
                  >
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#f2f2f4] dark:bg-[#25252b]">
                      <img
                        src={getProxiedFaviconUrl(site.url, serverNum)}
                        alt=""
                        loading="lazy"
                        className="h-5 w-5 rounded-xs"
                        onError={(e) => {
                          e.currentTarget.style.display = 'none';
                        }}
                      />
                    </div>
                    <div className="flex flex-col min-w-0">
                      <span className="text-xs sm:text-[13px] font-bold text-[#0f0f0f] dark:text-white group-hover:text-blue-600 dark:group-hover:text-blue-400 truncate">
                        {site.title}
                      </span>
                      <span className="font-mono text-[10px] text-[#606060] dark:text-[#9ca3af] truncate">
                        {site.host}
                      </span>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* Mode B: Clean Search Engine Results Page */}
        {activeTab.mode === 'search' && (
          <div className="mx-auto flex max-w-3xl flex-col gap-5 px-4 py-6">
            {activeTab.searchQuery && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 dark:border-[#27272a] pb-3 text-xs text-[#606060] dark:text-[#9ca3af] tabular-nums">
                <span>
                  「<strong className="text-[#0f0f0f] dark:text-white">{activeTab.searchQuery}</strong>」
                  の検索結果 · 約 {activeTab.searchResults.length} 件
                  {activeTab.searchElapsedMs !== null ? ` (${activeTab.searchElapsedMs} ms)` : ''}
                </span>
                <span>プロキシ {serverNum}号機経由 · 広告除外済</span>
              </div>
            )}

            {activeTab.searchError && (
              <div className="rounded-xl border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/20 p-4 text-sm text-red-700 dark:text-red-400">
                {activeTab.searchError}
              </div>
            )}

            {activeTab.searchLoading ? (
              <div className="flex flex-col gap-6 py-2">
                {Array.from({ length: 6 }).map((_, i) => (
                  <div key={i} className="flex flex-col gap-2">
                    <div className="h-3 w-48 rounded bg-zinc-200 dark:bg-[#232329] animate-pulse" />
                    <div className="h-5 w-3/4 rounded bg-zinc-200 dark:bg-[#232329] animate-pulse" />
                    <div className="h-3.5 w-full rounded bg-zinc-100 dark:bg-[#1c1c21] animate-pulse" />
                  </div>
                ))}
              </div>
            ) : activeTab.searchResults.length === 0 ? (
              <div className="rounded-2xl bg-[#f4f4f6] dark:bg-[#19191d] py-14 text-center text-sm text-[#606060] dark:text-[#aaaaaa]">
                検索結果が見つかりませんでした。別のキーワードをお試しください。
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                <div className="flex flex-col divide-y divide-zinc-100 dark:divide-[#222228]">
                  {activeTab.searchResults.map((res) => {
                    const tr = translatedResults[res.url];
                    const favBm = favorites.proxyBookmarks.some((b) => b.url === res.url);
                    const resFavicon = getProxiedFaviconUrl(res.url, serverNum);
                    return (
                      <article key={res.url} className="flex flex-col gap-1.5 py-4 first:pt-1">
                        <div className="flex items-start justify-between gap-3">
                          <button
                            type="button"
                            onClick={() => openProxyUrlInTab(activeTab.id, res.url)}
                            className="group flex flex-col gap-1 text-left min-w-0 flex-1"
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              {resFavicon && (
                                <img
                                  src={resFavicon}
                                  alt=""
                                  loading="lazy"
                                  className="h-4 w-4 rounded-xs shrink-0 bg-zinc-100 dark:bg-[#232328]"
                                  onError={(e) => {
                                    e.currentTarget.style.display = 'none';
                                  }}
                                />
                              )}
                              <span className="truncate text-xs text-[#4d5156] dark:text-[#9aa0a6]">
                                {formatDisplayBreadcrumb(res.url)}
                              </span>
                            </div>

                            <h3 className="text-base sm:text-[18px] font-medium text-[#1a0dab] dark:text-[#8ab4f8] group-hover:underline leading-snug">
                              {tr?.title || res.title}
                            </h3>
                          </button>

                          <button
                            type="button"
                            onClick={() =>
                              toggleProxyBookmark({ title: tr?.title || res.title, url: res.url })
                            }
                            aria-label="ブックマーク"
                            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full hover:bg-zinc-100 dark:hover:bg-[#232329]"
                          >
                            <Star
                              className={`h-4 w-4 ${
                                favBm
                                  ? 'fill-amber-500 text-amber-500'
                                  : 'text-[#606060] dark:text-[#9ca3af]'
                              }`}
                            />
                          </button>
                        </div>

                        {(tr?.snippet || res.snippet) && (
                          <p className="text-[13px] leading-relaxed text-[#4d5156] dark:text-[#bdc1c6] max-w-2xl">
                            {tr?.snippet || res.snippet}
                          </p>
                        )}
                      </article>
                    );
                  })}
                </div>

                {activeTab.searchHasMore && (
                  <div className="flex justify-center pt-2">
                    <button
                      type="button"
                      disabled={activeTab.loadingMoreSearch}
                      onClick={() =>
                        runDdgSearchInTab(
                          activeTab.id,
                          activeTab.searchQuery,
                          serverNum,
                          activeTab.searchPage + 1,
                        )
                      }
                      className="flex min-h-[44px] items-center gap-2 rounded-full border border-zinc-200 dark:border-[#34343c] bg-[#f8f9fa] dark:bg-[#1e1e24] px-6 text-xs font-bold text-[#0f0f0f] dark:text-white hover:bg-zinc-200/70 dark:hover:bg-[#2a2a32] disabled:opacity-50"
                    >
                      {activeTab.loadingMoreSearch ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Plus className="h-4 w-4" />
                      )}
                      <span>
                        {activeTab.loadingMoreSearch
                          ? 'さらに読み込み中...'
                          : `もっと読み込む (ページ ${activeTab.searchPage + 1})`}
                      </span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Mode C: Full-Bleed Sandboxed Proxied Website Frame */}
        {activeTab.mode === 'browse' && activeUrl && (
          <div className={isFullscreen ? 'flex-1 min-h-0 flex flex-col' : 'flex flex-col'}>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 dark:border-[#27272a] bg-[#f8f9fa] dark:bg-[#18181c] px-4 py-1.5 text-[11px]">
              <span className="font-mono text-[#606060] dark:text-[#9ca3af] truncate max-w-full">
                プロキシ {serverNum}号機経由: {activeUrl}
              </span>
              <div className="flex items-center gap-2 shrink-0 flex-wrap">
                <div className="flex items-center gap-1">
                  {([1, 2, 3, 4, 5] as const).map((n) => (
                    <button
                      key={n}
                      type="button"
                      onClick={() => {
                        setServerNum(n);
                        updateTabById(activeTab.id, (t) => ({ ...t, iframeNonce: t.iframeNonce + 1 }));
                      }}
                      className={`rounded px-2 py-0.5 font-mono text-[10px] font-semibold ${
                        serverNum === n
                          ? 'bg-blue-600 text-white'
                          : 'bg-zinc-200/80 dark:bg-[#27272e] text-[#606060] dark:text-[#9ca3af] hover:text-[#0f0f0f] dark:hover:text-white'
                      }`}
                    >
                      {n}号機
                    </button>
                  ))}
                </div>
                <span className="font-mono text-emerald-600 dark:text-emerald-400">
                  動画・画像プロキシ有効 · スクリプト遮断
                </span>
              </div>
            </div>

            {activeTab.viewMode === 'rendered' ? (
              <iframe
                key={`${activeTab.id}-${serverNum}-${activeUrl}-${activeTab.iframeNonce}`}
                src={iframeSrc}
                sandbox="allow-forms"
                referrerPolicy="no-referrer"
                title={`Proxy ${activeUrl}`}
                className={isFullscreen ? 'flex-1 w-full border-0 bg-white' : 'h-[76vh] w-full border-0 bg-white'}
              />
            ) : (
              <div className="mx-auto flex w-full max-w-4xl flex-col gap-5 p-5 sm:p-8">
                {activeTab.inspectLoading ? (
                  <p className="font-mono text-xs text-[#606060] dark:text-[#aaaaaa]">
                    本文・動画・画像・リンクを高速抽出中...
                  </p>
                ) : activeTab.inspectData ? (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 dark:border-[#2a2a2a] pb-3">
                      <h3 className="text-lg sm:text-xl font-bold text-[#0f0f0f] dark:text-white">
                        {activeTab.inspectData.title}
                      </h3>
                      <span className="font-mono text-xs text-emerald-600 dark:text-emerald-400 tabular-nums">
                        {activeTab.inspectData.elapsedMs}ms · 広告除去済
                      </span>
                    </div>

                    {activeTab.inspectData.extractedMedia &&
                      activeTab.inspectData.extractedMedia.videos.length > 0 && (
                        <div className="flex flex-col gap-3 rounded-2xl border border-zinc-200 dark:border-[#2a2a30] bg-zinc-50 dark:bg-[#18181d] p-4">
                          <h4 className="flex items-center gap-1.5 text-xs font-bold text-[#0f0f0f] dark:text-white">
                            <Film className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                            <span>
                              抽出された動画 ({activeTab.inspectData.extractedMedia.videos.length}件 · プロキシ保護)
                            </span>
                          </h4>
                          <div className="grid grid-cols-1 gap-3">
                            {activeTab.inspectData.extractedMedia.videos.slice(0, 6).map((vUrl, idx) => (
                              <video
                                key={`${vUrl}-${idx}`}
                                controls
                                preload="metadata"
                                playsInline
                                src={vUrl}
                                className="w-full max-h-[420px] rounded-xl bg-black"
                              />
                            ))}
                          </div>
                        </div>
                      )}

                    <p className="whitespace-pre-wrap text-sm sm:text-[15px] leading-relaxed text-[#0f0f0f] dark:text-[#e5e5e5]">
                      {activeTab.translatedInspectText ||
                        activeTab.inspectData.textExcerpt ||
                        'テキスト抽出結果がありません。'}
                    </p>

                    {activeTab.inspectData.extractedMedia &&
                      activeTab.inspectData.extractedMedia.images.length > 0 && (
                        <div className="flex flex-col gap-2.5 pt-3 border-t border-zinc-200 dark:border-[#2a2a2a]">
                          <h4 className="flex items-center gap-1.5 text-xs font-bold text-[#606060] dark:text-[#aaaaaa]">
                            <ImageIcon className="h-4 w-4 text-emerald-500" />
                            <span>
                              ページ内画像 ({activeTab.inspectData.extractedMedia.images.length})
                            </span>
                          </h4>
                          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2.5">
                            {activeTab.inspectData.extractedMedia.images.slice(0, 16).map((imgSrc, idx) => (
                              <a
                                key={`${imgSrc}-${idx}`}
                                href={imgSrc}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="overflow-hidden rounded-xl border border-zinc-200 dark:border-[#2a2a30] bg-zinc-100 dark:bg-[#1b1b20] aspect-video flex items-center justify-center"
                              >
                                <img
                                  src={imgSrc}
                                  alt=""
                                  loading="lazy"
                                  className="h-full w-full object-cover"
                                  onError={(e) => {
                                    e.currentTarget.parentElement?.classList.add('hidden');
                                  }}
                                />
                              </a>
                            ))}
                          </div>
                        </div>
                      )}

                    {activeTab.inspectData.nextPageUrl && (
                      <div className="flex justify-center pt-2">
                        <button
                          type="button"
                          onClick={() =>
                            openProxyUrlInTab(
                              activeTab.id,
                              activeTab.inspectData!.nextPageUrl!,
                            )
                          }
                          className="flex min-h-[44px] items-center gap-2 rounded-full bg-blue-600 px-6 text-xs font-bold text-white hover:bg-blue-700"
                        >
                          <Plus className="h-4 w-4" />
                          <span>次のページを読み込む</span>
                        </button>
                      </div>
                    )}

                    {activeTab.inspectData.links.length > 0 && (
                      <div className="flex flex-col gap-2 pt-4 border-t border-zinc-200 dark:border-[#2a2a2a]">
                        <h4 className="text-xs font-bold uppercase tracking-wider text-[#606060] dark:text-[#aaaaaa]">
                          ページ内リンク ({activeTab.inspectData.links.length})
                        </h4>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          {activeTab.inspectData.links.slice(0, 24).map((lnk, idx) => (
                            <button
                              key={`${lnk.url}-${idx}`}
                              type="button"
                              onClick={() => openProxyUrlInTab(activeTab.id, lnk.url)}
                              className="flex min-h-[42px] items-center justify-between gap-2 rounded-xl bg-[#f2f2f2] dark:bg-[#222228] px-3 py-2 text-left text-xs hover:bg-[#e5e5e5] dark:hover:bg-[#32323a]"
                            >
                              <span className="truncate font-medium text-[#0f0f0f] dark:text-white">
                                {lnk.text}
                              </span>
                              <ExternalLink className="h-3.5 w-3.5 shrink-0 text-[#606060]" />
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  <p className="text-xs text-[#606060] dark:text-[#aaaaaa]">
                    リーダー抽出に失敗しました。「サイト表示」へ切り替えてお試しください。
                  </p>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
