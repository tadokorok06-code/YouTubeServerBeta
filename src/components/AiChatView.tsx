import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  BookOpen,
  Check,
  ChevronDown,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileCode2,
  FileText,
  Folder,
  FolderGit2,
  Globe,
  Hammer,
  ImagePlus,
  KeyRound,
  Laptop,
  Loader2,
  MessageSquare,
  Monitor,
  PanelLeftClose,
  PanelLeftOpen,
  Paperclip,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Smartphone,
  Sparkles,
  Tablet,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react';
import type {
  AiAccessMode,
  AiAttachment,
  AiBuilderResponse,
  AiChatMessage,
  AiChatResponse,
  AiChatThread,
  AiModelOption,
  GitHubRepoResponse,
} from '../types/invidious';
import { probeApi } from '../lib/api';

interface AiChatViewProps {
  onOpenProxyUrl?: (url: string) => void;
}

type StudioWorkspaceTab = 'chat' | 'builder';
type BuilderRightTab = 'preview' | 'code' | 'github';
type PreviewViewport = 'desktop' | 'ipad' | 'mobile';

const THREADS_STORAGE_KEY = 'sushitube_yaju_ai_threads_v1';
const DEFAULT_GITHUB_REPO = 'yaju114514810/YouTubeServerBeta';

