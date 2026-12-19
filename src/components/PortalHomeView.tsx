import { useRef, useState } from 'react';
import {
  Activity,
  ArrowUpRight,
  Blocks,
  BookOpen,
  Check,
  Clapperboard,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  Film,
  Flame,
  Globe,
  Heart,
  Image as ImageIcon,
  Play,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  TrendingUp,
  Tv,
  UserCheck,
  Users,
  X,
} from 'lucide-react';
import type {
  MangaSource,
  SiteStatsResponse,
  SystemVersionResponse,
} from '../types/invidious';
import { probeApi, toProxyImageUrl } from '../lib/api';
import { useFavorites } from '../lib/favorites';
import { getWatchHistory } from '../lib/watchHistory';
import { useRealtimeDeployUrl } from '../lib/deployUrl';

export type PortalDestination =
  | 'explorer'
  | 'shorts'
  | 'trending'
  | 'channel'
  | 'ai'
  | 'proxy'
  | 'pixiv'
  | 'manga'
  | 'adult'
  | 'xranking'
  | 'niconico'
  | 'scratch'
  | 'favorites'
  | 'nodes'
  | 'console';

export type PortalSearchTarget =
  | 'youtube'
  | 'niconico'
  | 'proxy'
  | 'pixiv'
  | 'manga'
  | 'scratch';

interface PortalHomeViewProps {
  onNavigate: (dest: PortalDestination) => void;
  onQuickSearch: (platform: PortalSearchTarget, query: string) => void;
  onSelectYouTubeVideo: (videoId: string) => void;
  onOpenPixivIllust: (illustId: string) => void;
  onOpenManga: (id: string, source: MangaSource) => void;
  onOpenSettings: () => void;
  siteStats?: SiteStatsResponse | null;
  versionInfo?: SystemVersionResponse | null;
  updatingSystem?: boolean;
  systemUpdateMessage?: string | null;
  onTriggerSystemUpdate?: () => void;
}

const DESTINATION_CARDS: {
  id: PortalDestination;
  title: string;
  subtitle: string;
  badgeText?: string;
  accentBg: string;
  accentText: string;
  icon: typeof Play;
}[] = [
  {
    id: 'explorer',
    title: 'YouTube 動画',
    subtitle: '4K高画質再生・自動翻訳・コメント・HLS高速再生',
    accentBg: 'bg-[#ff0033]/10 dark:bg-[#ff0033]/15',
    accentText: 'text-[#ff0033]',
    icon: Play,
  },
  {
    id: 'shorts',
    title: 'YouTube ショート',
    subtitle: '縦型9:16ショート動画 · HLS専用の本家YouTube風プレイヤー',
    accentBg: 'bg-pink-500/10 dark:bg-pink-500/15',
    accentText: 'text-pink-600 dark:text-pink-400',
    icon: Clapperboard,
  },
  {
    id: 'trending',
    title: 'YouTube 急上昇',
    subtitle: '日本・米国・世界各地域の人気急上昇ランキング',
    accentBg: 'bg-orange-500/10 dark:bg-orange-500/15',
    accentText: 'text-orange-600 dark:text-orange-400',
    icon: Flame,
  },
  {
    id: 'ai',
    title: '寿司AI',
    subtitle: 'プロキシ保護通信・図解・比較表・サイト制作までこなす高速AI',
    accentBg: 'bg-purple-500/10 dark:bg-purple-500/15',
    accentText: 'text-purple-600 dark:text-purple-400',
    icon: Sparkles,
  },
  {
    id: 'proxy',
    title: '寿司Proxy',
    subtitle: 'Ultraviolet + Wisp/Bare & ダイレクト中継の超高速・高互換Webブラウザ',
    accentBg: 'bg-rose-500/10 dark:bg-rose-500/15',
    accentText: 'text-rose-600 dark:text-rose-400',
    icon: Globe,
  },
  {
    id: 'pixiv',
    title: 'Pixiv / R-18',
    subtitle: '6系統CDN画像プロキシ切替・高画質ランキング・リアルタイムタグ検索',
    accentBg: 'bg-[#0096fa]/10 dark:bg-[#0096fa]/15',
    accentText: 'text-[#0096fa]',
    icon: ImageIcon,
  },
  {
    id: 'manga',
    title: '漫画リーダー / 漫画Raw',
    subtitle: '全ページプロキシ中継対応 · 漫画Raw・モモンガッ・同人スマート',
    accentBg: 'bg-rose-500/10 dark:bg-rose-500/15',
    accentText: 'text-rose-600 dark:text-rose-400',
    icon: BookOpen,
  },
  {
    id: 'adult',
    title: 'MissAV / Pornhub',
    subtitle: 'HLS高速再生 · 日本語タイトル翻訳・無修正・トレンド検索',
    accentBg: 'bg-red-500/10 dark:bg-red-500/15',
    accentText: 'text-red-600 dark:text-red-400',
    icon: Film,
  },
  {
    id: 'xranking',
    title: 'X 動画保存ランキング',
    subtitle: '直近20件ごとのページ表示 · 24時間/リアルタイム/週間をHLS再生',
    accentBg: 'bg-sky-500/10 dark:bg-sky-500/15',
    accentText: 'text-sky-600 dark:text-sky-400',
    icon: TrendingUp,
  },
  {
    id: 'niconico',
    title: 'ニコニコ動画',
    subtitle: 'Domand HLS再生 · 弾幕コメント・ジャンル別ランキング・キーワード検索',
    accentBg: 'bg-zinc-500/10 dark:bg-zinc-400/15',
    accentText: 'text-zinc-800 dark:text-zinc-200',
    icon: Tv,
  },
  {
    id: 'scratch',
    title: 'Scratch Explorer',
    subtitle: '学校規制回避プロキシ再生・スタジオ＆製作者ページ・コメント＆リプライ対応',
    accentBg: 'bg-amber-500/10 dark:bg-amber-500/15',
    accentText: 'text-amber-600 dark:text-amber-400',
    icon: Blocks,
  },
];

