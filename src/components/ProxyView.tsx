import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Bookmark,
  Check,
  ChevronRight,
  Compass,
  ExternalLink,
  EyeOff,
  FileSearch,
  Globe,
  Home,
  Image as ImageIcon,
  Layers,
  Lock,
  Maximize2,
  Minimize2,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Star,
  Trash2,
  Video,
  X,
  Zap,
} from 'lucide-react';
import type {
  ProxyBookmarkEntry,
  ProxyInspectResponse,
  ProxySearchEngine,
  ProxySearchResponse,
  ProxySearchResult,
  ProxyServerNode,
  ProxyServerNumber,
} from '../types/invidious';
import { probeApi, safeResponseJson } from '../lib/api';

declare global {
  interface Window {
    __uv$config?: {
      prefix: string;
      encodeUrl: (url: string) => string;
      decodeUrl: (url: string) => string;
      handler: string;
      client: string;
      bundle: string;
      config: string;
      sw: string;
    };
    BareMux?: {
      BareMuxConnection: new (workerPath: string) => {
        getTransport: () => Promise<string | null>;
        setTransport: (path: string, args: unknown[]) => Promise<void>;
      };
    };
  }
}

type ProxyEngineMode = 'uv-wisp' | 'uv-bare' | 'direct' | 'clean';

interface ProxyTab {
  id: string;
  title: string;
  kind: 'home' | 'web' | 'search';
  url: string;
  searchQuery?: string;
  engineMode: ProxyEngineMode;
  loading: boolean;
  history: string[];
  historyIndex: number;
  reloadToken: number;
  fallbackNotice?: string | null;
}

interface QuickTile {
  title: string;
  url: string;
  subtitle: string;
  accent: string;
}

const QUICK_LAUNCH_TILES: QuickTile[] = [
  { title: 'DuckDuckGo', url: 'https://duckduckgo.com/', subtitle: 'プライバシー検索', accent: '#de5833' },
  { title: 'Google', url: 'https://www.google.com/', subtitle: 'Web検索', accent: '#2563eb' },
  { title: 'Wikipedia', url: 'https://ja.wikipedia.org/', subtitle: 'フリー百科事典', accent: '#475569' },
  { title: 'Yahoo! JAPAN', url: 'https://www.yahoo.co.jp/', subtitle: 'ニュース・ポータル', accent: '#e11d48' },
  { title: 'GitHub', url: 'https://github.com/', subtitle: 'コード・リポジトリ', accent: '#0f172a' },
  { title: 'Scratch', url: 'https://scratch.mit.edu/', subtitle: 'プログラミング作品', accent: '#f59e0b' },
  { title: 'YouTube', url: 'https://www.youtube.com/', subtitle: '動画プラットフォーム', accent: '#ef4444' },
  { title: 'Pixiv', url: 'https://www.pixiv.net/', subtitle: 'イラスト・創作', accent: '#0096fa' },
];

const SEARCH_ENGINES: { id: ProxySearchEngine; label: string; directUrl: (q: string) => string }[] = [
  { id: 'duckduckgo', label: 'DuckDuckGo', directUrl: (q) => `https://duckduckgo.com/?q=${encodeURIComponent(q)}` },
  { id: 'yahoo', label: 'Yahoo! JAPAN', directUrl: (q) => `https://search.yahoo.co.jp/search?p=${encodeURIComponent(q)}` },
  { id: 'google', label: 'Google', directUrl: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}` },
  { id: 'bing', label: 'Bing', directUrl: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}` },
];

const CLOAK_PRESETS = [
  { id: 'none', label: '通常 (寿司tube)', title: '寿司tube — YouTube・Pixiv・漫画・寿司AI・寿司Proxy', icon: '' },
  {
    id: 'drive',
    label: 'Google ドライブ',
    title: 'マイドライブ - Google ドライブ',
    icon: 'https://ssl.gstatic.com/images/branding/product/1x/drive_2020q4_32dp.png',
  },
  {
    id: 'classroom',
    label: 'Google Classroom',
    title: 'ホーム - Classroom',
    icon: 'https://ssl.gstatic.com/classroom/favicon.png',
  },
  {
    id: 'wiki',
    label: 'Wikipedia',
    title: 'Wikipedia - フリー百科事典',
    icon: 'https://ja.wikipedia.org/static/favicon/wikipedia.ico',
  },
] as const;

const ENGINE_OPTIONS: { id: ProxyEngineMode; label: string; hint: string }[] = [
  { id: 'uv-wisp', label: '高速UV (Wisp)', hint: 'SPA・動画・Webアプリ全対応の最速エンジン' },
  { id: 'uv-bare', label: '高速UV (Bare)', hint: 'WS制限環境でも動くHTTPフル互換エンジン' },
  { id: 'direct', label: 'ダイレクト中継', hint: 'Service Worker不要のサーバー中継モード' },
  { id: 'clean', label: 'クリーン閲覧', hint: '広告・スクリプト除去の軽量リーダー' },
];

const BOOKMARKS_KEY = 'sushiproxy_bookmarks_v1';
const HISTORY_KEY = 'sushiproxy_recent_v1';

function createHomeTab(engineMode: ProxyEngineMode = 'uv-wisp'): ProxyTab {
  return {
    id: `tab_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    title: 'スタートページ',
    kind: 'home',
    url: '',
    engineMode,
    loading: false,
    history: [],
    historyIndex: -1,
    reloadToken: 0,
    fallbackNotice: null,
  };
}

function loadBookmarks(): ProxyBookmarkEntry[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(BOOKMARKS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function loadRecentUrls(): { url: string; title: string; visitedAt: number }[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function isLikelyUrl(raw: string): boolean {
  const s = raw.trim();
  if (!s || /\s/.test(s)) return false;
  if (/^https?:\/\//i.test(s)) return true;
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+([/:?#].*)?$/i.test(s);
}

function normalizeTargetUrl(raw: string): string {
  const s = raw.trim();
  if (/^https?:\/\//i.test(s)) return s;
  return `https://${s}`;
}

function extractDomainLabel(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, '');
  } catch {
    return rawUrl.slice(0, 32);
  }
}

function getFaviconSrc(rawUrl: string): string {
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return '';
  return `/api/proxy/favicon?url=${encodeURIComponent(rawUrl)}`;
}

let uvRuntimeInitPromise: Promise<boolean> | null = null;
let currentBareMuxTransport: 'wisp' | 'bare' | null = null;

function loadScriptOnce(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[data-sushi-proxy-src="${src}"]`) as HTMLScriptElement | null;
    if (existing) {
      if (existing.dataset.loaded === '1') {
        resolve();
        return;
      }
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error(`Failed to load ${src}`)), { once: true });
      return;
    }
    const sc = document.createElement('script');
    sc.src = src;
    sc.async = false;
    sc.dataset.sushiProxySrc = src;
    sc.onload = () => {
      sc.dataset.loaded = '1';
      resolve();
    };
    sc.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.head.appendChild(sc);
  });
}

async function ensureUvRuntimeReady(transportKind: 'wisp' | 'bare'): Promise<boolean> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return false;
  }

  if (!uvRuntimeInitPromise) {
    uvRuntimeInitPromise = (async () => {
      try {
        await loadScriptOnce('/uv/uv.bundle.js');
        await loadScriptOnce('/uv/uv.config.js');
        await loadScriptOnce('/baremux/index.js');

        const reg = await navigator.serviceWorker.register('/uv/sw.js', { scope: '/uv/' });
        if (reg.installing) {
          await new Promise<void>((resolve) => {
            const timer = window.setTimeout(resolve, 2500);
            reg.installing?.addEventListener('statechange', () => {
              if (reg.installing?.state === 'activated' || reg.active) {
                window.clearTimeout(timer);
                resolve();
              }
            });
          });
        }
        await Promise.race([
          navigator.serviceWorker.ready,
          new Promise((_, rej) => window.setTimeout(() => rej(new Error('SW timeout')), 3000)),
        ]);
        return Boolean(window.__uv$config && window.BareMux);
      } catch {
        return false;
      }
    })();
  }

  const baseOk = await uvRuntimeInitPromise;
  if (!baseOk || !window.BareMux) return false;

  try {
    if (currentBareMuxTransport !== transportKind) {
      const conn = new window.BareMux.BareMuxConnection('/baremux/worker.js');
      if (transportKind === 'wisp') {
        const wsProto = window.location.protocol === 'https:' ? 'wss' : 'ws';
        const wispUrl = `${wsProto}://${window.location.host}/wisp/`;
        await conn.setTransport('/epoxy/index.mjs', [{ wisp: wispUrl }]);
      } else {
        const bareUrl = `${window.location.origin}/bare/`;
        await conn.setTransport('/baremod/index.mjs', [bareUrl]);
      }
      currentBareMuxTransport = transportKind;
    }
    return true;
  } catch {
    return false;
  }
}

