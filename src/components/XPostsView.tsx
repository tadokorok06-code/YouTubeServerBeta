import React, { useCallback, useEffect, useState } from 'react';
import {
  ArrowLeft,
  BadgeCheck,
  ChevronLeft,
  ChevronRight,
  Clock,
  ExternalLink,
  Flame,
  Heart,
  History,
  Image as ImageIcon,
  Loader2,
  MapPin,
  MessageCircle,
  RefreshCw,
  Repeat2,
  Search,
  Sparkles,
  User,
  X,
} from 'lucide-react';
import type {
  XPostItem,
  XPostSearchMode,
  XPostsSearchResponse,
  XPostsUserResponse,
  XUserProfile,
} from '../types/invidious';
import { formatCompactNumber, nextOpaqueImageFallbackUrl, probeApi } from '../lib/api';
import { postOpaqueTunnelJson } from '../lib/tunnelClient';

const SEARCH_HISTORY_KEY = 'sushitube_xposts_history_v1';

const MODE_TABS: { id: XPostSearchMode; label: string; icon: typeof Flame }[] = [
  { id: 'top', label: '話題', icon: Flame },
  { id: 'latest', label: '最新', icon: Clock },
  { id: 'media', label: '画像・メディア', icon: ImageIcon },
];

const QUICK_TOPICS = ['アニメ', 'ゲーム', 'イラスト', 'ニュース', '猫', '音楽'];

function loadSearchHistory(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(SEARCH_HISTORY_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).slice(0, 8)
      : [];
  } catch {
    return [];
  }
}

function saveSearchHistory(term: string): string[] {
  const clean = term.trim();
  if (!clean) return loadSearchHistory();
  const next = [clean, ...loadSearchHistory().filter((v) => v.toLowerCase() !== clean.toLowerCase())].slice(0, 8);
  try {
    window.localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota errors
  }
  return next;
}

function handleImgError(e: React.SyntheticEvent<HTMLImageElement>) {
  const img = e.currentTarget;
  const current = img.getAttribute('src') || '';
  const fb = nextOpaqueImageFallbackUrl(current);
  if (fb && fb !== current) {
    img.src = fb;
  } else {
    img.style.display = 'none';
  }
}

