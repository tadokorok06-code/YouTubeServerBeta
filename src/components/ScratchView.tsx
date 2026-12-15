import { useCallback, useEffect, useState } from 'react';
import {
  ArrowLeft,
  Blocks,
  Bookmark,
  CheckCircle2,
  ExternalLink,
  Eye,
  FolderKanban,
  Gamepad2,
  GitFork,
  Globe,
  Heart,
  Info,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Star,
  User,
  UserPlus,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import type {
  ScratchCommentItem,
  ScratchExploreResponse,
  ScratchProjectDetail,
  ScratchProjectItem,
  ScratchStudioDetail,
  ScratchUserDetail,
} from '../types/invidious';
import { formatCompactNumber, probeApi, toProxyImageUrl } from '../lib/api';
import { useAppSettings } from '../lib/appSettings';
import { formatSafeDate } from '../lib/dateFormat';
import { translateTexts } from '../lib/translator';
import { PredictiveSearchInput } from './PredictiveSearchInput';

interface ScratchViewProps {
  externalSearchQuery?: string;
}

type SortMode = 'trending' | 'popular' | 'recent';
type ActiveSubView = 'feed' | 'project' | 'user' | 'studio';
type ScratchPlayerMode = 'proxy' | 'turbowarp' | 'forkphorus';

interface ScratchUsernameCheckResponse {
  ok: boolean;
  username: string;
  status: 'available' | 'taken' | 'invalid' | 'unknown';
  message: string;
}

const QUICK_TAGS = [
  { label: 'すべて', tag: '*' },
  { label: 'ゲーム', tag: 'games' },
  { label: 'アニメ', tag: 'animations' },
  { label: 'アート', tag: 'art' },
  { label: '音楽', tag: 'music' },
  { label: '物語', tag: 'stories' },
  { label: 'チュートリアル', tag: 'tutorials' },
] as const;

const FEATURED_SHORTCUTS = [
  { label: '@griffpatch', type: 'user' as const, value: 'griffpatch' },
  { label: 'スタジオ #199660', type: 'studio' as const, value: '199660' },
  { label: 'Paper Minecraft', type: 'project' as const, value: '10128407' },
] as const;

export function ScratchView({
  externalSearchQuery = '',
}: ScratchViewProps) {
  const [settings] = useAppSettings();

  const [subView, setSubView] = useState<ActiveSubView>('feed');
  const [sortMode, setSortMode] = useState<SortMode>('trending');
  const [activeTag, setActiveTag] = useState<string>('*');
  const [searchInput, setSearchInput] = useState(externalSearchQuery || '');
  const [submittedSearch, setSubmittedSearch] = useState(externalSearchQuery || '');

  // Feed / Search Grid State
  const [items, setItems] = useState<ScratchProjectItem[]>([]);
  const [offset, setOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [feedLoading, setFeedLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [feedError, setFeedError] = useState<string | null>(null);

  // Project Detail + Comments State
  const [selectedProjectId, setSelectedProjectId] = useState<number | null>(null);
  const [projectDetail, setProjectDetail] = useState<ScratchProjectDetail | null>(null);
  const [projectLoading, setProjectLoading] = useState(false);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [embedNonce, setEmbedNonce] = useState(0);
  const [playerMode, setPlayerMode] = useState<ScratchPlayerMode>('proxy');
  const [translatedProjectText, setTranslatedProjectText] = useState<{
    title?: string;
    instructions?: string;
    notesAndCredits?: string;
  } | null>(null);
  const [projectComments, setProjectComments] = useState<ScratchCommentItem[]>([]);
  const [commentsOffset, setCommentsOffset] = useState(0);
  const [commentsHasMore, setCommentsHasMore] = useState(false);
  const [commentsLoading, setCommentsLoading] = useState(false);
  const [commentsLoadingMore, setCommentsLoadingMore] = useState(false);
  const [commentsNote, setCommentsNote] = useState<string | null>(null);
  const [commentsRateLimited, setCommentsRateLimited] = useState(false);
  const [translatedComments, setTranslatedComments] = useState<Record<number, string>>({});
  const [commentReplies, setCommentReplies] = useState<Record<number, ScratchCommentItem[]>>({});
  const [loadingReplyIds, setLoadingReplyIds] = useState<Record<number, boolean>>({});
  const [expandedReplyIds, setExpandedReplyIds] = useState<Record<number, boolean>>({});

  // User Profile View + Load More Projects
  const [userDetail, setUserDetail] = useState<ScratchUserDetail | null>(null);
  const [userOffset, setUserOffset] = useState(0);
  const [userLoading, setUserLoading] = useState(false);
  const [userLoadingMore, setUserLoadingMore] = useState(false);
  const [userError, setUserError] = useState<string | null>(null);

  // Studio Detail View
  const [studioDetail, setStudioDetail] = useState<ScratchStudioDetail | null>(null);
  const [studioOffset, setStudioOffset] = useState(0);
  const [studioLoading, setStudioLoading] = useState(false);
  const [studioLoadingMore, setStudioLoadingMore] = useState(false);
  const [studioError, setStudioError] = useState<string | null>(null);

  // Scratch Username Checker & Official Signup Helper Modal
  const [signupModalOpen, setSignupModalOpen] = useState(false);
  const [checkUsername, setCheckUsername] = useState('');
  const [checkingUsername, setCheckingUsername] = useState(false);
  const [usernameResult, setUsernameResult] = useState<ScratchUsernameCheckResponse | null>(null);

  const [translatedTitles, setTranslatedTitles] = useState<Record<number, string>>({});

  useEffect(() => {
    if (externalSearchQuery.trim()) {
      setSearchInput(externalSearchQuery);
      setSubmittedSearch(externalSearchQuery);
      setSubView('feed');
    }
  }, [externalSearchQuery]);

  const loadFeed = useCallback(
    async (opts: { reset?: boolean; mode?: SortMode; tag?: string; query?: string } = {}) => {
      const reset = opts.reset ?? true;
      const mode = opts.mode ?? sortMode;
      const tag = opts.tag ?? activeTag;
      const q = opts.query ?? submittedSearch;
      const BATCH_SIZE = 36;
      const nextOffset = reset ? 0 : offset + BATCH_SIZE;

      if (reset) {
        setFeedLoading(true);
        setFeedError(null);
      } else {
        setLoadingMore(true);
      }

      try {
        const endpoint = q.trim()
          ? `/api/scratch/search?q=${encodeURIComponent(q.trim())}&offset=${nextOffset}&limit=${BATCH_SIZE}`
          : `/api/scratch/explore?mode=${mode}&q=${encodeURIComponent(tag)}&offset=${nextOffset}&limit=${BATCH_SIZE}`;

        const res = await probeApi<ScratchExploreResponse>(endpoint);
        const incoming = res.data.items || [];
        setItems((prev) =>
          reset
            ? incoming
            : [...prev, ...incoming.filter((p) => !prev.some((existing) => existing.id === p.id))],
        );
        setOffset(nextOffset);
        setHasMore(res.data.hasMore ?? incoming.length >= 6);
      } catch (err) {
        setFeedError(
          err instanceof Error ? err.message : 'Scratch作品の取得に失敗しました',
        );
      } finally {
        setFeedLoading(false);
        setLoadingMore(false);
      }
    },
    [sortMode, activeTag, submittedSearch, offset],
  );

  useEffect(() => {
    loadFeed({ reset: true, mode: sortMode, tag: activeTag, query: submittedSearch });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sortMode, activeTag, submittedSearch]);

  // Optional auto-translation of feed titles
  useEffect(() => {
    if (!settings.autoTranslateEnabled || items.length === 0) {
      setTranslatedTitles({});
      return;
    }
    let cancelled = false;
    const sample = items.slice(0, 36);
    translateTexts(
      sample.map((p) => p.title),
      settings.targetLang,
    ).then((tr) => {
      if (cancelled) return;
      const next: Record<number, string> = {};
      sample.forEach((p, idx) => {
        if (tr[idx] && tr[idx] !== p.title) next[p.id] = tr[idx];
      });
      setTranslatedTitles(next);
    });
    return () => {
      cancelled = true;
    };
  }, [items, settings.autoTranslateEnabled, settings.targetLang]);

  const loadProjectComments = async (projectId: number, reset = true) => {
    const nextOffset = reset ? 0 : commentsOffset + 20;
    if (reset) {
      setCommentsLoading(true);
      setCommentsNote(null);
      setCommentsRateLimited(false);
      setProjectComments([]);
      setTranslatedComments({});
      setCommentReplies({});
      setExpandedReplyIds({});
    } else {
      setCommentsLoadingMore(true);
    }
    try {
      const res = await probeApi<{
        ok: boolean;
        comments: ScratchCommentItem[];
        hasMore: boolean;
        rateLimited?: boolean;
        note?: string;
      }>(`/api/scratch/projects/${projectId}/comments?offset=${nextOffset}&limit=20`);
      const incoming = res.data.comments || [];
      setProjectComments((prev) =>
        reset
          ? incoming
          : [...prev, ...incoming.filter((c) => !prev.some((e) => e.id === c.id))],
      );
      setCommentsOffset(nextOffset);
      setCommentsHasMore(Boolean(res.data.hasMore));
      setCommentsRateLimited(Boolean(res.data.rateLimited));
      if (res.data.note) setCommentsNote(res.data.note);

      if (
        incoming.length > 0 &&
        settings.autoTranslateEnabled &&
        settings.translateComments
      ) {
        const texts = incoming.map((c) => (c.content || '').slice(0, 600));
        translateTexts(texts, settings.targetLang).then((translated) => {
          setTranslatedComments((prev) => {
            const next = { ...prev };
            incoming.forEach((c, idx) => {
              if (translated[idx] && translated[idx] !== c.content) {
                next[c.id] = translated[idx];
              }
            });
            return next;
          });
        });
      }
    } catch {
      if (reset) setProjectComments([]);
      setCommentsHasMore(false);
    } finally {
      setCommentsLoading(false);
      setCommentsLoadingMore(false);
    }
  };

  const toggleCommentReplies = async (commentId: number) => {
    if (expandedReplyIds[commentId]) {
      setExpandedReplyIds((prev) => ({ ...prev, [commentId]: false }));
      return;
    }
    setExpandedReplyIds((prev) => ({ ...prev, [commentId]: true }));
    if (commentReplies[commentId] || !selectedProjectId) return;

    setLoadingReplyIds((prev) => ({ ...prev, [commentId]: true }));
    try {
      const res = await probeApi<{
        ok: boolean;
        replies: ScratchCommentItem[];
      }>(`/api/scratch/projects/${selectedProjectId}/comments/${commentId}/replies`);
      const list = res.data.replies || [];
      setCommentReplies((prev) => ({ ...prev, [commentId]: list }));
      if (list.length > 0 && settings.autoTranslateEnabled && settings.translateComments) {
        translateTexts(
          list.map((r) => (r.content || '').slice(0, 500)),
          settings.targetLang,
        ).then((tr) => {
          setTranslatedComments((prev) => {
            const next = { ...prev };
            list.forEach((r, idx) => {
              if (tr[idx] && tr[idx] !== r.content) next[r.id] = tr[idx];
            });
            return next;
          });
        });
      }
    } catch {
      setCommentReplies((prev) => ({ ...prev, [commentId]: [] }));
    } finally {
      setLoadingReplyIds((prev) => ({ ...prev, [commentId]: false }));
    }
  };

  const openProject = async (projectId: number) => {
    setSelectedProjectId(projectId);
    setSubView('project');
    setProjectLoading(true);
    setProjectError(null);
    setTranslatedProjectText(null);
    setEmbedNonce((n) => n + 1);
    window.scrollTo({ top: 0, behavior: 'smooth' });

    loadProjectComments(projectId, true);

    try {
      const res = await probeApi<{ ok: boolean; project: ScratchProjectDetail }>(
        `/api/scratch/projects/${projectId}`,
      );
      const proj = res.data.project;
      setProjectDetail(proj);

      if (settings.autoTranslateEnabled) {
        const texts = [
          proj.title || '',
          (proj.instructions || '').slice(0, 1200),
          (proj.notesAndCredits || '').slice(0, 1200),
        ];
        translateTexts(texts, settings.targetLang).then(([tTitle, tInst, tNotes]) => {
          setTranslatedProjectText({
            title: tTitle && tTitle !== proj.title ? tTitle : undefined,
            instructions: tInst && tInst !== proj.instructions ? tInst : undefined,
            notesAndCredits: tNotes && tNotes !== proj.notesAndCredits ? tNotes : undefined,
          });
        });
      }
    } catch (err) {
      setProjectDetail(null);
      setProjectError(
        err instanceof Error ? err.message : '作品詳細の読み込みに失敗しました',
      );
    } finally {
      setProjectLoading(false);
    }
  };

  const openUserProfile = async (username: string, reset = true) => {
    const clean = username.replace(/^@/, '').trim();
    if (!clean) return;
    const nextOffset = reset ? 0 : userOffset + 18;
    setSubView('user');
    if (reset) {
      setUserLoading(true);
      setUserError(null);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } else {
      setUserLoadingMore(true);
    }

    try {
      const res = await probeApi<{ ok: boolean; user: ScratchUserDetail }>(
        `/api/scratch/users/${encodeURIComponent(clean)}?offset=${nextOffset}&limit=18`,
      );
      const u = res.data.user;
      setUserDetail((prev) =>
        reset || !prev
          ? u
          : {
              ...u,
              projects: [
                ...prev.projects,
                ...u.projects.filter((p) => !prev.projects.some((ep) => ep.id === p.id)),
              ],
            },
      );
      setUserOffset(nextOffset);
    } catch (err) {
      if (reset) {
        setUserDetail(null);
        setUserError(
          err instanceof Error ? err.message : 'クリエイターページの読み込みに失敗しました',
        );
      }
    } finally {
      setUserLoading(false);
      setUserLoadingMore(false);
    }
  };

  const openStudio = async (studioId: number, reset = true) => {
    const nextOffset = reset ? 0 : studioOffset + 24;
    setSubView('studio');
    if (reset) {
      setStudioLoading(true);
      setStudioError(null);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } else {
      setStudioLoadingMore(true);
    }

    try {
      const res = await probeApi<{ ok: boolean; studio: ScratchStudioDetail }>(
        `/api/scratch/studios/${studioId}?offset=${nextOffset}&limit=24`,
      );
      const st = res.data.studio;
      setStudioDetail((prev) =>
        reset || !prev
          ? st
          : {
              ...st,
              projects: [
                ...prev.projects,
                ...st.projects.filter((p) => !prev.projects.some((ep) => ep.id === p.id)),
              ],
            },
      );
      setStudioOffset(nextOffset);
    } catch (err) {
      setStudioError(
        err instanceof Error ? err.message : 'スタジオの読み込みに失敗しました',
      );
    } finally {
      setStudioLoading(false);
      setStudioLoadingMore(false);
    }
  };

  const submitSmartSearch = (overrideTerm?: string) => {
    const raw = (overrideTerm ?? searchInput).trim();
    if (!raw) {
      setSubmittedSearch('');
      setSubView('feed');
      return;
    }

    // Smart prefix or URL parsing
    const projectUrlMatch = raw.match(/scratch\.mit\.edu\/projects\/(\d+)/i);
    if (projectUrlMatch) {
      openProject(Number(projectUrlMatch[1]));
      return;
    }
    const studioUrlMatch = raw.match(/scratch\.mit\.edu\/studios\/(\d+)/i);
    if (studioUrlMatch) {
      openStudio(Number(studioUrlMatch[1]), true);
      return;
    }
    const userUrlMatch = raw.match(/scratch\.mit\.edu\/users\/([a-zA-Z0-9_-]+)/i);
    if (userUrlMatch) {
      openUserProfile(userUrlMatch[1], true);
      return;
    }
    if (/^\d{5,12}$/.test(raw)) {
      openProject(Number(raw));
      return;
    }
    if (raw.startsWith('@') && raw.length > 1) {
      openUserProfile(raw.slice(1), true);
      return;
    }
    if (/^studio:\s*(\d+)/i.test(raw)) {
      const m = raw.match(/^studio:\s*(\d+)/i);
      if (m) {
        openStudio(Number(m[1]), true);
        return;
      }
    }

    setSearchInput(raw);
    setSubmittedSearch(raw);
    setSubView('feed');
  };

  const handleCheckUsername = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = checkUsername.trim();
    if (!clean) return;
    setCheckingUsername(true);
    setUsernameResult(null);
    try {
      const res = await probeApi<ScratchUsernameCheckResponse>(
        `/api/scratch/check-username/${encodeURIComponent(clean)}`,
      );
      setUsernameResult(res.data);
    } catch (err) {
      setUsernameResult({
        ok: true,
        username: clean,
        status: 'unknown',
        message: err instanceof Error ? err.message : '確認に失敗しました',
      });
    } finally {
      setCheckingUsername(false);
    }
  };

  const renderProjectCard = (proj: ScratchProjectItem) => {
    const thumb = toProxyImageUrl(proj.thumbnailUrl);
    const avatar = proj.author?.avatarUrl ? toProxyImageUrl(proj.author.avatarUrl) : '';
    const displayTitle = translatedTitles[proj.id] || proj.title;
    const rawExcerpt = (proj.instructions || proj.notesAndCredits || proj.description || '')
      .replace(/\s+/g, ' ')
      .trim();

    return (
      <article
        key={proj.id}
        className="group flex flex-col overflow-hidden rounded-2xl border border-zinc-200 dark:border-[#27272e] bg-white dark:bg-[#17171c] hover:border-amber-500/70 transition-all hover:shadow-md"
      >
        <button
          type="button"
          onClick={() => openProject(proj.id)}
          className="relative aspect-[4/3] w-full overflow-hidden bg-zinc-200 dark:bg-[#222229] text-left"
        >
          <img
            src={thumb}
            alt={displayTitle}
            loading="lazy"
            referrerPolicy="no-referrer"
            className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
            onError={(e) => {
              const img = e.currentTarget;
              if (!img.dataset.fallback) {
                img.dataset.fallback = '1';
                img.src = toProxyImageUrl(
                  `https://cdn2.scratch.mit.edu/get_image/project/${proj.id}_480x360.png`,
                );
              }
            }}
          />
          {proj.matchReason && (
            <span className="absolute top-2 left-2 rounded-full bg-amber-500/90 px-2 py-0.5 text-[10px] font-bold text-white shadow-xs">
              {proj.matchReason}
            </span>
          )}
          <span className="absolute bottom-2 right-2 rounded-full bg-black/75 px-2.5 py-0.5 font-mono text-[10px] font-bold text-white backdrop-blur-xs">
            #{proj.id}
          </span>
        </button>

        <div className="flex flex-1 flex-col gap-2 p-3">
          <button
            type="button"
            onClick={() => openProject(proj.id)}
            className="text-left text-sm font-bold text-[#0f0f0f] dark:text-white line-clamp-2 group-hover:text-amber-600 dark:group-hover:text-amber-400 leading-snug"
          >
            {displayTitle}
          </button>

          {rawExcerpt && (
            <p className="text-[11px] leading-relaxed text-[#606060] dark:text-[#9ca3af] line-clamp-2">
              {rawExcerpt}
            </p>
          )}

          <div className="mt-auto flex items-center justify-between gap-2 pt-1">
            <button
              type="button"
              onClick={() => openUserProfile(proj.author.username)}
              className="flex items-center gap-1.5 min-w-0 text-xs text-[#606060] dark:text-[#aaaaaa] hover:text-amber-600 dark:hover:text-amber-400"
            >
              {avatar ? (
                <img
                  src={avatar}
                  alt={proj.author.username}
                  loading="lazy"
                  referrerPolicy="no-referrer"
                  className="h-5 w-5 rounded-full object-cover bg-zinc-200 dark:bg-zinc-800 shrink-0"
                  onError={(e) => {
                    e.currentTarget.style.display = 'none';
                  }}
                />
              ) : (
                <User className="h-4 w-4 shrink-0" />
              )}
              <span className="truncate font-medium">{proj.author.username}</span>
            </button>

            <div className="flex items-center gap-2 text-[11px] font-mono text-[#606060] dark:text-[#9ca3af] tabular-nums shrink-0">
              <span className="flex items-center gap-0.5" title="閲覧数">
                <Eye className="h-3 w-3" />
                {formatCompactNumber(proj.stats.views)}
              </span>
              <span className="flex items-center gap-0.5 text-rose-500" title="好き">
                <Heart className="h-3 w-3" />
                {formatCompactNumber(proj.stats.loves)}
              </span>
            </div>
          </div>
        </div>
      </article>
    );
  };

  return (
    <div className="mx-auto flex max-w-7xl flex-col gap-5 py-2">
      {/* Top Scratch Hub Header & Smart Search */}
      <div className="flex flex-col gap-3 rounded-2xl border border-zinc-200 dark:border-[#27272e] bg-white dark:bg-[#16161a] p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-amber-500/15 text-amber-500">
              <Blocks className="h-6 w-6" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="font-display text-xl sm:text-2xl font-extrabold text-[#0f0f0f] dark:text-white">
                  Scratch Explorer
                </h1>
                <span className="rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
                  <ShieldCheck className="h-3 w-3" />
                  プロキシ・高速再生保護
                </span>
              </div>
              <p className="text-xs text-[#606060] dark:text-[#9ca3af]">
                キーワード検索・作品ID・@ユーザー名・studio:ID・URLに対応（学校の制限環境でも高速再生）
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setSignupModalOpen(true)}
            className="flex min-h-[42px] items-center gap-2 rounded-full bg-amber-500 px-4 text-xs font-bold text-white hover:bg-amber-600 transition-colors shrink-0"
          >
            <UserPlus className="h-4 w-4" />
            <span>Scratch アカウント作成・空き確認</span>
          </button>
        </div>

        {/* Search Form with Real-Time Predictive Suggest + Quick Jump Shortcuts */}
        <div className="flex flex-col gap-2.5">
          <PredictiveSearchInput
            platform="scratch"
            value={searchInput}
            onChange={setSearchInput}
            onSubmit={(term) => submitSmartSearch(term)}
            onClear={() => {
              setSubmittedSearch('');
              setSubView('feed');
            }}
            placeholder="作品名、@ユーザー名、作品ID (例: 10128407)、studio:199660 を入力..."
            submitLabel="検索 / 開く"
            wrapperClassName="relative w-full"
            formClassName="flex h-11 w-full items-center rounded-full border border-zinc-300 dark:border-[#34343c] bg-[#f8f9fa] dark:bg-[#111114] overflow-hidden focus-within:border-amber-500 transition-colors"
            inputClassName="h-full flex-1 min-w-0 bg-transparent pl-4 pr-2 text-sm text-[#0f0f0f] dark:text-white focus:outline-none"
            submitClassName="flex h-full items-center gap-1.5 bg-[#0f0f0f] dark:bg-white px-5 text-xs font-bold text-white dark:text-[#0f0f0f] hover:opacity-90 shrink-0"
          />

          {/* Navigation Sort Tabs, Tags & Featured Jumps */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: 'trending' as const, label: 'トレンド' },
                  { id: 'popular' as const, label: '人気' },
                  { id: 'recent' as const, label: '最新' },
                ] as const
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => {
                    setSubmittedSearch('');
                    setSortMode(m.id);
                    setSubView('feed');
                  }}
                  className={`min-h-[34px] rounded-full px-3.5 text-xs font-semibold transition-colors ${
                    subView === 'feed' && !submittedSearch && sortMode === m.id
                      ? 'bg-amber-500 text-white'
                      : 'bg-[#f2f2f2] dark:bg-[#24242b] text-[#606060] dark:text-[#aaaaaa] hover:text-[#0f0f0f] dark:hover:text-white'
                  }`}
                >
                  {m.label}
                </button>
              ))}

              <span className="mx-1 h-4 w-px bg-zinc-300 dark:bg-[#34343c]" />

              {QUICK_TAGS.map((t) => (
                <button
                  key={t.tag}
                  type="button"
                  onClick={() => {
                    setSubmittedSearch('');
                    setActiveTag(t.tag);
                    setSubView('feed');
                  }}
                  className={`min-h-[34px] rounded-full px-3 text-xs font-medium transition-colors ${
                    subView === 'feed' && !submittedSearch && activeTag === t.tag
                      ? 'bg-[#0f0f0f] text-white dark:bg-white dark:text-[#0f0f0f]'
                      : 'bg-zinc-100 dark:bg-[#1e1e24] text-[#606060] dark:text-[#9ca3af] hover:text-[#0f0f0f] dark:hover:text-white'
                  }`}
                >
                  #{t.label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {FEATURED_SHORTCUTS.map((sc) => (
                <button
                  key={sc.label}
                  type="button"
                  onClick={() => {
                    if (sc.type === 'user') openUserProfile(sc.value);
                    else if (sc.type === 'studio') openStudio(Number(sc.value), true);
                    else openProject(Number(sc.value));
                  }}
                  className="min-h-[32px] rounded-lg border border-zinc-200 dark:border-[#32323a] px-2.5 text-[11px] font-semibold text-amber-600 dark:text-amber-400 hover:bg-amber-500/10"
                >
                  {sc.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* SUBVIEW 1: Browse & Search Feed */}
      {subView === 'feed' && (
        <div className="flex flex-col gap-5">
          {submittedSearch && (
            <div className="flex items-center justify-between px-1 text-xs text-[#606060] dark:text-[#aaaaaa]">
              <span>
                「<strong className="text-[#0f0f0f] dark:text-white">{submittedSearch}</strong>」の検索結果
                ({items.length}件)
              </span>
              <button
                type="button"
                onClick={() => {
                  setSearchInput('');
                  setSubmittedSearch('');
                }}
                className="text-amber-600 dark:text-amber-400 font-semibold hover:underline"
              >
                一覧に戻る
              </button>
            </div>
          )}

          {feedError && (
            <div className="rounded-xl border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/20 p-4 text-sm text-red-700 dark:text-red-400">
              {feedError}
            </div>
          )}

          {feedLoading ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
              {Array.from({ length: 8 }).map((_, idx) => (
                <div
                  key={idx}
                  className="h-64 rounded-2xl bg-zinc-200 dark:bg-[#1c1c22] animate-pulse"
                />
              ))}
            </div>
          ) : items.length === 0 ? (
            <div className="rounded-2xl bg-[#f4f4f6] dark:bg-[#18181d] py-14 text-center text-sm text-[#606060] dark:text-[#aaaaaa]">
              該当する作品が見つかりませんでした。キーワードを変更してお試しください。
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                {items.map((proj) => renderProjectCard(proj))}
              </div>

              {hasMore && (
                <div className="flex justify-center pt-2">
                  <button
                    type="button"
                    disabled={loadingMore}
                    onClick={() => loadFeed({ reset: false })}
                    className="flex min-h-[46px] items-center gap-2 rounded-full border border-zinc-200 dark:border-[#34343c] bg-white dark:bg-[#1c1c22] px-7 text-xs font-bold text-[#0f0f0f] dark:text-white hover:bg-zinc-100 dark:hover:bg-[#272730] disabled:opacity-50"
                  >
                    {loadingMore ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Plus className="h-4 w-4" />
                    )}
                    <span>{loadingMore ? '読み込み中...' : '作品をもっと読み込む'}</span>
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* SUBVIEW 2: Interactive Project Player & Instructions / Notes */}
      {subView === 'project' && (
        <div className="flex flex-col gap-5">
          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={() => setSubView('feed')}
              className="flex min-h-[40px] items-center gap-1.5 rounded-full bg-[#f2f2f2] dark:bg-[#24242b] px-4 text-xs font-semibold hover:bg-[#e5e5e5] dark:hover:bg-[#32323a]"
            >
              <ArrowLeft className="h-4 w-4" />
              <span>作品一覧へ戻る</span>
            </button>

            {projectDetail && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setEmbedNonce((n) => n + 1)}
                  className="flex min-h-[38px] items-center gap-1.5 rounded-full border border-zinc-200 dark:border-[#32323a] px-3.5 text-xs font-semibold hover:bg-zinc-100 dark:hover:bg-[#24242b]"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>プレイヤー再起動</span>
                </button>
                <a
                  href={projectDetail.officialUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex min-h-[38px] items-center gap-1.5 rounded-full bg-amber-500/15 px-3.5 text-xs font-semibold text-amber-600 dark:text-amber-400 hover:bg-amber-500/25"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  <span>公式ページ</span>
                </a>
              </div>
            )}
          </div>

          {projectLoading ? (
            <div className="flex h-[480px] items-center justify-center rounded-2xl border border-zinc-200 dark:border-[#27272e] bg-white dark:bg-[#17171c]">
              <Loader2 className="h-8 w-8 animate-spin text-amber-500" />
            </div>
          ) : projectError || !projectDetail ? (
            <div className="rounded-2xl border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/20 p-6 text-sm text-red-700 dark:text-red-400">
              {projectError || '作品が見つかりませんでした'}
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
              {/* Left: School-Safe Proxy / TurboWarp / Forkphorus Player */}
              <div className="lg:col-span-7 flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-200 dark:border-[#27272e] bg-zinc-50 dark:bg-[#17171c] px-3 py-2 text-xs">
                  <span className="font-semibold text-[#0f0f0f] dark:text-white whitespace-nowrap">
                    再生エンジン:
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setPlayerMode('proxy');
                        setEmbedNonce((n) => n + 1);
                      }}
                      className={`flex min-h-[34px] items-center gap-1.5 rounded-lg px-2.5 font-semibold transition-colors whitespace-nowrap ${
                        playerMode === 'proxy'
                          ? 'bg-emerald-600 text-white'
                          : 'bg-white dark:bg-[#24242b] text-[#0f0f0f] dark:text-[#e4e4e7] border border-zinc-200 dark:border-[#32323a]'
                      }`}
                    >
                      <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                      <span>学校規制回避プロキシ</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setPlayerMode('turbowarp');
                        setEmbedNonce((n) => n + 1);
                      }}
                      className={`flex min-h-[34px] items-center gap-1.5 rounded-lg px-2.5 font-semibold transition-colors whitespace-nowrap ${
                        playerMode === 'turbowarp'
                          ? 'bg-amber-500 text-white'
                          : 'bg-white dark:bg-[#24242b] text-[#0f0f0f] dark:text-[#e4e4e7] border border-zinc-200 dark:border-[#32323a]'
                      }`}
                    >
                      <Zap className="h-3.5 w-3.5 shrink-0" />
                      <span>TurboWarp 直結</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setPlayerMode('forkphorus');
                        setEmbedNonce((n) => n + 1);
                      }}
                      className={`flex min-h-[34px] items-center gap-1.5 rounded-lg px-2.5 font-semibold transition-colors whitespace-nowrap ${
                        playerMode === 'forkphorus'
                          ? 'bg-blue-600 text-white'
                          : 'bg-white dark:bg-[#24242b] text-[#0f0f0f] dark:text-[#e4e4e7] border border-zinc-200 dark:border-[#32323a]'
                      }`}
                    >
                      <Gamepad2 className="h-3.5 w-3.5 shrink-0" />
                      <span>Forkphorus ミラー</span>
                    </button>
                  </div>
                </div>

                <div className="overflow-hidden rounded-2xl border border-zinc-200 dark:border-[#2a2a32] bg-black shadow-md aspect-[485/402]">
                  <iframe
                    key={`${selectedProjectId}-${playerMode}-${embedNonce}`}
                    src={
                      playerMode === 'proxy'
                        ? `/scratch-proxy/${projectDetail.id}/embed#${projectDetail.id}`
                        : playerMode === 'forkphorus'
                          ? `https://forkphorus.github.io/embed.html?id=${projectDetail.id}&auto-start=true`
                          : projectDetail.embedUrl
                    }
                    title={projectDetail.title}
                    allow="autoplay; fullscreen; gamepad; clipboard-read; clipboard-write"
                    allowFullScreen
                    className="h-full w-full border-0 bg-black"
                  />
                </div>

                {/* Title + Author + Stats Bar */}
                <div className="rounded-2xl border border-zinc-200 dark:border-[#27272e] bg-white dark:bg-[#17171c] p-4 flex flex-col gap-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <h2 className="text-lg sm:text-xl font-extrabold text-[#0f0f0f] dark:text-white">
                      {translatedProjectText?.title || projectDetail.title}
                    </h2>
                    {projectDetail.remixParentId && (
                      <button
                        type="button"
                        onClick={() => openProject(projectDetail.remixParentId!)}
                        className="flex items-center gap-1 rounded-full bg-amber-500/15 px-3 py-1 text-xs font-semibold text-amber-600 dark:text-amber-400 hover:bg-amber-500/25"
                      >
                        <GitFork className="h-3.5 w-3.5" />
                        <span>元作品 #{projectDetail.remixParentId} を開く</span>
                      </button>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-zinc-100 dark:border-[#24242b]">
                    <button
                      type="button"
                      onClick={() => openUserProfile(projectDetail.author.username)}
                      className="flex items-center gap-2.5 rounded-full bg-[#f4f4f6] dark:bg-[#23232a] pr-4 pl-1.5 py-1 hover:bg-amber-500/15 transition-colors"
                    >
                      <img
                        src={toProxyImageUrl(
                          projectDetail.author.avatarUrl ||
                            `https://cdn2.scratch.mit.edu/get_image/user/${projectDetail.author.id}_60x60.png`,
                        )}
                        alt={projectDetail.author.username}
                        className="h-8 w-8 rounded-full object-cover bg-zinc-200 dark:bg-zinc-800"
                      />
                      <div className="flex flex-col text-left">
                        <span className="text-xs font-bold text-[#0f0f0f] dark:text-white">
                          {projectDetail.author.username}
                        </span>
                        <span className="text-[10px] text-[#606060] dark:text-[#9ca3af]">
                          プロフィール・他の作品を見る
                        </span>
                      </div>
                    </button>

                    <div className="flex flex-wrap items-center gap-3 text-xs font-mono tabular-nums text-[#606060] dark:text-[#aaaaaa]">
                      <span className="flex items-center gap-1">
                        <Eye className="h-3.5 w-3.5" />
                        {projectDetail.stats.views.toLocaleString()}
                      </span>
                      <span className="flex items-center gap-1 text-rose-500">
                        <Heart className="h-3.5 w-3.5" />
                        {projectDetail.stats.loves.toLocaleString()}
                      </span>
                      <span className="flex items-center gap-1 text-amber-500">
                        <Star className="h-3.5 w-3.5" />
                        {projectDetail.stats.favorites.toLocaleString()}
                      </span>
                      <span className="flex items-center gap-1 text-emerald-500">
                        <GitFork className="h-3.5 w-3.5" />
                        {projectDetail.stats.remixes.toLocaleString()}
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Right: Instructions + Notes & Credits */}
              <div className="lg:col-span-5 flex flex-col gap-4">
                <div className="rounded-2xl border border-zinc-200 dark:border-[#27272e] bg-white dark:bg-[#17171c] p-4 flex flex-col gap-2">
                  <h3 className="flex items-center gap-1.5 text-sm font-bold text-[#0f0f0f] dark:text-white">
                    <Sparkles className="h-4 w-4 text-amber-500" />
                    <span>使い方 (Instructions)</span>
                  </h3>
                  <p className="whitespace-pre-wrap text-xs sm:text-[13px] leading-relaxed text-[#333333] dark:text-[#d4d4d8]">
                    {translatedProjectText?.instructions ||
                      projectDetail.instructions ||
                      '記載がありません。'}
                  </p>
                </div>

                <div className="rounded-2xl border border-zinc-200 dark:border-[#27272e] bg-white dark:bg-[#17171c] p-4 flex flex-col gap-2">
                  <h3 className="flex items-center gap-1.5 text-sm font-bold text-[#0f0f0f] dark:text-white">
                    <Info className="h-4 w-4 text-blue-500" />
                    <span>メモとクレジット (Notes &amp; Credits)</span>
                  </h3>
                  <p className="whitespace-pre-wrap text-xs sm:text-[13px] leading-relaxed text-[#333333] dark:text-[#d4d4d8]">
                    {translatedProjectText?.notesAndCredits ||
                      projectDetail.notesAndCredits ||
                      '記載がありません。'}
                  </p>
                </div>

                {(projectDetail.sharedDate || projectDetail.createdDate) && (
                  <div className="rounded-2xl border border-zinc-200 dark:border-[#27272e] bg-zinc-50 dark:bg-[#141418] p-3.5 text-xs text-[#606060] dark:text-[#9ca3af] flex flex-wrap gap-4">
                    {projectDetail.sharedDate && (
                      <span>共有日: {projectDetail.sharedDate}</span>
                    )}
                    {projectDetail.createdDate && (
                      <span>作成日: {projectDetail.createdDate}</span>
                    )}
                  </div>
                )}

                {/* Scratch Project Comments / Posts Section */}
                <div className="rounded-2xl border border-zinc-200 dark:border-[#27272e] bg-white dark:bg-[#17171c] p-4 flex flex-col gap-3">
                  <div className="flex items-center justify-between">
                    <h3 className="flex items-center gap-1.5 text-sm font-bold text-[#0f0f0f] dark:text-white">
                      <MessageSquare className="h-4 w-4 text-amber-500" />
                      <span>投稿・コメント ({projectComments.length})</span>
                    </h3>
                    <button
                      type="button"
                      onClick={() => selectedProjectId && loadProjectComments(selectedProjectId, true)}
                      className="text-xs text-[#606060] hover:text-[#0f0f0f] dark:text-[#9ca3af] dark:hover:text-white"
                    >
                      再読込
                    </button>
                  </div>

                  {commentsLoading ? (
                    <div className="flex items-center gap-2 py-4 text-xs text-[#606060]">
                      <Loader2 className="h-4 w-4 animate-spin text-amber-500" />
                      <span>コメントを取得中...</span>
                    </div>
                  ) : projectComments.length === 0 ? (
                    <div className="flex flex-col gap-2.5">
                      <p className="text-xs leading-relaxed text-[#606060] dark:text-[#9ca3af]">
                        {commentsNote || '表示できるコメントがありません。'}
                      </p>
                      {selectedProjectId && commentsRateLimited && (
                        <a
                          href={`https://scratch.mit.edu/projects/${selectedProjectId}/`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex min-h-[40px] w-fit items-center gap-1.5 rounded-xl bg-blue-600/15 px-3.5 text-xs font-semibold text-blue-600 dark:text-blue-400 hover:bg-blue-600/25"
                        >
                          <Globe className="h-3.5 w-3.5" />
                          <span>Scratch公式コメントページを開く</span>
                        </a>
                      )}
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2.5 max-h-[380px] overflow-y-auto kuro-scroll pr-1">
                      {projectComments.map((c) => {
                        const replies = commentReplies[c.id] || [];
                        const isExpanded = Boolean(expandedReplyIds[c.id]);
                        const isLoadingRep = Boolean(loadingReplyIds[c.id]);
                        return (
                          <div
                            key={c.id}
                            className="rounded-xl border border-zinc-100 dark:border-[#26262e] bg-zinc-50/60 dark:bg-[#131317] p-3 flex flex-col gap-1.5"
                          >
                            <div className="flex items-center justify-between gap-2 text-[11px]">
                              <button
                                type="button"
                                onClick={() => openUserProfile(c.author.username, true)}
                                className="flex items-center gap-1.5 font-bold text-[#0f0f0f] dark:text-white hover:text-amber-600 dark:hover:text-amber-400"
                              >
                                {c.author.avatarUrl && (
                                  <img
                                    src={toProxyImageUrl(c.author.avatarUrl)}
                                    alt={c.author.username}
                                    className="h-4 w-4 rounded-full object-cover"
                                    onError={(e) => {
                                      e.currentTarget.style.display = 'none';
                                    }}
                                  />
                                )}
                                <span>{c.author.username}</span>
                              </button>
                              {c.createdDate && (
                                <span className="font-mono text-[#606060] dark:text-[#9ca3af] tabular-nums">
                                  {formatSafeDate(c.createdDate)}
                                </span>
                              )}
                            </div>
                            <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-[#333333] dark:text-[#d4d4d8]">
                              {translatedComments[c.id] || c.content}
                            </p>

                            {(c.replyCount || 0) > 0 && (
                              <div className="pt-1">
                                <button
                                  type="button"
                                  onClick={() => toggleCommentReplies(c.id)}
                                  className="text-[11px] font-semibold text-amber-600 dark:text-amber-400 hover:underline"
                                >
                                  {isExpanded
                                    ? '返信を閉じる'
                                    : `返信を表示 (${c.replyCount})`}
                                </button>

                                {isExpanded && (
                                  <div className="mt-2 flex flex-col gap-2 border-l-2 border-amber-500/30 pl-3">
                                    {isLoadingRep ? (
                                      <span className="flex items-center gap-1.5 text-[11px] text-[#606060]">
                                        <Loader2 className="h-3 w-3 animate-spin" />
                                        返信を取得中...
                                      </span>
                                    ) : replies.length === 0 ? (
                                      <span className="text-[11px] text-[#606060] dark:text-[#9ca3af]">
                                        表示できる返信がありません。
                                      </span>
                                    ) : (
                                      replies.map((rep) => (
                                        <div key={rep.id} className="flex flex-col gap-0.5">
                                          <div className="flex items-center justify-between gap-2 text-[10px]">
                                            <button
                                              type="button"
                                              onClick={() => openUserProfile(rep.author.username, true)}
                                              className="font-bold text-[#0f0f0f] dark:text-white hover:text-amber-600 dark:hover:text-amber-400"
                                            >
                                              {rep.author.username}
                                            </button>
                                            {rep.createdDate && (
                                              <span className="font-mono text-[#606060] dark:text-[#9ca3af]">
                                                {formatSafeDate(rep.createdDate)}
                                              </span>
                                            )}
                                          </div>
                                          <p className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-[#444444] dark:text-[#cccccc]">
                                            {translatedComments[rep.id] || rep.content}
                                          </p>
                                        </div>
                                      ))
                                    )}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {commentsHasMore && selectedProjectId && (
                    <button
                      type="button"
                      disabled={commentsLoadingMore}
                      onClick={() => loadProjectComments(selectedProjectId, false)}
                      className="flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl border border-zinc-200 dark:border-[#32323a] bg-[#f8f9fa] dark:bg-[#1c1c22] text-xs font-semibold text-[#0f0f0f] dark:text-white hover:bg-zinc-100 dark:hover:bg-[#25252e] disabled:opacity-50"
                    >
                      {commentsLoadingMore ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Plus className="h-3.5 w-3.5" />
                      )}
                      <span>{commentsLoadingMore ? '読み込み中...' : 'コメントをもっと読み込む'}</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* SUBVIEW 3: Creator Profile Page */}
      {subView === 'user' && (
        <div className="flex flex-col gap-5">
          <button
            type="button"
            onClick={() => setSubView('feed')}
            className="flex min-h-[40px] w-fit items-center gap-1.5 rounded-full bg-[#f2f2f2] dark:bg-[#24242b] px-4 text-xs font-semibold hover:bg-[#e5e5e5] dark:hover:bg-[#32323a]"
          >
            <ArrowLeft className="h-4 w-4" />
            <span>作品一覧へ戻る</span>
          </button>

          {userLoading ? (
            <div className="flex h-64 items-center justify-center rounded-2xl border border-zinc-200 dark:border-[#27272e] bg-white dark:bg-[#17171c]">
              <Loader2 className="h-7 w-7 animate-spin text-amber-500" />
            </div>
          ) : userError || !userDetail ? (
            <div className="rounded-2xl border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/20 p-6 text-sm text-red-700 dark:text-red-400">
              {userError || 'ユーザーページが見つかりませんでした'}
            </div>
          ) : (
            <div className="flex flex-col gap-6">
              <div className="rounded-2xl border border-zinc-200 dark:border-[#27272e] bg-white dark:bg-[#17171c] p-5 flex flex-col gap-4">
                <div className="flex flex-wrap items-center gap-4">
                  <img
                    src={toProxyImageUrl(userDetail.avatarUrl)}
                    alt={userDetail.username}
                    className="h-20 w-20 rounded-2xl object-cover bg-zinc-200 dark:bg-zinc-800 border border-zinc-200 dark:border-[#2e2e36]"
                  />
                  <div className="flex flex-col gap-1">
                    <h2 className="text-2xl font-extrabold text-[#0f0f0f] dark:text-white">
                      {userDetail.username}
                    </h2>
                    <div className="flex flex-wrap items-center gap-3 text-xs text-[#606060] dark:text-[#9ca3af]">
                      {userDetail.country && (
                        <span className="flex items-center gap-1">
                          <Globe className="h-3.5 w-3.5" />
                          {userDetail.country}
                        </span>
                      )}
                      {userDetail.joined && <span>参加日: {userDetail.joined}</span>}
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-zinc-100 dark:border-[#26262e]">
                  <div>
                    <h3 className="text-xs font-bold text-[#606060] dark:text-[#9ca3af] mb-1">
                      私について (About me)
                    </h3>
                    <p className="whitespace-pre-wrap text-xs sm:text-[13px] leading-relaxed text-[#0f0f0f] dark:text-[#e5e5e5]">
                      {userDetail.bio || '自己紹介はまだありません。'}
                    </p>
                  </div>
                  <div>
                    <h3 className="text-xs font-bold text-[#606060] dark:text-[#9ca3af] mb-1">
                      今取り組んでいること (What I&apos;m working on)
                    </h3>
                    <p className="whitespace-pre-wrap text-xs sm:text-[13px] leading-relaxed text-[#0f0f0f] dark:text-[#e5e5e5]">
                      {userDetail.status || 'まだ記載がありません。'}
                    </p>
                  </div>
                </div>

                {userDetail.studioIds.length > 0 && (
                  <div className="flex flex-col gap-2 pt-2 border-t border-zinc-100 dark:border-[#26262e]">
                    <h3 className="flex items-center gap-1.5 text-xs font-bold text-[#606060] dark:text-[#9ca3af]">
                      <FolderKanban className="h-3.5 w-3.5 text-amber-500" />
                      <span>関連スタジオ</span>
                    </h3>
                    <div className="flex flex-wrap gap-2">
                      {userDetail.studioIds.map((sid) => (
                        <button
                          key={sid}
                          type="button"
                          onClick={() => openStudio(sid, true)}
                          className="min-h-[34px] rounded-full bg-amber-500/15 px-3.5 text-xs font-bold text-amber-600 dark:text-amber-400 hover:bg-amber-500/25"
                        >
                          スタジオ #{sid} を開く
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              <div className="flex flex-col gap-3">
                <h3 className="text-base font-bold text-[#0f0f0f] dark:text-white px-1">
                  公開作品 ({userDetail.projects.length})
                </h3>
                {userDetail.projects.length === 0 ? (
                  <p className="text-xs text-[#606060] dark:text-[#9ca3af] px-1">
                    表示できる公開作品が見つかりませんでした。
                  </p>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                    {userDetail.projects.map((p) => renderProjectCard(p))}
                  </div>
                )}

                {userDetail.hasMore && (
                  <div className="flex justify-center pt-2">
                    <button
                      type="button"
                      disabled={userLoadingMore}
                      onClick={() => openUserProfile(userDetail.username, false)}
                      className="flex min-h-[44px] items-center gap-2 rounded-full border border-zinc-200 dark:border-[#34343c] bg-white dark:bg-[#1c1c22] px-6 text-xs font-bold text-[#0f0f0f] dark:text-white hover:bg-zinc-100 dark:hover:bg-[#272730] disabled:opacity-50"
                    >
                      {userLoadingMore ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Plus className="h-4 w-4" />
                      )}
                      <span>{userLoadingMore ? '読み込み中...' : '作品・投稿をもっと読み込む'}</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* SUBVIEW 4: Studio Page */}
      {subView === 'studio' && (
        <div className="flex flex-col gap-5">
          <button
            type="button"
            onClick={() => setSubView('feed')}
            className="flex min-h-[40px] w-fit items-center gap-1.5 rounded-full bg-[#f2f2f2] dark:bg-[#24242b] px-4 text-xs font-semibold hover:bg-[#e5e5e5] dark:hover:bg-[#32323a]"
          >
            <ArrowLeft className="h-4 w-4" />
            <span>作品一覧へ戻る</span>
          </button>

          {studioLoading ? (
            <div className="flex h-64 items-center justify-center rounded-2xl border border-zinc-200 dark:border-[#27272e] bg-white dark:bg-[#17171c]">
              <Loader2 className="h-7 w-7 animate-spin text-amber-500" />
            </div>
          ) : studioError || !studioDetail ? (
            <div className="rounded-2xl border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/20 p-6 text-sm text-red-700 dark:text-red-400">
              {studioError || 'スタジオが見つかりませんでした'}
            </div>
          ) : (
            <div className="flex flex-col gap-5">
              <div className="rounded-2xl border border-zinc-200 dark:border-[#27272e] bg-white dark:bg-[#17171c] p-5 flex flex-col sm:flex-row gap-4">
                {studioDetail.thumbnailUrl && (
                  <img
                    src={toProxyImageUrl(studioDetail.thumbnailUrl)}
                    alt={studioDetail.title}
                    className="h-28 w-44 rounded-xl object-cover bg-zinc-200 dark:bg-zinc-800 shrink-0"
                  />
                )}
                <div className="flex flex-col gap-2 min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-xs font-mono text-amber-600 dark:text-amber-400">
                    <Bookmark className="h-3.5 w-3.5" />
                    <span>スタジオ #{studioDetail.id}</span>
                  </div>
                  <h2 className="text-xl sm:text-2xl font-extrabold text-[#0f0f0f] dark:text-white">
                    {studioDetail.title}
                  </h2>
                  <p className="whitespace-pre-wrap text-xs sm:text-[13px] text-[#606060] dark:text-[#aaaaaa] line-clamp-4">
                    {studioDetail.description || 'スタジオの説明はありません。'}
                  </p>
                  {studioDetail.stats && (
                    <div className="flex flex-wrap gap-4 pt-1 text-xs font-mono text-[#606060] dark:text-[#9ca3af] tabular-nums">
                      <span>作品数: {studioDetail.stats.projects.toLocaleString()}</span>
                      <span>フォロワー: {studioDetail.stats.followers.toLocaleString()}</span>
                      <span>コメント: {studioDetail.stats.comments.toLocaleString()}</span>
                    </div>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                {studioDetail.projects.map((p) => renderProjectCard(p))}
              </div>

              {studioDetail.hasMore && (
                <div className="flex justify-center pt-2">
                  <button
                    type="button"
                    disabled={studioLoadingMore}
                    onClick={() => openStudio(studioDetail.id, false)}
                    className="flex min-h-[46px] items-center gap-2 rounded-full border border-zinc-200 dark:border-[#34343c] bg-white dark:bg-[#1c1c22] px-7 text-xs font-bold text-[#0f0f0f] dark:text-white hover:bg-zinc-100 dark:hover:bg-[#272730] disabled:opacity-50"
                  >
                    {studioLoadingMore ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Plus className="h-4 w-4" />
                    )}
                    <span>{studioLoadingMore ? '読み込み中...' : 'スタジオの作品をもっと読み込む'}</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Official Scratch Account Helper & Live Username Availability Checker Modal */}
      {signupModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
          onClick={() => setSignupModalOpen(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-3xl border border-zinc-200 dark:border-[#2c2c34] bg-white dark:bg-[#18181d] p-6 shadow-2xl flex flex-col gap-4"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-amber-500/15 text-amber-500">
                  <UserPlus className="h-5 w-5" />
                </div>
                <div>
                  <h2 className="text-base font-extrabold text-[#0f0f0f] dark:text-white">
                    Scratch アカウント作成サポート
                  </h2>
                  <p className="text-[11px] text-[#606060] dark:text-[#9ca3af]">
                    ユーザー名の空き状況を事前チェックして公式登録へ進めます
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSignupModalOpen(false)}
                aria-label="閉じる"
                className="flex h-9 w-9 items-center justify-center rounded-full hover:bg-zinc-100 dark:hover:bg-[#27272e]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleCheckUsername} className="flex flex-col gap-3">
              <label className="text-xs font-bold text-[#0f0f0f] dark:text-white">
                希望する Scratch ユーザー名 (半角英数字・-・_)
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={checkUsername}
                  onChange={(e) => setCheckUsername(e.target.value)}
                  placeholder="例: sushi_creator_2026"
                  className="h-11 flex-1 rounded-xl border border-zinc-300 dark:border-[#34343c] bg-[#f8f9fa] dark:bg-[#111114] px-3.5 text-sm text-[#0f0f0f] dark:text-white focus:border-amber-500 focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={checkingUsername || !checkUsername.trim()}
                  className="flex h-11 items-center gap-1.5 rounded-xl bg-amber-500 px-4 text-xs font-bold text-white hover:bg-amber-600 disabled:opacity-50 shrink-0"
                >
                  {checkingUsername ? <Loader2 className="h-4 w-4 animate-spin" /> : '空き確認'}
                </button>
              </div>
            </form>

            {usernameResult && (
              <div
                className={`flex items-start gap-2.5 rounded-xl border p-3.5 text-xs leading-relaxed ${
                  usernameResult.status === 'available'
                    ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                    : usernameResult.status === 'taken' || usernameResult.status === 'invalid'
                      ? 'border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-300'
                      : 'border-zinc-300 dark:border-[#32323a] bg-zinc-50 dark:bg-[#1e1e24] text-[#606060] dark:text-[#aaaaaa]'
                }`}
              >
                {usernameResult.status === 'available' ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
                ) : usernameResult.status === 'taken' || usernameResult.status === 'invalid' ? (
                  <XCircle className="h-4 w-4 shrink-0 mt-0.5" />
                ) : (
                  <Info className="h-4 w-4 shrink-0 mt-0.5" />
                )}
                <span>{usernameResult.message}</span>
              </div>
            )}

            <div className="rounded-xl bg-zinc-50 dark:bg-[#131317] p-3.5 text-[11px] leading-relaxed text-[#606060] dark:text-[#9ca3af]">
              セキュリティ保護（画像認証）のため、実際の新規アカウント登録は Scratch 公式ページ上で完了してください。希望のユーザー名が利用可能か上記ですぐ確認できます。
            </div>

            <a
              href="https://scratch.mit.edu/join"
              target="_blank"
              rel="noopener noreferrer"
              className="flex min-h-[46px] items-center justify-center gap-2 rounded-xl bg-[#0f0f0f] dark:bg-white text-xs font-bold text-white dark:text-[#0f0f0f] hover:opacity-90"
            >
              <span>Scratch 公式 新規登録ページを開く</span>
              <ExternalLink className="h-4 w-4" />
            </a>
          </div>
        </div>
      )}
    </div>
  );
}