interface ProxyViewProps {
  externalQuery?: string;
  onClearExternalQuery?: () => void;
}

export function ProxyView({ externalQuery, onClearExternalQuery }: ProxyViewProps) {
  const [defaultEngineMode, setDefaultEngineMode] = useState<ProxyEngineMode>('uv-wisp');
  const [tabs, setTabs] = useState<ProxyTab[]>(() => [createHomeTab('uv-wisp')]);
  const [activeTabId, setActiveTabId] = useState<string>(() => '');
  const [addressInput, setAddressInput] = useState('');
  const [homeQuery, setHomeQuery] = useState('');
  const [searchEngine, setSearchEngine] = useState<ProxySearchEngine>('duckduckgo');
  const [directSearchRedirect, setDirectSearchRedirect] = useState(false);

  const [serverNumber, setServerNumber] = useState<ProxyServerNumber>(2);
  const [servers, setServers] = useState<ProxyServerNode[]>([]);
  const [bookmarks, setBookmarks] = useState<ProxyBookmarkEntry[]>(loadBookmarks);
  const [recentHistory, setRecentHistory] = useState(loadRecentUrls);

  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [suggestionSource, setSuggestionSource] = useState<'bar' | 'home'>('bar');
  const [activeSugIdx, setActiveSugIdx] = useState(-1);

  const [searchResults, setSearchResults] = useState<Record<string, ProxySearchResponse>>({});
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [fullscreen, setFullscreen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [cloakId, setCloakId] = useState<string>('none');
  const [inspectData, setInspectData] = useState<ProxyInspectResponse | null>(null);
  const [inspectLoading, setInspectLoading] = useState(false);
  const [uvStatus, setUvStatus] = useState<'checking' | 'ready' | 'fallback'>('checking');

  const iframeRefs = useRef<Record<string, HTMLIFrameElement | null>>({});
  const suggestTimerRef = useRef<number | null>(null);
  const isComposingRef = useRef(false);
  const lastExternalRef = useRef('');
  const originalTitleRef = useRef<string>(typeof document !== 'undefined' ? document.title : '寿司tube');

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) || tabs[0],
    [tabs, activeTabId],
  );

  useEffect(() => {
    if (!activeTabId && tabs[0]) {
      setActiveTabId(tabs[0].id);
    }
  }, [activeTabId, tabs]);

  // Pre-warm UV + BareMux runtime
  useEffect(() => {
    let alive = true;
    ensureUvRuntimeReady('wisp').then((ok) => {
      if (alive) setUvStatus(ok ? 'ready' : 'fallback');
    });
    probeApi<{ ok: boolean; servers: ProxyServerNode[] }>('/api/proxy/servers')
      .then((res) => {
        if (alive && Array.isArray(res.data.servers)) setServers(res.data.servers);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // Listen for link/form navigation messages sent from proxied iframes so every link is clickable
  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const data = ev.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'SUSHI_PROXY_NAV' && typeof data.url === 'string' && /^https?:\/\//i.test(data.url)) {
        const targetId = activeTab?.id;
        if (!targetId) return;
        void navigateTabToUrl(targetId, data.url, activeTab?.engineMode === 'clean' ? 'clean' : 'direct');
      } else if (data.type === 'SUSHI_PROXY_TITLE' && typeof data.title === 'string' && data.title.trim()) {
        const targetId = activeTab?.id;
        if (!targetId) return;
        const cleanTitle = data.title.trim().slice(0, 80);
        updateTab(targetId, (p) => ({ ...p, title: cleanTitle }));
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  });

  // Sync omnibox value on tab switch
  useEffect(() => {
    if (!activeTab) return;
    if (activeTab.kind === 'home') {
      setAddressInput('');
    } else if (activeTab.kind === 'search') {
      setAddressInput(activeTab.searchQuery || '');
    } else {
      setAddressInput(activeTab.url);
    }
  }, [activeTab?.id, activeTab?.kind, activeTab?.url, activeTab?.searchQuery]);

  // Persist bookmarks & history
  useEffect(() => {
    try {
      window.localStorage.setItem(BOOKMARKS_KEY, JSON.stringify(bookmarks.slice(0, 32)));
    } catch {
      // ignore
    }
  }, [bookmarks]);

  useEffect(() => {
    try {
      window.localStorage.setItem(HISTORY_KEY, JSON.stringify(recentHistory.slice(0, 24)));
    } catch {
      // ignore
    }
  }, [recentHistory]);

  // Tab cloaker effect
  useEffect(() => {
    const preset = CLOAK_PRESETS.find((c) => c.id === cloakId);
    if (!preset || preset.id === 'none') {
      document.title = originalTitleRef.current;
      return;
    }
    document.title = preset.title;
    if (preset.icon) {
      let link = document.querySelector("link[rel~='icon']") as HTMLLinkElement | null;
      if (!link) {
        link = document.createElement('link');
        link.rel = 'icon';
        document.head.appendChild(link);
      }
      link.href = preset.icon;
    }
  }, [cloakId]);

  const recordHistory = useCallback((url: string, title: string) => {
    setRecentHistory((prev) => {
      const filtered = prev.filter((x) => x.url !== url);
      return [{ url, title: title || extractDomainLabel(url), visitedAt: Date.now() }, ...filtered].slice(0, 20);
    });
  }, []);

  const updateTab = useCallback((tabId: string, updater: (prev: ProxyTab) => ProxyTab) => {
    setTabs((prev) => prev.map((t) => (t.id === tabId ? updater(t) : t)));
  }, []);

  const buildIframeSrcForTab = useCallback(
    (tab: ProxyTab): string => {
      if (tab.kind !== 'web' || !tab.url) return '';
      if (
        (tab.engineMode === 'uv-wisp' || tab.engineMode === 'uv-bare') &&
        window.__uv$config &&
        uvStatus === 'ready'
      ) {
        return window.__uv$config.prefix + window.__uv$config.encodeUrl(tab.url);
      }
      const modeParam = tab.engineMode === 'clean' ? 'clean' : 'interactive';
      return `/api/proxy/render?srv=${serverNumber}&mode=${modeParam}&url=${encodeURIComponent(tab.url)}&_r=${tab.reloadToken}`;
    },
    [serverNumber, uvStatus],
  );

  const navigateTabToUrl = useCallback(
    async (tabId: string, rawUrl: string, engineOverride?: ProxyEngineMode, pushHistory = true) => {
      const normalized = normalizeTargetUrl(rawUrl);
      const targetTab = tabs.find((t) => t.id === tabId) || activeTab;
      const desiredEngine = engineOverride || targetTab?.engineMode || defaultEngineMode;
      let resolvedEngine = desiredEngine;
      let fallbackNotice: string | null = null;

      if (desiredEngine === 'uv-wisp' || desiredEngine === 'uv-bare') {
        const transport = desiredEngine === 'uv-bare' ? 'bare' : 'wisp';
        const ok = await ensureUvRuntimeReady(transport);
        if (ok) {
          setUvStatus('ready');
        } else {
          setUvStatus('fallback');
          resolvedEngine = 'direct';
          fallbackNotice = '高速UVのService Workerがブラウザ制限により待機中のため、ダイレクト中継で開きました。';
        }
      }

      const domainTitle = extractDomainLabel(normalized);
      recordHistory(normalized, domainTitle);

      updateTab(tabId, (prev) => {
        const baseHist = pushHistory ? prev.history.slice(0, prev.historyIndex + 1) : prev.history;
        const nextHist = pushHistory ? [...baseHist, normalized] : baseHist;
        const nextIndex = pushHistory ? nextHist.length - 1 : prev.historyIndex;
        return {
          ...prev,
          kind: 'web',
          url: normalized,
          title: domainTitle,
          engineMode: resolvedEngine,
          loading: true,
          history: nextHist,
          historyIndex: nextIndex,
          reloadToken: prev.reloadToken + 1,
          fallbackNotice,
        };
      });
    },
    [tabs, activeTab, defaultEngineMode, recordHistory, updateTab],
  );

  const executeSearchInTab = useCallback(
    async (tabId: string, query: string, page = 1) => {
      const clean = query.trim();
      if (!clean) return;

      if (directSearchRedirect) {
        const engMeta = SEARCH_ENGINES.find((e) => e.id === searchEngine) || SEARCH_ENGINES[0];
        await navigateTabToUrl(tabId, engMeta.directUrl(clean));
        return;
      }

      updateTab(tabId, (prev) => ({
        ...prev,
        kind: 'search',
        searchQuery: clean,
        url: '',
        title: `${clean} · 検索`,
        loading: true,
        fallbackNotice: null,
      }));
      setSearchLoading(true);
      setSearchError(null);

      try {
        const res = await fetch(
          `/api/proxy/search?q=${encodeURIComponent(clean)}&srv=${serverNumber}&engine=${encodeURIComponent(searchEngine)}&page=${page}`,
        );
        const data = await safeResponseJson<ProxySearchResponse & { error?: string }>(res);
        if (!res.ok || !data.ok) {
          throw new Error(data.error || `検索エラー (${res.status})`);
        }
        setSearchResults((prev) => ({ ...prev, [tabId]: data }));
      } catch (err) {
        setSearchError(err instanceof Error ? err.message : '検索に失敗しました');
      } finally {
        setSearchLoading(false);
        updateTab(tabId, (prev) => ({ ...prev, loading: false }));
      }
    },
    [directSearchRedirect, searchEngine, serverNumber, navigateTabToUrl, updateTab],
  );

  const handleSmartSubmit = useCallback(
    (rawInput: string, targetTabId?: string, forceNewTab = false) => {
      const clean = rawInput.trim();
      setShowSuggestions(false);
      setActiveSugIdx(-1);
      if (!clean) return;

      let tabId = targetTabId || activeTab?.id;
      if (forceNewTab || !tabId) {
        const fresh = createHomeTab(defaultEngineMode);
        setTabs((prev) => [...prev, fresh]);
        setActiveTabId(fresh.id);
        tabId = fresh.id;
      }

      if (isLikelyUrl(clean)) {
        void navigateTabToUrl(tabId, clean);
      } else {
        void executeSearchInTab(tabId, clean, 1);
      }
    },
    [activeTab?.id, defaultEngineMode, navigateTabToUrl, executeSearchInTab],
  );

  // Sync external query passed from Portal/Header search bar
  useEffect(() => {
    const clean = (externalQuery || '').trim();
    if (!clean || clean === lastExternalRef.current) return;
    lastExternalRef.current = clean;
    handleSmartSubmit(clean);
    onClearExternalQuery?.();
  }, [externalQuery, handleSmartSubmit, onClearExternalQuery]);

  const fetchSuggestions = (term: string, source: 'bar' | 'home') => {
    if (suggestTimerRef.current) window.clearTimeout(suggestTimerRef.current);
    const trimmed = term.trim();
    if (!trimmed || isLikelyUrl(trimmed)) {
      setSuggestions([]);
      setShowSuggestions(false);
      return;
    }
    suggestTimerRef.current = window.setTimeout(async () => {
      try {
        const r = await probeApi<{ suggestions?: string[] }>(
          `/api/proxy/suggest?q=${encodeURIComponent(trimmed)}`,
        );
        const list = (r.data.suggestions || []).filter(Boolean).slice(0, 8);
        setSuggestions(list);
        setSuggestionSource(source);
        setActiveSugIdx(-1);
        setShowSuggestions(list.length > 0);
      } catch {
        setSuggestions([]);
      }
    }, 100);
  };

  const handleNewTab = () => {
    const next = createHomeTab(defaultEngineMode);
    setTabs((prev) => [...prev, next]);
    setActiveTabId(next.id);
    setHomeQuery('');
  };

  const handleCloseTab = (tabId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (tabs.length <= 1) {
      const fresh = createHomeTab(defaultEngineMode);
      setTabs([fresh]);
      setActiveTabId(fresh.id);
      return;
    }
    const idx = tabs.findIndex((t) => t.id === tabId);
    const nextTabs = tabs.filter((t) => t.id !== tabId);
    setTabs(nextTabs);
    if (activeTabId === tabId) {
      const fallback = nextTabs[Math.max(0, idx - 1)] || nextTabs[0];
      if (fallback) setActiveTabId(fallback.id);
    }
  };

  const handleBack = () => {
    if (!activeTab) return;
    const iframe = iframeRefs.current[activeTab.id];
    if (activeTab.kind === 'web' && activeTab.historyIndex > 0) {
      const nextIdx = activeTab.historyIndex - 1;
      const target = activeTab.history[nextIdx];
      updateTab(activeTab.id, (p) => ({
        ...p,
        url: target,
        title: extractDomainLabel(target),
        historyIndex: nextIdx,
        loading: true,
        reloadToken: p.reloadToken + 1,
      }));
      return;
    }
    try {
      iframe?.contentWindow?.history.back();
    } catch {
      // ignore
    }
  };

  const handleForward = () => {
    if (!activeTab) return;
    if (activeTab.kind === 'web' && activeTab.historyIndex < activeTab.history.length - 1) {
      const nextIdx = activeTab.historyIndex + 1;
      const target = activeTab.history[nextIdx];
      updateTab(activeTab.id, (p) => ({
        ...p,
        url: target,
        title: extractDomainLabel(target),
        historyIndex: nextIdx,
        loading: true,
        reloadToken: p.reloadToken + 1,
      }));
      return;
    }
    try {
      iframeRefs.current[activeTab.id]?.contentWindow?.history.forward();
    } catch {
      // ignore
    }
  };

  const handleReload = () => {
    if (!activeTab) return;
    if (activeTab.kind === 'search' && activeTab.searchQuery) {
      void executeSearchInTab(activeTab.id, activeTab.searchQuery, 1);
      return;
    }
    if (activeTab.kind === 'web') {
      updateTab(activeTab.id, (p) => ({ ...p, loading: true, reloadToken: p.reloadToken + 1 }));
    }
  };

  const handleGoHome = () => {
    if (!activeTab) return;
    updateTab(activeTab.id, (p) => ({
      ...p,
      kind: 'home',
      url: '',
      title: 'スタートページ',
      loading: false,
      fallbackNotice: null,
    }));
  };

  const handleToggleBookmark = () => {
    if (!activeTab || activeTab.kind !== 'web' || !activeTab.url) return;
    const exists = bookmarks.some((b) => b.url === activeTab.url);
    if (exists) {
      setBookmarks((prev) => prev.filter((b) => b.url !== activeTab.url));
    } else {
      setBookmarks((prev) => [
        {
          id: `bm_${Date.now()}`,
          title: activeTab.title || extractDomainLabel(activeTab.url),
          url: activeTab.url,
          addedAt: Date.now(),
        },
        ...prev,
      ]);
    }
  };

  const handleOpenAboutBlankStealth = async () => {
    let targetSrc = window.location.origin;
    if (activeTab?.kind === 'web' && activeTab.url) {
      const ok = await ensureUvRuntimeReady(activeTab.engineMode === 'uv-bare' ? 'bare' : 'wisp');
      if (ok && window.__uv$config) {
        targetSrc = window.location.origin + window.__uv$config.prefix + window.__uv$config.encodeUrl(activeTab.url);
      } else {
        targetSrc = `${window.location.origin}/api/proxy/render?srv=${serverNumber}&mode=interactive&url=${encodeURIComponent(activeTab.url)}`;
      }
    }
    const win = window.open('about:blank', '_blank');
    if (!win) return;
    const preset = CLOAK_PRESETS.find((c) => c.id === cloakId) || CLOAK_PRESETS[1];
    win.document.open();
    win.document.write(
      `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${preset.title}</title>${preset.icon ? `<link rel="icon" href="${preset.icon}">` : ''}<style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;overflow:hidden;background:#0b0e14;}</style></head><body><iframe src="${targetSrc}" allowfullscreen></iframe></body></html>`,
    );
    win.document.close();
  };

  const handleInspectActivePage = async () => {
    if (!activeTab || activeTab.kind !== 'web' || !activeTab.url) return;
    setInspectLoading(true);
    setDrawerOpen(true);
    try {
      const res = await fetch(
        `/api/proxy/inspect?srv=${serverNumber}&url=${encodeURIComponent(activeTab.url)}`,
      );
      const data = await safeResponseJson<ProxyInspectResponse & { error?: string }>(res);
      if (res.ok && data.ok) {
        setInspectData(data);
      }
    } catch {
      // ignore
    } finally {
      setInspectLoading(false);
    }
  };

  const handleSwitchTabEngine = async (nextEngine: ProxyEngineMode) => {
    setDefaultEngineMode(nextEngine);
    if (!activeTab) return;
    if (activeTab.kind === 'web' && activeTab.url) {
      await navigateTabToUrl(activeTab.id, activeTab.url, nextEngine, false);
    } else {
      updateTab(activeTab.id, (p) => ({ ...p, engineMode: nextEngine }));
    }
  };

  const isBookmarked = Boolean(
    activeTab?.kind === 'web' && activeTab.url && bookmarks.some((b) => b.url === activeTab.url),
  );

  const activeSearchData = activeTab ? searchResults[activeTab.id] : undefined;

  return (
    <div
      className={
        fullscreen
          ? 'fixed inset-0 z-50 flex flex-col bg-[#f8fafc] dark:bg-[#0b0e14] text-[#0f172a] dark:text-[#f1f5f9]'
          : 'relative flex h-[calc(100vh-8.25rem)] lg:h-[calc(100vh-5.25rem)] min-h-[600px] flex-col overflow-hidden rounded-2xl border border-zinc-200 dark:border-[#232734] bg-[#f8fafc] dark:bg-[#0b0e14] text-[#0f172a] dark:text-[#f1f5f9]'
      }
    >
      {/* Top Loading Progress Accent */}
      {activeTab?.loading && (
        <div className="pointer-events-none absolute inset-x-0 top-0 z-40 h-0.5 overflow-hidden bg-transparent">
          <div className="h-full w-2/3 animate-pulse bg-gradient-to-r from-[#ef4444] via-[#f97316] to-[#38bdf8]" />
        </div>
      )}

      {/* Row 1: Browser-Grade Multi-Tab Strip */}
      <div className="flex h-[42px] shrink-0 items-end justify-between gap-2 border-b border-zinc-200 dark:border-[#1e2330] bg-[#eef2f6] dark:bg-[#0e121b] px-2.5 pt-1.5 select-none">
        <div className="flex flex-1 min-w-0 items-end gap-1 overflow-x-auto kuro-scroll">
          {/* Custom Geometric 寿司Proxy Brand Mark */}
          <button
            type="button"
            onClick={handleGoHome}
            title="寿司Proxy スタートページ"
            className="mb-1 mr-1.5 flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs font-bold text-[#0f172a] dark:text-white hover:bg-white/70 dark:hover:bg-[#1a2030] transition-colors whitespace-nowrap"
          >
            <svg viewBox="0 0 24 24" className="h-4.5 w-4.5 shrink-0" aria-hidden="true">
              <rect width="24" height="24" rx="6" fill="#ef4444" />
              <rect x="5" y="13" width="14" height="5" rx="2.5" fill="#ffffff" />
              <rect x="4" y="8" width="16" height="5.5" rx="2.75" fill="#fb923c" />
              <circle cx="17" cy="6.5" r="2" fill="#38bdf8" />
            </svg>
            <span className="hidden sm:inline font-display tracking-tight">寿司Proxy</span>
          </button>

          {tabs.map((tab) => {
            const isActive = tab.id === activeTab?.id;
            const fav = tab.kind === 'web' && tab.url ? getFaviconSrc(tab.url) : '';
            return (
              <div
                key={tab.id}
                role="tab"
                aria-selected={isActive}
                tabIndex={0}
                onClick={() => setActiveTabId(tab.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') setActiveTabId(tab.id);
                }}
                className={`group flex h-[34px] min-w-[116px] max-w-[210px] shrink-0 cursor-pointer items-center justify-between gap-2 rounded-t-xl border border-b-0 px-3 text-xs transition-colors ${
                  isActive
                    ? 'border-zinc-200 dark:border-[#232734] bg-white dark:bg-[#141924] font-semibold text-[#0f172a] dark:text-white'
                    : 'border-transparent bg-transparent text-[#64748b] dark:text-[#94a3b8] hover:bg-white/60 dark:hover:bg-[#161c28]'
                }`}
              >
                <div className="flex items-center gap-2 min-w-0">
                  {tab.loading ? (
                    <RotateCw className="h-3.5 w-3.5 animate-spin text-[#ef4444] shrink-0" />
                  ) : fav ? (
                    <img
                      src={fav}
                      alt=""
                      referrerPolicy="no-referrer"
                      onError={(e) => {
                        e.currentTarget.style.display = 'none';
                      }}
                      className="h-3.5 w-3.5 rounded-xs object-contain shrink-0"
                    />
                  ) : tab.kind === 'search' ? (
                    <Search className="h-3.5 w-3.5 text-sky-500 shrink-0" />
                  ) : (
                    <Compass className="h-3.5 w-3.5 text-[#ef4444] shrink-0" />
                  )}
                  <span className="truncate">{tab.title}</span>
                </div>
                <button
                  type="button"
                  onClick={(e) => handleCloseTab(tab.id, e)}
                  aria-label="タブを閉じる"
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md opacity-60 hover:opacity-100 hover:bg-zinc-200 dark:hover:bg-[#262f42] transition-opacity"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            );
          })}

          <button
            type="button"
            onClick={handleNewTab}
            title="新しいタブ"
            aria-label="新しいタブ"
            className="mb-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[#475569] dark:text-[#94a3b8] hover:bg-white/80 dark:hover:bg-[#1d2333] transition-colors"
          >
            <Plus className="h-4 w-4" />
          </button>
        </div>

        {/* Right Quick Controls */}
        <div className="mb-1 flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={handleOpenAboutBlankStealth}
            title="about:blank ステルスウィンドウで開く"
            className="hidden sm:inline-flex h-7 items-center gap-1.5 rounded-lg border border-zinc-200/80 dark:border-[#262c3d] bg-white/80 dark:bg-[#151b27] px-2.5 text-[11px] font-semibold text-[#334155] dark:text-[#cbd5e1] hover:border-[#ef4444]/50 hover:text-[#ef4444] transition-colors whitespace-nowrap"
          >
            <Shield className="h-3 w-3" />
            <span>about:blank</span>
          </button>

          <button
            type="button"
            onClick={() => setFullscreen((f) => !f)}
            title={fullscreen ? '通常表示へ戻す' : '全画面ブラウザ表示'}
            aria-label={fullscreen ? '通常表示へ戻す' : '全画面ブラウザ表示'}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[#475569] dark:text-[#94a3b8] hover:bg-white/80 dark:hover:bg-[#1d2333] transition-colors"
          >
            {fullscreen ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>

      {/* Row 2: Modern Browser Navigation & Omnibox Toolbar */}
      <div className="flex min-h-[52px] shrink-0 flex-wrap items-center gap-2 border-b border-zinc-200 dark:border-[#1e2330] bg-white dark:bg-[#141924] px-3 py-1.5">
        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            onClick={handleBack}
            disabled={!activeTab || activeTab.kind !== 'web'}
            aria-label="戻る"
            className="flex h-9 w-9 items-center justify-center rounded-lg text-[#475569] dark:text-[#cbd5e1] hover:bg-zinc-100 dark:hover:bg-[#1e2536] disabled:opacity-35 transition-colors"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={handleForward}
            disabled={!activeTab || activeTab.kind !== 'web'}
            aria-label="進む"
            className="flex h-9 w-9 items-center justify-center rounded-lg text-[#475569] dark:text-[#cbd5e1] hover:bg-zinc-100 dark:hover:bg-[#1e2536] disabled:opacity-35 transition-colors"
          >
            <ArrowRight className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={handleReload}
            disabled={!activeTab || activeTab.kind === 'home'}
            aria-label="再読み込み"
            className="flex h-9 w-9 items-center justify-center rounded-lg text-[#475569] dark:text-[#cbd5e1] hover:bg-zinc-100 dark:hover:bg-[#1e2536] disabled:opacity-35 transition-colors"
          >
            <RotateCw className={`h-4 w-4 ${activeTab?.loading ? 'animate-spin text-[#ef4444]' : ''}`} />
          </button>
          <button
            type="button"
            onClick={handleGoHome}
            aria-label="スタートページ"
            className="flex h-9 w-9 items-center justify-center rounded-lg text-[#475569] dark:text-[#cbd5e1] hover:bg-zinc-100 dark:hover:bg-[#1e2536] transition-colors"
          >
            <Home className="h-4 w-4" />
          </button>
        </div>

        {/* Omnibox Input + Autocomplete */}
        <div className="relative flex-1 min-w-[200px]">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleSmartSubmit(addressInput);
            }}
            className="flex h-10 w-full items-center gap-2 rounded-xl border border-zinc-200 dark:border-[#272f42] bg-[#f8fafc] dark:bg-[#0d111a] px-3 focus-within:border-[#ef4444] dark:focus-within:border-[#f97316] transition-colors"
          >
            {activeTab?.kind === 'web' ? (
              <Lock className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            ) : (
              <Search className="h-3.5 w-3.5 text-[#64748b] shrink-0" />
            )}
            <input
              type="text"
              value={addressInput}
              onChange={(e) => {
                const val = e.target.value;
                setAddressInput(val);
                if (!isComposingRef.current) fetchSuggestions(val, 'bar');
              }}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={(e) => {
                isComposingRef.current = false;
                fetchSuggestions(e.currentTarget.value, 'bar');
              }}
              onKeyDown={(e) => {
                if (
                  isComposingRef.current ||
                  !showSuggestions ||
                  suggestionSource !== 'bar' ||
                  suggestions.length === 0
                ) {
                  return;
                }
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setActiveSugIdx((p) => (p + 1) % suggestions.length);
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setActiveSugIdx((p) => (p <= 0 ? suggestions.length - 1 : p - 1));
                } else if (e.key === 'Escape') {
                  setShowSuggestions(false);
                } else if (e.key === 'Enter' && activeSugIdx >= 0 && suggestions[activeSugIdx]) {
                  e.preventDefault();
                  handleSmartSubmit(suggestions[activeSugIdx]);
                }
              }}
              onFocus={() => {
                if (suggestions.length > 0 && suggestionSource === 'bar') setShowSuggestions(true);
              }}
              onBlur={() => window.setTimeout(() => setShowSuggestions(false), 160)}
              placeholder="URL (https://...) または検索ワードを入力してEnter..."
              className="h-full w-full min-w-0 bg-transparent text-[13px] text-[#0f172a] dark:text-[#f8fafc] placeholder:text-[#94a3b8] focus:outline-none"
            />
            {addressInput && (
              <button
                type="button"
                onClick={() => {
                  setAddressInput('');
                  setSuggestions([]);
                }}
                aria-label="アドレスバーをクリア"
                className="flex h-6 w-6 items-center justify-center rounded-md text-[#64748b] hover:text-[#0f172a] dark:hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
            {activeTab?.kind === 'web' && activeTab.url && (
              <button
                type="button"
                onClick={handleToggleBookmark}
                title={isBookmarked ? 'ブックマーク解除' : 'ブックマーク追加'}
                aria-label="ブックマーク"
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md hover:bg-zinc-200/70 dark:hover:bg-[#1e2536]"
              >
                <Star
                  className={`h-3.5 w-3.5 ${
                    isBookmarked ? 'fill-amber-400 text-amber-500' : 'text-[#64748b]'
                  }`}
                />
              </button>
            )}
            <button
              type="submit"
              className="flex h-7 items-center gap-1 rounded-lg bg-[#ef4444] px-3 text-xs font-semibold text-white hover:bg-[#dc2626] transition-colors shrink-0 whitespace-nowrap"
            >
              <span>移動</span>
            </button>
          </form>

          {showSuggestions && suggestionSource === 'bar' && suggestions.length > 0 && (
            <div className="absolute left-0 right-0 top-[calc(100%+6px)] z-50 rounded-xl border border-zinc-200 dark:border-[#272f42] bg-white dark:bg-[#161c29] py-1.5 shadow-2xl">
              {suggestions.map((s, idx) => (
                <button
                  key={`${s}-${idx}`}
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    handleSmartSubmit(s);
                  }}
                  className={`flex min-h-[38px] w-full items-center gap-2.5 px-3.5 text-left text-xs ${
                    idx === activeSugIdx
                      ? 'bg-zinc-100 dark:bg-[#222b3e]'
                      : 'hover:bg-zinc-50 dark:hover:bg-[#1c2435]'
                  }`}
                >
                  <Search className="h-3.5 w-3.5 text-[#64748b] shrink-0" />
                  <span className="truncate">{s}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Engine Mode Switcher + Utility Drawer Toggle */}
        <div className="flex items-center gap-1.5 shrink-0">
          <select
            value={activeTab?.engineMode || defaultEngineMode}
            onChange={(e) => void handleSwitchTabEngine(e.target.value as ProxyEngineMode)}
            aria-label="プロキシエンジン選択"
            className="h-10 rounded-xl border border-zinc-200 dark:border-[#272f42] bg-[#f8fafc] dark:bg-[#0d111a] px-2.5 text-xs font-semibold text-[#0f172a] dark:text-[#e2e8f0] focus:border-[#ef4444] focus:outline-none"
          >
            {ENGINE_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>

          {activeTab?.kind === 'web' && activeTab.url && (
            <button
              type="button"
              onClick={handleInspectActivePage}
              title="ページ構造・メディア抽出"
              className="hidden md:inline-flex h-10 items-center gap-1.5 rounded-xl border border-zinc-200 dark:border-[#272f42] bg-[#f8fafc] dark:bg-[#0d111a] px-3 text-xs font-semibold hover:bg-zinc-100 dark:hover:bg-[#1c2435] transition-colors whitespace-nowrap"
            >
              <FileSearch className="h-3.5 w-3.5 text-sky-500" />
              <span>解析</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setDrawerOpen((d) => !d)}
            title="詳細設定・ノード・タブ偽装"
            aria-label="プロキシ設定を開く"
            className={`flex h-10 items-center gap-1.5 rounded-xl border px-3 text-xs font-semibold transition-colors whitespace-nowrap ${
              drawerOpen
                ? 'border-[#ef4444]/50 bg-[#ef4444]/10 text-[#ef4444]'
                : 'border-zinc-200 dark:border-[#272f42] bg-[#f8fafc] dark:bg-[#0d111a] hover:bg-zinc-100 dark:hover:bg-[#1c2435]'
            }`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">設定</span>
          </button>
        </div>
      </div>

      {/* Fallback Notice Banner (if SW blocked in embedded sandbox) */}
      {activeTab?.fallbackNotice && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/20 bg-amber-500/10 px-4 py-1.5 text-xs text-amber-800 dark:text-amber-300">
          <span>{activeTab.fallbackNotice}</span>
          <button
            type="button"
            onClick={handleOpenAboutBlankStealth}
            className="font-semibold underline underline-offset-2 hover:opacity-80 whitespace-nowrap"
          >
            about:blank でフル互換モードを開く
          </button>
        </div>
      )}

      {/* Main Viewport + Slide-Over Settings Drawer */}
      <div className="relative flex flex-1 min-h-0 overflow-hidden">
        {/* VIEW 1: FRIENDLY MODERN START PAGE */}
        {activeTab?.kind === 'home' && (
          <div className="kuro-scroll flex-1 overflow-y-auto px-4 py-8 sm:px-8 sm:py-12">
            <div className="mx-auto flex max-w-4xl flex-col gap-9">
              {/* Hero Welcome + Center Omnibox */}
              <div className="flex flex-col items-center gap-5 text-center">
                <div className="flex items-center gap-3.5">
                  <svg viewBox="0 0 48 48" className="h-12 w-12 shrink-0" aria-hidden="true">
                    <rect width="48" height="48" rx="14" fill="#ef4444" />
                    <rect x="9" y="26" width="30" height="10" rx="5" fill="#ffffff" />
                    <rect x="7" y="16" width="34" height="11" rx="5.5" fill="#fb923c" />
                    <path d="M11 19.5c5-2 10 2 15 0s9-1.5 11 0" stroke="#fff7ed" strokeWidth="2" fill="none" strokeLinecap="round" />
                    <circle cx="35" cy="11" r="3.5" fill="#38bdf8" />
                  </svg>
                  <div className="text-left">
                    <h1 className="font-display text-3xl sm:text-4xl font-extrabold tracking-tight text-[#0f172a] dark:text-white">
                      寿司<span className="text-[#ef4444]">Proxy</span>
                    </h1>
                    <p className="text-xs text-[#64748b] dark:text-[#94a3b8]">
                      Ultraviolet + Wisp/Bare &amp; ステルス中継デュアルブラウザ
                    </p>
                  </div>
                </div>

                <p className="max-w-xl text-sm leading-relaxed text-[#475569] dark:text-[#94a3b8]">
                  どんなサイトでも、もっと速く、自由に。URLの直接入力もプライバシー検索も、この1画面から快適に開けます。
                </p>

                {/* Search Engine Selector */}
                <div className="flex flex-wrap items-center justify-center gap-1.5 rounded-xl border border-zinc-200 dark:border-[#232734] bg-white dark:bg-[#141924] p-1">
                  {SEARCH_ENGINES.map((eng) => {
                    const active = searchEngine === eng.id;
                    return (
                      <button
                        key={eng.id}
                        type="button"
                        onClick={() => setSearchEngine(eng.id)}
                        className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                          active
                            ? 'bg-[#0f172a] text-white dark:bg-white dark:text-[#0f172a]'
                            : 'text-[#64748b] dark:text-[#94a3b8] hover:text-[#0f172a] dark:hover:text-white'
                        }`}
                      >
                        {eng.label}
                      </button>
                    );
                  })}
                </div>

                {/* Big Friendly Start Search Form */}
                <div className="relative w-full max-w-2xl">
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      handleSmartSubmit(homeQuery);
                    }}
                    className="flex h-14 w-full items-center gap-2 rounded-2xl border border-zinc-300 dark:border-[#2a3142] bg-white dark:bg-[#141924] pl-4 pr-2 shadow-sm focus-within:border-[#ef4444] dark:focus-within:border-[#f97316] transition-colors"
                  >
                    <Search className="h-5 w-5 text-[#64748b] shrink-0" />
                    <input
                      type="text"
                      value={homeQuery}
                      onChange={(e) => {
                        const v = e.target.value;
                        setHomeQuery(v);
                        if (!isComposingRef.current) fetchSuggestions(v, 'home');
                      }}
                      onCompositionStart={() => {
                        isComposingRef.current = true;
                      }}
                      onCompositionEnd={(e) => {
                        isComposingRef.current = false;
                        fetchSuggestions(e.currentTarget.value, 'home');
                      }}
                      onKeyDown={(e) => {
                        if (
                          isComposingRef.current ||
                          !showSuggestions ||
                          suggestionSource !== 'home' ||
                          suggestions.length === 0
                        ) {
                          return;
                        }
                        if (e.key === 'ArrowDown') {
                          e.preventDefault();
                          setActiveSugIdx((p) => (p + 1) % suggestions.length);
                        } else if (e.key === 'ArrowUp') {
                          e.preventDefault();
                          setActiveSugIdx((p) => (p <= 0 ? suggestions.length - 1 : p - 1));
                        } else if (e.key === 'Escape') {
                          setShowSuggestions(false);
                        } else if (e.key === 'Enter' && activeSugIdx >= 0 && suggestions[activeSugIdx]) {
                          e.preventDefault();
                          handleSmartSubmit(suggestions[activeSugIdx]);
                        }
                      }}
                      onFocus={() => {
                        if (suggestions.length > 0 && suggestionSource === 'home') setShowSuggestions(true);
                      }}
                      onBlur={() => window.setTimeout(() => setShowSuggestions(false), 160)}
                      placeholder="URL (例: wikipedia.org) または検索キーワードを入力..."
                      className="h-full w-full min-w-0 bg-transparent text-[15px] text-[#0f172a] dark:text-white placeholder:text-[#94a3b8] focus:outline-none"
                    />
                    {homeQuery && (
                      <button
                        type="button"
                        onClick={() => {
                          setHomeQuery('');
                          setSuggestions([]);
                        }}
                        aria-label="クリア"
                        className="flex h-9 w-9 items-center justify-center rounded-lg text-[#64748b] hover:text-[#0f172a] dark:hover:text-white"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    )}
                    <button
                      type="submit"
                      className="flex h-10 items-center gap-1.5 rounded-xl bg-[#ef4444] px-5 text-sm font-bold text-white hover:bg-[#dc2626] transition-colors shrink-0 whitespace-nowrap"
                    >
                      <span>開く</span>
                      <ChevronRight className="h-4 w-4" />
                    </button>
                  </form>

                  {showSuggestions && suggestionSource === 'home' && suggestions.length > 0 && (
                    <div className="absolute left-0 right-0 top-[calc(100%+8px)] z-40 rounded-2xl border border-zinc-200 dark:border-[#2a3142] bg-white dark:bg-[#161c29] py-2 shadow-2xl text-left">
                      {suggestions.map((s, idx) => (
                        <button
                          key={`hs-${s}-${idx}`}
                          type="button"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            handleSmartSubmit(s);
                          }}
                          className={`flex min-h-[42px] w-full items-center gap-3 px-4 text-sm ${
                            idx === activeSugIdx
                              ? 'bg-zinc-100 dark:bg-[#222b3e]'
                              : 'hover:bg-zinc-50 dark:hover:bg-[#1c2435]'
                          }`}
                        >
                          <Search className="h-4 w-4 text-[#64748b] shrink-0" />
                          <span className="truncate">{s}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* Quiet Capability Summary Line (Zero-pill clean text) */}
                <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-xs text-[#64748b] dark:text-[#94a3b8]">
                  <span>
                    エンジン: <strong className="text-[#0f172a] dark:text-white">{ENGINE_OPTIONS.find((o) => o.id === (activeTab?.engineMode || defaultEngineMode))?.label}</strong>
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    ステルスノード: <strong className="text-[#0f172a] dark:text-white">{serverNumber}号機</strong>
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    UV高速通信: <strong className="text-[#0f172a] dark:text-white">{uvStatus === 'ready' ? 'アクティブ' : uvStatus === 'checking' ? '初期化中' : '中継モード'}</strong>
                  </span>
                </div>
              </div>

              {/* Quick Launch Grid */}
              <section className="flex flex-col gap-3">
                <div className="flex items-center justify-between px-1">
                  <h2 className="text-sm font-bold text-[#0f172a] dark:text-white">
                    よく使うサイトにすぐアクセス
                  </h2>
                  <button
                    type="button"
                    onClick={() => setDirectSearchRedirect((d) => !d)}
                    className="text-xs font-medium text-[#64748b] dark:text-[#94a3b8] hover:text-[#0f172a] dark:hover:text-white"
                  >
                    検索方式: {directSearchRedirect ? '検索エンジンサイトを直接開く' : '高速プライバシー検索結果を表示'}
                  </button>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  {QUICK_LAUNCH_TILES.map((tile) => (
                    <button
                      key={tile.url}
                      type="button"
                      onClick={() => void navigateTabToUrl(activeTab.id, tile.url)}
                      className="group flex items-center gap-3 rounded-xl border border-zinc-200 dark:border-[#232734] bg-white dark:bg-[#141924] p-3.5 text-left hover:border-[#ef4444]/50 dark:hover:border-[#f97316]/50 transition-colors"
                    >
                      <div
                        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-white font-bold text-sm"
                        style={{ backgroundColor: tile.accent }}
                      >
                        <img
                          src={getFaviconSrc(tile.url)}
                          alt=""
                          referrerPolicy="no-referrer"
                          onError={(e) => {
                            e.currentTarget.style.display = 'none';
                          }}
                          className="h-5 w-5 rounded-xs object-contain"
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-bold text-[#0f172a] dark:text-white truncate group-hover:text-[#ef4444] transition-colors">
                          {tile.title}
                        </div>
                        <div className="text-[11px] text-[#64748b] dark:text-[#94a3b8] truncate">
                          {tile.subtitle}
                        </div>
                      </div>
                    </button>
                  ))}
                </div>
              </section>

              {/* Saved Bookmarks */}
              {bookmarks.length > 0 && (
                <section className="flex flex-col gap-3">
                  <div className="flex items-center justify-between px-1">
                    <h2 className="flex items-center gap-1.5 text-sm font-bold text-[#0f172a] dark:text-white">
                      <Bookmark className="h-4 w-4 text-amber-500" />
                      <span>ブックマーク</span>
                    </h2>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                    {bookmarks.map((bm) => (
                      <div
                        key={bm.id}
                        className="flex items-center justify-between gap-2 rounded-xl border border-zinc-200 dark:border-[#232734] bg-white dark:bg-[#141924] px-3.5 py-2.5"
                      >
                        <button
                          type="button"
                          onClick={() => void navigateTabToUrl(activeTab.id, bm.url)}
                          className="flex flex-1 min-w-0 items-center gap-2.5 text-left"
                        >
                          <img
                            src={getFaviconSrc(bm.url)}
                            alt=""
                            referrerPolicy="no-referrer"
                            onError={(e) => {
                              e.currentTarget.style.display = 'none';
                            }}
                            className="h-4 w-4 shrink-0"
                          />
                          <div className="min-w-0">
                            <div className="text-xs font-bold text-[#0f172a] dark:text-white truncate hover:text-[#ef4444]">
                              {bm.title}
                            </div>
                            <div className="font-mono text-[10px] text-[#64748b] truncate">
                              {extractDomainLabel(bm.url)}
                            </div>
                          </div>
                        </button>
                        <button
                          type="button"
                          onClick={() => setBookmarks((prev) => prev.filter((x) => x.id !== bm.id))}
                          aria-label="ブックマーク削除"
                          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[#94a3b8] hover:text-red-500"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* Recent Visits */}
              {recentHistory.length > 0 && (
                <section className="flex flex-col gap-2.5">
                  <div className="flex items-center justify-between px-1">
                    <h2 className="text-xs font-semibold text-[#64748b] dark:text-[#94a3b8]">
                      最近アクセスしたページ
                    </h2>
                    <button
                      type="button"
                      onClick={() => setRecentHistory([])}
                      className="text-[11px] text-[#64748b] hover:text-red-500"
                    >
                      履歴クリア
                    </button>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
                    {recentHistory.slice(0, 8).map((item) => (
                      <button
                        key={item.url}
                        type="button"
                        onClick={() => void navigateTabToUrl(activeTab.id, item.url)}
                        className="flex items-center gap-2.5 rounded-xl border border-zinc-200/80 dark:border-[#202532] bg-white/80 dark:bg-[#121722] px-3 py-2 text-left hover:border-zinc-400 dark:hover:border-[#343c52] transition-colors"
                      >
                        <Globe className="h-3.5 w-3.5 text-[#64748b] shrink-0" />
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-[#0f172a] dark:text-white truncate">
                            {item.title}
                          </div>
                          <div className="font-mono text-[10px] text-[#64748b] truncate">
                            {extractDomainLabel(item.url)}
                          </div>
                        </div>
                      </button>
                    ))}
                  </div>
                </section>
              )}
            </div>
          </div>
        )}

        {/* VIEW 2: PRIVACY SEARCH RESULTS */}
        {activeTab?.kind === 'search' && (
          <div className="kuro-scroll flex-1 overflow-y-auto px-4 py-6 sm:px-8">
            <div className="mx-auto flex max-w-3xl flex-col gap-5">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 dark:border-[#202636] pb-3">
                <div className="flex flex-wrap items-center gap-2 text-xs text-[#64748b] dark:text-[#94a3b8]">
                  <span className="font-bold text-[#0f172a] dark:text-white">
                    「{activeTab.searchQuery}」の検索結果
                  </span>
                  {activeSearchData && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">{activeSearchData.elapsedMs}ms</span>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">{activeSearchData.results.length}件</span>
                    </>
                  )}
                </div>

                {activeTab.searchQuery && (
                  <button
                    type="button"
                    onClick={() => {
                      const eng = SEARCH_ENGINES.find((e) => e.id === searchEngine) || SEARCH_ENGINES[0];
                      void navigateTabToUrl(activeTab.id, eng.directUrl(activeTab.searchQuery!));
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 dark:border-[#262d3f] bg-white dark:bg-[#141924] px-3 py-1.5 text-xs font-semibold hover:border-[#ef4444]/50 transition-colors"
                  >
                    <ExternalLink className="h-3.5 w-3.5 text-[#ef4444]" />
                    <span>{SEARCH_ENGINES.find((e) => e.id === searchEngine)?.label} 本体をプロキシで開く</span>
                  </button>
                )}
              </div>

              {searchLoading && (
                <div className="flex flex-col gap-3">
                  {[0, 1, 2, 3].map((idx) => (
                    <div
                      key={idx}
                      className="rounded-xl border border-zinc-200 dark:border-[#202636] bg-white dark:bg-[#141924] p-4 animate-pulse"
                    >
                      <div className="h-3 w-40 rounded bg-zinc-200 dark:bg-[#232b3d] mb-2.5" />
                      <div className="h-4 w-3/4 rounded bg-zinc-200 dark:bg-[#232b3d] mb-2" />
                      <div className="h-3 w-full rounded bg-zinc-100 dark:bg-[#1d2434]" />
                    </div>
                  ))}
                </div>
              )}

              {searchError && (
                <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-xs text-red-700 dark:text-red-300">
                  {searchError}
                </div>
              )}

              {!searchLoading && activeSearchData && activeSearchData.results.length === 0 && (
                <div className="rounded-xl border border-zinc-200 dark:border-[#202636] bg-white dark:bg-[#141924] p-6 text-center text-sm text-[#64748b]">
                  該当する結果が見つかりませんでした。別のキーワードをお試しください。
                </div>
              )}

              {!searchLoading && activeSearchData && activeSearchData.results.length > 0 && (
                <div className="flex flex-col gap-3">
                  {activeSearchData.results.map((item: ProxySearchResult, idx: number) => (
                    <div
                      key={`${item.url}-${idx}`}
                      role="link"
                      tabIndex={0}
                      onClick={() => void navigateTabToUrl(activeTab.id, item.url)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          void navigateTabToUrl(activeTab.id, item.url);
                        }
                      }}
                      className="flex cursor-pointer flex-col gap-1.5 rounded-xl border border-zinc-200 dark:border-[#202636] bg-white dark:bg-[#141924] p-4 hover:border-[#ef4444]/60 hover:bg-zinc-50/70 dark:hover:bg-[#181f2d] transition-colors"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0 text-[11px] text-[#64748b] dark:text-[#94a3b8]">
                          <img
                            src={getFaviconSrc(item.url)}
                            alt=""
                            referrerPolicy="no-referrer"
                            onError={(e) => {
                              e.currentTarget.style.display = 'none';
                            }}
                            className="h-3.5 w-3.5 shrink-0"
                          />
                          <span className="truncate font-mono">{item.displayUrl || item.url}</span>
                        </div>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleSmartSubmit(item.url, undefined, true);
                          }}
                          className="shrink-0 text-[11px] font-semibold text-sky-600 dark:text-sky-400 hover:underline whitespace-nowrap"
                        >
                          新規タブ
                        </button>
                      </div>

                      <div className="text-left text-base font-bold text-[#1d4ed8] dark:text-[#60a5fa] hover:underline leading-snug">
                        {item.title}
                      </div>

                      {item.snippet && (
                        <p className="text-xs leading-relaxed text-[#475569] dark:text-[#cbd5e1] line-clamp-3">
                          {item.snippet}
                        </p>
                      )}
                    </div>
                  ))}

                  {activeSearchData.hasMore && activeTab.searchQuery && (
                    <div className="flex justify-center pt-2">
                      <button
                        type="button"
                        onClick={() =>
                          void executeSearchInTab(
                            activeTab.id,
                            activeTab.searchQuery!,
                            (activeSearchData.page || 1) + 1,
                          )
                        }
                        className="rounded-xl border border-zinc-200 dark:border-[#272f42] bg-white dark:bg-[#141924] px-5 py-2.5 text-xs font-bold hover:border-[#ef4444]/50 transition-colors"
                      >
                        次のページを読み込む
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {/* VIEW 3: PROXIED WEB VIEWPORTS (Kept mounted per tab for instant tab switching) */}
        {tabs
          .filter((t) => t.kind === 'web' && t.url)
          .map((tab) => {
            const isCurrent = tab.id === activeTab?.id;
            const src = buildIframeSrcForTab(tab);
            return (
              <iframe
                key={`${tab.id}-${tab.engineMode}-${tab.reloadToken}`}
                ref={(el) => {
                  iframeRefs.current[tab.id] = el;
                }}
                src={src}
                title={tab.title || '寿司Proxy ビュー'}
                referrerPolicy="no-referrer"
                allow="fullscreen; autoplay; clipboard-read; clipboard-write; gamepad"
                onLoad={(e) => {
                  let resolvedTitle = tab.title;
                  try {
                    const docTitle = e.currentTarget.contentDocument?.title?.trim();
                    if (docTitle && docTitle.length <= 80 && !/プロキシ接続エラー/.test(docTitle)) {
                      resolvedTitle = docTitle;
                    }
                  } catch {
                    // ignore
                  }
                  updateTab(tab.id, (p) => ({ ...p, loading: false, title: resolvedTitle }));
                }}
                className={`h-full w-full flex-1 border-0 bg-white ${isCurrent ? 'block' : 'hidden'}`}
              />
            );
          })}

        {/* SLIDE-OVER SETTINGS & INSPECTOR DRAWER */}
        {drawerOpen && (
          <aside className="kuro-scroll absolute right-0 top-0 bottom-0 z-30 flex w-full max-w-[340px] flex-col gap-5 overflow-y-auto border-l border-zinc-200 dark:border-[#232734] bg-white dark:bg-[#121722] p-4 shadow-2xl">
            <div className="flex items-center justify-between border-b border-zinc-200 dark:border-[#202636] pb-3">
              <div className="flex items-center gap-2">
                <Zap className="h-4 w-4 text-[#ef4444]" />
                <span className="text-sm font-bold">寿司Proxy コントロール</span>
              </div>
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                aria-label="閉じる"
                className="flex h-8 w-8 items-center justify-center rounded-lg hover:bg-zinc-100 dark:hover:bg-[#1d2434]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Engine Description */}
            <div className="flex flex-col gap-2">
              <span className="text-xs font-bold text-[#64748b] dark:text-[#94a3b8]">通信エンジン</span>
              <div className="flex flex-col gap-1.5">
                {ENGINE_OPTIONS.map((opt) => {
                  const selected = (activeTab?.engineMode || defaultEngineMode) === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => void handleSwitchTabEngine(opt.id)}
                      className={`flex items-start justify-between gap-2 rounded-xl border p-2.5 text-left transition-colors ${
                        selected
                          ? 'border-[#ef4444]/60 bg-[#ef4444]/5 dark:bg-[#ef4444]/10'
                          : 'border-zinc-200 dark:border-[#232734] hover:bg-zinc-50 dark:hover:bg-[#192030]'
                      }`}
                    >
                      <div>
                        <div className="text-xs font-bold">{opt.label}</div>
                        <div className="text-[11px] text-[#64748b] dark:text-[#94a3b8]">{opt.hint}</div>
                      </div>
                      {selected && <Check className="h-4 w-4 text-[#ef4444] shrink-0 mt-0.5" />}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Stealth Node Selection */}
            <div className="flex flex-col gap-2">
              <span className="text-xs font-bold text-[#64748b] dark:text-[#94a3b8]">
                ステルスノード (UA・ヘッダ偽装)
              </span>
              <div className="grid grid-cols-5 gap-1.5">
                {([1, 2, 3, 4, 5] as const).map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setServerNumber(n)}
                    className={`h-9 rounded-lg border font-mono text-xs font-bold transition-colors ${
                      serverNumber === n
                        ? 'border-[#ef4444] bg-[#ef4444] text-white'
                        : 'border-zinc-200 dark:border-[#232734] bg-[#f8fafc] dark:bg-[#0d111a]'
                    }`}
                  >
                    {n}号
                  </button>
                ))}
              </div>
              {servers.find((s) => s.serverNumber === serverNumber) && (
                <p className="text-[11px] text-[#64748b] dark:text-[#94a3b8]">
                  {servers.find((s) => s.serverNumber === serverNumber)?.name} ·{' '}
                  {servers.find((s) => s.serverNumber === serverNumber)?.description}
                </p>
              )}
            </div>

            {/* Tab Cloaker & about:blank */}
            <div className="flex flex-col gap-2">
              <span className="flex items-center gap-1.5 text-xs font-bold text-[#64748b] dark:text-[#94a3b8]">
                <EyeOff className="h-3.5 w-3.5" />
                <span>タブ偽装 (Tab Cloaker)</span>
              </span>
              <div className="grid grid-cols-2 gap-1.5">
                {CLOAK_PRESETS.map((cp) => (
                  <button
                    key={cp.id}
                    type="button"
                    onClick={() => setCloakId(cp.id)}
                    className={`rounded-lg border px-2.5 py-2 text-left text-[11px] font-semibold transition-colors ${
                      cloakId === cp.id
                        ? 'border-sky-500 bg-sky-500/10 text-sky-700 dark:text-sky-300'
                        : 'border-zinc-200 dark:border-[#232734] hover:bg-zinc-50 dark:hover:bg-[#192030]'
                    }`}
                  >
                    {cp.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={handleOpenAboutBlankStealth}
                className="mt-1 flex h-10 items-center justify-center gap-2 rounded-xl bg-[#0f172a] dark:bg-white text-xs font-bold text-white dark:text-[#0f172a] hover:opacity-90"
              >
                <Shield className="h-3.5 w-3.5" />
                <span>about:blank でステルス展開</span>
              </button>
            </div>

            {/* Live Page Inspector Result */}
            {activeTab?.kind === 'web' && activeTab.url && (
              <div className="flex flex-col gap-2.5 border-t border-zinc-200 dark:border-[#202636] pt-3">
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-xs font-bold">
                    <Layers className="h-3.5 w-3.5 text-sky-500" />
                    <span>ページ解析・メディア抽出</span>
                  </span>
                  <button
                    type="button"
                    onClick={handleInspectActivePage}
                    disabled={inspectLoading}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold text-sky-600 dark:text-sky-400 hover:underline"
                  >
                    <RefreshCw className={`h-3 w-3 ${inspectLoading ? 'animate-spin' : ''}`} />
                    <span>{inspectLoading ? '解析中...' : '再解析'}</span>
                  </button>
                </div>

                {inspectData && (
                  <div className="flex flex-col gap-2 text-xs">
                    <div className="flex items-center justify-between font-mono text-[11px] text-[#64748b] tabular-nums">
                      <span>HTTP {inspectData.statusCode}</span>
                      <span>{inspectData.elapsedMs}ms</span>
                      <span>広告除去 {inspectData.adsBlockedCount}</span>
                    </div>

                    {inspectData.extractedMedia && inspectData.extractedMedia.images.length > 0 && (
                      <div className="flex flex-col gap-1.5">
                        <span className="flex items-center gap-1 text-[11px] font-semibold text-[#64748b]">
                          <ImageIcon className="h-3 w-3" />
                          <span>抽出画像 ({inspectData.extractedMedia.images.length})</span>
                        </span>
                        <div className="grid grid-cols-3 gap-1.5">
                          {inspectData.extractedMedia.images.slice(0, 6).map((imgUrl, idx) => (
                            <a
                              key={idx}
                              href={imgUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="overflow-hidden rounded-lg border border-zinc-200 dark:border-[#232734] aspect-square bg-black/20"
                            >
                              <img
                                src={imgUrl}
                                alt=""
                                referrerPolicy="no-referrer"
                                className="h-full w-full object-cover"
                              />
                            </a>
                          ))}
                        </div>
                      </div>
                    )}

                    {inspectData.extractedMedia && inspectData.extractedMedia.videos.length > 0 && (
                      <div className="flex flex-col gap-1">
                        <span className="flex items-center gap-1 text-[11px] font-semibold text-[#64748b]">
                          <Video className="h-3 w-3" />
                          <span>メディア ({inspectData.extractedMedia.videos.length})</span>
                        </span>
                        {inspectData.extractedMedia.videos.slice(0, 3).map((vUrl, idx) => (
                          <a
                            key={idx}
                            href={vUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="truncate font-mono text-[11px] text-sky-600 dark:text-sky-400 hover:underline"
                          >
                            ストリーム #{idx + 1} を開く
                          </a>
                        ))}
                      </div>
                    )}

                    {inspectData.links.length > 0 && (
                      <div className="flex flex-col gap-1">
                        <span className="flex items-center gap-1 text-[11px] font-semibold text-[#64748b]">
                          <Sparkles className="h-3 w-3" />
                          <span>ページ内リンク ({inspectData.links.length})</span>
                        </span>
                        <div className="flex max-h-40 flex-col gap-1 overflow-y-auto kuro-scroll">
                          {inspectData.links.slice(0, 12).map((lk, i) => (
                            <button
                              key={i}
                              type="button"
                              onClick={() => void navigateTabToUrl(activeTab.id, lk.url)}
                              className="truncate text-left text-[11px] text-[#334155] dark:text-[#cbd5e1] hover:text-[#ef4444]"
                            >
                              {lk.text}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </aside>
        )}
      </div>
    </div>
  );
}