const UTILITY_CARDS: {
  id: PortalDestination;
  title: string;
  subtitle: string;
  icon: typeof Heart;
}[] = [
  {
    id: 'channel',
    title: 'チャンネルビュー',
    subtitle: '登録チャンネルや動画投稿者の一覧・概要を確認',
    icon: Users,
  },
  {
    id: 'favorites',
    title: 'お気に入り・ブックマーク',
    subtitle: '保存した動画・Pixiv・漫画を整理',
    icon: Heart,
  },
  {
    id: 'nodes',
    title: '外部サーバー生存確認',
    subtitle: 'Invidious / Zernio / Piped 等300+ノードと専用サーバー検査',
    icon: Activity,
  },
  {
    id: 'console',
    title: 'API コンソール',
    subtitle: 'エンドポイントのレスポンスJSONを直接検証',
    icon: Code2,
  },
];

const QUICK_PLATFORMS: { id: PortalSearchTarget; label: string; placeholder: string }[] = [
  { id: 'youtube', label: 'YouTube', placeholder: 'YouTube で動画やチャンネルを検索...' },
  { id: 'niconico', label: 'ニコニコ動画', placeholder: 'ニコニコ動画のキーワード・sm動画IDを入力...' },
  { id: 'proxy', label: '寿司Proxy', placeholder: '開きたいURL (https://...) または検索ワードを入力...' },
  { id: 'pixiv', label: 'Pixiv', placeholder: 'Pixiv のタグ・作品名で検索 (例: 初音ミク)' },
  { id: 'manga', label: '漫画', placeholder: '作品名・漫画Raw・サークル名・タグを検索...' },
  { id: 'scratch', label: 'Scratch', placeholder: 'Scratch の作品名・@ユーザー・studio:ID を検索...' },
];

