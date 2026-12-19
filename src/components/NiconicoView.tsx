import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type Hls from 'hls.js';
import {
  ChevronLeft,
  ChevronRight,
  Eye,
  Flame,
  Heart,
  Loader2,
  Maximize2,
  MessageSquare,
  MessageSquareOff,
  Minimize2,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  Star,
  Tv,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type {
  NiconicoCommentItem,
  NiconicoListResponse,
  NiconicoVideoItem,
  NiconicoWatchDetail,
} from '../types/invidious';
import { probeApi } from '../lib/api';
import { attachFastHlsVideo, type FastAttachHandle } from '../lib/fastPlayback';

interface NiconicoViewProps {
  externalSearchQuery?: string;
  onClearExternalSearch?: () => void;
}

const NICO_GENRES: { id: string; label: string }[] = [
  { id: 'all', label: '総合' },
  { id: 'game', label: 'ゲーム' },
  { id: 'music', label: '音楽・サウンド' },
  { id: 'vocaloid', label: 'ボカロ' },
  { id: 'anime', label: 'アニメ' },
  { id: 'entertainment', label: 'エンタメ' },
  { id: 'dance', label: '踊ってみた' },
  { id: 'tech', label: '技術・工作' },
  { id: 'animal', label: '動物' },
  { id: 'sports', label: 'スポーツ' },
];

const NICO_TERMS: { id: string; label: string }[] = [
  { id: 'hour', label: '毎時' },
  { id: '24h', label: '24時間' },
  { id: 'week', label: '週間' },
  { id: 'month', label: '月間' },
  { id: 'total', label: '合計' },
];

const NICO_SORTS: { id: string; label: string }[] = [
  { id: '-viewCounter', label: '再生数順' },
  { id: '-commentCounter', label: 'コメント数順' },
  { id: '-mylistCounter', label: 'マイリスト順' },
  { id: '-startTime', label: '新着順' },
];

const NICO_COLOR_MAP: Record<string, string> = {
  red: '#ff2b2b',
  pink: '#ff8080',
  orange: '#ffc000',
  yellow: '#ffff00',
  green: '#00ff00',
  cyan: '#00ffff',
  blue: '#3b82f6',
  purple: '#c084fc',
  black: '#111111',
  white: '#ffffff',
};

function formatDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatCompactCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 10000) return `${(n / 10000).toFixed(1).replace(/\.0$/, '')}万`;
  return n.toLocaleString('ja-JP');
}