export function XPostsView() {
  const [queryInput, setQueryInput] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [mode, setMode] = useState<XPostSearchMode>('top');
  const [page, setPage] = useState(1);

  const [posts, setPosts] = useState<XPostItem[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [trends, setTrends] = useState<string[]>([]);
  const [history, setHistory] = useState<string[]>(() => loadSearchHistory());

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchFocused, setSearchFocused] = useState(false);

  // Account Profile View State
  const [activeUser, setActiveUser] = useState<XUserProfile | null>(null);
  const [userPosts, setUserPosts] = useState<XPostItem[]>([]);
  const [userLoading, setUserLoading] = useState(false);
  const [userError, setUserError] = useState<string | null>(null);

  // Image Lightbox State
  const [lightbox, setLightbox] = useState<{
    images: { url: string; type: 'image' | 'video' }[];
    index: number;
    author: string;
    handle: string;
  } | null>(null);

  const fetchPosts = useCallback(async (q: string, m: XPostSearchMode, pg: number) => {
    setLoading(true);
    setError(null);
    try {
      let data: XPostsSearchResponse;
      try {
        data = await postOpaqueTunnelJson<XPostsSearchResponse>(
          'x-posts-search',
          { q, mode: m, page: pg },
          18_000,
        );
      } catch {
        const res = await probeApi<XPostsSearchResponse>(
          `/api/x/posts/search?q=${encodeURIComponent(q)}&mode=${encodeURIComponent(m)}&page=${pg}`,
        );
        data = res.data;
      }
      if (!data?.ok) {
        throw new Error(data?.error || 'X投稿の取得に失敗しました');
      }
      setPosts(Array.isArray(data.posts) ? data.posts : []);
      setTotalCount(Number(data.totalCount || 0));
      if (Array.isArray(data.trends) && data.trends.length > 0) {
        setTrends(data.trends);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'X投稿の取得に失敗しました');
      setPosts([]);
    } finally {
      setLoading(false);
    }
  }, []);

  const openUserProfile = useCallback(async (rawHandle: string) => {
    const clean = rawHandle.replace(/^@+/, '').trim();
    if (!clean) return;
    setUserLoading(true);
    setUserError(null);
    setActiveUser({
      name: clean,
      handle: clean,
      bio: '',
      avatarUrl: '',
      followers: 0,
      following: 0,
      tweets: 0,
      profileUrl: `https://x.com/${encodeURIComponent(clean)}`,
    });
    setUserPosts([]);
    window.scrollTo({ top: 0, behavior: 'smooth' });
    try {
      let data: XPostsUserResponse;
      try {
        data = await postOpaqueTunnelJson<XPostsUserResponse>(
          'x-posts-user',
          { handle: clean },
          18_000,
        );
      } catch {
        const res = await probeApi<XPostsUserResponse>(
          `/api/x/posts/user?handle=${encodeURIComponent(clean)}`,
        );
        data = res.data;
      }
      if (!data?.ok) {
        throw new Error(data?.error || 'アカウント情報の取得に失敗しました');
      }
      setActiveUser(data.profile);
      setUserPosts(Array.isArray(data.posts) ? data.posts : []);
    } catch (err) {
      setUserError(err instanceof Error ? err.message : 'アカウント情報の取得に失敗しました');
    } finally {
      setUserLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!activeUser) {
      void fetchPosts(activeQuery, mode, page);
    }
  }, [activeQuery, mode, page, activeUser, fetchPosts]);

  // Lightbox keyboard navigation
  useEffect(() => {
    if (!lightbox) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setLightbox(null);
      else if (ev.key === 'ArrowRight') {
        setLightbox((prev) =>
          prev && prev.images.length > 1
            ? { ...prev, index: (prev.index + 1) % prev.images.length }
            : prev,
        );
      } else if (ev.key === 'ArrowLeft') {
        setLightbox((prev) =>
          prev && prev.images.length > 1
            ? { ...prev, index: (prev.index - 1 + prev.images.length) % prev.images.length }
            : prev,
        );
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightbox]);

  const executeSearch = useCallback(
    (rawTerm: string) => {
      const clean = rawTerm.trim();
      setSearchFocused(false);
      if (clean.startsWith('@') && /^[A-Za-z0-9_]{1,32}$/.test(clean.slice(1))) {
        setHistory(saveSearchHistory(clean));
        setQueryInput(clean);
        void openUserProfile(clean.slice(1));
        return;
      }
      setActiveUser(null);
      if (clean) setHistory(saveSearchHistory(clean));
      setQueryInput(clean);
      setActiveQuery(clean);
      setPage(1);
    },
    [openUserProfile],
  );

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    executeSearch(queryInput);
  };

  const renderRichText = (text: string) => {
    const tokens = text.split(/(#[A-Za-z0-9_\u3040-\u30FF\u4E00-\u9FFFー]+|@[A-Za-z0-9_]{1,30})/g);
    return tokens.map((tok, i) => {
      if (tok.startsWith('#') && tok.length > 1) {
        return (
          <button
            key={i}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              executeSearch(tok);
            }}
            className="text-sky-600 dark:text-sky-400 hover:underline font-medium break-all text-left"
          >
            {tok}
          </button>
        );
      }
      if (tok.startsWith('@') && tok.length > 1) {
        return (
          <button
            key={i}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void openUserProfile(tok.slice(1));
            }}
            className="text-sky-600 dark:text-sky-400 hover:underline font-medium"
          >
            {tok}
          </button>
        );
      }
      return <span key={i}>{tok}</span>;
    });
  };

  const renderMediaGrid = (post: XPostItem) => {
    if (!post.media || post.media.length === 0) return null;
    const count = post.media.length;
    const gridClass =
      count === 1
        ? 'grid-cols-1'
        : count === 2
          ? 'grid-cols-2'
          : 'grid-cols-2';

    return (
      <div className={`mt-3 grid ${gridClass} gap-1.5 overflow-hidden rounded-2xl border border-zinc-200 dark:border-[#2a2a33]`}>
        {post.media.map((m, idx) => {
          const spanTwo = count === 3 && idx === 0;
          return (
            <button
              key={`${post.id}-m-${idx}`}
              type="button"
              onClick={() =>
                setLightbox({
                  images: post.media,
                  index: idx,
                  author: post.authorName,
                  handle: post.handle,
                })
              }
              className={`group relative overflow-hidden bg-zinc-100 dark:bg-[#0d0d11] ${
                count === 1 ? 'max-h-[440px] aspect-video' : spanTwo ? 'row-span-2 h-full min-h-[220px]' : 'aspect-[4/3]'
              }`}
            >
              <img
                src={m.url}
                alt={`${post.authorName}の投稿画像 ${idx + 1}`}
                loading="lazy"
                referrerPolicy="no-referrer"
                onError={handleImgError}
                className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.02]"
              />
              {m.type === 'video' && (
                <span className="absolute bottom-2 left-2 rounded-md bg-black/75 px-2 py-0.5 text-[10px] font-bold text-white tracking-wide">
                  動画
                </span>
              )}
            </button>
          );
        })}
      </div>
    );
  };

  const renderPostCard = (post: XPostItem) => (
    <article
      key={post.id}
      className="rounded-2xl border border-zinc-200 dark:border-[#26262f] bg-white dark:bg-[#14141a] p-4 transition-colors hover:border-zinc-300 dark:hover:border-[#383846]"
    >
      <div className="flex items-start gap-3">
        <button
          type="button"
          onClick={() => void openUserProfile(post.handle)}
          className="h-11 w-11 shrink-0 overflow-hidden rounded-full bg-zinc-200 dark:bg-[#23232c] flex items-center justify-center ring-1 ring-black/5 dark:ring-white/10"
          aria-label={`@${post.handle}のプロフィールを見る`}
        >
          {post.avatarUrl ? (
            <img
              src={post.avatarUrl}
              alt={post.authorName}
              loading="lazy"
              referrerPolicy="no-referrer"
              onError={handleImgError}
              className="h-full w-full object-cover"
            />
          ) : (
            <User className="h-5 w-5 text-zinc-500" />
          )}
        </button>

        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <button
                  type="button"
                  onClick={() => void openUserProfile(post.handle)}
                  className="text-sm font-bold text-[#0f0f0f] dark:text-white hover:underline truncate max-w-[220px]"
                >
                  {post.authorName}
                </button>
                {post.verified && (
                  <BadgeCheck className="h-4 w-4 shrink-0 text-sky-500" aria-label="認証済み" />
                )}
              </div>
              <div className="flex items-center gap-1.5 text-xs text-[#6b7280] dark:text-[#9ca3af] truncate">
                <button
                  type="button"
                  onClick={() => void openUserProfile(post.handle)}
                  className="hover:text-sky-500 truncate"
                >
                  @{post.handle}
                </button>
                {post.createdLabel && (
                  <>
                    <span>·</span>
                    <span className="shrink-0 tabular-nums">{post.createdLabel}</span>
                  </>
                )}
              </div>
            </div>

            <a
              href={post.tweetUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-400 hover:bg-zinc-100 dark:hover:bg-[#22222b] hover:text-zinc-900 dark:hover:text-white transition-colors"
              title="元のX投稿を開く"
            >
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </div>

          {post.text && (
            <p className="mt-2.5 text-[14px] leading-[1.65] text-[#18181b] dark:text-[#ececf1] whitespace-pre-wrap break-words">
              {renderRichText(post.text)}
            </p>
          )}

          {renderMediaGrid(post)}

          <div className="mt-3 flex items-center justify-between pt-2.5 border-t border-zinc-100 dark:border-[#202028] text-xs text-[#6b7280] dark:text-[#9ca3af] tabular-nums">
            <div className="flex items-center gap-5">
              <span className="inline-flex items-center gap-1.5 hover:text-sky-500 transition-colors">
                <MessageCircle className="h-3.5 w-3.5" />
                {formatCompactNumber(post.replyCount)}
              </span>
              <span className="inline-flex items-center gap-1.5 hover:text-emerald-500 transition-colors">
                <Repeat2 className="h-4 w-4" />
                {formatCompactNumber(post.rtCount)}
              </span>
              <span className="inline-flex items-center gap-1.5 hover:text-rose-500 transition-colors">
                <Heart className="h-3.5 w-3.5" />
                {formatCompactNumber(post.likeCount)}
              </span>
            </div>

            {post.media.length > 0 && (
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-sky-600 dark:text-sky-400">
                <ImageIcon className="h-3 w-3" />
                {post.media.length}枚
              </span>
            )}
          </div>
        </div>
      </div>
    </article>
  );

  const totalPages = Math.max(1, Math.ceil(totalCount / 20));
  const showDropdown = searchFocused && (history.length > 0 || trends.length > 0);

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-5 pb-10">
      {/* Sleek Hero Header + Command Search Bar */}
      <section className="rounded-3xl border border-zinc-200 dark:border-[#26262f] bg-white dark:bg-[#121218] p-4 sm:p-6 shadow-sm">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[#0f0f0f] dark:bg-white text-white dark:text-[#0f0f0f] text-xl font-black shrink-0">
              𝕏
            </div>
            <div>
              <h1 className="font-display text-lg sm:text-xl font-extrabold tracking-tight text-[#0f0f0f] dark:text-white">
                X 投稿ビューア
              </h1>
              <p className="text-xs text-[#606060] dark:text-[#9ca3af]">
                キーワード・#ハッシュタグ・@アカウントで画像付き投稿を検索＆閲覧
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() =>
              activeUser
                ? void openUserProfile(activeUser.handle)
                : void fetchPosts(activeQuery, mode, page)
            }
            disabled={loading || userLoading}
            className="flex h-9 items-center gap-1.5 self-start sm:self-auto rounded-xl border border-zinc-200 dark:border-[#2e2e3a] bg-zinc-50 dark:bg-[#1b1b24] px-3.5 text-xs font-semibold text-[#0f0f0f] dark:text-white hover:bg-zinc-100 dark:hover:bg-[#242430] transition-colors shrink-0"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading || userLoading ? 'animate-spin' : ''}`} />
            <span>更新</span>
          </button>
        </div>

        {/* High-craft Search Bar */}
        <form onSubmit={handleSubmit} className="relative">
          <div className="group flex items-center gap-2 rounded-2xl border border-zinc-300 dark:border-[#30303e] bg-zinc-50/80 dark:bg-[#0b0b10] px-4 py-1.5 transition-all focus-within:border-sky-500 focus-within:ring-2 focus-within:ring-sky-500/20">
            <Search className="h-4.5 w-4.5 shrink-0 text-zinc-400 group-focus-within:text-sky-500 transition-colors" />
            <input
              type="text"
              value={queryInput}
              onChange={(e) => setQueryInput(e.target.value)}
              onFocus={() => setSearchFocused(true)}
              onBlur={() => window.setTimeout(() => setSearchFocused(false), 160)}
              placeholder="キーワード、#タグ、@ユーザーID (例: @NASA) を入力..."
              className="h-10 w-full bg-transparent text-sm text-[#0f0f0f] dark:text-white placeholder:text-zinc-400 focus:outline-none"
            />
            {queryInput && (
              <button
                type="button"
                onClick={() => {
                  setQueryInput('');
                  if (activeQuery) executeSearch('');
                }}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-zinc-400 hover:bg-zinc-200 dark:hover:bg-[#22222e] hover:text-zinc-800 dark:hover:text-white"
                aria-label="クリア"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="submit"
              className="h-9 shrink-0 rounded-xl bg-sky-500 hover:bg-sky-400 px-4 text-xs font-bold text-white transition-colors shadow-xs"
            >
              検索
            </button>
          </div>

          {showDropdown && (
            <div className="absolute left-0 right-0 top-full z-30 mt-2 rounded-2xl border border-zinc-200 dark:border-[#2e2e3a] bg-white dark:bg-[#15151d] p-3 shadow-xl">
              {history.length > 0 && (
                <div className="mb-2.5">
                  <div className="flex items-center gap-1.5 px-2 pb-1.5 text-[11px] font-semibold text-zinc-400">
                    <History className="h-3 w-3" />
                    <span>最近の検索</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5 px-1">
                    {history.map((term) => (
                      <button
                        key={term}
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          executeSearch(term);
                        }}
                        className="rounded-lg bg-zinc-100 dark:bg-[#20202b] px-2.5 py-1 text-xs font-medium text-[#18181b] dark:text-zinc-200 hover:bg-sky-500 hover:text-white transition-colors"
                      >
                        {term}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {trends.length > 0 && (
                <div>
                  <div className="flex items-center gap-1.5 px-2 pb-1.5 text-[11px] font-semibold text-zinc-400">
                    <Sparkles className="h-3 w-3 text-sky-500" />
                    <span>急上昇ワード</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5 px-1">
                    {trends.slice(0, 8).map((tr) => (
                      <button
                        key={tr}
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          executeSearch(tr);
                        }}
                        className="rounded-lg border border-zinc-200 dark:border-[#2f2f3c] px-2.5 py-1 text-xs font-medium text-[#18181b] dark:text-zinc-200 hover:border-sky-500 hover:text-sky-500 transition-colors"
                      >
                        #{tr}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </form>

        {/* Mode Tabs + Quick Chips */}
        {!activeUser && (
          <div className="mt-4 flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex items-center gap-1 rounded-xl bg-zinc-100 dark:bg-[#1b1b24] p-1">
                {MODE_TABS.map((t) => {
                  const Icon = t.icon;
                  const active = mode === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => {
                        setMode(t.id);
                        setPage(1);
                      }}
                      className={`flex h-9 items-center gap-1.5 rounded-lg px-3.5 text-xs font-bold transition-colors whitespace-nowrap ${
                        active
                          ? 'bg-[#0f0f0f] text-white dark:bg-white dark:text-[#0f0f0f] shadow-xs'
                          : 'text-[#52525b] dark:text-[#a1a1aa] hover:text-[#0f0f0f] dark:hover:text-white'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5 shrink-0" />
                      <span>{t.label}</span>
                    </button>
                  );
                })}
              </div>

              {activeQuery && (
                <div className="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                  <span>検索中:</span>
                  <span className="rounded-lg bg-sky-500/10 px-2.5 py-1 font-semibold text-sky-600 dark:text-sky-400">
                    {activeQuery}
                  </span>
                </div>
              )}
            </div>

            <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
              {(trends.length > 0 ? trends.slice(0, 10) : QUICK_TOPICS).map((chip) => {
                const selected = activeQuery === chip;
                return (
                  <button
                    key={chip}
                    type="button"
                    onClick={() => executeSearch(chip)}
                    className={`rounded-lg px-3 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors border ${
                      selected
                        ? 'border-sky-500 bg-sky-500 text-white'
                        : 'border-zinc-200 dark:border-[#2a2a35] bg-zinc-50 dark:bg-[#191922] text-zinc-700 dark:text-zinc-300 hover:border-sky-500/60 hover:text-sky-500'
                    }`}
                  >
                    {chip}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </section>

      {/* Account Profile View */}
      {activeUser ? (
        <section className="flex flex-col gap-4">
          <button
            type="button"
            onClick={() => setActiveUser(null)}
            className="inline-flex w-fit items-center gap-1.5 rounded-xl border border-zinc-200 dark:border-[#2b2b36] bg-white dark:bg-[#15151d] px-3.5 py-2 text-xs font-bold text-[#0f0f0f] dark:text-white hover:bg-zinc-50 dark:hover:bg-[#1f1f2a] transition-colors"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>検索結果に戻る</span>
          </button>

          <div className="overflow-hidden rounded-3xl border border-zinc-200 dark:border-[#26262f] bg-white dark:bg-[#14141a]">
            <div className="relative h-32 sm:h-44 w-full bg-gradient-to-r from-zinc-900 via-sky-950 to-zinc-900">
              {activeUser.bannerUrl && (
                <img
                  src={activeUser.bannerUrl}
                  alt=""
                  referrerPolicy="no-referrer"
                  onError={handleImgError}
                  className="h-full w-full object-cover"
                />
              )}
            </div>

            <div className="px-5 pb-5">
              <div className="relative -mt-12 flex items-end justify-between gap-3">
                <div className="h-24 w-24 overflow-hidden rounded-full border-4 border-white dark:border-[#14141a] bg-zinc-200 dark:bg-[#23232c] flex items-center justify-center shrink-0">
                  {activeUser.avatarUrl ? (
                    <img
                      src={activeUser.avatarUrl}
                      alt={activeUser.name}
                      referrerPolicy="no-referrer"
                      onError={handleImgError}
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <User className="h-10 w-10 text-zinc-500" />
                  )}
                </div>

                <a
                  href={activeUser.profileUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mb-1 inline-flex items-center gap-1.5 rounded-xl bg-[#0f0f0f] dark:bg-white px-4 py-2 text-xs font-bold text-white dark:text-[#0f0f0f] hover:opacity-90 transition-opacity"
                >
                  <span>Xで開く</span>
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              </div>

              <div className="mt-3">
                <div className="flex items-center gap-1.5">
                  <h2 className="text-lg sm:text-xl font-extrabold text-[#0f0f0f] dark:text-white">
                    {activeUser.name}
                  </h2>
                  {activeUser.verified && <BadgeCheck className="h-5 w-5 text-sky-500" />}
                </div>
                <p className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
                  @{activeUser.handle}
                </p>

                {activeUser.bio && (
                  <p className="mt-3 text-sm leading-relaxed text-[#18181b] dark:text-[#e4e4e7] whitespace-pre-wrap break-words">
                    {renderRichText(activeUser.bio)}
                  </p>
                )}

                <div className="mt-3 flex flex-wrap items-center gap-4 text-xs text-zinc-500 dark:text-zinc-400 tabular-nums">
                  {activeUser.location && (
                    <span className="inline-flex items-center gap-1">
                      <MapPin className="h-3.5 w-3.5" />
                      {activeUser.location}
                    </span>
                  )}
                  {activeUser.following > 0 && (
                    <span>
                      <strong className="text-[#0f0f0f] dark:text-white">
                        {formatCompactNumber(activeUser.following)}
                      </strong>{' '}
                      フォロー
                    </span>
                  )}
                  {activeUser.followers > 0 && (
                    <span>
                      <strong className="text-[#0f0f0f] dark:text-white">
                        {formatCompactNumber(activeUser.followers)}
                      </strong>{' '}
                      フォロワー
                    </span>
                  )}
                  {activeUser.tweets > 0 && (
                    <span>
                      <strong className="text-[#0f0f0f] dark:text-white">
                        {formatCompactNumber(activeUser.tweets)}
                      </strong>{' '}
                      投稿
                    </span>
                  )}
                </div>
              </div>
            </div>
          </div>

          {userLoading ? (
            <div className="flex flex-col items-center justify-center gap-2 py-14 text-zinc-500">
              <Loader2 className="h-6 w-6 animate-spin text-sky-500" />
              <span className="text-xs font-medium">投稿を読み込んでいます...</span>
            </div>
          ) : userError ? (
            <div className="rounded-2xl border border-rose-500/30 bg-rose-500/10 p-4 text-xs text-rose-600 dark:text-rose-400">
              {userError}
            </div>
          ) : userPosts.length > 0 ? (
            <div className="grid grid-cols-1 gap-3">{userPosts.map(renderPostCard)}</div>
          ) : (
            <div className="rounded-2xl border border-zinc-200 dark:border-[#26262f] bg-white dark:bg-[#14141a] p-10 text-center text-xs text-zinc-500 dark:text-zinc-400">
              直近の公開投稿は見つかりませんでした。
            </div>
          )}
        </section>
      ) : (
        /* Feed Grid */
        <section className="flex flex-col gap-4">
          {loading ? (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
              {Array.from({ length: 6 }).map((_, i) => (
                <div
                  key={i}
                  className="h-44 animate-pulse rounded-2xl border border-zinc-200 dark:border-[#24242d] bg-zinc-100 dark:bg-[#15151c]"
                />
              ))}
            </div>
          ) : error ? (
            <div className="rounded-2xl border border-rose-500/30 bg-rose-500/10 p-5 text-center text-sm text-rose-600 dark:text-rose-400">
              {error}
            </div>
          ) : posts.length === 0 ? (
            <div className="rounded-2xl border border-zinc-200 dark:border-[#26262f] bg-white dark:bg-[#14141a] p-12 text-center">
              <p className="text-sm font-bold text-[#0f0f0f] dark:text-white">
                該当する投稿が見つかりませんでした
              </p>
              <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
                別のキーワードや「話題 / 最新」タブをお試しください。
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5 items-start">
              {posts.map(renderPostCard)}
            </div>
          )}

          {!loading && totalPages > 1 && (
            <div className="flex items-center justify-center gap-3 pt-2">
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => {
                  setPage((p) => Math.max(1, p - 1));
                  window.scrollTo({ top: 0, behavior: 'smooth' });
                }}
                className="flex h-9 items-center gap-1 rounded-xl border border-zinc-200 dark:border-[#2e2e3a] bg-white dark:bg-[#15151d] px-3.5 text-xs font-bold disabled:opacity-40"
              >
                <ChevronLeft className="h-4 w-4" />
                <span>前へ</span>
              </button>
              <span className="text-xs font-semibold text-zinc-500 tabular-nums">
                {page} / {totalPages}
              </span>
              <button
                type="button"
                disabled={page >= totalPages}
                onClick={() => {
                  setPage((p) => Math.min(totalPages, p + 1));
                  window.scrollTo({ top: 0, behavior: 'smooth' });
                }}
                className="flex h-9 items-center gap-1 rounded-xl border border-zinc-200 dark:border-[#2e2e3a] bg-white dark:bg-[#15151d] px-3.5 text-xs font-bold disabled:opacity-40"
              >
                <span>次へ</span>
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          )}
        </section>
      )}

      {/* Fullscreen Image Lightbox */}
      {lightbox && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/90 p-4 backdrop-blur-xs"
          onClick={() => setLightbox(null)}
        >
          <button
            type="button"
            onClick={() => setLightbox(null)}
            className="absolute right-4 top-4 flex h-10 w-10 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"
            aria-label="閉じる"
          >
            <X className="h-5 w-5" />
          </button>

          {lightbox.images.length > 1 && (
            <>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setLightbox((prev) =>
                    prev
                      ? { ...prev, index: (prev.index - 1 + prev.images.length) % prev.images.length }
                      : prev,
                  );
                }}
                className="absolute left-4 flex h-11 w-11 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"
                aria-label="前の画像"
              >
                <ChevronLeft className="h-6 w-6" />
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setLightbox((prev) =>
                    prev ? { ...prev, index: (prev.index + 1) % prev.images.length } : prev,
                  );
                }}
                className="absolute right-4 flex h-11 w-11 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"
                aria-label="次の画像"
              >
                <ChevronRight className="h-6 w-6" />
              </button>
            </>
          )}

          <div
            className="flex max-h-[90vh] max-w-[92vw] flex-col items-center gap-3"
            onClick={(e) => e.stopPropagation()}
          >
            <img
              src={lightbox.images[lightbox.index]?.url}
              alt=""
              referrerPolicy="no-referrer"
              className="max-h-[82vh] max-w-full rounded-xl object-contain"
            />
            <div className="flex items-center gap-3 text-xs text-zinc-300">
              <span className="font-bold text-white">{lightbox.author}</span>
              <span>@{lightbox.handle}</span>
              {lightbox.images.length > 1 && (
                <span className="tabular-nums">
                  {lightbox.index + 1} / {lightbox.images.length}
                </span>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