export function PortalHomeView({
  onNavigate,
  onQuickSearch,
  onSelectYouTubeVideo,
  onOpenPixivIllust,
  onOpenManga,
  onOpenSettings,
  siteStats,
  versionInfo,
  updatingSystem = false,
  systemUpdateMessage,
  onTriggerSystemUpdate,
}: PortalHomeViewProps) {
  const favorites = useFavorites();
  const watchHistory = getWatchHistory();

  const [platform, setPlatform] = useState<PortalSearchTarget>('youtube');
  const [query, setQuery] = useState('');
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [showSug, setShowSug] = useState(false);
  const [activeSugIdx, setActiveSugIdx] = useState(-1);
  const [copiedDeploy, setCopiedDeploy] = useState(false);

  const suggestTimerRef = useRef<number | null>(null);
  const isComposingRef = useRef(false);

  const activePlatformMeta =
    QUICK_PLATFORMS.find((p) => p.id === platform) || QUICK_PLATFORMS[0];

  const totalSaved =
    favorites.youtubeVideos.length +
    favorites.youtubeChannels.length +
    favorites.pixivIllusts.length +
    favorites.mangaItems.length;

  const fetchSuggestions = (term: string) => {
    if (suggestTimerRef.current) window.clearTimeout(suggestTimerRef.current);
    const clean = term.trim();
    if (!clean || /^https?:\/\//i.test(clean)) {
      setSuggestions([]);
      setShowSug(false);
      return;
    }
    suggestTimerRef.current = window.setTimeout(async () => {
      try {
        const endpoint = `/api/suggest?platform=${encodeURIComponent(platform)}&q=${encodeURIComponent(clean)}`;
        const res = await probeApi<{ suggestions?: string[] }>(endpoint);
        const list = (res.data.suggestions || []).filter(Boolean).slice(0, 8);
        setSuggestions(list);
        setActiveSugIdx(-1);
        setShowSug(list.length > 0);
      } catch {
        setSuggestions([]);
      }
    }, 110);
  };

  const submitSearch = (override?: string) => {
    const clean = (override ?? query).trim();
    setShowSug(false);
    if (!clean) return;
    onQuickSearch(platform, clean);
  };

  const hasResumeItems =
    watchHistory.length > 0 ||
    favorites.youtubeVideos.length > 0 ||
    favorites.pixivIllusts.length > 0 ||
    favorites.mangaItems.length > 0;

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-8 py-2 sm:py-5">
      {/* Authentic Portal Hero & Multi-Platform Search Hub */}
      <section className="flex flex-col items-center gap-5 rounded-3xl border border-zinc-200/80 dark:border-[#272727] bg-zinc-50/70 dark:bg-[#161616] px-4 py-7 sm:px-8 sm:py-10">
        <div className="flex flex-col items-center gap-2 text-center">
          <div className="flex items-center gap-3">
            <svg viewBox="0 0 34 24" className="h-8 w-11 shrink-0" aria-hidden="true">
              <rect width="34" height="24" rx="7" fill="#ff0033" />
              <rect x="6" y="13.5" width="14" height="5" rx="2.5" fill="#ffffff" />
              <rect x="5" y="9" width="16" height="5.5" rx="2.75" fill="#ff7849" />
              <polygon points="22.5,7.5 22.5,16.5 29.5,12" fill="#ffffff" />
            </svg>
            <h1 className="font-display text-3xl sm:text-4xl font-extrabold tracking-tight text-[#0f0f0f] dark:text-white">
              寿司<span className="text-[#ff0033]">tube</span>
            </h1>
          </div>
          <p className="max-w-xl text-xs sm:text-sm text-[#606060] dark:text-[#aaaaaa]">
            観たいサービスを選ぶか、下の検索バーから各専用ページへそのまま移動できます。すべての画像は安全にプロキシ経由で表示されます。
          </p>
        </div>

        {/* Platform Switcher + Quick Search Bar */}
        <div className="flex w-full max-w-2xl flex-col gap-2.5">
          <div className="flex flex-wrap items-center justify-center gap-1.5">
            {QUICK_PLATFORMS.map((p) => {
              const active = platform === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    setPlatform(p.id);
                    setSuggestions([]);
                  }}
                  className={`min-h-[38px] rounded-full px-4 text-xs font-semibold transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-[#0f0f0f] text-white dark:bg-white dark:text-[#0f0f0f]'
                      : 'bg-white dark:bg-[#242424] text-[#606060] dark:text-[#bbbbbb] border border-zinc-200 dark:border-[#303030] hover:text-[#0f0f0f] dark:hover:text-white'
                  }`}
                >
                  {p.label}
                </button>
              );
            })}
          </div>

          <div className="relative w-full">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                submitSearch();
              }}
              className="flex h-12 sm:h-13 w-full items-center rounded-full border border-zinc-300 dark:border-[#343434] bg-white dark:bg-[#0f0f0f] shadow-xs focus-within:border-blue-500 overflow-hidden"
            >
              <input
                type="text"
                value={query}
                onChange={(e) => {
                  const v = e.target.value;
                  setQuery(v);
                  if (!isComposingRef.current) fetchSuggestions(v);
                }}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={(e) => {
                  isComposingRef.current = false;
                  fetchSuggestions(e.currentTarget.value);
                }}
                onKeyDown={(e) => {
                  if (isComposingRef.current || !showSug || suggestions.length === 0) return;
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setActiveSugIdx((p) => (p + 1) % suggestions.length);
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setActiveSugIdx((p) => (p <= 0 ? suggestions.length - 1 : p - 1));
                  } else if (e.key === 'Escape') {
                    setShowSug(false);
                  } else if (e.key === 'Enter' && activeSugIdx >= 0 && suggestions[activeSugIdx]) {
                    e.preventDefault();
                    submitSearch(suggestions[activeSugIdx]);
                  }
                }}
                onFocus={() => suggestions.length > 0 && setShowSug(true)}
                onBlur={() => window.setTimeout(() => setShowSug(false), 160)}
                placeholder={activePlatformMeta.placeholder}
                className="h-full flex-1 min-w-0 bg-transparent pl-5 pr-2 text-sm text-[#0f0f0f] dark:text-white placeholder:text-[#707070] focus:outline-none"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => {
                    setQuery('');
                    setSuggestions([]);
                  }}
                  aria-label="検索をクリア"
                  className="flex h-11 w-10 shrink-0 items-center justify-center text-[#606060] hover:text-[#0f0f0f] dark:text-[#aaaaaa] dark:hover:text-white"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
              <button
                type="submit"
                className="flex h-full items-center gap-2 bg-[#ff0033] px-5 sm:px-6 text-xs sm:text-sm font-semibold text-white hover:opacity-90 transition-opacity shrink-0"
              >
                <Search className="h-4 w-4" />
                <span>開く / 検索</span>
              </button>
            </form>

            {showSug && suggestions.length > 0 && (
              <div className="absolute left-0 right-0 top-14 z-30 rounded-2xl border border-zinc-200 dark:border-[#303030] bg-white dark:bg-[#202020] py-2 shadow-xl">
                {suggestions.map((s, idx) => (
                  <button
                    key={`${s}-${idx}`}
                    type="button"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      submitSearch(s);
                    }}
                    className={`flex min-h-[44px] w-full items-center gap-3 px-4 py-2 text-left text-sm ${
                      idx === activeSugIdx
                        ? 'bg-[#f2f2f2] dark:bg-[#323232]'
                        : 'hover:bg-[#f2f2f2] dark:hover:bg-[#323232]'
                    }`}
                  >
                    <Search className="h-3.5 w-3.5 text-[#606060] shrink-0" />
                    <span className="truncate">{s}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Real-time Deployed URL Bar */}
        <RealtimeDeployUrlBar />
      </section>

      {/* Primary Destination Launcher Buttons */}
      <section className="flex flex-col gap-4">
        <div className="flex items-center justify-between px-1">
          <h2 className="text-base sm:text-lg font-bold text-[#0f0f0f] dark:text-white">
            サービスを選んでページを開く
          </h2>
          <button
            type="button"
            onClick={onOpenSettings}
            className="flex min-h-[38px] items-center gap-1.5 rounded-full bg-[#f2f2f2] dark:bg-[#222222] px-3.5 text-xs font-medium text-[#0f0f0f] dark:text-[#e5e5e5] hover:bg-[#e5e5e5] dark:hover:bg-[#303030]"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span>自動翻訳・R-18設定</span>
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {DESTINATION_CARDS.map((card) => {
            const Icon = card.icon;
            return (
              <button
                key={card.id}
                type="button"
                onClick={() => onNavigate(card.id)}
                className="group flex min-h-[112px] items-start justify-between gap-4 rounded-2xl border border-zinc-200 dark:border-[#262629] bg-white dark:bg-[#151517] p-5 text-left transition-colors hover:border-zinc-400 dark:hover:border-[#3e3e44]"
              >
                <div className="flex items-start gap-4 min-w-0">
                  <div
                    className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl ${card.accentBg} ${card.accentText}`}
                  >
                    <Icon className="h-6 w-6" />
                  </div>
                  <div className="flex flex-col gap-1 min-w-0">
                    <h3 className="text-base font-bold text-[#0f0f0f] dark:text-white group-hover:text-[#ff0033] transition-colors">
                      {card.title}
                    </h3>
                    <p className="text-xs leading-relaxed text-[#606060] dark:text-[#aaaaaa]">
                      {card.subtitle}
                    </p>
                  </div>
                </div>
                <ArrowUpRight className="h-5 w-5 shrink-0 text-zinc-400 group-hover:text-[#0f0f0f] dark:group-hover:text-white transition-colors" />
              </button>
            );
          })}
        </div>
      </section>

      {/* Secondary Tools & Management Buttons */}
      <section className="flex flex-col gap-3">
        <h2 className="px-1 text-sm font-bold text-[#606060] dark:text-[#aaaaaa]">
          ライブラリ・ツール
        </h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {UTILITY_CARDS.map((card) => {
            const Icon = card.icon;
            return (
              <button
                key={card.id}
                type="button"
                onClick={() => onNavigate(card.id)}
                className="group flex min-h-[78px] items-center gap-3.5 rounded-2xl border border-zinc-200 dark:border-[#262626] bg-white dark:bg-[#151515] p-4 text-left transition-colors hover:border-zinc-400 dark:hover:border-[#404040]"
              >
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#f2f2f2] dark:bg-[#242424] text-[#0f0f0f] dark:text-[#f1f1f1]">
                  <Icon className="h-5 w-5" />
                </div>
                <div className="flex flex-col min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-bold text-[#0f0f0f] dark:text-white truncate">
                      {card.title}
                    </span>
                    {card.id === 'favorites' && totalSaved > 0 && (
                      <span className="font-mono text-xs font-semibold text-[#ff0033] tabular-nums shrink-0">
                        {totalSaved}
                      </span>
                    )}
                  </div>
                  <span className="text-[11px] text-[#606060] dark:text-[#aaaaaa] line-clamp-1">
                    {card.subtitle}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* Quick Resume Strip (Only rendered when user has saved items or watch history) */}
      {hasResumeItems && (
        <section className="flex flex-col gap-3">
          <div className="flex items-center justify-between px-1">
            <h2 className="text-sm font-bold text-[#0f0f0f] dark:text-white">
              最近の視聴・保存アイテムからすぐ開く
            </h2>
            <button
              type="button"
              onClick={() => onNavigate('favorites')}
              className="text-xs font-semibold text-blue-600 dark:text-blue-400 hover:underline"
            >
              すべて見る
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {watchHistory.slice(0, 2).map((h) => (
              <button
                key={`yt-hist-${h.videoId}`}
                type="button"
                onClick={() => onSelectYouTubeVideo(h.videoId)}
                className="flex items-center gap-3 rounded-xl border border-zinc-200 dark:border-[#262626] bg-white dark:bg-[#171717] p-2.5 text-left hover:border-zinc-400 dark:hover:border-[#444444] transition-colors"
              >
                <img
                  src={toProxyImageUrl(`/api/v1/thumbnail/${h.videoId}/hqdefault`)}
                  alt={h.title}
                  loading="lazy"
                  referrerPolicy="no-referrer"
                  className="h-14 w-24 rounded-lg object-cover bg-black shrink-0"
                />
                <div className="flex flex-col min-w-0">
                  <span className="text-[10px] font-semibold text-[#ff0033]">YouTube 履歴</span>
                  <span className="text-xs font-semibold text-[#0f0f0f] dark:text-white line-clamp-2">
                    {h.title}
                  </span>
                </div>
              </button>
            ))}

            {favorites.pixivIllusts.slice(0, 1).map((p) => (
              <button
                key={`pixiv-fav-${p.id}`}
                type="button"
                onClick={() => onOpenPixivIllust(p.id)}
                className="flex items-center gap-3 rounded-xl border border-zinc-200 dark:border-[#262626] bg-white dark:bg-[#171717] p-2.5 text-left hover:border-zinc-400 dark:hover:border-[#444444] transition-colors"
              >
                <img
                  src={toProxyImageUrl(p.thumbUrl)}
                  alt={p.title}
                  loading="lazy"
                  referrerPolicy="no-referrer"
                  className="h-14 w-14 rounded-lg object-cover bg-zinc-200 dark:bg-zinc-800 shrink-0"
                />
                <div className="flex flex-col min-w-0">
                  <span className="text-[10px] font-semibold text-[#0096fa]">Pixiv お気に入り</span>
                  <span className="text-xs font-semibold text-[#0f0f0f] dark:text-white line-clamp-2">
                    {p.title}
                  </span>
                </div>
              </button>
            ))}

            {favorites.mangaItems.slice(0, 1).map((m) => (
              <button
                key={`manga-fav-${m.id}`}
                type="button"
                onClick={() => onOpenManga(m.id, m.source)}
                className="flex items-center gap-3 rounded-xl border border-zinc-200 dark:border-[#262626] bg-white dark:bg-[#171717] p-2.5 text-left hover:border-zinc-400 dark:hover:border-[#444444] transition-colors"
              >
                <img
                  src={toProxyImageUrl(m.coverUrl)}
                  alt={m.title}
                  loading="lazy"
                  referrerPolicy="no-referrer"
                  className="h-14 w-12 rounded-lg object-cover bg-zinc-200 dark:bg-zinc-800 shrink-0"
                />
                <div className="flex flex-col min-w-0">
                  <span className="text-[10px] font-semibold text-rose-600 dark:text-rose-400">
                    漫画 保存済
                  </span>
                  <span className="text-xs font-semibold text-[#0f0f0f] dark:text-white line-clamp-2">
                    {m.title}
                  </span>
                </div>
              </button>
            ))}

          </div>
        </section>
      )}

      {/* Site Overview · GitHub Deploy Guide */}
      <section className="rounded-3xl border border-zinc-200 dark:border-[#27272e] bg-white dark:bg-[#151518] p-5 sm:p-7 flex flex-col gap-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200/80 dark:border-[#24242a] pb-4">
          <div className="flex flex-col gap-1">
            <h2 className="text-base sm:text-lg font-extrabold text-[#0f0f0f] dark:text-white">
              このサイトの概要 · GitHub デプロイ方法
            </h2>
            <p className="text-xs text-[#606060] dark:text-[#9ca3af]">
              YouTube爆速再生・寿司Proxy・Pixiv(R-18)・漫画・Scratch・PeteZahゲーム・寿司AIを統合したマルチツールです。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <a
              href="https://github.com/yaju114514810/YouTubeServerBeta"
              target="_blank"
              rel="noopener noreferrer"
              className="flex min-h-[40px] items-center gap-1.5 rounded-full bg-[#0f0f0f] dark:bg-white px-4 text-xs font-bold text-white dark:text-[#0f0f0f] hover:opacity-90 shrink-0"
            >
              <span>YouTubeServerBeta</span>
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </div>
        </div>

        {/* Live Site Telemetry & Version Updater */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
          <div className="rounded-2xl border border-zinc-200/80 dark:border-[#26262e] bg-zinc-50/70 dark:bg-[#1b1b20] p-3.5 flex items-center justify-between gap-3">
            <div>
              <span className="text-[11px] text-[#606060] dark:text-[#9ca3af] block">総アクセス回数</span>
              <span className="mt-0.5 block font-mono text-base font-extrabold text-[#0f0f0f] dark:text-white tabular-nums">
                {siteStats ? `${siteStats.totalVisits.toLocaleString()} 回` : '計測中...'}
              </span>
            </div>
            <Eye className="h-5 w-5 text-blue-500 shrink-0" />
          </div>

          <div className="rounded-2xl border border-zinc-200/80 dark:border-[#26262e] bg-zinc-50/70 dark:bg-[#1b1b20] p-3.5 flex items-center justify-between gap-3">
            <div>
              <span className="text-[11px] text-[#606060] dark:text-[#9ca3af] block">登録アカウント数</span>
              <span className="mt-0.5 block font-mono text-base font-extrabold text-[#0f0f0f] dark:text-white tabular-nums">
                {siteStats ? `${siteStats.registeredUsers.toLocaleString()} 件` : '計測中...'}
              </span>
            </div>
            <UserCheck className="h-5 w-5 text-purple-500 shrink-0" />
          </div>

          <div className="rounded-2xl border border-emerald-500/25 bg-emerald-500/5 dark:bg-emerald-950/20 p-3.5 flex items-center justify-between gap-3">
            <div>
              <span className="inline-flex items-center gap-1.5 text-[11px] text-emerald-700 dark:text-emerald-300">
                <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse" />
                <span>現在のオンライン人数</span>
              </span>
              <span className="mt-0.5 block font-mono text-base font-extrabold text-emerald-700 dark:text-emerald-300 tabular-nums">
                {siteStats ? `${siteStats.activeUsers.toLocaleString()} 人` : '1 人'}
              </span>
            </div>
            <Activity className="h-5 w-5 text-emerald-500 shrink-0" />
          </div>

          <div className="rounded-2xl border border-zinc-200/80 dark:border-[#26262e] bg-zinc-50/70 dark:bg-[#1b1b20] p-3.5 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <span className="text-[11px] text-[#606060] dark:text-[#9ca3af] block">
                バージョン ({versionInfo?.updateAvailable ? `最新 v${versionInfo.latestVersion}` : '最新'})
              </span>
              <span className="mt-0.5 block font-mono text-base font-extrabold text-[#0f0f0f] dark:text-white tabular-nums">
                v{versionInfo?.version || '2.6.0'}
              </span>
            </div>
            {onTriggerSystemUpdate && (
              <button
                type="button"
                onClick={onTriggerSystemUpdate}
                disabled={updatingSystem}
                className="flex min-h-[34px] items-center gap-1.5 rounded-xl bg-blue-600 px-3 text-[11px] font-bold text-white hover:bg-blue-700 disabled:opacity-50 shrink-0 whitespace-nowrap"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${updatingSystem ? 'animate-spin' : ''}`} />
                <span>{updatingSystem ? '更新中...' : '最新版へ更新'}</span>
              </button>
            )}
          </div>
        </div>

        {systemUpdateMessage && (
          <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-xs font-medium text-emerald-800 dark:text-emerald-300">
            {systemUpdateMessage}
          </div>
        )}

        <div className="rounded-2xl border border-zinc-200/80 dark:border-[#26262e] bg-zinc-50/70 dark:bg-[#1b1b20] p-3.5 min-w-0">
          <span className="text-[11px] text-[#606060] dark:text-[#9ca3af] block">GitHub リポジトリ</span>
          <span className="mt-0.5 block truncate font-mono text-xs font-semibold text-blue-600 dark:text-blue-400">
            yaju114514810/YouTubeServerBeta
          </span>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="rounded-2xl border border-zinc-200 dark:border-[#26262e] bg-[#f8f9fa] dark:bg-[#111115] p-4 flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-bold text-[#0f0f0f] dark:text-white">
                <Terminal className="h-4 w-4 text-[#ff0033]" />
                <span>ローカル / 自前サーバー起動手順</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  const cmd =
                    'git clone https://github.com/yaju114514810/YouTubeServerBeta.git\ncd YouTubeServerBeta\nnpm install\nnpm run build\nnpm start';
                  navigator.clipboard?.writeText(cmd).then(() => {
                    setCopiedDeploy(true);
                    window.setTimeout(() => setCopiedDeploy(false), 1800);
                  });
                }}
                className="flex min-h-[32px] items-center gap-1 rounded-lg border border-zinc-200 dark:border-[#303038] bg-white dark:bg-[#1b1b21] px-2.5 text-[11px] font-semibold hover:bg-zinc-100 dark:hover:bg-[#26262e]"
              >
                {copiedDeploy ? (
                  <>
                    <Check className="h-3 w-3 text-emerald-500" />
                    <span>コピー済</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" />
                    <span>コマンドコピー</span>
                  </>
                )}
              </button>
            </div>
            <pre className="overflow-x-auto rounded-xl bg-[#0f0f13] p-3 font-mono text-[11px] leading-relaxed text-zinc-200">
{`git clone https://github.com/yaju114514810/YouTubeServerBeta.git
cd YouTubeServerBeta
npm install
# 開発起動: npm run dev
# 本番ビルド＆起動:
npm run build && npm start`}
            </pre>
          </div>

          <div className="rounded-2xl border border-zinc-200 dark:border-[#26262e] bg-[#f8f9fa] dark:bg-[#111115] p-4 flex flex-col gap-2 text-xs leading-relaxed text-[#333333] dark:text-[#d4d4d8]">
            <h3 className="font-bold text-[#0f0f0f] dark:text-white">
              クラウド環境での GitHub デプロイ方法 (Render / Railway / VPS)
            </h3>
            <ol className="list-decimal pl-4 space-y-1.5 text-[12px]">
              <li>
                <strong>Render / Railway:</strong> 上記 GitHub リポジトリを連携し、Build Command に{' '}
                <code className="rounded bg-zinc-200/80 dark:bg-[#23232a] px-1.5 py-0.5 font-mono text-[11px]">
                  npm install &amp;&amp; npm run build
                </code>
                、Start Command に{' '}
                <code className="rounded bg-zinc-200/80 dark:bg-[#23232a] px-1.5 py-0.5 font-mono text-[11px]">
                  npm start
                </code>{' '}
                を指定します。
              </li>
              <li>
                <strong>環境変数:</strong>{' '}
                <code className="rounded bg-zinc-200/80 dark:bg-[#23232a] px-1.5 py-0.5 font-mono text-[11px]">
                  PORT=3000
                </code>
                （プラットフォーム自動割り当て時は省略可）。Gemini API 利用時は{' '}
                <code className="rounded bg-zinc-200/80 dark:bg-[#23232a] px-1.5 py-0.5 font-mono text-[11px]">
                  GEMINI_API_KEY
                </code>{' '}
                を追加してください。
              </li>
              <li>
                <strong>アクセス:</strong> デプロイ完了後、発行された URL または{' '}
                <code className="font-mono text-[11px]">http://localhost:3000</code> からすぐ利用できます。
              </li>
            </ol>
          </div>
        </div>
      </section>
    </div>
  );
}