function formatCommentTime(vposMs: number): string {
  const sec = Math.max(0, Math.floor(vposMs / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function extractNicoVideoId(input: string): string | null {
  const trimmed = input.trim();
  const direct = trimmed.match(/^(sm|so|nm)\d+$/i);
  if (direct) return direct[0];
  const urlMatch = trimmed.match(/nicovideo\.jp\/watch\/((?:sm|so|nm)\d+)/i);
  if (urlMatch) return urlMatch[1];
  return null;
}

function parseCommentColor(commands: string[]): string {
  for (const cmd of commands) {
    const low = cmd.toLowerCase();
    if (NICO_COLOR_MAP[low]) return NICO_COLOR_MAP[low];
    if (/^#[0-9a-f]{6}$/i.test(cmd)) return cmd;
  }
  return '#ffffff';
}

function makeNicoSvgFallback(title: string, id: string): string {
  const safe = (title || id).slice(0, 26).replace(/[<>&"']/g, '');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360"><defs><linearGradient id="ng" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#18181b"/><stop offset="100%" stop-color="#09090b"/></linearGradient></defs><rect width="640" height="360" fill="url(#ng)"/><text x="32" y="54" fill="#a1a1aa" font-family="sans-serif" font-size="22" font-weight="700">ニコニコ動画 · ${id}</text><text x="32" y="206" fill="#fafafa" font-family="sans-serif" font-size="25" font-weight="700">${safe}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function NiconicoView({
  externalSearchQuery = '',
  onClearExternalSearch,
}: NiconicoViewProps) {
  const [genre, setGenre] = useState('all');
  const [term, setTerm] = useState('24h');
  const [sort, setSort] = useState('-viewCounter');
  const [searchInput, setSearchInput] = useState(externalSearchQuery);
  const [activeQuery, setActiveQuery] = useState(externalSearchQuery);
  const [page, setPage] = useState(1);

  const [items, setItems] = useState<NiconicoVideoItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Active Watch Player State
  const [activeId, setActiveId] = useState<string | null>(null);
  const [detail, setDetail] = useState<NiconicoWatchDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [buffering, setBuffering] = useState(false);
  const [autoMuted, setAutoMuted] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [descOpen, setDescOpen] = useState(false);
  const [rightTab, setRightTab] = useState<'comments' | 'related'>('comments');

  // Danmaku State
  const [danmakuOn, setDanmakuOn] = useState(true);
  const [danmakuOpacity, setDanmakuOpacity] = useState(0.92);
  const [playheadMs, setPlayheadMs] = useState(0);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const attachRef = useRef<FastAttachHandle | null>(null);
  const theaterRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const clean = externalSearchQuery.trim();
    if (clean) {
      const directId = extractNicoVideoId(clean);
      if (directId) {
        void openVideo(directId);
      } else {
        setSearchInput(clean);
        setActiveQuery(clean);
        setPage(1);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalSearchQuery]);

  const loadList = useCallback(
    async (g: string, t: string, q: string, s: string, p: number) => {
      setLoading(true);
      setError(null);
      try {
        const cleanQ = q.trim();
        const endpoint = cleanQ
          ? `/api/niconico/search?q=${encodeURIComponent(cleanQ)}&sort=${encodeURIComponent(s)}&page=${p}`
          : `/api/niconico/ranking?genre=${encodeURIComponent(g)}&term=${encodeURIComponent(t)}&page=${p}`;
        const res = await probeApi<NiconicoListResponse>(endpoint);
        setItems(res.data.items || []);
      } catch (err) {
        setError(
          err instanceof Error ? err.message : 'ニコニコ動画一覧の取得に失敗しました',
        );
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    void loadList(genre, term, activeQuery, sort, page);
  }, [genre, term, activeQuery, sort, page, loadList]);

  const openVideo = useCallback(async (videoId: string) => {
    setActiveId(videoId);
    setDetailError(null);
    setDetailLoading(true);
    setAutoMuted(false);
    setDescOpen(false);
    setPlayheadMs(0);
    window.setTimeout(() => {
      theaterRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 50);

    try {
      const res = await probeApi<{ ok: boolean; detail: NiconicoWatchDetail }>(
        `/api/niconico/watch/${encodeURIComponent(videoId)}`,
      );
      if (!res.data?.ok || !res.data?.detail?.hlsProxyUrl) {
        throw new Error('Domand HLSストリームの取得に失敗しました');
      }
      setDetail(res.data.detail);
    } catch (err) {
      setDetail(null);
      setDetailError(
        err instanceof Error ? err.message : 'ニコニコ動画の読み込みに失敗しました',
      );
    } finally {
      setDetailLoading(false);
    }
  }, []);

  // Attach HLS player when detail changes
  useEffect(() => {
    attachRef.current?.destroy();
    attachRef.current = null;
    hlsRef.current = null;

    if (!videoRef.current || !detail?.hlsProxyUrl) return;

    setBuffering(true);
    setDetailError(null);
    let retriedOnce = false;
    attachRef.current = attachFastHlsVideo({
      video: videoRef.current,
      src: detail.hlsProxyUrl,
      isHls: true,
      minBufferTriggerSeconds: 0.45,
      stallTimeoutMs: 7500,
      autoPlay: true,
      onHlsInstance: (hls) => {
        hlsRef.current = hls;
      },
      onAutoMuted: () => setAutoMuted(true),
      onInstantStarted: () => setBuffering(false),
      onFatalError: (msg) => {
        if (!retriedOnce && detail?.id) {
          retriedOnce = true;
          void probeApi<{ ok: boolean; detail: NiconicoWatchDetail }>(
            `/api/niconico/watch/${encodeURIComponent(detail.id)}?refresh=1`,
          )
            .then((r) => {
              if (r.data?.detail?.hlsProxyUrl && videoRef.current) {
                setDetail(r.data.detail);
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
      hlsRef.current = null;
    };
  }, [detail?.id, detail?.hlsProxyUrl]);

  // Smooth Danmaku clock synced directly to video.currentTime
  useEffect(() => {
    if (!detail || !danmakuOn) return;
    let rafId = 0;
    const tick = () => {
      if (videoRef.current) {
        setPlayheadMs(Math.floor(videoRef.current.currentTime * 1000));
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [detail, danmakuOn]);

  const activeDanmaku = useMemo(() => {
    if (!detail?.comments || !danmakuOn) return [];
    const windowMs = 4500;
    const visible: {
      item: NiconicoCommentItem;
      progress: number;
      lane: number;
      color: string;
      pos: 'ue' | 'shita' | 'naka';
    }[] = [];

    for (let i = 0; i < detail.comments.length; i += 1) {
      const c = detail.comments[i];
      const delta = playheadMs - c.vposMs;
      if (delta >= 0 && delta <= windowMs) {
        const cmds = c.commands.map((x) => x.toLowerCase());
        const pos: 'ue' | 'shita' | 'naka' = cmds.includes('ue')
          ? 'ue'
          : cmds.includes('shita')
            ? 'shita'
            : 'naka';
        visible.push({
          item: c,
          progress: delta / windowMs,
          lane: c.no % 10,
          color: parseCommentColor(c.commands),
          pos,
        });
        if (visible.length >= 36) break;
      }
    }
    return visible;
  }, [detail?.comments, danmakuOn, playheadMs]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = searchInput.trim();
    const directId = extractNicoVideoId(trimmed);
    if (directId) {
      void openVideo(directId);
      return;
    }
    setActiveQuery(trimmed);
    setPage(1);
    if (!trimmed) onClearExternalSearch?.();
  };

  return (
    <div className="flex flex-col gap-5">
      {/* Header & Search / Genre Controls */}
      <section className="flex flex-col gap-4 rounded-2xl border border-zinc-200 dark:border-[#27272e] bg-white dark:bg-[#15151a] p-4 sm:p-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-[#252525] text-white shrink-0">
              <Tv className="h-5 w-5" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="font-display text-lg sm:text-xl font-extrabold tracking-tight text-[#0f0f0f] dark:text-white">
                  ニコニコ動画
                </h1>
                <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-600 dark:text-emerald-400">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  <span>Domand HLS再生 · 弾幕コメント対応</span>
                </span>
              </div>
              <p className="text-xs text-[#606060] dark:text-[#9ca3af]">
                ランキング・キーワード検索・sm動画ID指定でのHLSストリーミング再生
              </p>
            </div>
          </div>

          <form onSubmit={handleSearchSubmit} className="flex w-full lg:max-w-lg gap-2">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[#71717a]" />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="キーワード または sm47161068 / URL で検索・直接再生..."
                className="h-10 w-full rounded-xl border border-zinc-200 dark:border-[#303038] bg-zinc-50 dark:bg-[#101014] pl-9 pr-8 text-xs text-[#0f0f0f] dark:text-white focus:border-zinc-500 focus:outline-none"
              />
              {searchInput && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchInput('');
                    setActiveQuery('');
                    setPage(1);
                    onClearExternalSearch?.();
                  }}
                  aria-label="検索をクリア"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#71717a] hover:text-[#0f0f0f] dark:hover:text-white"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            <button
              type="submit"
              className="h-10 rounded-xl bg-[#252525] dark:bg-white px-4 text-xs font-bold text-white dark:text-[#0f0f0f] hover:opacity-90 whitespace-nowrap shrink-0"
            >
              検索 / 再生
            </button>
            <button
              type="button"
              onClick={() => void loadList(genre, term, activeQuery, sort, page)}
              aria-label="更新"
              className="flex h-10 w-10 items-center justify-center rounded-xl border border-zinc-200 dark:border-[#303038] bg-zinc-50 dark:bg-[#1c1c23] shrink-0"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </form>
        </div>

        {/* Genre Chips or Search Sort Controls */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-3 border-t border-zinc-200/70 dark:border-[#26262e]">
          {activeQuery ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-[#0f0f0f] dark:text-white">
                検索結果: &ldquo;{activeQuery}&rdquo;
              </span>
              <button
                type="button"
                onClick={() => {
                  setActiveQuery('');
                  setSearchInput('');
                  setPage(1);
                  onClearExternalSearch?.();
                }}
                className="rounded-lg bg-zinc-100 dark:bg-[#24242c] px-2.5 py-1 text-[11px] font-semibold text-[#52525b] dark:text-[#d4d4d8] hover:text-[#0f0f0f] dark:hover:text-white"
              >
                ランキングへ戻る
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
              {NICO_GENRES.map((g) => {
                const active = genre === g.id;
                return (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => {
                      setGenre(g.id);
                      setPage(1);
                    }}
                    className={`min-h-[34px] rounded-lg px-3 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                      active
                        ? 'bg-[#252525] text-white dark:bg-white dark:text-[#0f0f0f]'
                        : 'bg-zinc-100 dark:bg-[#1f1f26] text-[#52525b] dark:text-[#a1a1aa] hover:text-[#0f0f0f] dark:hover:text-white'
                    }`}
                  >
                    {g.label}
                  </button>
                );
              })}
            </div>
          )}

          <div className="flex items-center gap-1 rounded-xl bg-zinc-100 dark:bg-[#1f1f26] p-1 shrink-0 overflow-x-auto no-scrollbar">
            {activeQuery
              ? NICO_SORTS.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => {
                      setSort(s.id);
                      setPage(1);
                    }}
                    className={`min-h-[32px] rounded-lg px-2.5 text-[11px] font-bold transition-colors whitespace-nowrap ${
                      sort === s.id
                        ? 'bg-[#252525] text-white dark:bg-white dark:text-[#0f0f0f]'
                        : 'text-[#52525b] dark:text-[#a1a1aa]'
                    }`}
                  >
                    {s.label}
                  </button>
                ))
              : NICO_TERMS.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => {
                      setTerm(t.id);
                      setPage(1);
                    }}
                    className={`min-h-[32px] rounded-lg px-2.5 text-[11px] font-bold transition-colors whitespace-nowrap ${
                      term === t.id
                        ? 'bg-[#252525] text-white dark:bg-white dark:text-[#0f0f0f]'
                        : 'text-[#52525b] dark:text-[#a1a1aa]'
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
          </div>
        </div>
      </section>

      {/* Active Niconico Theater Player + Danmaku + Comment Sidebar */}
      {(activeId || detailLoading || detailError) && (
        <section
          ref={theaterRef}
          className="rounded-2xl border border-zinc-200 dark:border-[#27272e] bg-white dark:bg-[#141418] overflow-hidden shadow-xl"
        >
          <div
            className={`grid grid-cols-1 ${
              expanded ? '' : 'xl:grid-cols-[minmax(0,1fr)_340px]'
            } bg-[#09090b]`}
          >
            {/* Video Stage + Danmaku Overlay */}
            <div className="relative bg-black flex items-center justify-center">
              {detailLoading ? (
                <div className="aspect-video w-full flex flex-col items-center justify-center gap-3 text-zinc-300">
                  <Loader2 className="h-9 w-9 animate-spin" />
                  <span className="text-xs">Domand HLS・コメントを読み込み中...</span>
                </div>
              ) : detail ? (
                <div className="relative w-full aspect-video max-h-[76vh] bg-black overflow-hidden">
                  <video
                    ref={videoRef}
                    controls
                    playsInline
                    className="h-full w-full bg-black"
                  />

                  {/* Danmaku Floating Overlay */}
                  {danmakuOn && (
                    <div
                      aria-hidden="true"
                      style={{ opacity: danmakuOpacity }}
                      className="pointer-events-none absolute inset-0 overflow-hidden select-none"
                    >
                      {activeDanmaku.map((d) => {
                        const baseStyle = {
                          color: d.color,
                          textShadow: '0 1px 3px rgba(0,0,0,0.95), 0 0 2px #000',
                        };
                        if (d.pos === 'ue') {
                          return (
                            <div
                              key={d.item.id}
                              style={{
                                ...baseStyle,
                                top: `${6 + (d.lane % 4) * 7}%`,
                              }}
                              className="absolute left-1/2 -translate-x-1/2 text-sm sm:text-base font-bold whitespace-nowrap"
                            >
                              {d.item.body}
                            </div>
                          );
                        }
                        if (d.pos === 'shita') {
                          return (
                            <div
                              key={d.item.id}
                              style={{
                                ...baseStyle,
                                bottom: `${14 + (d.lane % 3) * 7}%`,
                              }}
                              className="absolute left-1/2 -translate-x-1/2 text-sm sm:text-base font-bold whitespace-nowrap"
                            >
                              {d.item.body}
                            </div>
                          );
                        }
                        const leftPct = 102 - d.progress * 142;
                        return (
                          <div
                            key={d.item.id}
                            style={{
                              ...baseStyle,
                              top: `${6 + d.lane * 8.2}%`,
                              left: `${leftPct}%`,
                            }}
                            className="absolute text-sm sm:text-lg font-bold whitespace-nowrap leading-none"
                          >
                            {d.item.body}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {buffering && (
                    <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/30">
                      <Loader2 className="h-9 w-9 animate-spin text-white" />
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
                      className="absolute left-3 top-3 flex items-center gap-1.5 rounded-full bg-black/75 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-black/90"
                    >
                      <VolumeX className="h-3.5 w-3.5 text-amber-400" />
                      <span>音声をオンにする</span>
                    </button>
                  )}
                </div>
              ) : (
                <div className="aspect-video w-full flex flex-col items-center justify-center gap-3 p-6 text-center text-zinc-300">
                  <p className="text-sm font-semibold text-red-300">
                    {detailError || '動画を読み込めませんでした'}
                  </p>
                  {activeId && (
                    <button
                      type="button"
                      onClick={() => void openVideo(activeId)}
                      className="rounded-xl bg-white/15 px-4 py-2 text-xs font-semibold text-white hover:bg-white/25"
                    >
                      再読み込み
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Right Comments & Related Column */}
            <div className="flex flex-col border-t xl:border-t-0 xl:border-l border-zinc-800 bg-[#121216] text-zinc-100 h-[360px] xl:h-auto xl:max-h-[76vh]">
              <div className="flex items-center justify-between border-b border-zinc-800 px-3 py-2">
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setRightTab('comments')}
                    className={`rounded-lg px-3 py-1.5 text-xs font-bold transition-colors ${
                      rightTab === 'comments'
                        ? 'bg-white text-black'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    コメント ({detail?.comments?.length || 0})
                  </button>
                  <button
                    type="button"
                    onClick={() => setRightTab('related')}
                    className={`rounded-lg px-3 py-1.5 text-xs font-bold transition-colors ${
                      rightTab === 'related'
                        ? 'bg-white text-black'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    関連動画 ({detail?.related?.length || 0})
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setActiveId(null);
                    setDetail(null);
                    setDetailError(null);
                  }}
                  aria-label="プレイヤーを閉じる"
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 hover:bg-zinc-800 hover:text-white"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="flex-1 overflow-y-auto kuro-scroll p-2 space-y-1.5">
                {rightTab === 'comments' ? (
                  detail?.comments?.length ? (
                    detail.comments.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => {
                          if (videoRef.current) {
                            videoRef.current.currentTime = Math.max(0, c.vposMs / 1000);
                          }
                        }}
                        className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-zinc-800/80 transition-colors"
                      >
                        <span className="font-mono text-[11px] font-semibold text-zinc-400 tabular-nums shrink-0 pt-0.5">
                          {formatCommentTime(c.vposMs)}
                        </span>
                        <span className="text-xs text-zinc-100 break-words leading-snug">
                          {c.body}
                        </span>
                      </button>
                    ))
                  ) : (
                    <p className="p-6 text-center text-xs text-zinc-500">
                      コメントがありません
                    </p>
                  )
                ) : detail?.related?.length ? (
                  detail.related.map((rel) => (
                    <button
                      key={rel.id}
                      type="button"
                      onClick={() => void openVideo(rel.id)}
                      className="flex w-full items-start gap-2.5 rounded-xl p-1.5 text-left hover:bg-zinc-800/80 transition-colors"
                    >
                      <div className="relative h-14 w-24 shrink-0 overflow-hidden rounded-lg bg-zinc-900">
                        <img
                          src={rel.thumbUrl || makeNicoSvgFallback(rel.title, rel.id)}
                          alt={rel.title}
                          loading="lazy"
                          referrerPolicy="no-referrer"
                          className="h-full w-full object-cover"
                        />
                        <span className="absolute bottom-1 right-1 rounded bg-black/80 px-1 py-0.5 font-mono text-[10px] text-white tabular-nums">
                          {formatDuration(rel.durationSeconds)}
                        </span>
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-xs font-semibold text-zinc-100 line-clamp-2 leading-snug">
                          {rel.title}
                        </p>
                        <p className="mt-1 text-[11px] text-zinc-400 tabular-nums">
                          {formatCompactCount(rel.viewCount)}再生 · {formatCompactCount(rel.commentCount)}コメ
                        </p>
                      </div>
                    </button>
                  ))
                ) : (
                  <p className="p-6 text-center text-xs text-zinc-500">
                    関連動画が見つかりませんでした
                  </p>
                )}
              </div>
            </div>
          </div>

          {/* Video Meta + Danmaku Controls + Description + Tags */}
          {detail && (
            <div className="flex flex-col gap-3 p-4 sm:p-5 border-t border-zinc-200 dark:border-[#27272e]">
              <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <h2 className="text-base sm:text-lg font-extrabold text-[#0f0f0f] dark:text-white leading-snug">
                    {detail.title}
                  </h2>
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[#606060] dark:text-[#9ca3af] tabular-nums">
                    <span className="font-mono font-semibold text-[#0f0f0f] dark:text-zinc-200">
                      {detail.id}
                    </span>
                    {detail.ownerName && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-semibold text-[#0f0f0f] dark:text-zinc-200">
                          {detail.ownerName}
                        </span>
                      </>
                    )}
                    <span aria-hidden="true">·</span>
                    <span className="inline-flex items-center gap-1">
                      <Eye className="h-3.5 w-3.5" />
                      {detail.viewCount.toLocaleString()} 再生
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="inline-flex items-center gap-1">
                      <MessageSquare className="h-3.5 w-3.5" />
                      {detail.commentCount.toLocaleString()} コメント
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="inline-flex items-center gap-1">
                      <Star className="h-3.5 w-3.5" />
                      {detail.mylistCount.toLocaleString()} マイリスト
                    </span>
                    {typeof detail.likeCount === 'number' && detail.likeCount > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="inline-flex items-center gap-1">
                          <Heart className="h-3.5 w-3.5" />
                          {detail.likeCount.toLocaleString()}
                        </span>
                      </>
                    )}
                  </div>
                </div>

                {/* Controls: Danmaku Toggle, Opacity, Mute, Expand */}
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => setDanmakuOn((v) => !v)}
                    className={`flex h-9 items-center gap-1.5 rounded-xl px-3 text-xs font-bold transition-colors whitespace-nowrap ${
                      danmakuOn
                        ? 'bg-[#252525] text-white dark:bg-white dark:text-[#0f0f0f]'
                        : 'border border-zinc-200 dark:border-[#32323a] bg-zinc-50 dark:bg-[#1c1c23] text-[#52525b] dark:text-[#a1a1aa]'
                    }`}
                  >
                    {danmakuOn ? (
                      <MessageSquare className="h-3.5 w-3.5" />
                    ) : (
                      <MessageSquareOff className="h-3.5 w-3.5" />
                    )}
                    <span>弾幕 {danmakuOn ? 'ON' : 'OFF'}</span>
                  </button>

                  {danmakuOn && (
                    <label className="flex h-9 items-center gap-2 rounded-xl border border-zinc-200 dark:border-[#32323a] bg-zinc-50 dark:bg-[#1c1c23] px-2.5 text-[11px] font-semibold">
                      <span>濃さ</span>
                      <input
                        type="range"
                        min={0.25}
                        max={1}
                        step={0.05}
                        value={danmakuOpacity}
                        onChange={(e) => setDanmakuOpacity(Number(e.target.value))}
                        className="w-16 accent-[#ff0033]"
                      />
                    </label>
                  )}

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
                    className="flex h-9 w-9 items-center justify-center rounded-xl border border-zinc-200 dark:border-[#32323a] bg-zinc-50 dark:bg-[#1c1c23]"
                  >
                    {autoMuted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
                  </button>

                  <button
                    type="button"
                    onClick={() => setExpanded((e) => !e)}
                    aria-label="シアター幅切替"
                    className="flex h-9 w-9 items-center justify-center rounded-xl border border-zinc-200 dark:border-[#32323a] bg-zinc-50 dark:bg-[#1c1c23]"
                  >
                    {expanded ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              {detail.tags?.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {detail.tags.map((tg) => (
                    <button
                      key={tg}
                      type="button"
                      onClick={() => {
                        setSearchInput(tg);
                        setActiveQuery(tg);
                        setPage(1);
                      }}
                      className="rounded-lg border border-zinc-200 dark:border-[#2e2e36] bg-zinc-50 dark:bg-[#1b1b22] px-2.5 py-1 text-xs font-medium text-[#3f3f46] dark:text-zinc-200 hover:border-zinc-400 dark:hover:border-zinc-500 transition-colors"
                    >
                      #{tg}
                    </button>
                  ))}
                </div>
              )}

              {detail.description && (
                <div className="rounded-xl bg-zinc-50 dark:bg-[#1a1a20] p-3 text-xs text-[#3f3f46] dark:text-zinc-300">
                  <p className={descOpen ? 'whitespace-pre-wrap break-words' : 'line-clamp-2 whitespace-pre-wrap break-words'}>
                    {detail.description}
                  </p>
                  <button
                    type="button"
                    onClick={() => setDescOpen((o) => !o)}
                    className="mt-1.5 font-bold text-[#0f0f0f] dark:text-white hover:underline"
                  >
                    {descOpen ? '概要欄を閉じる' : '概要欄をすべて表示'}
                  </button>
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* Error State */}
      {error && (
        <div className="rounded-2xl border border-red-300 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 p-4 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-3">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => void loadList(genre, term, activeQuery, sort, page)}
            className="rounded-lg bg-red-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-red-700 whitespace-nowrap"
          >
            再試行
          </button>
        </div>
      )}

      {/* Video Grid */}
      {loading && items.length === 0 ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
          {Array.from({ length: 12 }).map((_, i) => (
            <div
              key={`nico-skel-${i}`}
              className="rounded-2xl border border-zinc-200 dark:border-[#26262d] bg-white dark:bg-[#15151a] overflow-hidden animate-pulse"
            >
              <div className="aspect-video w-full bg-zinc-200 dark:bg-[#22222a]" />
              <div className="p-3 space-y-2">
                <div className="h-3.5 w-5/6 rounded bg-zinc-200 dark:bg-[#22222a]" />
                <div className="h-3 w-1/2 rounded bg-zinc-200 dark:bg-[#22222a]" />
              </div>
            </div>
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-2xl border border-zinc-200 dark:border-[#26262d] bg-white dark:bg-[#15151a] p-10 text-center text-sm text-[#606060] dark:text-[#9ca3af]">
          該当するニコニコ動画が見つかりませんでした。キーワードやジャンルを変更してください。
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
          {items.map((item) => {
            const isSelected = activeId === item.id;
            const fallbackSrc = makeNicoSvgFallback(item.title, item.id);
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => void openVideo(item.id)}
                className={`group flex flex-col text-left rounded-2xl border overflow-hidden transition-all bg-white dark:bg-[#15151a] ${
                  isSelected
                    ? 'border-[#0f0f0f] dark:border-white ring-2 ring-zinc-400/30'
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
                      if (img.dataset.fallbackApplied === '1') return;
                      img.dataset.fallbackApplied = '1';
                      img.src = fallbackSrc;
                    }}
                    className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                  />

                  {typeof item.rank === 'number' && (
                    <span
                      className={`absolute left-2 top-2 flex h-6 min-w-[26px] items-center justify-center rounded-md px-1.5 font-mono text-xs font-extrabold tabular-nums shadow ${
                        item.rank === 1
                          ? 'bg-amber-400 text-black'
                          : item.rank === 2
                            ? 'bg-zinc-200 text-black'
                            : item.rank === 3
                              ? 'bg-amber-700 text-white'
                              : 'bg-black/75 text-white'
                      }`}
                    >
                      {item.rank}位
                    </span>
                  )}

                  <span className="absolute right-2 bottom-2 rounded bg-black/80 px-1.5 py-0.5 font-mono text-[11px] font-bold text-white tabular-nums">
                    {formatDuration(item.durationSeconds)}
                  </span>

                  <div className="absolute inset-0 flex items-center justify-center bg-black/0 group-hover:bg-black/25 transition-colors">
                    <div className="flex h-11 w-11 items-center justify-center rounded-full bg-black/75 text-white opacity-0 group-hover:opacity-100 transition-opacity shadow-lg">
                      <Play className="h-5 w-5 fill-current ml-0.5" />
                    </div>
                  </div>
                </div>

                <div className="flex flex-col gap-1.5 p-3">
                  <h3 className="text-xs sm:text-sm font-bold text-[#0f0f0f] dark:text-white line-clamp-2 leading-snug">
                    {item.title}
                  </h3>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[#606060] dark:text-[#9ca3af] tabular-nums">
                    {item.ownerName && (
                      <>
                        <span className="truncate max-w-[110px] font-medium text-[#3f3f46] dark:text-zinc-300">
                          {item.ownerName}
                        </span>
                        <span aria-hidden="true">·</span>
                      </>
                    )}
                    <span>{formatCompactCount(item.viewCount)}再生</span>
                    <span aria-hidden="true">·</span>
                    <span>{formatCompactCount(item.commentCount)}コメ</span>
                    <span aria-hidden="true">·</span>
                    <span className="inline-flex items-center gap-0.5">
                      <Flame className="h-3 w-3 text-amber-500" />
                      {formatCompactCount(item.mylistCount)}
                    </span>
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* Pagination */}
      <div className="flex items-center justify-center gap-2 pt-1">
        <button
          type="button"
          disabled={page <= 1 || loading}
          onClick={() => {
            setPage((p) => Math.max(1, p - 1));
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }}
          className="flex h-10 items-center gap-1 rounded-xl border border-zinc-200 dark:border-[#2e2e36] bg-white dark:bg-[#16161c] px-3.5 text-xs font-semibold text-[#0f0f0f] dark:text-white hover:bg-zinc-100 dark:hover:bg-[#22222b] disabled:opacity-40 whitespace-nowrap"
        >
          <ChevronLeft className="h-4 w-4" />
          <span>前のページ</span>
        </button>

        <span className="px-3 font-mono text-xs font-bold tabular-nums text-[#606060] dark:text-[#9ca3af]">
          ページ {page}
        </span>

        <button
          type="button"
          disabled={items.length < 24 || loading}
          onClick={() => {
            setPage((p) => p + 1);
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }}
          className="flex h-10 items-center gap-1 rounded-xl border border-zinc-200 dark:border-[#2e2e36] bg-white dark:bg-[#16161c] px-3.5 text-xs font-semibold text-[#0f0f0f] dark:text-white hover:bg-zinc-100 dark:hover:bg-[#22222b] disabled:opacity-40 whitespace-nowrap"
        >
          <span>次のページ</span>
          <ChevronRight className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}
