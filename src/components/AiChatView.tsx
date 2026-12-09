import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  BookOpen,
  Check,
  ChevronDown,
  Code2,
  Copy,
  FileText,
  Globe,
  KeyRound,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AiAccessMode,
  AiChatMessage,
  AiChatResponse,
  AiChatThread,
  AiModelOption,
} from '../types/invidious';
import { probeApi } from '../lib/api';

interface AiChatViewProps {
  onOpenProxyUrl?: (url: string) => void;
}

const THREADS_STORAGE_KEY = 'sushitube_yaju_ai_threads_v1';

const FALLBACK_MODELS: AiModelOption[] = [
  {
    id: 'yaju-ai-pro',
    name: 'YAJU & AI 1.5 Pro (Web検索統合)',
    provider: 'YAJU Engine',
    mode: 'no-api',
    badge: 'RAG',
    description: 'リアルタイムWeb検索とWikipedia知識を統合し、構造化して回答する統合エンジン。',
  },
  {
    id: 'yaju-web-rag',
    name: 'YAJU Deep Research',
    provider: 'Live Search + Synthesis',
    mode: 'no-api',
    badge: '調査',
    description: '最新情報の深掘り検索・要点整理・出典リンク付きレポートに特化。',
  },
  {
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    provider: 'Gemini Server API',
    mode: 'api',
    badge: 'API',
    description: '軽量・低遅延なGemini標準モデル。',
  },
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    provider: 'Gemini Server API',
    mode: 'api',
    badge: 'API',
    description: '複雑な論理推論・長文設計向けの上位モデル。',
  },
];

const STARTER_CARDS = [
  {
    category: 'コード設計',
    title: 'TypeScript の型安全な非同期キュー実装',
    prompt:
      'TypeScript で同時実行数を制限できる非同期タスクキュー（AbortSignal対応）を、実用的なクラス設計と使用例つきで実装してください。',
    icon: Code2,
  },
  {
    category: '深掘り調査',
    title: 'Web技術と最新ブラウザ標準の要点整理',
    prompt:
      '最新のWeb開発における Server Components、Edge Runtime、WebGPU の実用シーンと選定基準を表形式で比較してまとめてください。',
    icon: Search,
  },
  {
    category: '学習・解説',
    title: '数学・物理の直感的な構造解説',
    prompt:
      'フーリエ変換がなぜ「波の分解」と呼ばれるのか、式の意味と音声・画像処理への応用まで順を追って分かりやすく解説してください。',
    icon: BookOpen,
  },
  {
    category: '文章・仕様書',
    title: '技術仕様書・要約テンプレートの作成',
    prompt:
      '長い英語の技術記事やドキュメントを日本語で正確に3分で把握するための構造化要約プロンプトと出力フォーマットを作成してください。',
    icon: FileText,
  },
] as const;