const FALLBACK_MODELS: AiModelOption[] = [
  {
    id: 'yaju-ai-pro',
    name: 'YAJU & AI 2.0 Ultra (マルチソース並列解析)',
    provider: 'YAJU Engine + 1000+Web',
    mode: 'no-api',
    badge: 'RAG',
    description: 'Wikipedia日英・Web検索・Qiita・Zenn・GitHub・MDN・StackOverflow等を高速統合。',
  },
  {
    id: 'yaju-web-rag',
    name: 'YAJU Deep Research (深掘り調査)',
    provider: 'Live Multi-Source + 本文抽出',
    mode: 'no-api',
    badge: '調査',
    description: 'ページ本文の直接抽出・学術arXiv・複数ソース比較レポートに特化。',
  },
  {
    id: 'llm7-kimi-code',
    name: 'Kimi K2.7 Code (サイト構築・設計)',
    provider: 'Free Cloud API',
    mode: 'no-api',
    badge: 'CODE',
    description: 'HTML/CSS/TSアプリ生成と高度なシステム設計に強い無料コード特化モデル。',
  },
  {
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    provider: 'Gemini Server API',
    mode: 'api',
    badge: 'API',
    description: '高速・低遅延なGemini標準モデル。画像・ファイルマルチモーダル対応。',
  },
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    provider: 'Gemini Server API',
    mode: 'api',
    badge: 'API',
    description: '深い思考推論 (ThinkingLevel HIGH) でWeb生成や難問を解決。',
  },
  {
    id: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    provider: 'Gemini Server API',
    mode: 'api',
    badge: 'API',
    description: '高難易度コーディング・複雑な設計・長文マルチモーダル解析モデル。',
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

const BUILDER_TEMPLATES = [
  {
    label: '🎬 動画ストリーミングUI',
    prompt:
      'YouTube風の洗練された動画ポータルサイトを作成してください。検索バー、カテゴリフィルタ、再生モーダル、コメント投稿、お気に入り保存機能とレスポンシブグリッドを実装してください。',
  },
  {
    label: '🎮 ブラウザミニゲーム',
    prompt:
      'PCキーボードとiPadタッチの両方で快適に遊べる、HTML5 Canvas製のスタイリッシュなブロック崩し＆コンボスコア付きアーケードゲームを作成してください。',
  },
  {
    label: '📊 分析ダッシュボード',
    prompt:
      'リアルタイム風に動く売上・アクセスKPIカード、Canvas棒グラフ・折れ線グラフ、検索・フィルタ付きデータテーブルを備えたSaaS管理ダッシュボードを作成してください。',
  },
  {
    label: '🧮 高機能関数電卓',
    prompt:
      '計算履歴、sin/cos/tan/log計算、ダーク/ライト切替を備えたプロ仕様のWeb関数電卓アプリを作成してください。',
  },
] as const;

const DEFAULT_BUILDER_HTML = `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <script src="https://cdn.tailwindcss.com"></script>
  <title>YAJU AI Studio Preview</title>
</head>
<body class="min-h-screen bg-zinc-950 text-zinc-100 flex items-center justify-center p-6">
  <div class="max-w-lg w-full rounded-2xl border border-zinc-800 bg-zinc-900/90 p-7 text-center shadow-2xl">
    <div class="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-blue-600/20 text-blue-400 font-bold text-xl">Y</div>
    <h1 class="text-xl font-bold tracking-tight mb-2">YAJU AI Studio サイト制作モード</h1>
    <p class="text-sm text-zinc-400 leading-relaxed mb-5">
      左のパネルに作りたいサイトやアプリの内容を入力するか、画像・コードファイル・GitHubのファイルを添付して「サイト生成」を押すと、ここにライブプレビューが表示されます。
    </p>
    <div class="inline-flex items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-800/80 px-3 py-1.5 text-xs font-mono text-zinc-300">
      Ready · Tailwind CSS + ES6 JS
    </div>
  </div>
</body>
</html>`;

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

async function readFilesToAttachments(files: FileList | File[]): Promise<AiAttachment[]> {
  const list = Array.from(files).slice(0, 5);
  const out: AiAttachment[] = [];

  for (const file of list) {
    if (file.size > 4_500_000) continue;
    const isImage = file.type.startsWith('image/');
    if (isImage) {
      const dataBase64 = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => resolve('');
        reader.readAsDataURL(file);
      });
      if (dataBase64) {
        out.push({
          id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          name: file.name || 'image.png',
          mimeType: file.type || 'image/png',
          sizeBytes: file.size,
          kind: 'image',
          dataBase64,
        });
      }
    } else {
      const textContent = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => resolve('');
        reader.readAsText(file);
      });
      out.push({
        id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name: file.name || 'file.txt',
        mimeType: file.type || 'text/plain',
        sizeBytes: file.size,
        kind: 'text',
        textContent: textContent.slice(0, 20_000),
      });
    }
  }
  return out;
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
          const codeBody =
            firstNl > -1 ? seg.slice(firstNl + 1, -3).replace(/\n$/, '') : seg.slice(3, -3);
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
  const [workspaceTab, setWorkspaceTab] = useState<StudioWorkspaceTab>('chat');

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

  // Multimodal attachments shared for Chat & Builder Studio
  const [attachments, setAttachments] = useState<AiAttachment[]>([]);
  const [msgAttachmentsMap, setMsgAttachmentsMap] = useState<Record<string, AiAttachment[]>>({});
  const chatFileInputRef = useRef<HTMLInputElement | null>(null);
  const builderFileInputRef = useRef<HTMLInputElement | null>(null);

  // AI Studio Site Builder state
  const [builderPrompt, setBuilderPrompt] = useState('');
  const [builderHtml, setBuilderHtml] = useState<string>(DEFAULT_BUILDER_HTML);
  const [builderSummary, setBuilderSummary] = useState<string>('');
  const [builderMeta, setBuilderMeta] = useState<{ provider: string; elapsedMs: number } | null>(null);
  const [buildingSite, setBuildingSite] = useState(false);
  const [builderError, setBuilderError] = useState<string | null>(null);
  const [iterateOnCurrent, setIterateOnCurrent] = useState(false);
  const [builderRightTab, setBuilderRightTab] = useState<BuilderRightTab>('preview');
  const [previewViewport, setPreviewViewport] = useState<PreviewViewport>('desktop');
  const [previewNonce, setPreviewNonce] = useState(0);
  const [copiedBuilderCode, setCopiedBuilderCode] = useState(false);

  // GitHub Integration state (default: yaju114514810/YouTubeServerBeta)
  const [ghRepoInput, setGhRepoInput] = useState(DEFAULT_GITHUB_REPO);
  const [ghBranchInput, setGhBranchInput] = useState('');
  const [ghPath, setGhPath] = useState('');
  const [ghData, setGhData] = useState<GitHubRepoResponse | null>(null);
  const [ghLoading, setGhLoading] = useState(false);
  const [ghError, setGhError] = useState<string | null>(null);
  const [ghContextFiles, setGhContextFiles] = useState<{ path: string; content: string }[]>([]);
  const [ghPushPath, setGhPushPath] = useState('index.html');
  const [ghPushMessage, setGhPushMessage] = useState('Update site via YAJU AI Studio');
  const [ghPushToken, setGhPushToken] = useState('');
  const [ghPushing, setGhPushing] = useState(false);
  const [ghPushResult, setGhPushResult] = useState<{ url: string; sha: string } | null>(null);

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
    setBuilderError(null);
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
    setWorkspaceTab('chat');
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

  const handleFilesSelected = async (files: FileList | File[] | null) => {
    if (!files || files.length === 0) return;
    const added = await readFilesToAttachments(files);
    if (added.length > 0) {
      setAttachments((prev) => [...prev, ...added].slice(0, 5));
    }
  };

  const handleComposerPaste = async (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const imageFiles: File[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) imageFiles.push(f);
      }
    }
    if (imageFiles.length > 0) {
      e.preventDefault();
      await handleFilesSelected(imageFiles);
    }
  };

  const sendConversation = async (
    baseMessages: AiChatMessage[],
    threadTitleHint?: string,
    attachedForTurn?: AiAttachment[],
  ) => {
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
          attachments: attachedForTurn && attachedForTurn.length > 0 ? attachedForTurn : undefined,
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
    if ((!prompt && attachments.length === 0) || sending || !activeThread) return;
    const turnAttachments = overridePrompt ? [] : [...attachments];
    if (!overridePrompt) {
      setInputText('');
      setAttachments([]);
    }

    const msgId = `u_${Date.now()}`;
    if (turnAttachments.length > 0) {
      setMsgAttachmentsMap((prev) => ({ ...prev, [msgId]: turnAttachments }));
    }

    const userMsg: AiChatMessage = {
      id: msgId,
      role: 'user',
      content: prompt || '添付した画像・ファイルを解析して詳しく解説してください。',
      createdAt: Date.now(),
    };

    const nextMessages = [...activeThread.messages, userMsg];
    const nextTitle =
      activeThread.messages.length === 0
        ? (userMsg.content || '添付解析').slice(0, 36) +
          (userMsg.content.length > 36 ? '…' : '')
        : activeThread.title;

    await sendConversation(nextMessages, nextTitle, turnAttachments);
  };

  const handleRegenerate = async (assistantIndex: number) => {
    if (!activeThread || sending) return;
    const truncated = activeThread.messages.slice(0, assistantIndex);
    if (truncated.length === 0) return;
    const lastUser = [...truncated].reverse().find((m) => m.role === 'user');
    const attachedForTurn = lastUser?.id ? msgAttachmentsMap[lastUser.id] : undefined;
    await sendConversation(truncated, undefined, attachedForTurn);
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

  // --- AI Studio Builder Handlers ---
  const handleBuildSite = async (overridePrompt?: string) => {
    const promptText = (overridePrompt ?? builderPrompt).trim();
    if (!promptText || buildingSite) return;
    setBuildingSite(true);
    setBuilderError(null);

    try {
      const res = await fetch('/api/ai/builder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: promptText,
          mode: activeMode,
          modelId: activeModelMeta?.id || (activeMode === 'api' ? 'gemini-4-neon' : 'llm7-kimi-code'),
          currentHtml: iterateOnCurrent ? builderHtml : undefined,
          attachments: attachments.length > 0 ? attachments : undefined,
          githubContext:
            ghContextFiles.length > 0
              ? { repo: ghRepoInput.trim() || DEFAULT_GITHUB_REPO, files: ghContextFiles }
              : undefined,
          enableWebSearch,
        }),
      });
      const data = (await res.json()) as AiBuilderResponse;
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `サイト生成エラー (${res.status})`);
      }
      setBuilderHtml(data.previewHtml);
      setBuilderSummary(data.summary);
      setBuilderMeta({ provider: data.providerLabel, elapsedMs: data.elapsedMs });
      setIterateOnCurrent(true);
      setBuilderRightTab('preview');
      setPreviewNonce((n) => n + 1);
    } catch (err) {
      setBuilderError(err instanceof Error ? err.message : 'サイト生成に失敗しました');
    } finally {
      setBuildingSite(false);
    }
  };

  const handleDownloadBuilderHtml = () => {
    const blob = new Blob([builderHtml], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'sushitube-ai-studio-site.html';
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  };

  // --- GitHub Sync Handlers ---
  const loadGitHubPath = async (targetPath = ghPath) => {
    const repo = ghRepoInput.trim() || DEFAULT_GITHUB_REPO;
    setGhLoading(true);
    setGhError(null);
    setGhPushResult(null);
    try {
      const qs = new URLSearchParams({ repo, path: targetPath });
      if (ghBranchInput.trim()) qs.set('branch', ghBranchInput.trim());
      const res = await fetch(`/api/github/repo?${qs.toString()}`);
      const data = (await res.json()) as GitHubRepoResponse;
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `GitHub取得失敗 (${res.status})`);
      }
      setGhData(data);
      setGhPath(targetPath);
      if (data.branch && !ghBranchInput) setGhBranchInput(data.branch);
    } catch (err) {
      setGhError(err instanceof Error ? err.message : 'GitHub接続エラー');
    } finally {
      setGhLoading(false);
    }
  };

  useEffect(() => {
    if (workspaceTab === 'builder' && builderRightTab === 'github' && !ghData && !ghLoading) {
      void loadGitHubPath('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceTab, builderRightTab]);

  const handleAddGhFileToContext = () => {
    if (!ghData?.fileContent) return;
    const fc = ghData.fileContent;
    setGhContextFiles((prev) => {
      const filtered = prev.filter((x) => x.path !== fc.path);
      return [...filtered, { path: fc.path, content: fc.content }].slice(0, 4);
    });
  };

  const handlePushToGitHub = async () => {
    if (ghPushing) return;
    setGhPushing(true);
    setGhError(null);
    setGhPushResult(null);
    try {
      const res = await fetch('/api/github/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repo: ghRepoInput.trim() || DEFAULT_GITHUB_REPO,
          branch: ghBranchInput.trim() || 'main',
          path: ghPushPath.trim() || 'index.html',
          content: builderHtml,
          message: ghPushMessage.trim() || 'Update via YAJU AI Studio',
          token: ghPushToken.trim(),
        }),
      });
      const data = (await res.json()) as {
        ok: boolean;
        htmlUrl?: string;
        commitSha?: string;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `GitHub Pushエラー (${res.status})`);
      }
      setGhPushResult({ url: data.htmlUrl || '', sha: data.commitSha || '' });
    } catch (err) {
      setGhError(err instanceof Error ? err.message : 'GitHub Pushに失敗しました');
    } finally {
      setGhPushing(false);
    }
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
                    setWorkspaceTab('chat');
                    setMobileDrawerOpen(false);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      setErrorMsg(null);
                      setActiveThreadId(th.id);
                      setWorkspaceTab('chat');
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
        <span>YAJU &amp; AI Studio</span>
        <span className="font-mono">v2.0</span>
      </div>
    </div>
  );

  const renderAttachmentBar = (compact = false) => {
    if (attachments.length === 0 && ghContextFiles.length === 0) return null;
    return (
      <div className={`flex flex-wrap items-center gap-1.5 ${compact ? 'pb-2' : 'pb-2'}`}>
        {attachments.map((att) => (
          <div
            key={att.id}
            className="flex items-center gap-1.5 rounded-lg border border-zinc-200 dark:border-[#2e2e36] bg-white dark:bg-[#1c1c23] px-2 py-1 text-[11px]"
          >
            {att.kind === 'image' && att.dataBase64 ? (
              <img
                src={att.dataBase64}
                alt={att.name}
                className="h-5 w-5 rounded object-cover shrink-0"
              />
            ) : (
              <FileCode2 className="h-3.5 w-3.5 text-blue-500 shrink-0" />
            )}
            <span className="max-w-[120px] truncate font-medium text-[#0f0f0f] dark:text-[#e4e4e7]">
              {att.name}
            </span>
            <button
              type="button"
              onClick={() => setAttachments((prev) => prev.filter((x) => x.id !== att.id))}
              aria-label="添付を削除"
              className="text-[#71717a] hover:text-red-500"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ))}
        {workspaceTab === 'builder' &&
          ghContextFiles.map((gf) => (
            <div
              key={`gh-${gf.path}`}
              className="flex items-center gap-1.5 rounded-lg border border-purple-500/30 bg-purple-500/10 px-2 py-1 text-[11px] text-purple-700 dark:text-purple-300"
            >
              <FolderGit2 className="h-3.5 w-3.5 shrink-0" />
              <span className="max-w-[140px] truncate font-mono">{gf.path}</span>
              <button
                type="button"
                onClick={() =>
                  setGhContextFiles((prev) => prev.filter((x) => x.path !== gf.path))
                }
                aria-label="GitHub参照を削除"
                className="hover:text-red-500"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ))}
      </div>
    );
  };

  return (
    <div className="relative flex h-[calc(100vh-8.25rem)] lg:h-[calc(100vh-5.25rem)] min-h-[580px] overflow-hidden rounded-2xl border border-zinc-200 dark:border-[#232329] bg-white dark:bg-[#0e0e11]">
      {/* Desktop Collapsible History Sidebar */}
      {sidebarOpen && workspaceTab === 'chat' && (
        <aside className="hidden md:flex w-[250px] shrink-0 flex-col border-r border-zinc-200 dark:border-[#232329] bg-[#f7f7f8] dark:bg-[#131317]">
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
        {/* Crisp Top Navigation & Studio Mode Switcher */}
        <header className="flex min-h-[56px] shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-200 dark:border-[#232329] px-3 sm:px-5 py-1.5">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => setMobileDrawerOpen(true)}
              aria-label="履歴を開く"
              className="md:hidden flex h-9 w-9 items-center justify-center rounded-lg text-[#52525b] hover:bg-zinc-100 dark:text-[#a1a1aa] dark:hover:bg-[#1c1c22]"
            >
              <PanelLeftOpen className="h-4 w-4" />
            </button>

            {(!sidebarOpen || workspaceTab === 'builder') && (
              <button
                type="button"
                onClick={() => {
                  setWorkspaceTab('chat');
                  setSidebarOpen(true);
                }}
                aria-label="履歴パネルを表示"
                className="hidden md:flex h-9 w-9 items-center justify-center rounded-lg text-[#52525b] hover:bg-zinc-100 dark:text-[#a1a1aa] dark:hover:bg-[#1c1c22]"
              >
                <PanelLeftOpen className="h-4 w-4" />
              </button>
            )}

            {/* Studio Model Switcher Popover */}
            <div ref={modelMenuRef} className="relative">
              <button
                type="button"
                onClick={() => setModelMenuOpen((o) => !o)}
                className="flex min-h-[38px] items-center gap-2 rounded-xl px-2.5 py-1.5 text-left hover:bg-zinc-100 dark:hover:bg-[#1a1a20] transition-colors"
              >
                <span className="text-xs sm:text-sm font-semibold text-[#0f0f0f] dark:text-white truncate max-w-[160px] sm:max-w-[260px]">
                  {activeModelMeta?.name}
                </span>
                <span className="hidden sm:inline font-mono text-[11px] text-[#71717a]">
                  {activeMode === 'api' ? 'API' : '無料'}
                </span>
                <ChevronDown className="h-4 w-4 text-[#71717a] shrink-0" />
              </button>

              {modelMenuOpen && (
                <div className="kuro-scroll absolute left-0 top-[calc(100%+6px)] z-50 max-h-[70vh] w-[320px] sm:w-[380px] overflow-y-auto rounded-2xl border border-zinc-200 dark:border-[#2a2a32] bg-white dark:bg-[#17171c] p-2 shadow-2xl">
                  <div className="px-2.5 py-1.5 text-[11px] font-semibold text-[#71717a] flex items-center gap-1.5">
                    <Sparkles className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                    <span>APIなし (YAJU &amp; AI · 無料マルチソース推論)</span>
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
                          {selected && (
                            <Check className="h-4 w-4 text-blue-600 dark:text-blue-400 shrink-0 mt-0.5" />
                          )}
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
                        環境変数未設定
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
                          {selected && (
                            <Check className="h-4 w-4 text-blue-600 dark:text-blue-400 shrink-0 mt-0.5" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            {/* Chat vs AI Studio Site Builder Switcher */}
            <div className="flex items-center rounded-xl border border-zinc-200 dark:border-[#2a2a32] bg-zinc-100/80 dark:bg-[#16161b] p-0.5">
              <button
                type="button"
                onClick={() => setWorkspaceTab('chat')}
                className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                  workspaceTab === 'chat'
                    ? 'bg-white dark:bg-[#25252d] text-[#0f0f0f] dark:text-white shadow-xs'
                    : 'text-[#52525b] dark:text-[#a1a1aa]'
                }`}
              >
                <MessageSquare className="h-3.5 w-3.5" />
                <span>チャット</span>
              </button>
              <button
                type="button"
                onClick={() => setWorkspaceTab('builder')}
                className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                  workspaceTab === 'builder'
                    ? 'bg-blue-600 text-white shadow-xs'
                    : 'text-[#52525b] dark:text-[#a1a1aa]'
                }`}
              >
                <Hammer className="h-3.5 w-3.5" />
                <span>サイト制作スタジオ</span>
              </button>
            </div>

            <button
              type="button"
              onClick={() => setEnableWebSearch((w) => !w)}
              title="Wikipedia・Web検索・Qiita・Zenn・GitHub・MDN・arXiv等を並列統合"
              className={`flex h-9 items-center gap-1.5 rounded-xl border px-2.5 text-xs font-medium transition-colors whitespace-nowrap ${
                enableWebSearch
                  ? 'border-blue-500/40 bg-blue-50 dark:bg-blue-950/35 text-blue-700 dark:text-blue-300'
                  : 'border-zinc-200 dark:border-[#2a2a32] text-[#52525b] dark:text-[#a1a1aa] hover:bg-zinc-100 dark:hover:bg-[#1c1c22]'
              }`}
            >
              <Globe className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">並列Web解析</span>
              <span className="font-mono text-[11px]">{enableWebSearch ? 'ON' : 'OFF'}</span>
            </button>

            {workspaceTab === 'chat' && (
              <button
                type="button"
                onClick={handleNewChat}
                className="flex h-9 items-center gap-1.5 rounded-xl border border-zinc-200 dark:border-[#2a2a32] px-2.5 text-xs font-medium text-[#0f0f0f] dark:text-white hover:bg-zinc-100 dark:hover:bg-[#1c1c22] whitespace-nowrap"
              >
                <Plus className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">新規</span>
              </button>
            )}
          </div>
        </header>

        {/* WORKSPACE 1: CHAT MODE */}
        {workspaceTab === 'chat' ? (
          <>
            <div className="kuro-scroll flex-1 overflow-y-auto px-4 sm:px-6">
              {!activeThread || activeThread.messages.length === 0 ? (
                <div className="mx-auto flex h-full max-w-2xl flex-col items-center justify-center gap-7 py-8">
                  <div className="flex flex-col items-center gap-2 text-center">
                    <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-[#0f0f0f] dark:text-white">
                      YAJU &amp; AI
                    </h1>
                    <p className="max-w-lg text-sm text-[#52525b] dark:text-[#a1a1aa]">
                      Wikipedia日英・Web検索・Qiita・Zenn・MDN・GitHub・StackOverflow・arXivを並列解析。画像・ソースコードの読み込みや、上部の「サイト制作スタジオ」でのアプリ構築にも対応しています。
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
                    const turnAtts = msg.id ? msgAttachmentsMap[msg.id] : undefined;
                    if (isUser) {
                      return (
                        <div key={msg.id || msgIdx} className="flex flex-col items-end gap-2">
                          {turnAtts && turnAtts.length > 0 && (
                            <div className="flex flex-wrap justify-end gap-2 max-w-[82%]">
                              {turnAtts.map((att: AiAttachment) =>
                                att.kind === 'image' && att.dataBase64 ? (
                                  <img
                                    key={att.id}
                                    src={att.dataBase64}
                                    alt={att.name}
                                    className="max-h-36 rounded-xl border border-zinc-200 dark:border-[#2e2e36] object-cover"
                                  />
                                ) : (
                                  <span
                                    key={att.id}
                                    className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 dark:border-[#2e2e36] bg-zinc-100 dark:bg-[#1c1c22] px-2.5 py-1 text-xs font-mono"
                                  >
                                    <FileCode2 className="h-3.5 w-3.5 text-blue-500" />
                                    {att.name}
                                  </span>
                                ),
                              )}
                            </div>
                          )}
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
                              {msg.citations.slice(0, 6).map((cit, cIdx) => (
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
                                  <span className="font-mono text-[10px] opacity-70">
                                    [{cIdx + 1}]
                                  </span>
                                  <span className="truncate">{cit.title || cit.url}</span>
                                </button>
                              ))}
                            </div>
                          )}

                          <div className="flex items-center gap-1 pt-0.5 text-xs text-[#71717a]">
                            <button
                              type="button"
                              onClick={() => handleCopyMessage(msg.id || String(msgIdx), msg.content)}
                              className="inline-flex min-h-[30px] items-center gap-1 rounded-lg px-2 py-1 hover:bg-zinc-100 dark:hover:bg-[#1a1a20] hover:text-[#0f0f0f] dark:hover:text-white transition-colors"
                            >
                              {copiedMsgId === (msg.id || String(msgIdx)) ? (
                                <>
                                  <Check className="h-3.5 w-3.5 text-emerald-500" />
                                  <span className="text-emerald-600 dark:text-emerald-400">
                                    コピー済み
                                  </span>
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
                          {activeModelMeta?.name} がマルチソース解析＆回答生成中...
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

            {/* Clean Multimodal Studio Composer */}
            <div className="shrink-0 px-3 sm:px-6 pb-4 pt-2 bg-white dark:bg-[#0e0e11]">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  handleSend();
                }}
                onDragOver={(e) => e.preventDefault()}
                onDrop={async (e) => {
                  e.preventDefault();
                  await handleFilesSelected(e.dataTransfer.files);
                }}
                className="mx-auto flex max-w-3xl flex-col rounded-2xl border border-zinc-300 dark:border-[#2f2f38] bg-[#f8f9fa] dark:bg-[#151519] px-3.5 pt-2.5 pb-2 focus-within:border-blue-500 transition-colors"
              >
                {renderAttachmentBar(true)}

                <textarea
                  ref={textareaRef}
                  rows={1}
                  value={inputText}
                  onChange={(e) => setInputText(e.target.value)}
                  onPaste={handleComposerPaste}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      handleSend();
                    }
                  }}
                  placeholder="質問を入力、または画像・コードファイルをドラッグ＆ドロップ..."
                  className="max-h-[180px] min-h-[38px] w-full resize-none bg-transparent text-[15px] leading-relaxed text-[#0f0f0f] dark:text-white placeholder:text-[#71717a] focus:outline-none"
                />

                <div className="flex items-center justify-between gap-2 pt-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <input
                      ref={chatFileInputRef}
                      type="file"
                      multiple
                      accept="image/*,.txt,.md,.json,.js,.ts,.tsx,.jsx,.html,.css,.py,.csv,.xml,.yaml,.yml,.sql"
                      className="hidden"
                      onChange={async (e) => {
                        await handleFilesSelected(e.target.files);
                        e.target.value = '';
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => chatFileInputRef.current?.click()}
                      title="画像やソースコードファイルを添付"
                      className="flex h-8 items-center gap-1 rounded-lg border border-zinc-200 dark:border-[#2e2e36] bg-white dark:bg-[#1e1e24] px-2 text-xs font-medium text-[#52525b] dark:text-[#d4d4d8] hover:border-blue-500/50"
                    >
                      <ImagePlus className="h-3.5 w-3.5" />
                      <span className="hidden sm:inline">画像 / ファイル</span>
                    </button>

                    <span className="text-[11px] text-[#71717a] truncate">
                      {activeModelMeta?.name} ·{' '}
                      {enableWebSearch ? '並列Web検索' : 'オフライン推論'}
                    </span>
                  </div>

                  <button
                    type="submit"
                    disabled={(!inputText.trim() && attachments.length === 0) || sending}
                    aria-label="送信"
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-blue-600 text-white hover:bg-blue-700 disabled:bg-zinc-300 dark:disabled:bg-[#2a2a32] disabled:text-zinc-500 transition-colors"
                  >
                    <ArrowUp className="h-4 w-4" />
                  </button>
                </div>
              </form>
            </div>
          </>
        ) : (
          /* WORKSPACE 2: GOOGLE AI STUDIO-STYLE SITE BUILDER & GITHUB SYNC */
          <div className="flex flex-1 min-h-0 flex-col lg:grid lg:grid-cols-12">
            {/* Left Column: Prompt, Templates, Attachments, Build Log */}
            <div className="lg:col-span-5 flex flex-col border-b lg:border-b-0 lg:border-r border-zinc-200 dark:border-[#232329] bg-[#f8f9fa] dark:bg-[#121216] min-h-0">
              <div className="kuro-scroll flex-1 overflow-y-auto p-4 flex flex-col gap-4">
                <div className="flex flex-col gap-1">
                  <h2 className="text-sm font-bold text-[#0f0f0f] dark:text-white flex items-center gap-2">
                    <Hammer className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                    <span>AI サイト＆アプリ自動制作スタジオ</span>
                  </h2>
                  <p className="text-xs text-[#606060] dark:text-[#a1a1aa]">
                    要件を書くだけでTailwind + JavaScriptの単体HTMLアプリを自動構築し、右側で即ライブ動作確認＆GitHub連携できます。
                  </p>
                </div>

                {/* Quick Starter Templates */}
                <div className="flex flex-wrap gap-1.5">
                  {BUILDER_TEMPLATES.map((tpl) => (
                    <button
                      key={tpl.label}
                      type="button"
                      onClick={() => setBuilderPrompt(tpl.prompt)}
                      className="rounded-lg border border-zinc-200 dark:border-[#2a2a32] bg-white dark:bg-[#1a1a20] px-2.5 py-1.5 text-[11px] font-semibold text-[#0f0f0f] dark:text-[#e4e4e7] hover:border-blue-500/50 transition-colors"
                    >
                      {tpl.label}
                    </button>
                  ))}
                </div>

                {/* Build Output Summary */}
                {builderSummary && (
                  <div className="rounded-xl border border-zinc-200 dark:border-[#2a2a32] bg-white dark:bg-[#17171c] p-3.5 text-xs flex flex-col gap-1.5">
                    <div className="flex items-center justify-between text-[11px] font-mono text-[#71717a]">
                      <span>{builderMeta?.provider || 'AI Studio'}</span>
                      {builderMeta && (
                        <span>{(builderMeta.elapsedMs / 1000).toFixed(2)}s</span>
                      )}
                    </div>
                    <p className="text-[#18181b] dark:text-[#e4e4e7] whitespace-pre-wrap leading-relaxed">
                      {builderSummary}
                    </p>
                  </div>
                )}

                {builderError && (
                  <div className="rounded-xl border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/30 p-3 text-xs text-red-700 dark:text-red-400">
                    {builderError}
                  </div>
                )}

                <label className="flex items-center gap-2 rounded-xl border border-zinc-200 dark:border-[#26262e] bg-white dark:bg-[#17171c] px-3 py-2 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={iterateOnCurrent}
                    onChange={(e) => setIterateOnCurrent(e.target.checked)}
                    className="h-4 w-4 rounded accent-blue-600"
                  />
                  <span className="font-medium text-[#0f0f0f] dark:text-[#e4e4e7]">
                    現在のプレビューHTMLをベースに機能追加・デザイン修正する
                  </span>
                </label>
              </div>

              {/* Builder Prompt Form */}
              <div className="shrink-0 border-t border-zinc-200 dark:border-[#232329] bg-white dark:bg-[#141419] p-3.5">
                {renderAttachmentBar(true)}

                <textarea
                  rows={4}
                  value={builderPrompt}
                  onChange={(e) => setBuilderPrompt(e.target.value)}
                  onPaste={handleComposerPaste}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                      e.preventDefault();
                      void handleBuildSite();
                    }
                  }}
                  placeholder="作りたいサイトやアプリ、変更指示を入力... (Ctrl+Enter でビルド)"
                  className="w-full resize-none rounded-xl border border-zinc-200 dark:border-[#2c2c35] bg-[#f8f9fa] dark:bg-[#0e0e11] p-3 text-sm text-[#0f0f0f] dark:text-white placeholder:text-[#71717a] focus:border-blue-500 focus:outline-none"
                />

                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <input
                      ref={builderFileInputRef}
                      type="file"
                      multiple
                      accept="image/*,.txt,.md,.json,.js,.ts,.tsx,.jsx,.html,.css,.py,.csv,.xml,.yaml,.yml,.sql"
                      className="hidden"
                      onChange={async (e) => {
                        await handleFilesSelected(e.target.files);
                        e.target.value = '';
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => builderFileInputRef.current?.click()}
                      className="flex h-9 items-center gap-1.5 rounded-xl border border-zinc-200 dark:border-[#2d2d36] bg-zinc-50 dark:bg-[#1c1c22] px-2.5 text-xs font-medium hover:border-blue-500/50"
                    >
                      <Paperclip className="h-3.5 w-3.5" />
                      <span>画像・ファイル添付</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setBuilderRightTab('github')}
                      className="flex h-9 items-center gap-1.5 rounded-xl border border-zinc-200 dark:border-[#2d2d36] bg-zinc-50 dark:bg-[#1c1c22] px-2.5 text-xs font-medium hover:border-purple-500/50"
                    >
                      <FolderGit2 className="h-3.5 w-3.5 text-purple-500" />
                      <span>GitHub連携</span>
                    </button>
                  </div>

                  <button
                    type="button"
                    disabled={!builderPrompt.trim() || buildingSite}
                    onClick={() => handleBuildSite()}
                    className="flex h-9 items-center gap-1.5 rounded-xl bg-blue-600 px-4 text-xs font-bold text-white hover:bg-blue-700 disabled:opacity-50"
                  >
                    {buildingSite ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>生成中...</span>
                      </>
                    ) : (
                      <>
                        <Sparkles className="h-3.5 w-3.5" />
                        <span>{iterateOnCurrent ? '改良ビルド' : 'サイト生成'}</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            </div>

            {/* Right Column: Live Preview / HTML Code / GitHub Sync */}
            <div className="lg:col-span-7 flex flex-1 min-h-0 flex-col bg-zinc-100 dark:bg-[#0b0b0e]">
              {/* Right Top Toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 dark:border-[#232329] bg-white dark:bg-[#131317] px-3 py-2 text-xs">
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setBuilderRightTab('preview')}
                    className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 font-semibold transition-colors ${
                      builderRightTab === 'preview'
                        ? 'bg-zinc-900 dark:bg-white text-white dark:text-black'
                        : 'text-[#52525b] dark:text-[#a1a1aa] hover:bg-zinc-100 dark:hover:bg-[#1f1f26]'
                    }`}
                  >
                    <Eye className="h-3.5 w-3.5" />
                    <span>ライブプレビュー</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setBuilderRightTab('code')}
                    className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 font-semibold transition-colors ${
                      builderRightTab === 'code'
                        ? 'bg-zinc-900 dark:bg-white text-white dark:text-black'
                        : 'text-[#52525b] dark:text-[#a1a1aa] hover:bg-zinc-100 dark:hover:bg-[#1f1f26]'
                    }`}
                  >
                    <Code2 className="h-3.5 w-3.5" />
                    <span>HTMLコード</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setBuilderRightTab('github')}
                    className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 font-semibold transition-colors ${
                      builderRightTab === 'github'
                        ? 'bg-purple-600 text-white'
                        : 'text-[#52525b] dark:text-[#a1a1aa] hover:bg-zinc-100 dark:hover:bg-[#1f1f26]'
                    }`}
                  >
                    <FolderGit2 className="h-3.5 w-3.5" />
                    <span>GitHub</span>
                  </button>
                </div>

                <div className="flex items-center gap-1.5">
                  {builderRightTab === 'preview' && (
                    <>
                      <button
                        type="button"
                        onClick={() => setPreviewViewport('desktop')}
                        title="PC表示"
                        className={`flex h-8 w-8 items-center justify-center rounded-lg ${
                          previewViewport === 'desktop'
                            ? 'bg-zinc-200 dark:bg-[#2a2a34] text-[#0f0f0f] dark:text-white'
                            : 'text-[#71717a]'
                        }`}
                      >
                        <Monitor className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setPreviewViewport('ipad')}
                        title="iPad表示"
                        className={`flex h-8 w-8 items-center justify-center rounded-lg ${
                          previewViewport === 'ipad'
                            ? 'bg-zinc-200 dark:bg-[#2a2a34] text-[#0f0f0f] dark:text-white'
                            : 'text-[#71717a]'
                        }`}
                      >
                        <Tablet className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setPreviewViewport('mobile')}
                        title="スマホ表示"
                        className={`flex h-8 w-8 items-center justify-center rounded-lg ${
                          previewViewport === 'mobile'
                            ? 'bg-zinc-200 dark:bg-[#2a2a34] text-[#0f0f0f] dark:text-white'
                            : 'text-[#71717a]'
                        }`}
                      >
                        <Smartphone className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setPreviewNonce((n) => n + 1)}
                        title="プレビュー再読み込み"
                        className="flex h-8 w-8 items-center justify-center rounded-lg text-[#52525b] dark:text-[#a1a1aa] hover:bg-zinc-200/70 dark:hover:bg-[#25252d]"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                      </button>
                    </>
                  )}

                  <button
                    type="button"
                    onClick={handleDownloadBuilderHtml}
                    className="flex h-8 items-center gap-1 rounded-lg border border-zinc-200 dark:border-[#2e2e36] bg-white dark:bg-[#1c1c23] px-2.5 font-semibold hover:bg-zinc-50 dark:hover:bg-[#26262f]"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>HTML保存</span>
                  </button>
                </div>
              </div>

              {/* Right Content Area */}
              {builderRightTab === 'preview' && (
                <div className="flex flex-1 min-h-[360px] items-center justify-center overflow-auto p-3">
                  <div
                    className={`h-full overflow-hidden rounded-xl border border-zinc-300 dark:border-[#2a2a32] bg-white shadow-lg transition-all ${
                      previewViewport === 'mobile'
                        ? 'w-[390px] max-w-full'
                        : previewViewport === 'ipad'
                          ? 'w-[768px] max-w-full'
                          : 'w-full'
                    }`}
                  >
                    <iframe
                      key={previewNonce}
                      title="AI Studio Live Preview"
                      srcDoc={builderHtml}
                      sandbox="allow-scripts allow-forms allow-modals allow-pointer-lock"
                      className="h-full w-full border-0 bg-white"
                    />
                  </div>
                </div>
              )}

              {builderRightTab === 'code' && (
                <div className="flex flex-1 min-h-[360px] flex-col p-3 gap-2">
                  <div className="flex items-center justify-between text-xs text-[#71717a]">
                    <span className="font-mono">index.html ({builderHtml.length} chars)</span>
                    <button
                      type="button"
                      onClick={() => {
                        navigator.clipboard.writeText(builderHtml);
                        setCopiedBuilderCode(true);
                        window.setTimeout(() => setCopiedBuilderCode(false), 1600);
                      }}
                      className="flex h-8 items-center gap-1 rounded-lg border border-zinc-200 dark:border-[#2c2c35] bg-white dark:bg-[#1a1a20] px-2.5 font-semibold text-[#0f0f0f] dark:text-white"
                    >
                      {copiedBuilderCode ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-emerald-500" />
                          <span>コピー済</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" />
                          <span>コードコピー</span>
                        </>
                      )}
                    </button>
                  </div>
                  <textarea
                    value={builderHtml}
                    onChange={(e) => setBuilderHtml(e.target.value)}
                    spellCheck={false}
                    className="kuro-scroll flex-1 w-full resize-none rounded-xl border border-zinc-200 dark:border-[#2a2a32] bg-[#0f1117] p-4 font-mono text-xs leading-relaxed text-zinc-100 focus:outline-none"
                  />
                </div>
              )}

              {builderRightTab === 'github' && (
                <div className="kuro-scroll flex flex-1 min-h-[360px] flex-col gap-4 overflow-y-auto p-4 text-xs">
                  {/* Repo Selector */}
                  <div className="rounded-xl border border-zinc-200 dark:border-[#26262e] bg-white dark:bg-[#16161b] p-3.5 flex flex-col gap-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-bold text-[#0f0f0f] dark:text-white flex items-center gap-1.5">
                        <Laptop className="h-4 w-4 text-purple-500" />
                        <span>GitHub リポジトリ参照＆コード取込</span>
                      </span>
                      <a
                        href={`https://github.com/${ghRepoInput.trim() || DEFAULT_GITHUB_REPO}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 font-mono text-[11px] text-blue-600 dark:text-blue-400 hover:underline"
                      >
                        <span>GitHubで開く</span>
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    </div>

                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void loadGitHubPath('');
                      }}
                      className="flex flex-wrap gap-2"
                    >
                      <input
                        type="text"
                        value={ghRepoInput}
                        onChange={(e) => setGhRepoInput(e.target.value)}
                        placeholder="owner/repo (例: yaju114514810/YouTubeServerBeta)"
                        className="h-9 flex-1 min-w-[200px] rounded-lg border border-zinc-200 dark:border-[#2e2e36] bg-zinc-50 dark:bg-[#101014] px-3 font-mono text-xs"
                      />
                      <input
                        type="text"
                        value={ghBranchInput}
                        onChange={(e) => setGhBranchInput(e.target.value)}
                        placeholder="branch"
                        className="h-9 w-24 rounded-lg border border-zinc-200 dark:border-[#2e2e36] bg-zinc-50 dark:bg-[#101014] px-2.5 font-mono text-xs"
                      />
                      <button
                        type="submit"
                        disabled={ghLoading}
                        className="h-9 rounded-lg bg-purple-600 px-3.5 font-semibold text-white hover:bg-purple-700 disabled:opacity-50"
                      >
                        {ghLoading ? '読込中...' : '読込'}
                      </button>
                    </form>

                    {ghError && (
                      <p className="text-xs text-red-600 dark:text-red-400">{ghError}</p>
                    )}

                    {ghData && (
                      <div className="flex flex-col gap-2 pt-1">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#71717a]">
                          <span className="font-mono">
                            {ghData.repo} ({ghData.branch}) · ★{ghData.stars || 0}
                          </span>
                          {ghPath && (
                            <button
                              type="button"
                              onClick={() => {
                                const parent = ghPath.split('/').slice(0, -1).join('/');
                                void loadGitHubPath(parent);
                              }}
                              className="text-blue-600 dark:text-blue-400 hover:underline"
                            >
                              ↑ 上の階層へ ({ghPath})
                            </button>
                          )}
                        </div>

                        {ghData.entries.length > 0 && (
                          <div className="max-h-48 overflow-y-auto kuro-scroll rounded-lg border border-zinc-200 dark:border-[#2a2a32] divide-y divide-zinc-200/70 dark:divide-[#24242c]">
                            {ghData.entries.map((ent) => (
                              <button
                                key={ent.path}
                                type="button"
                                onClick={() => void loadGitHubPath(ent.path)}
                                className="flex w-full items-center justify-between px-3 py-2 text-left hover:bg-zinc-50 dark:hover:bg-[#1e1e26]"
                              >
                                <span className="flex items-center gap-2 font-mono">
                                  {ent.type === 'dir' ? (
                                    <Folder className="h-3.5 w-3.5 text-amber-500" />
                                  ) : (
                                    <FileCode2 className="h-3.5 w-3.5 text-blue-500" />
                                  )}
                                  <span>{ent.name}</span>
                                </span>
                                {ent.size !== undefined && (
                                  <span className="font-mono text-[10px] text-[#71717a]">
                                    {(ent.size / 1024).toFixed(1)}KB
                                  </span>
                                )}
                              </button>
                            ))}
                          </div>
                        )}

                        {ghData.fileContent && (
                          <div className="flex flex-col gap-2 rounded-lg border border-zinc-200 dark:border-[#2a2a32] bg-[#0f1117] p-3 text-zinc-100">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="font-mono text-[11px] text-zinc-300">
                                {ghData.fileContent.path}
                              </span>
                              <button
                                type="button"
                                onClick={handleAddGhFileToContext}
                                className="rounded-md bg-purple-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-purple-700"
                              >
                                + AI制作スタジオの参照に追加
                              </button>
                            </div>
                            <pre className="max-h-40 overflow-auto kuro-scroll font-mono text-[11px] leading-relaxed text-zinc-300">
                              {ghData.fileContent.content.slice(0, 4000)}
                            </pre>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Push Generated Site to GitHub */}
                  <div className="rounded-xl border border-zinc-200 dark:border-[#26262e] bg-white dark:bg-[#16161b] p-3.5 flex flex-col gap-2.5">
                    <span className="font-bold text-[#0f0f0f] dark:text-white flex items-center gap-1.5">
                      <UploadCloud className="h-4 w-4 text-emerald-500" />
                      <span>生成したHTMLを GitHub へ直接 Push</span>
                    </span>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <input
                        type="text"
                        value={ghPushPath}
                        onChange={(e) => setGhPushPath(e.target.value)}
                        placeholder="保存先パス (例: index.html)"
                        className="h-9 rounded-lg border border-zinc-200 dark:border-[#2e2e36] bg-zinc-50 dark:bg-[#101014] px-3 font-mono text-xs"
                      />
                      <input
                        type="text"
                        value={ghPushMessage}
                        onChange={(e) => setGhPushMessage(e.target.value)}
                        placeholder="コミットメッセージ"
                        className="h-9 rounded-lg border border-zinc-200 dark:border-[#2e2e36] bg-zinc-50 dark:bg-[#101014] px-3 text-xs"
                      />
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <input
                        type="password"
                        value={ghPushToken}
                        onChange={(e) => setGhPushToken(e.target.value)}
                        placeholder="GitHub Personal Access Token (Push権限付・任意)"
                        className="h-9 flex-1 min-w-[200px] rounded-lg border border-zinc-200 dark:border-[#2e2e36] bg-zinc-50 dark:bg-[#101014] px-3 font-mono text-xs"
                      />
                      <button
                        type="button"
                        disabled={ghPushing || !ghPushToken.trim()}
                        onClick={handlePushToGitHub}
                        className="h-9 rounded-lg bg-emerald-600 px-4 font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                      >
                        {ghPushing ? 'Push中...' : 'GitHubへPush'}
                      </button>
                    </div>
                    {ghPushResult && (
                      <div className="rounded-lg bg-emerald-500/15 border border-emerald-500/30 p-2.5 text-emerald-700 dark:text-emerald-300 font-mono text-[11px] flex items-center justify-between">
                        <span>Push完了 ({ghPushResult.sha.slice(0, 7)})</span>
                        <a
                          href={ghPushResult.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="underline"
                        >
                          ファイルを開く
                        </a>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