function RealtimeDeployUrlBar() {
  const deployInfo = useRealtimeDeployUrl();
  const [copied, setCopied] = useState(false);

  if (!deployInfo?.deployedUrl) return null;

  const handleCopy = () => {
    navigator.clipboard?.writeText(deployInfo.deployedUrl).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    });
  };

  return (
    <div className="flex w-full max-w-2xl flex-wrap items-center justify-between gap-2 rounded-2xl border border-emerald-500/30 bg-emerald-500/5 dark:bg-emerald-500/10 px-4 py-2.5 text-xs">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span className="inline-flex h-2 w-2 shrink-0 rounded-full bg-emerald-500 animate-pulse" />
        <span className="shrink-0 font-bold text-emerald-700 dark:text-emerald-300">
          {deployInfo.isDeployed ? '公開URL (LIVE)' : '現在のアクセスURL (自動更新)'}
        </span>
        <a
          href={deployInfo.deployedUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="truncate font-mono text-[#0f0f0f] dark:text-white underline-offset-2 hover:underline"
        >
          {deployInfo.deployedUrl}
        </a>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex min-h-[30px] items-center gap-1 rounded-lg border border-zinc-200 dark:border-[#32323a] bg-white dark:bg-[#1a1a1f] px-2.5 text-[11px] font-semibold text-[#0f0f0f] dark:text-white hover:bg-zinc-100 dark:hover:bg-[#24242b]"
        >
          {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
          <span>{copied ? 'コピー済' : 'コピー'}</span>
        </button>
        <a
          href={deployInfo.deployedUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-[30px] items-center gap-1 rounded-lg bg-emerald-600 px-2.5 text-[11px] font-semibold text-white hover:bg-emerald-500"
        >
          <ExternalLink className="h-3 w-3" />
          <span>開く</span>
        </a>
      </div>
    </div>
  );
}