function loadThreads(): AiChatThread[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(THREADS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveThreads(threads: AiChatThread[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(THREADS_STORAGE_KEY, JSON.stringify(threads.slice(0, 40)));
  } catch {
    // ignore storage errors
  }
}

function createNewThread(mode: AiAccessMode = 'no-api', modelId = 'yaju-ai-pro'): AiChatThread {
  return {
    id: `yaju_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    title: '新しいチャット',
    mode,
    modelId,
    messages: [],
    updatedAt: Date.now(),
  };
}

function formatDateGroup(ts: number): string {
  const now = new Date();
  const target = new Date(ts);
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startYesterday = startToday - 86_400_000;
  if (target.getTime() >= startToday) return '今日';
  if (target.getTime() >= startYesterday) return '昨日';
  return '過去の履歴';
}

function renderInlineFormatting(
  text: string,
  onOpenProxyUrl?: (url: string) => void,
): React.ReactNode[] {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^)]+\))/g);
  return parts.map((part, idx) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code
          key={idx}
          className="rounded-md border border-zinc-200/80 dark:border-[#2e2e36] bg-zinc-100 dark:bg-[#202027] px-1.5 py-0.5 font-mono text-[12px] text-[#0f0f0f] dark:text-[#e4e4e7]"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={idx} className="font-semibold text-[#0f0f0f] dark:text-white">
          {part.slice(2, -2)}
        </strong>
      );
    }
    const linkMatch = part.match(/^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/);
    if (linkMatch) {
      const label = linkMatch[1];
      const href = linkMatch[2];
      return (
        <button
          key={idx}
          type="button"
          onClick={() =>
            onOpenProxyUrl ? onOpenProxyUrl(href) : window.open(href, '_blank', 'noopener,noreferrer')
          }
          className="font-medium text-blue-600 dark:text-blue-400 underline underline-offset-2 hover:opacity-80"
        >
          {label}
        </button>
      );
    }
    return <Fragment key={idx}>{part}</Fragment>;
  });
}

function MarkdownBlocks({
  content,
  onCopyCode,
  copiedCodeKey,
  onOpenProxyUrl,
}: {
  content: string;
  onCopyCode: (key: string, code: string) => void;
  copiedCodeKey: string | null;
  onOpenProxyUrl?: (url: string) => void;
}) {
  const segments = content.split(/(```[\w-]*\n[\s\S]*?```)/g);

  return (
    <div className="flex flex-col gap-3 text-[15px] leading-[1.7] text-[#18181b] dark:text-[#e4e4e7]">
      {segments.map((seg, sIdx) => {
        if (seg.startsWith('```') && seg.endsWith('```')) {
          const firstNl = seg.indexOf('\n');
          const lang = firstNl > 3 ? seg.slice(3, firstNl).trim() : 'text';
          const codeBody = firstNl > -1 ? seg.slice(firstNl + 1, -3).replace(/\n$/, '') : seg.slice(3, -3);
          const key = `${sIdx}-${codeBody.length}`;
          return (
            <div
              key={sIdx}
              className="my-1 overflow-hidden rounded-xl border border-zinc-200 dark:border-[#2a2a32] bg-[#0f1117] text-zinc-100"
            >
              <div className="flex items-center justify-between border-b border-zinc-800 bg-[#161922] px-4 py-2 font-mono text-[11px] text-zinc-400">
                <span>{lang || 'text'}</span>
                <button
                  type="button"
                  onClick={() => onCopyCode(key, codeBody)}
                  className="inline-flex min-h-[28px] items-center gap-1.5 rounded-md px-2 text-zinc-300 hover:bg-zinc-800 transition-colors"
                >
                  {copiedCodeKey === key ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-400" />
                      <span className="text-emerald-400">コピー済み</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      <span>コードをコピー</span>
                    </>
                  )}
                </button>
              </div>
              <pre className="kuro-scroll overflow-x-auto p-4 font-mono text-[13px] leading-relaxed">
                <code>{codeBody}</code>
              </pre>
            </div>
          );
        }

        const lines = seg.split('\n');
        const blocks: React.ReactNode[] = [];
        let i = 0;

        while (i < lines.length) {
          const line = lines[i];
          const trimmed = line.trim();

          if (!trimmed) {
            i++;
            continue;
          }

          // Markdown Table detection
          if (
            trimmed.startsWith('|') &&
            i + 1 < lines.length &&
            /^\|?\s*[-:]+\s*(\|\s*[-:]+\s*)+\|?$/.test(lines[i + 1].trim())
          ) {
            const headerCells = trimmed
              .replace(/^\||\|$/g, '')
              .split('|')
              .map((c) => c.trim());
            i += 2;
            const bodyRows: string[][] = [];
            while (i < lines.length && lines[i].trim().startsWith('|')) {
              bodyRows.push(
                lines[i]
                  .trim()
                  .replace(/^\||\|$/g, '')
                  .split('|')
                  .map((c) => c.trim()),
              );
              i++;
            }
            blocks.push(
              <div
                key={`tbl-${i}`}
                className="my-1 overflow-x-auto rounded-xl border border-zinc-200 dark:border-[#2a2a32]"
              >
                <table className="w-full border-collapse text-left text-xs sm:text-[13px]">
                  <thead className="bg-zinc-50 dark:bg-[#191920] text-[#0f0f0f] dark:text-white">
                    <tr>
                      {headerCells.map((hc, cIdx) => (
                        <th
                          key={cIdx}
                          className="border-b border-zinc-200 dark:border-[#2a2a32] px-3.5 py-2.5 font-semibold"
                        >
                          {renderInlineFormatting(hc, onOpenProxyUrl)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-200/80 dark:divide-[#24242b]">
                    {bodyRows.map((row, rIdx) => (
                      <tr key={rIdx} className="hover:bg-zinc-50/70 dark:hover:bg-[#191920]/60">
                        {row.map((cell, cIdx) => (
                          <td key={cIdx} className="px-3.5 py-2.5 align-top">
                            {renderInlineFormatting(cell, onOpenProxyUrl)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>,
            );
            continue;
          }

          if (trimmed === '---' || trimmed === '***') {
            blocks.push(
              <hr key={`hr-${i}`} className="my-2 border-zinc-200 dark:border-[#27272e]" />,
            );
            i++;
            continue;
          }

          if (trimmed.startsWith('> ')) {
            blocks.push(
              <blockquote
                key={`bq-${i}`}
                className="border-l-2 border-zinc-300 dark:border-zinc-600 pl-3.5 text-sm text-[#52525b] dark:text-[#a1a1aa]"
              >
                {renderInlineFormatting(trimmed.slice(2), onOpenProxyUrl)}
              </blockquote>,
            );
            i++;
            continue;
          }

          if (trimmed.startsWith('### ')) {
            blocks.push(
              <h4
                key={`h4-${i}`}
                className="mt-2 text-sm sm:text-base font-semibold tracking-tight text-[#0f0f0f] dark:text-white"
              >
                {renderInlineFormatting(trimmed.slice(4), onOpenProxyUrl)}
              </h4>,
            );
            i++;
            continue;
          }

          if (trimmed.startsWith('## ')) {
            blocks.push(
              <h3
                key={`h3-${i}`}
                className="mt-2.5 text-base sm:text-lg font-bold tracking-tight text-[#0f0f0f] dark:text-white"
              >
                {renderInlineFormatting(trimmed.slice(3), onOpenProxyUrl)}
              </h3>,
            );
            i++;
            continue;
          }

          if (trimmed.startsWith('# ')) {
            blocks.push(
              <h2
                key={`h2-${i}`}
                className="mt-2.5 text-lg sm:text-xl font-bold tracking-tight text-[#0f0f0f] dark:text-white"
              >
                {renderInlineFormatting(trimmed.slice(2), onOpenProxyUrl)}
              </h2>,
            );
            i++;
            continue;
          }

          if (/^[-*•]\s+/.test(trimmed)) {
            blocks.push(
              <div key={`ul-${i}`} className="flex items-start gap-2.5 pl-1.5">
                <span className="mt-2.5 h-1.5 w-1.5 shrink-0 rounded-full bg-zinc-400 dark:bg-zinc-500" />
                <span className="flex-1 break-words">
                  {renderInlineFormatting(trimmed.replace(/^[-*•]\s+/, ''), onOpenProxyUrl)}
                </span>
              </div>,
            );
            i++;
            continue;
          }

          if (/^\d+\.\s+/.test(trimmed)) {
            const m = trimmed.match(/^(\d+\.)\s+(.*)$/);
            blocks.push(
              <div key={`ol-${i}`} className="flex items-start gap-2 pl-1">
                <span className="font-mono text-xs font-semibold text-[#52525b] dark:text-[#9ca3af] mt-1 shrink-0 tabular-nums">
                  {m?.[1]}
                </span>
                <span className="flex-1 break-words">
                  {renderInlineFormatting(m?.[2] || trimmed, onOpenProxyUrl)}
                </span>
              </div>,
            );
            i++;
            continue;
          }

          blocks.push(
            <p key={`p-${i}`} className="break-words whitespace-pre-wrap">
              {renderInlineFormatting(line, onOpenProxyUrl)}
            </p>,
          );
          i++;
        }

        return (
          <div key={sIdx} className="flex flex-col gap-1.5">
            {blocks}
          </div>
        );
      })}
    </div>
  );
}

export function AiChatView({ onOpenProxyUrl }: AiChatViewProps) {
  const [models, setModels] = useState<AiModelOption[]>(FALLBACK_MODELS);
  const [hasServerGeminiKey, setHasServerGeminiKey] = useState(true);

  const [threads, setThreads] = useState<AiChatThread[]>(() => {
    const saved = loadThreads();
    return saved.length > 0 ? saved : [createNewThread('no-api', 'yaju-ai-pro')];
  });
  const [activeThreadId, setActiveThreadId] = useState<string>(() => {
    const saved = loadThreads();
    return saved[0]?.id || '';
  });

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [threadFilter, setThreadFilter] = useState('');
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [enableWebSearch, setEnableWebSearch] = useState(true);
  const [inputText, setInputText] = useState('');
  const [sending, setSending] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedCodeKey, setCopiedCodeKey] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);

  const scrollBottomRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const modelMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    probeApi<{ ok: boolean; hasServerGeminiKey: boolean; models: AiModelOption[] }>('/api/ai/models')
      .then((res) => {
        if (Array.isArray(res.data.models) && res.data.models.length > 0) {
          setModels(res.data.models);
        }
        setHasServerGeminiKey(Boolean(res.data.hasServerGeminiKey));
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    saveThreads(threads);
  }, [threads]);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (modelMenuRef.current && !modelMenuRef.current.contains(e.target as Node)) {
        setModelMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  const activeThread = useMemo(() => {
    return threads.find((t) => t.id === activeThreadId) || threads[0];
  }, [threads, activeThreadId]);

  useEffect(() => {
    if (activeThread && activeThread.id !== activeThreadId) {
      setActiveThreadId(activeThread.id);
    }
  }, [activeThread, activeThreadId]);

  useEffect(() => {
    scrollBottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [activeThread?.messages.length, sending]);

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 180)}px`;
  }, [inputText]);

  const activeMode: AiAccessMode = activeThread?.mode || 'no-api';
  const noApiModels = useMemo(() => models.filter((m) => m.mode === 'no-api'), [models]);
  const apiModels = useMemo(() => models.filter((m) => m.mode === 'api'), [models]);

  const activeModelMeta =
    models.find((m) => m.id === activeThread?.modelId && m.mode === activeMode) ||
    models.find((m) => m.mode === activeMode) ||
    models[0];

  const groupedThreads = useMemo(() => {
    const q = threadFilter.trim().toLowerCase();
    const filtered = q
      ? threads.filter((t) => t.title.toLowerCase().includes(q))
      : threads;

    const groups = new Map<string, AiChatThread[]>();
    filtered.forEach((th) => {
      const label = formatDateGroup(th.updatedAt || Date.now());
      const list = groups.get(label) || [];
      list.push(th);
      groups.set(label, list);
    });
    return Array.from(groups.entries());
  }, [threads, threadFilter]);

  const updateActiveThread = (updater: (t: AiChatThread) => AiChatThread) => {
    if (!activeThread) return;
    setThreads((prev) => prev.map((t) => (t.id === activeThread.id ? updater(t) : t)));
  };

  const handleSelectModel = (model: AiModelOption) => {
    setErrorMsg(null);
    setModelMenuOpen(false);
    updateActiveThread((t) => ({
      ...t,
      mode: model.mode,
      modelId: model.id,
    }));
  };

  const handleNewChat = () => {
    setErrorMsg(null);
    setMobileDrawerOpen(false);
    const next = createNewThread(activeMode, activeModelMeta?.id || 'yaju-ai-pro');
    setThreads((prev) => [next, ...prev]);
    setActiveThreadId(next.id);
    window.setTimeout(() => textareaRef.current?.focus(), 60);
  };

  const handleDeleteThread = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setThreads((prev) => {
      const rest = prev.filter((t) => t.id !== id);
      if (rest.length === 0) {
        const fresh = createNewThread(activeMode, activeModelMeta?.id || 'yaju-ai-pro');
        setActiveThreadId(fresh.id);
        return [fresh];
      }
      if (activeThreadId === id) {
        setActiveThreadId(rest[0].id);
      }
      return rest;
    });
  };

  const sendConversation = async (baseMessages: AiChatMessage[], threadTitleHint?: string) => {
    if (sending || !activeThread) return;
    setErrorMsg(null);

    updateActiveThread((t) => ({
      ...t,
      title: threadTitleHint || t.title,
      messages: baseMessages,
      updatedAt: Date.now(),
    }));

    setSending(true);
    try {
      const res = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: activeThread.mode,
          modelId: activeModelMeta?.id || activeThread.modelId,
          enableWebSearch,
          messages: baseMessages.slice(-14).map((m) => ({
            role: m.role,
            content: m.content,
          })),
        }),
      });
      const data = (await res.json()) as AiChatResponse;
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `AI応答エラー (${res.status})`);
      }

      const aiMsg: AiChatMessage = {
        id: `a_${Date.now()}`,
        role: 'assistant',
        content: data.reply,
        createdAt: Date.now(),
        modelUsed: data.providerLabel,
        citations: data.citations,
        elapsedMs: data.elapsedMs,
      };
      updateActiveThread((t) => ({
        ...t,
        messages: [...baseMessages, aiMsg],
        updatedAt: Date.now(),
      }));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'AIとの通信に失敗しました');
    } finally {
      setSending(false);
    }
  };

  const handleSend = async (overridePrompt?: string) => {
    const prompt = (overridePrompt ?? inputText).trim();
    if (!prompt || sending || !activeThread) return;
    if (!overridePrompt) setInputText('');

    const userMsg: AiChatMessage = {
      id: `u_${Date.now()}`,
      role: 'user',
      content: prompt,
      createdAt: Date.now(),
    };

    const nextMessages = [...activeThread.messages, userMsg];
    const nextTitle =
      activeThread.messages.length === 0
        ? prompt.slice(0, 36) + (prompt.length > 36 ? '…' : '')
        : activeThread.title;

    await sendConversation(nextMessages, nextTitle);
  };

  const handleRegenerate = async (assistantIndex: number) => {
    if (!activeThread || sending) return;
    const truncated = activeThread.messages.slice(0, assistantIndex);
    if (truncated.length === 0) return;
    await sendConversation(truncated);
  };

  const handleCopyCode = (key: string, code: string) => {
    navigator.clipboard.writeText(code);
    setCopiedCodeKey(key);
    window.setTimeout(() => setCopiedCodeKey(null), 1600);
  };

  const handleCopyMessage = (msgId: string, text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedMsgId(msgId);
    window.setTimeout(() => setCopiedMsgId(null), 1600);
  };

  const renderSidebarBody = () => (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between px-3.5 py-3 border-b border-zinc-200 dark:border-[#232329]">
        <div className="flex items-center gap-2.5">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#0f0f0f] dark:bg-white text-white dark:text-[#0f0f0f] font-display text-xs font-bold">
            Y
          </div>
          <span className="font-display text-sm font-bold tracking-tight text-[#0f0f0f] dark:text-white">
            YAJU &amp; AI
          </span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={handleNewChat}
            title="新しいチャット"
            aria-label="新しいチャット"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[#52525b] hover:bg-zinc-200/70 dark:text-[#a1a1aa] dark:hover:bg-[#23232a]"
          >
            <Plus className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => {
              setSidebarOpen(false);
              setMobileDrawerOpen(false);
            }}
            aria-label="サイドバーを閉じる"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[#52525b] hover:bg-zinc-200/70 dark:text-[#a1a1aa] dark:hover:bg-[#23232a]"
          >
            <PanelLeftClose className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="p-2.5">
        <div className="flex h-9 items-center gap-2 rounded-lg border border-zinc-200 dark:border-[#26262d] bg-white dark:bg-[#101014] px-2.5">
          <Search className="h-3.5 w-3.5 text-[#71717a] shrink-0" />
          <input
            type="text"
            value={threadFilter}
            onChange={(e) => setThreadFilter(e.target.value)}
            placeholder="スレッドを検索..."
            className="h-full w-full bg-transparent text-xs text-[#0f0f0f] dark:text-white placeholder:text-[#71717a] focus:outline-none"
          />
          {threadFilter && (
            <button
              type="button"
              onClick={() => setThreadFilter('')}
              className="text-[#71717a] hover:text-[#0f0f0f] dark:hover:text-white"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      <div className="kuro-scroll flex-1 overflow-y-auto px-2 pb-3 flex flex-col gap-3">
        {groupedThreads.map(([groupLabel, list]) => (
          <div key={groupLabel} className="flex flex-col gap-0.5">
            <span className="px-2.5 py-1 text-[11px] font-medium text-[#71717a] dark:text-[#71717a]">
              {groupLabel}
            </span>
            {list.map((th) => {
              const isCur = th.id === activeThread?.id;
              return (
                <div
                  key={th.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    setErrorMsg(null);
                    setActiveThreadId(th.id);
                    setMobileDrawerOpen(false);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      setErrorMsg(null);
                      setActiveThreadId(th.id);
                      setMobileDrawerOpen(false);
                    }
                  }}
                  className={`group flex min-h-[40px] cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[13px] transition-colors ${
                    isCur
                      ? 'bg-zinc-200/80 dark:bg-[#222229] font-medium text-[#0f0f0f] dark:text-white'
                      : 'text-[#52525b] dark:text-[#a1a1aa] hover:bg-zinc-200/45 dark:hover:bg-[#1a1a20]'
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <MessageSquare className="h-3.5 w-3.5 shrink-0 opacity-60" />
                    <span className="truncate">{th.title}</span>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => handleDeleteThread(th.id, e)}
                    aria-label="チャットを削除"
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded opacity-0 group-hover:opacity-75 hover:!opacity-100 hover:bg-red-500/15 hover:text-red-500 transition-opacity"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
        ))}
      </div>

      <div className="border-t border-zinc-200 dark:border-[#232329] px-3.5 py-2.5 text-[11px] text-[#71717a] flex items-center justify-between">
        <span>YAJU &amp; AI Workspace</span>
        <span className="font-mono">v1.5</span>
      </div>
    </div>
  );

  return (
    <div className="relative flex h-[calc(100vh-8.25rem)] lg:h-[calc(100vh-5.25rem)] min-h-[560px] overflow-hidden rounded-2xl border border-zinc-200 dark:border-[#232329] bg-white dark:bg-[#0e0e11]">
      {/* Desktop Collapsible History Sidebar */}
      {sidebarOpen && (
        <aside className="hidden md:flex w-[260px] shrink-0 flex-col border-r border-zinc-200 dark:border-[#232329] bg-[#f7f7f8] dark:bg-[#131317]">
          {renderSidebarBody()}
        </aside>
      )}

      {/* Mobile / iPad Slide-Over History Drawer */}
      {mobileDrawerOpen && (
        <div
          className="md:hidden fixed inset-0 z-50 flex bg-black/50 backdrop-blur-xs"
          onClick={() => setMobileDrawerOpen(false)}
        >
          <aside
            onClick={(e) => e.stopPropagation()}
            className="h-full w-72 bg-[#f7f7f8] dark:bg-[#131317] border-r border-zinc-200 dark:border-[#232329] shadow-2xl"
          >
            {renderSidebarBody()}
          </aside>
        </div>
      )}

      {/* Main Studio Workspace */}
      <div className="flex flex-1 min-w-0 flex-col bg-white dark:bg-[#0e0e11]">
        {/* Crisp Top Navigation & Unified Model Dropdown */}
        <header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-zinc-200 dark:border-[#232329] px-3 sm:px-5">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => setMobileDrawerOpen(true)}
              aria-label="履歴を開く"
              className="md:hidden flex h-9 w-9 items-center justify-center rounded-lg text-[#52525b] hover:bg-zinc-100 dark:text-[#a1a1aa] dark:hover:bg-[#1c1c22]"
            >
              <PanelLeftOpen className="h-4 w-4" />
            </button>

            {!sidebarOpen && (
              <button
                type="button"
                onClick={() => setSidebarOpen(true)}
                aria-label="履歴パネルを表示"
                className="hidden md:flex h-9 w-9 items-center justify-center rounded-lg text-[#52525b] hover:bg-zinc-100 dark:text-[#a1a1aa] dark:hover:bg-[#1c1c22]"
              >
                <PanelLeftOpen className="h-4 w-4" />
              </button>
            )}

            {/* Studio Model Switcher Popover (ChatGPT / Gemini pattern) */}
            <div ref={modelMenuRef} className="relative">
              <button
                type="button"
                onClick={() => setModelMenuOpen((o) => !o)}
                className="flex min-h-[38px] items-center gap-2 rounded-xl px-2.5 py-1.5 text-left hover:bg-zinc-100 dark:hover:bg-[#1a1a20] transition-colors"
              >
                <span className="text-sm font-semibold text-[#0f0f0f] dark:text-white truncate max-w-[190px] sm:max-w-[280px]">
                  {activeModelMeta?.name}
                </span>
                <span className="hidden sm:inline font-mono text-[11px] text-[#71717a]">
                  {activeMode === 'api' ? 'API' : '無料'}
                </span>
                <ChevronDown className="h-4 w-4 text-[#71717a] shrink-0" />
              </button>

              {modelMenuOpen && (
                <div className="kuro-scroll absolute left-0 top-[calc(100%+6px)] z-50 max-h-[70vh] w-[320px] sm:w-[370px] overflow-y-auto rounded-2xl border border-zinc-200 dark:border-[#2a2a32] bg-white dark:bg-[#17171c] p-2 shadow-2xl">
                  <div className="px-2.5 py-1.5 text-[11px] font-semibold text-[#71717a] flex items-center gap-1.5">
                    <Sparkles className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                    <span>APIなし (YAJU &amp; AI · 無料推論モデル)</span>
                  </div>
                  <div className="flex flex-col gap-0.5 mb-2">
                    {noApiModels.map((m) => {
                      const selected = activeModelMeta?.id === m.id && activeMode === 'no-api';
                      return (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => handleSelectModel(m)}
                          className={`flex w-full items-start justify-between gap-2 rounded-xl px-3 py-2 text-left transition-colors ${
                            selected
                              ? 'bg-zinc-100 dark:bg-[#23232b]'
                              : 'hover:bg-zinc-50 dark:hover:bg-[#1e1e25]'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-[#0f0f0f] dark:text-white truncate">
                              {m.name}
                            </div>
                            <div className="text-[11px] text-[#71717a] line-clamp-1">
                              {m.provider} · {m.description}
                            </div>
                          </div>
                          {selected && <Check className="h-4 w-4 text-blue-600 dark:text-blue-400 shrink-0 mt-0.5" />}
                        </button>
                      );
                    })}
                  </div>

                  <div className="border-t border-zinc-200 dark:border-[#25252d] pt-2 px-2.5 py-1.5 text-[11px] font-semibold text-[#71717a] flex items-center justify-between">
                    <span className="flex items-center gap-1.5">
                      <KeyRound className="h-3.5 w-3.5" />
                      <span>APIあり (Gemini Server API)</span>
                    </span>
                    {!hasServerGeminiKey && (
                      <span className="text-[10px] text-amber-600 dark:text-amber-400">
                        キー未設定
                      </span>
                    )}
                  </div>
                  <div className="flex flex-col gap-0.5">
                    {apiModels.map((m) => {
                      const selected = activeModelMeta?.id === m.id && activeMode === 'api';
                      return (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => handleSelectModel(m)}
                          className={`flex w-full items-start justify-between gap-2 rounded-xl px-3 py-2 text-left transition-colors ${
                            selected
                              ? 'bg-zinc-100 dark:bg-[#23232b]'
                              : 'hover:bg-zinc-50 dark:hover:bg-[#1e1e25]'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-[#0f0f0f] dark:text-white truncate">
                              {m.name}
                            </div>
                            <div className="text-[11px] text-[#71717a] line-clamp-1">
                              {m.description}
                            </div>
                          </div>
                          {selected && <Check className="h-4 w-4 text-blue-600 dark:text-blue-400 shrink-0 mt-0.5" />}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setEnableWebSearch((w) => !w)}
              title="リアルタイムWeb検索・Wikipedia参照を回答に統合"
              className={`flex h-9 items-center gap-1.5 rounded-xl border px-3 text-xs font-medium transition-colors whitespace-nowrap ${
                enableWebSearch
                  ? 'border-blue-500/40 bg-blue-50 dark:bg-blue-950/35 text-blue-700 dark:text-blue-300'
                  : 'border-zinc-200 dark:border-[#2a2a32] text-[#52525b] dark:text-[#a1a1aa] hover:bg-zinc-100 dark:hover:bg-[#1c1c22]'
              }`}
            >
              <Globe className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Web検索</span>
              <span className="font-mono text-[11px]">{enableWebSearch ? 'ON' : 'OFF'}</span>
            </button>

            <button
              type="button"
              onClick={handleNewChat}
              className="flex h-9 items-center gap-1.5 rounded-xl border border-zinc-200 dark:border-[#2a2a32] px-3 text-xs font-medium text-[#0f0f0f] dark:text-white hover:bg-zinc-100 dark:hover:bg-[#1c1c22] whitespace-nowrap"
            >
              <Plus className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">新規チャット</span>
            </button>
          </div>
        </header>

        {/* Scrollable Editorial Message Stream */}
        <div className="kuro-scroll flex-1 overflow-y-auto px-4 sm:px-6">
          {!activeThread || activeThread.messages.length === 0 ? (
            <div className="mx-auto flex h-full max-w-2xl flex-col items-center justify-center gap-8 py-10">
              <div className="flex flex-col items-center gap-2.5 text-center">
                <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-[#0f0f0f] dark:text-white">
                  YAJU &amp; AI
                </h1>
                <p className="max-w-md text-sm text-[#52525b] dark:text-[#a1a1aa]">
                  コーディング、技術リサーチ、文章作成、構造化分析をリアルタイムWeb知識と高精度推論でサポートします。
                </p>
              </div>

              <div className="grid w-full grid-cols-1 sm:grid-cols-2 gap-3">
                {STARTER_CARDS.map((card) => {
                  const Icon = card.icon;
                  return (
                    <button
                      key={card.title}
                      type="button"
                      onClick={() => handleSend(card.prompt)}
                      className="group flex flex-col gap-1.5 rounded-xl border border-zinc-200 dark:border-[#25252d] bg-white dark:bg-[#141418] p-4 text-left hover:border-zinc-400 dark:hover:border-[#3e3e4a] transition-colors"
                    >
                      <div className="flex items-center gap-2 text-xs font-medium text-[#71717a]">
                        <Icon className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
                        <span>{card.category}</span>
                      </div>
                      <span className="text-sm font-semibold text-[#0f0f0f] dark:text-white group-hover:text-blue-600 dark:group-hover:text-blue-400 transition-colors">
                        {card.title}
                      </span>
                      <span className="text-xs text-[#52525b] dark:text-[#9ca3af] line-clamp-2">
                        {card.prompt}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="mx-auto flex max-w-3xl flex-col gap-7 py-6 sm:py-8">
              {activeThread.messages.map((msg, msgIdx) => {
                const isUser = msg.role === 'user';
                if (isUser) {
                  return (
                    <div key={msg.id} className="flex justify-end">
                      <div className="max-w-[82%] rounded-2xl bg-[#f4f4f5] dark:bg-[#1e1e24] px-4 py-3 text-[15px] leading-relaxed text-[#0f0f0f] dark:text-white whitespace-pre-wrap break-words">
                        {msg.content}
                      </div>
                    </div>
                  );
                }

                return (
                  <article key={msg.id} className="flex items-start gap-3.5">
                    <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-zinc-200 dark:border-[#2e2e36] bg-zinc-50 dark:bg-[#17171c] font-display text-xs font-bold text-[#0f0f0f] dark:text-white">
                      Y
                    </div>

                    <div className="flex flex-1 min-w-0 flex-col gap-3">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-[#71717a]">
                        <span className="font-medium text-[#0f0f0f] dark:text-[#e4e4e7]">
                          {msg.modelUsed || activeModelMeta?.name}
                        </span>
                        {msg.elapsedMs !== undefined && (
                          <span className="font-mono text-[11px] tabular-nums">
                            · {(msg.elapsedMs / 1000).toFixed(2)}s
                          </span>
                        )}
                      </div>

                      <MarkdownBlocks
                        content={msg.content}
                        onCopyCode={handleCopyCode}
                        copiedCodeKey={copiedCodeKey}
                        onOpenProxyUrl={onOpenProxyUrl}
                      />

                      {msg.citations && msg.citations.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5 pt-1">
                          <span className="text-[11px] font-medium text-[#71717a] mr-1">
                            出典:
                          </span>
                          {msg.citations.slice(0, 5).map((cit, cIdx) => (
                            <button
                              key={`${cit.url}-${cIdx}`}
                              type="button"
                              onClick={() =>
                                onOpenProxyUrl
                                  ? onOpenProxyUrl(cit.url)
                                  : window.open(cit.url, '_blank', 'noopener,noreferrer')
                              }
                              className="inline-flex max-w-[230px] items-center gap-1.5 rounded-lg border border-zinc-200 dark:border-[#27272e] bg-zinc-50 dark:bg-[#15151a] px-2.5 py-1 text-[11px] text-[#52525b] dark:text-[#a1a1aa] hover:border-blue-500/50 hover:text-blue-600 dark:hover:text-blue-400 transition-colors"
                            >
                              <span className="font-mono text-[10px] opacity-70">[{cIdx + 1}]</span>
                              <span className="truncate">{cit.title || cit.url}</span>
                            </button>
                          ))}
                        </div>
                      )}

                      {/* Assistant Action Row */}
                      <div className="flex items-center gap-1 pt-0.5 text-xs text-[#71717a]">
                        <button
                          type="button"
                          onClick={() => handleCopyMessage(msg.id || String(msgIdx), msg.content)}
                          className="inline-flex min-h-[30px] items-center gap-1 rounded-lg px-2 py-1 hover:bg-zinc-100 dark:hover:bg-[#1a1a20] hover:text-[#0f0f0f] dark:hover:text-white transition-colors"
                        >
                          {copiedMsgId === (msg.id || String(msgIdx)) ? (
                            <>
                              <Check className="h-3.5 w-3.5 text-emerald-500" />
                              <span className="text-emerald-600 dark:text-emerald-400">コピー済み</span>
                            </>
                          ) : (
                            <>
                              <Copy className="h-3.5 w-3.5" />
                              <span>コピー</span>
                            </>
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={sending}
                          onClick={() => handleRegenerate(msgIdx)}
                          className="inline-flex min-h-[30px] items-center gap-1 rounded-lg px-2 py-1 hover:bg-zinc-100 dark:hover:bg-[#1a1a20] hover:text-[#0f0f0f] dark:hover:text-white transition-colors disabled:opacity-40"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          <span>再生成</span>
                        </button>
                      </div>
                    </div>
                  </article>
                );
              })}

              {sending && (
                <div className="flex items-start gap-3.5">
                  <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-zinc-200 dark:border-[#2e2e36] bg-zinc-50 dark:bg-[#17171c] font-display text-xs font-bold text-[#0f0f0f] dark:text-white">
                    Y
                  </div>
                  <div className="flex flex-1 flex-col gap-2 py-1">
                    <span className="text-xs font-medium text-[#71717a]">
                      {activeModelMeta?.name} が回答を生成中...
                    </span>
                    <div className="h-3 w-3/4 rounded bg-zinc-200 dark:bg-[#222229] animate-pulse" />
                    <div className="h-3 w-1/2 rounded bg-zinc-200 dark:bg-[#222229] animate-pulse" />
                  </div>
                </div>
              )}

              {errorMsg && (
                <div className="rounded-xl border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/30 px-4 py-3 text-xs text-red-700 dark:text-red-400">
                  {errorMsg}
                </div>
              )}

              <div ref={scrollBottomRef} />
            </div>
          )}
        </div>

        {/* Clean Studio Composer */}
        <div className="shrink-0 px-3 sm:px-6 pb-4 pt-2 bg-white dark:bg-[#0e0e11]">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleSend();
            }}
            className="mx-auto flex max-w-3xl flex-col rounded-2xl border border-zinc-300 dark:border-[#2f2f38] bg-[#f8f9fa] dark:bg-[#151519] px-3.5 pt-2.5 pb-2 focus-within:border-blue-500 transition-colors"
          >
            <textarea
              ref={textareaRef}
              rows={1}
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  handleSend();
                }
              }}
              placeholder="YAJU & AI にメッセージを入力..."
              className="max-h-[180px] min-h-[38px] w-full resize-none bg-transparent text-[15px] leading-relaxed text-[#0f0f0f] dark:text-white placeholder:text-[#71717a] focus:outline-none"
            />

            <div className="flex items-center justify-between pt-2">
              <span className="text-[11px] text-[#71717a] truncate">
                {activeModelMeta?.name} · {enableWebSearch ? 'Web検索統合' : 'オフライン推論'}
              </span>

              <button
                type="submit"
                disabled={!inputText.trim() || sending}
                aria-label="送信"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-blue-600 text-white hover:bg-blue-700 disabled:bg-zinc-300 dark:disabled:bg-[#2a2a32] disabled:text-zinc-500 transition-colors"
              >
                <ArrowUp className="h-4 w-4" />
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
