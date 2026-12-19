import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  BarChart3,
  BookOpen,
  Check,
  ChevronDown,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileCode2,
  Files,
  FileText,
  Folder,
  FolderGit2,
  FolderPlus,
  GitBranch,
  Globe,
  Hammer,
  Image as ImageIcon,
  ImagePlus,
  KeyRound,
  Laptop,
  Loader2,
  LogIn,
  Maximize2,
  MessageSquare,
  Monitor,
  PanelLeftClose,
  PanelLeftOpen,
  Paperclip,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Smartphone,
  Sparkles,
  Star,
  Table2,
  Tablet,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react';
import type {
  AiAccessMode,
  AiAttachment,
  AiBuilderFile,
  AiBuilderResponse,
  AiChatMessage,
  AiChatResponse,
  AiChatThread,
  AiModelOption,
  GitHubRepoResponse,
  GitHubUserRepoSummary,
  GitHubUserResponse,
} from '../types/invidious';
import { probeApi, safeParseJson, safeResponseJson, toProxyImageUrl } from '../lib/api';
import { postOpaqueTunnelText } from '../lib/tunnelClient';

function extractLastUserPrompt(payload: Record<string, unknown>): string {
  const msgs = payload.messages;
  if (Array.isArray(msgs)) {
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i] as { role?: string; content?: string } | undefined;
      if (m?.role === 'user' && typeof m.content === 'string' && m.content.trim()) {
        return m.content.trim();
      }
    }
  }
  return typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
}

function buildOfflineAiReply(promptText: string): string {
  const q = (promptText || '').replace(/【出力指定】[\s\S]*$/m, '').trim();
  const low = q.toLowerCase();
  if (!q) {
    return 'こんにちは！何か気になることや質問があれば、いつでも気軽に送ってくださいね。';
  }
  if (/^(やあ|やっほー?|こんにちは|こんばんは|おはよう|ハロー|hi|hello|hey|test|テスト|おーい)[!！。、？?\s]*$/i.test(q)) {
    return 'こんにちは！寿司AIです。調子はどうですか？調べたいことや相談したいことがあれば何でもどうぞ。';
  }
  if (/ありがとう|サンキュー|thx|thanks/i.test(q)) {
    return 'どういたしまして！ほかにも気になることがあれば遠慮なく聞いてくださいね。';
  }
  if (/調子|元気|何ができる|誰|自己紹介/i.test(q)) {
    return '元気です！質問への回答、調べ物の整理、プログラミングやエラーの相談、文章作成など幅広くお手伝いできます。';
  }
  // Safe simple arithmetic solver (e.g., 12+34, 5*8, 100/4)
  const mathMatch = q.match(/^\s*(-?\d+(?:\.\d+)?)\s*([+\-×*÷/])\s*(-?\d+(?:\.\d+)?)\s*[=＝?？]?\s*$/);
  if (mathMatch) {
    const a = Number(mathMatch[1]);
    const op = mathMatch[2];
    const b = Number(mathMatch[3]);
    let ans: number | null = null;
    if (op === '+') ans = a + b;
    else if (op === '-') ans = a - b;
    else if (op === '*' || op === '×') ans = a * b;
    else if ((op === '/' || op === '÷') && b !== 0) ans = a / b;
    if (ans !== null && Number.isFinite(ans)) {
      return `計算結果は **${Number.isInteger(ans) ? ans : ans.toFixed(4).replace(/\.?0+$/, '')}** です。`;
    }
  }
  if (/エラー|動かない|バグ|直して|error|failed/i.test(low)) {
    return `「${q.slice(0, 60)}」について確認しました。\n\nただいまネットワーク回線が一時的に制限されているため簡易モードでお答えしています。\nエラー解消のチェックポイント：\n1. ページを再読み込みしてキャッシュをクリアする\n2. 入力内容やURLに不要な記号・空白が混ざっていないか確認する\n3. 数秒待ってからもう一度同じ質問を送る（オンライン復帰後に詳細解析します）`;
  }
  return `「${q.slice(0, 80)}」について受け取りました。\n\nいまお使いの回線またはプロキシが一時的に応答を制限しているため、軽量モードで応答しています。数秒おいてから再送信していただけると、Web検索とフル推論でより詳しい回答をお届けできます。続けて質問したいことがあればこのまま送ってください！`;
}

function tryParseJsonObject<T>(rawText: string, status: number): T | null {
  const trimmed = (rawText || '').trim().replace(/^\uFEFF/, '');
  if (!trimmed || trimmed.startsWith('<!') || /^<html\b/i.test(trimmed)) return null;
  try {
    return safeParseJson<T>(trimmed, status);
  } catch {
    return null;
  }
}

async function fetchDirectText(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ res: Response; text: string }> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...init,
      credentials: 'omit',
      mode: 'cors',
      cache: 'no-store',
      signal: controller.signal,
    });
    const text = await res.text().catch(() => '');
    return { res, text };
  } finally {
    window.clearTimeout(timer);
  }
}

async function requestAiChatUnbreakable(
  payload: Record<string, unknown>,
): Promise<AiChatResponse> {
  const lastPrompt = extractLastUserPrompt(payload);
  const mode = String(payload.mode || 'no-api') === 'api' ? 'api' : 'no-api';
  const modelId = String(payload.modelId || 'yaju-ai-pro');

  const isUsableChat = (data: AiChatResponse | null): data is AiChatResponse =>
    Boolean(data && typeof data === 'object' && typeof data.reply === 'string' && data.reply.trim().length > 0);

  // Layer 1–3: Opaque base64 POST tunnel (/api/t JSON -> /api/proxy/tunnel text/plain -> /api/t text/plain)
  try {
    const { res, text } = await postOpaqueTunnelText('chat', payload, 45_000);
    const parsed = tryParseJsonObject<AiChatResponse>(text, res.status);
    if (isUsableChat(parsed)) return { ...parsed, ok: true };
  } catch {
    // fall through
  }

  // Layer 4: Direct POST /api/ai/chat (application/json)
  try {
    const { res, text } = await fetchDirectText(
      '/api/ai/chat',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/plain, */*',
        },
        body: JSON.stringify(payload),
      },
      38_000,
    );
    const parsed = tryParseJsonObject<AiChatResponse>(text, res.status);
    if (isUsableChat(parsed)) return { ...parsed, ok: true };
  } catch {
    // fall through
  }

  // Layer 5: Ultra-compatible GET /api/ai/ask (works on school networks blocking POST)
  if (lastPrompt) {
    try {
      const qs = new URLSearchParams({
        q: lastPrompt.slice(0, 1200),
        mode,
        modelId,
      });
      const { res, text } = await fetchDirectText(
        `/api/ai/ask?${qs.toString()}`,
        {
          method: 'GET',
          headers: { Accept: 'application/json, text/plain, */*' },
        },
        32_000,
      );
      const parsed = tryParseJsonObject<AiChatResponse>(text, res.status);
      if (isUsableChat(parsed)) return { ...parsed, ok: true };
    } catch {
      // fall through
    }
  }

  // Layer 6: Quick second retry via opaque tunnel after short backoff
  await new Promise((r) => window.setTimeout(r, 350));
  try {
    const { res, text } = await postOpaqueTunnelText('chat', payload, 35_000);
    const parsed = tryParseJsonObject<AiChatResponse>(text, res.status);
    if (isUsableChat(parsed)) return { ...parsed, ok: true };
  } catch {
    // fall through to offline conversational reply
  }

  // Layer 7: Smart client-side fallback — user can ALWAYS talk to AI even fully blocked/offline
  return {
    ok: true,
    modelId,
    mode: mode === 'api' ? 'api' : 'no-api',
    providerLabel: '寿司AI (軽量モード)',
    reply: buildOfflineAiReply(lastPrompt),
    elapsedMs: 1,
  };
}

async function requestAiBuilderUnbreakable(
  payload: Record<string, unknown>,
): Promise<AiBuilderResponse> {
  try {
    const { res, text } = await postOpaqueTunnelText('builder', payload, 55_000);
    const parsed = tryParseJsonObject<AiBuilderResponse>(text, res.status);
    if (parsed && parsed.ok) return parsed;
  } catch {
    // fall through
  }

  const { res, text } = await fetchDirectText(
    '/api/ai/builder',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/plain, */*',
      },
      body: JSON.stringify(payload),
    },
    50_000,
  );
  const parsed = tryParseJsonObject<AiBuilderResponse>(text, res.status);
  if (parsed && parsed.ok) return parsed;
  throw new Error(parsed?.error || '現在サーバーが混雑しています。少し待ってからもう一度お試しください。');
}

function rewriteBuilderPreviewHtml(html: string): string {
  const raw = String(html || '');
  if (!raw.trim()) return raw;
  return raw.replace(
    /https:\/\/cdn\.tailwindcss\.com(\/[^\s"'<>]*)?/gi,
    (full) => `/api/proxy/asset?srv=2&allowJs=1&url=${encodeURIComponent(full)}`,
  );
}

type StudioWorkspaceTab = 'chat' | 'builder';
type BuilderRightTab = 'preview' | 'code' | 'github';
type PreviewViewport = 'desktop' | 'ipad' | 'mobile';

const THREADS_STORAGE_KEY = 'sushitube_sushi_ai_threads_v1';
const LEGACY_THREADS_STORAGE_KEY = 'sushitube_yaju_ai_threads_v1';
const DEFAULT_GITHUB_REPO = 'yaju114514810/YouTubeServerBeta';

const FALLBACK_MODELS: AiModelOption[] = [
  {
    id: 'yaju-ai-pro',
    name: '寿司AI Standard',
    provider: '寿司AI · 高速統合推論',
    mode: 'no-api',
    badge: '標準',
    description: '関連性の高いWeb情報と技術知識を並列解析し、図解・表・要点で分かりやすく回答。',
  },
  {
    id: 'yaju-web-rag',
    name: '寿司AI Deep Research',
    provider: '寿司AI · 深掘り調査＆図解',
    mode: 'no-api',
    badge: '深掘り',
    description: 'Web本文抽出・技術ドキュメントを厳格フィルタリングして構造化・図解レポートを生成。',
  },
  {
    id: 'yaju-code-architect',
    name: '寿司AI Code Architect',
    provider: '寿司AI · 開発・構成設計',
    mode: 'no-api',
    badge: '開発',
    description: 'TypeScript / HTML5 / Node.js のコード生成とアーキテクチャ図解に特化。',
  },
  {
    id: 'yaju-api-turbo',
    name: '寿司AI Turbo (API)',
    provider: '寿司AI · API高速マルチモーダル',
    mode: 'api',
    badge: 'API高速',
    description: '画像・ファイル解析と低遅延な構造化・図解出力に対応。',
  },
  {
    id: 'yaju-api-ultra',
    name: '寿司AI Ultra Thinking (API)',
    provider: '寿司AI · API深層推論',
    mode: 'api',
    badge: 'API最上位',
    description: '高難度の論理推論・システム設計・長文マルチモーダル解析を実行。',
  },
];

const VALID_YAJU_MODEL_IDS = new Set(FALLBACK_MODELS.map((m) => m.id));

const STARTER_CARDS = [
  {
    category: '図解・科学解説',
    title: '量子コンピュータの仕組みを図とイラストで理解',
    prompt:
      '量子コンピュータが従来のコンピュータとどう違うのか、重ね合わせや量子もつれの概念イラスト（SVG図解）と性能比較表を使って中学生にもわかるように解説してください。',
    icon: Sparkles,
  },
  {
    category: '比較・技術調査',
    title: 'React / Next.js / Vue の選定基準を比較表で整理',
    prompt:
      'Webアプリ開発における React、Next.js、Vue 3 の違いを比較表・フロー図・特性スコアグラフを使って分かりやすく整理してください。',
    icon: Table2,
  },
  {
    category: 'コード設計',
    title: 'TypeScript の型安全な非同期キュー実装',
    prompt:
      'TypeScript で同時実行数を制限できる非同期タスクキュー（AbortSignal対応）を、処理フロー図と実用的な実装コード・使用例つきで解説してください。',
    icon: Code2,
  },
  {
    category: '学習・数学',
    title: 'フーリエ変換を波形イラスト付きで直感解説',
    prompt:
      'フーリエ変換がなぜ「波の分解」と呼ばれるのか、波形のSVGイラスト・数式の意味・音声や画像処理への応用ステップまで分かりやすく解説してください。',
    icon: BookOpen,
  },
] as const;

type VisualOutputPreset = 'auto' | 'diagram' | 'table' | 'steps';

const VISUAL_PRESET_OPTIONS: {
  id: VisualOutputPreset;
  label: string;
  suffix: string;
}[] = [
  { id: 'auto', label: '標準 (バランス図解)', suffix: '' },
  {
    id: 'diagram',
    label: '図解＋イラスト重視',
    suffix: '\n\n【出力指定】概念や仕組みが一目で分かるように、図解フロー(diagram)と見やすいSVGイラスト図解(svg)を必ず入れて直感的に説明してください。',
  },
  {
    id: 'table',
    label: '比較表＋グラフ',
    suffix: '\n\n【出力指定】違いや特徴をMarkdownの比較表と数値比較チャート(chart)を中心に整理して比較してください。',
  },
  {
    id: 'steps',
    label: '手順・ステップ分解',
    suffix: '\n\n【出力指定】初心者でも迷わないよう、番号付きステップと処理フロー図(diagram)に分けて順番に解説してください。',
  },
];

const BUILDER_TEMPLATES = [
  {
    label: '動画ストリーミングUI',
    prompt:
      'YouTube風の洗練された動画ポータルサイトを作成してください。検索バー、カテゴリフィルタ、再生モーダル、コメント投稿、お気に入り保存機能とレスポンシブグリッドを実装してください。',
  },
  {
    label: 'Node.js APIサーバー',
    prompt:
      'Node.js + Express + TypeScript で動くREST APIサーバー (server.ts, package.json) と、ブラウザから各エンドポイントを試せる管理ダッシュボード (index.html) をフルスタックで作成してください。',
  },
  {
    label: 'ブラウザミニゲーム',
    prompt:
      'PCキーボードとiPadタッチの両方で快適に遊べる、HTML5 Canvas製のスタイリッシュなブロック崩し＆コンボスコア付きアーケードゲームを作成してください。',
  },
  {
    label: '分析ダッシュボード',
    prompt:
      'リアルタイム風に動く売上・アクセスKPIカード、Canvas棒グラフ・折れ線グラフ、検索・フィルタ付きデータテーブルを備えたSaaS管理ダッシュボードを作成してください。',
  },
] as const;

const DEFAULT_BUILDER_HTML = `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <script src="/api/proxy/asset?srv=2&allowJs=1&url=https%3A%2F%2Fcdn.tailwindcss.com"></script>
  <style>body{margin:0;background:#09090b;color:#f4f4f5;font-family:system-ui,-apple-system,sans-serif;}</style>
  <title>寿司AI Studio Preview</title>
</head>
<body class="min-h-screen bg-zinc-950 text-zinc-100 flex items-center justify-center p-6">
  <div class="max-w-lg w-full rounded-2xl border border-zinc-800 bg-zinc-900/90 p-7 text-center shadow-2xl">
    <div class="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-blue-600/20 text-blue-400 font-bold text-xl">寿</div>
    <h1 class="text-xl font-bold tracking-tight mb-2">寿司AI Studio サイト制作モード</h1>
    <p class="text-sm text-zinc-400 leading-relaxed mb-5">
      左のパネルに作りたいサイトやアプリの内容を入力するか、画像・コードファイル・GitHubのファイルを添付して「サイト生成」を押すと、ここにライブプレビューが表示されます。
    </p>
    <div class="inline-flex items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-800/80 px-3 py-1.5 text-xs font-mono text-zinc-300">
      Ready · Proxy Protected Tailwind CSS + ES6 JS
    </div>
  </div>
</body>
</html>`;

function normalizeLegacyModelId(modelId?: string, mode?: AiAccessMode): string {
  if (modelId && VALID_YAJU_MODEL_IDS.has(modelId)) return modelId;
  if (mode === 'api' || (modelId && modelId.startsWith('gemini-'))) return 'yaju-api-turbo';
  if (modelId && modelId.includes('code')) return 'yaju-code-architect';
  return 'yaju-ai-pro';
}

function sanitizeDisplayText(text: string): string {
  return String(text || '')
    .replace(/\uFFFD/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\n{3,}/g, '\n\n');
}

function normalizeModelUsedLabel(label?: string): string | undefined {
  if (!label) return undefined;
  if (/YAJU/i.test(label)) {
    return label.replace(/YAJU\s*&?\s*AI/gi, '寿司AI');
  }
  if (/gemini|gpt|kimi|gemma|pollinations|claude/i.test(label) && !/寿司AI/i.test(label)) {
    return '寿司AI Engine';
  }
  return label;
}

function loadThreads(): AiChatThread[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw =
      window.localStorage.getItem(THREADS_STORAGE_KEY) ||
      window.localStorage.getItem(LEGACY_THREADS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((th) => {
      const mode: AiAccessMode = th?.mode === 'api' ? 'api' : 'no-api';
      return {
        ...th,
        mode,
        modelId: normalizeLegacyModelId(th?.modelId, mode),
      };
    });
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

async function compressImageDataUrl(rawDataUrl: string, mimeType: string): Promise<string> {
  if (typeof window === 'undefined' || rawDataUrl.length < 350_000) return rawDataUrl;
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const maxDim = 1600;
        const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(rawDataUrl);
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        const outMime = mimeType === 'image/png' && rawDataUrl.length < 700_000 ? 'image/png' : 'image/jpeg';
        resolve(canvas.toDataURL(outMime, 0.86));
      } catch {
        resolve(rawDataUrl);
      }
    };
    img.onerror = () => resolve(rawDataUrl);
    img.src = rawDataUrl;
  });
}

function decodeTextBufferWithFallback(buffer: ArrayBuffer, fileName: string): string {
  const bytes = new Uint8Array(buffer);
  const isPdf = fileName.toLowerCase().endsWith('.pdf') || (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46);
  if (isPdf) {
    const rawLatin = new TextDecoder('latin1').decode(bytes);
    const literalChunks: string[] = [];
    const matches = rawLatin.matchAll(/\(([^()\\]{2,200})\)\s*Tj/g);
    for (const m of matches) {
      literalChunks.push(m[1]);
      if (literalChunks.length >= 250) break;
    }
    const extracted = literalChunks.join(' ').replace(/\s+/g, ' ').trim();
    return extracted
      ? `[PDF抽出テキスト: ${fileName}]\n${extracted.slice(0, 18_000)}`
      : `[PDFファイル: ${fileName} (${Math.round(bytes.length / 1024)}KB) — 画像スクリーンショットとして添付すると細部まで視覚解析できます]`;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder('shift_jis').decode(bytes);
    } catch {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    }
  }
}

async function readFilesToAttachments(files: FileList | File[]): Promise<AiAttachment[]> {
  const list = Array.from(files).slice(0, 5);
  const out: AiAttachment[] = [];

  for (const file of list) {
    if (file.size > 6_000_000) continue;
    const isImage = file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name);
    if (isImage) {
      const rawDataUrl = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => resolve('');
        reader.readAsDataURL(file);
      });
      if (rawDataUrl) {
        const optimized = await compressImageDataUrl(rawDataUrl, file.type || 'image/jpeg');
        const detectedMime = optimized.match(/^data:([^;]+);/)?.[1] || file.type || 'image/jpeg';
        out.push({
          id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          name: file.name || 'image.png',
          mimeType: detectedMime,
          sizeBytes: file.size,
          kind: 'image',
          dataBase64: optimized,
        });
      }
    } else {
      const textContent = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => {
          if (reader.result instanceof ArrayBuffer) {
            resolve(decodeTextBufferWithFallback(reader.result, file.name || 'file.txt'));
          } else {
            resolve(String(reader.result || ''));
          }
        };
        reader.onerror = () => resolve('');
        reader.readAsArrayBuffer(file);
      });
      out.push({
        id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name: file.name || 'file.txt',
        mimeType: file.type || 'text/plain',
        sizeBytes: file.size,
        kind: 'text',
        textContent: textContent.slice(0, 24_000),
      });
    }
  }
  return out;
}

function renderInlineFormatting(text: string): React.ReactNode[] {
  const clean = sanitizeDisplayText(text);
  const parts = clean.split(
    /(`[^`]+`|\*\*[^*]+\*\*|\$[^$\n]+\$|\[[^\]]+\]\(https?:\/\/[^)]+\)|\*[^*\n]+\*)/g,
  );
  return parts.map((part, idx) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code
          key={idx}
          className="rounded-md border border-zinc-200/80 dark:border-[#2e2e36] bg-zinc-100/90 dark:bg-[#1e1f27] px-1.5 py-0.5 font-mono text-[13px] text-[#0f0f0f] dark:text-[#e4e4e7]"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={idx} className="font-bold text-[#0f0f0f] dark:text-white">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith('$') && part.endsWith('$') && part.length > 2) {
      return (
        <span
          key={idx}
          className="mx-0.5 inline-block rounded-md border border-blue-500/20 bg-blue-50/70 dark:bg-blue-950/30 px-1.5 py-0.5 font-mono text-[13px] italic text-blue-700 dark:text-sky-300"
        >
          {part.slice(1, -1)}
        </span>
      );
    }
    if (part.startsWith('*') && part.endsWith('*') && part.length > 2 && !part.startsWith('**')) {
      return (
        <em key={idx} className="italic text-[#27272a] dark:text-[#d4d4d8]">
          {part.slice(1, -1)}
        </em>
      );
    }
    const linkMatch = part.match(/^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/);
    if (linkMatch) {
      const label = linkMatch[1];
      const href = linkMatch[2];
      return (
        <a
          key={idx}
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="font-medium text-blue-600 dark:text-blue-400 underline underline-offset-2 hover:opacity-80"
        >
          {label}
        </a>
      );
    }
    return <Fragment key={idx}>{part}</Fragment>;
  });
}

function tryParseRelaxedJson(raw: string): unknown | null {
  const cleaned = raw
    .trim()
    .replace(/,\s*([\]}])/g, '$1')
    .replace(/[\u201C\u201D]/g, '"');
  try {
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

interface ParsedDiagramNode {
  id: string;
  label: string;
  desc?: string;
}

interface ParsedDiagramEdge {
  from: string;
  to: string;
  label?: string;
}

function parseDiagramSpec(raw: string): {
  title: string;
  nodes: ParsedDiagramNode[];
  edges: ParsedDiagramEdge[];
} | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // 1. JSON format
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const obj = tryParseRelaxedJson(trimmed) as Record<string, unknown> | unknown[] | null;
    if (obj) {
      const rawNodes: unknown[] = Array.isArray(obj)
        ? obj
        : Array.isArray(obj?.nodes)
          ? obj.nodes
          : Array.isArray(obj?.steps)
            ? obj.steps
            : [];
      const nodes: ParsedDiagramNode[] = rawNodes
        .map((n: unknown, idx: number): ParsedDiagramNode | null => {
          if (typeof n === 'string') return { id: String(idx + 1), label: n };
          if (n && typeof n === 'object') {
            const o = n as Record<string, unknown>;
            const label = String(o.label || o.title || o.name || o.id || '').trim();
            if (!label) return null;
            return {
              id: String(o.id || idx + 1),
              label,
              desc: typeof o.desc === 'string' ? o.desc : typeof o.note === 'string' ? o.note : undefined,
            };
          }
          return null;
        })
        .filter((x): x is ParsedDiagramNode => x !== null);

      const rawEdges: unknown[] = !Array.isArray(obj) && Array.isArray(obj?.edges) ? obj.edges : [];
      const edges: ParsedDiagramEdge[] = rawEdges
        .map((e: unknown): ParsedDiagramEdge | null => {
          if (!e || typeof e !== 'object') return null;
          const o = e as Record<string, unknown>;
          const from = String(o.from || o.source || '').trim();
          const to = String(o.to || o.target || '').trim();
          if (!from || !to) return null;
          return {
            from,
            to,
            label: typeof o.label === 'string' ? o.label : undefined,
          };
        })
        .filter((x): x is ParsedDiagramEdge => x !== null);

      if (nodes.length > 0) {
        return {
          title:
            !Array.isArray(obj) && typeof obj?.title === 'string' && obj.title.trim()
              ? obj.title.trim()
              : '構成・フロー図',
          nodes,
          edges,
        };
      }
    }
  }

  // 2. Mermaid / arrow text format
  const nodeMap = new Map<string, ParsedDiagramNode>();
  const edges: ParsedDiagramEdge[] = [];

  const extractNode = (token: string): ParsedDiagramNode => {
    const cleanTok = token.trim().replace(/;$/, '');
    const m = cleanTok.match(/^([A-Za-z0-9_\u3040-\u30ff\u4e00-\u9faf-]+)\s*(?:\[(.*?)\]|\((.*?)\)|\{(.*?)\}|"(.*?)")?$/);
    if (m) {
      const id = m[1];
      const label = (m[2] || m[3] || m[4] || m[5] || id).replace(/^["']|["']$/g, '').trim();
      if (!nodeMap.has(id)) {
        nodeMap.set(id, { id, label });
      } else if (label !== id) {
        nodeMap.set(id, { ...nodeMap.get(id)!, label });
      }
      return nodeMap.get(id)!;
    }
    const fallbackId = cleanTok.slice(0, 24);
    if (!nodeMap.has(fallbackId)) {
      nodeMap.set(fallbackId, { id: fallbackId, label: cleanTok });
    }
    return nodeMap.get(fallbackId)!;
  };

  for (const rawLine of trimmed.split('\n')) {
    const line = rawLine.trim();
    if (!line || /^(graph|flowchart|sequenceDiagram|classDiagram|stateDiagram|%%)/i.test(line)) {
      continue;
    }
    const edgeMatch = line.match(/^(.+?)\s*(?:--+>|==+>|->|=>)\s*(?:\|([^|]+)\|\s*)?(.+)$/);
    if (edgeMatch) {
      const leftNode = extractNode(edgeMatch[1]);
      const rightNode = extractNode(edgeMatch[3]);
      edges.push({
        from: leftNode.id,
        to: rightNode.id,
        label: edgeMatch[2]?.trim(),
      });
    } else if (/^[-*•\d.]+\s+/.test(line)) {
      const label = line.replace(/^[-*•\d.]+\s+/, '').trim();
      if (label) {
        const id = `step_${nodeMap.size + 1}`;
        nodeMap.set(id, { id, label });
      }
    }
  }

  const nodes = Array.from(nodeMap.values());
  if (nodes.length === 0) return null;
  return { title: '構成・フロー図', nodes, edges };
}

function DiagramVisualBlock({ raw }: { raw: string }) {
  const parsed = parseDiagramSpec(raw);
  if (!parsed) {
    return (
      <pre className="kuro-scroll my-1 overflow-x-auto rounded-xl border border-zinc-200 dark:border-[#2a2a32] bg-[#0f1117] p-4 font-mono text-[13px] leading-relaxed text-zinc-100">
        <code>{raw}</code>
      </pre>
    );
  }

  const labelById = new Map(parsed.nodes.map((n) => [n.id, n.label]));

  return (
    <div className="my-2 rounded-2xl border border-zinc-200 dark:border-[#2a2d3a] bg-zinc-50/90 dark:bg-[#13151d] p-4 sm:p-5 flex flex-col gap-3.5">
      <div className="flex items-center justify-between gap-2 border-b border-zinc-200/80 dark:border-[#232633] pb-2.5">
        <span className="inline-flex items-center gap-2 text-[13px] font-bold text-[#0f0f0f] dark:text-white">
          <GitBranch className="h-4 w-4 text-blue-600 dark:text-blue-400" />
          <span>{parsed.title}</span>
        </span>
        <span className="font-mono text-[11px] text-[#71717a] tabular-nums">{parsed.nodes.length} ステップ</span>
      </div>

      <div className="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-2.5">
        {parsed.nodes.map((node, idx) => {
          const edgeToNext =
            idx < parsed.nodes.length - 1
              ? parsed.edges.find((e) => e.from === node.id && e.to === parsed.nodes[idx + 1]?.id)
              : undefined;
          return (
            <Fragment key={`${node.id}-${idx}`}>
              <div className="min-w-[155px] sm:max-w-[235px] flex-1 rounded-xl border border-zinc-200 dark:border-[#2d3040] bg-white dark:bg-[#191b25] px-3.5 py-3">
                <div className="flex items-center gap-2 mb-1">
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-blue-600/15 font-mono text-[11px] font-bold text-blue-600 dark:text-blue-400 tabular-nums">
                    {idx + 1}
                  </span>
                  <span className="text-[13px] font-bold text-[#0f0f0f] dark:text-white leading-snug">
                    {node.label}
                  </span>
                </div>
                {node.desc && (
                  <p className="text-xs leading-relaxed text-[#52525b] dark:text-[#a1a1aa] pl-7">
                    {node.desc}
                  </p>
                )}
              </div>
              {idx < parsed.nodes.length - 1 && (
                <div className="flex flex-col items-center justify-center px-0.5 text-[#71717a]">
                  {edgeToNext?.label && (
                    <span className="mb-0.5 font-mono text-[10px] font-medium text-blue-600 dark:text-sky-400">
                      {edgeToNext.label}
                    </span>
                  )}
                  <ArrowRight className="hidden sm:block h-4 w-4 text-blue-500" />
                  <ArrowDown className="sm:hidden h-4 w-4 text-blue-500" />
                </div>
              )}
            </Fragment>
          );
        })}
      </div>

      {parsed.edges.length > 0 && (
        <div className="flex flex-wrap gap-1.5 pt-2 border-t border-zinc-200/70 dark:border-[#232633]">
          {parsed.edges.slice(0, 10).map((ed, idx) => (
            <span
              key={idx}
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 dark:border-[#2a2d3a] bg-white/90 dark:bg-[#171923] px-2.5 py-1 text-[11px] text-[#52525b] dark:text-[#a1a1aa]"
            >
              <span className="font-medium text-[#0f0f0f] dark:text-[#e4e4e7]">
                {labelById.get(ed.from) || ed.from}
              </span>
              <ArrowRight className="h-3 w-3 text-blue-500 shrink-0" />
              {ed.label && <span className="text-blue-600 dark:text-sky-400">{ed.label}:</span>}
              <span className="font-medium text-[#0f0f0f] dark:text-[#e4e4e7]">
                {labelById.get(ed.to) || ed.to}
              </span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

interface ParsedChartItem {
  label: string;
  value: number;
  unit?: string;
}

function parseChartSpec(raw: string): { title: string; items: ParsedChartItem[] } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const obj = tryParseRelaxedJson(trimmed) as Record<string, unknown> | unknown[] | null;
    if (obj) {
      const arr: unknown[] = Array.isArray(obj)
        ? obj
        : Array.isArray(obj?.items)
          ? obj.items
          : Array.isArray(obj?.data)
            ? obj.data
            : [];
      const items: ParsedChartItem[] = arr
        .map((it: unknown): ParsedChartItem | null => {
          if (!it || typeof it !== 'object') return null;
          const o = it as Record<string, unknown>;
          const label = String(o.label || o.name || '').trim();
          const val = Number(o.value ?? o.score ?? o.count);
          if (!label || !Number.isFinite(val)) return null;
          return {
            label,
            value: val,
            unit: typeof o.unit === 'string' ? o.unit : undefined,
          };
        })
        .filter((x): x is ParsedChartItem => x !== null);

      if (items.length > 0) {
        return {
          title:
            !Array.isArray(obj) && typeof obj?.title === 'string' && obj.title.trim()
              ? obj.title.trim()
              : 'データ比較グラフ',
          items,
        };
      }
    }
  }

  const items: ParsedChartItem[] = [];
  for (const line of trimmed.split('\n')) {
    const m = line.trim().match(/^([^:|]+)[:|]\s*([-+]?\d+(?:\.\d+)?)\s*(.*)$/);
    if (m) {
      const val = Number(m[2]);
      if (Number.isFinite(val)) {
        items.push({
          label: m[1].trim(),
          value: val,
          unit: m[3]?.trim() || undefined,
        });
      }
    }
  }
  if (items.length === 0) return null;
  return { title: 'データ比較グラフ', items };
}

function ChartVisualBlock({ raw }: { raw: string }) {
  const parsed = parseChartSpec(raw);
  if (!parsed) {
    return (
      <pre className="kuro-scroll my-1 overflow-x-auto rounded-xl border border-zinc-200 dark:border-[#2a2a32] bg-[#0f1117] p-4 font-mono text-[13px] leading-relaxed text-zinc-100">
        <code>{raw}</code>
      </pre>
    );
  }

  const maxVal = Math.max(...parsed.items.map((it) => Math.abs(it.value)), 1);
  const barColors = [
    'bg-blue-600 dark:bg-blue-500',
    'bg-emerald-600 dark:bg-emerald-500',
    'bg-violet-600 dark:bg-violet-500',
    'bg-amber-500',
    'bg-rose-500',
  ];

  return (
    <div className="my-2 rounded-2xl border border-zinc-200 dark:border-[#2a2d3a] bg-zinc-50/90 dark:bg-[#13151d] p-4 sm:p-5 flex flex-col gap-3.5">
      <div className="flex items-center justify-between gap-2 border-b border-zinc-200/80 dark:border-[#232633] pb-2.5">
        <span className="inline-flex items-center gap-2 text-[13px] font-bold text-[#0f0f0f] dark:text-white">
          <BarChart3 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
          <span>{parsed.title}</span>
        </span>
        <span className="font-mono text-[11px] text-[#71717a] tabular-nums">{parsed.items.length} 項目</span>
      </div>

      <div className="flex flex-col gap-3">
        {parsed.items.map((item, idx) => {
          const pct = Math.max(5, Math.min(100, (Math.abs(item.value) / maxVal) * 100));
          const isTop = Math.abs(item.value) === maxVal && parsed.items.length > 1;
          return (
            <div key={`${item.label}-${idx}`} className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2 text-[13px]">
                <span className={`font-medium truncate ${isTop ? 'text-[#0f0f0f] dark:text-white font-semibold' : 'text-[#27272a] dark:text-[#d4d4d8]'}`}>
                  {item.label}
                </span>
                <span className="font-mono font-bold text-[#0f0f0f] dark:text-white tabular-nums shrink-0">
                  {item.value.toLocaleString()}
                  {item.unit ? ` ${item.unit}` : ''}
                </span>
              </div>
              <div className="h-3 w-full overflow-hidden rounded-full bg-zinc-200/90 dark:bg-[#222533]">
                <div
                  className={`h-full rounded-full transition-all duration-300 ${barColors[idx % barColors.length]}`}
                  style={{ width: `${pct}%` }}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function sanitizeSvgMarkup(raw: string): string | null {
  const cleaned = raw
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/<(iframe|object|embed)[\s\S]*?<\/\1>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '')
    .trim();
  const match = cleaned.match(/<svg[\s\S]*<\/svg>/i);
  if (!match) return null;
  let svg = match[0];
  if (!/xmlns\s*=/i.test(svg)) {
    svg = svg.replace(/^<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  return svg;
}

function SvgIllustrationBlock({ raw }: { raw: string }) {
  const [expanded, setExpanded] = useState(false);
  const safeSvg = sanitizeSvgMarkup(raw);
  if (!safeSvg) {
    return (
      <pre className="kuro-scroll my-1 overflow-x-auto rounded-xl border border-zinc-200 dark:border-[#2a2a32] bg-[#0f1117] p-4 font-mono text-[13px] leading-relaxed text-zinc-100">
        <code>{raw}</code>
      </pre>
    );
  }
  const hasDarkCanvas = /(?:fill|background)\s*[:=]\s*["']?#(?:0[0-9a-f]{5}|1[0-9a-f]{5}|2[0-9a-f]{5}|0f172a|111827|1e293b)/i.test(safeSvg);
  const titleMatch = safeSvg.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const diagramLabel = titleMatch?.[1]?.trim() || '図解イラスト';
  const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(safeSvg)}`;

  const handleDownloadSvg = () => {
    const blob = new Blob([safeSvg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `sushi-ai-diagram-${Date.now()}.svg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  };

  return (
    <>
      <div className="my-2 rounded-2xl border border-zinc-200 dark:border-[#2a2d3a] bg-zinc-50/90 dark:bg-[#13151d] p-4 flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2 border-b border-zinc-200/80 dark:border-[#232633] pb-2">
          <span className="inline-flex items-center gap-2 text-[13px] font-bold text-[#0f0f0f] dark:text-white">
            <ImageIcon className="h-4 w-4 text-violet-600 dark:text-violet-400" />
            <span>{diagramLabel}</span>
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-[#52525b] dark:text-[#a1a1aa] hover:bg-zinc-200/70 dark:hover:bg-[#232634] transition-colors"
            >
              <Maximize2 className="h-3 w-3" />
              <span>拡大</span>
            </button>
            <button
              type="button"
              onClick={handleDownloadSvg}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-[#52525b] dark:text-[#a1a1aa] hover:bg-zinc-200/70 dark:hover:bg-[#232634] transition-colors"
            >
              <Download className="h-3 w-3" />
              <span>SVG保存</span>
            </button>
          </div>
        </div>
        <div
          className={`flex items-center justify-center rounded-xl p-3 border ${
            hasDarkCanvas
              ? 'bg-[#0b101b] border-[#22283a]'
              : 'bg-white border-zinc-200/80 dark:border-[#272a36]'
          }`}
        >
          <img
            src={svgDataUrl}
            alt={diagramLabel}
            onClick={() => setExpanded(true)}
            className="max-h-[360px] w-full max-w-[680px] object-contain cursor-zoom-in"
          />
        </div>
      </div>

      {expanded && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
          onClick={() => setExpanded(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative flex max-h-[90vh] w-full max-w-4xl flex-col gap-3 rounded-2xl border border-zinc-700 bg-[#0e1118] p-4 shadow-2xl"
          >
            <div className="flex items-center justify-between text-xs text-zinc-200">
              <span className="font-semibold">{diagramLabel}</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleDownloadSvg}
                  className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 px-2.5 py-1 hover:bg-zinc-800"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>SVG保存</span>
                </button>
                <button
                  type="button"
                  onClick={() => setExpanded(false)}
                  aria-label="閉じる"
                  className="flex h-7 w-7 items-center justify-center rounded-lg hover:bg-zinc-800"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
            <div className={`flex items-center justify-center overflow-auto rounded-xl p-4 ${hasDarkCanvas ? 'bg-[#0b101b]' : 'bg-white'}`}>
              <img src={svgDataUrl} alt={diagramLabel} className="max-h-[75vh] w-full object-contain" />
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function extractSuggestionsFromReply(rawContent: string): {
  bodyContent: string;
  suggestions: string[];
} {
  const clean = sanitizeDisplayText(rawContent);
  let suggestions: string[] = [];
  const bodyContent = clean
    .replace(/```suggestions\s*\n([\s\S]*?)```/gi, (_m, inner: string) => {
      const parsed = tryParseRelaxedJson(inner);
      if (Array.isArray(parsed)) {
        suggestions = parsed
          .map((x) => String(x || '').trim())
          .filter((s) => s.length > 1 && s.length <= 60)
          .slice(0, 3);
      } else {
        suggestions = inner
          .split('\n')
          .map((l) => l.replace(/^[-*•\d.]+\s*/, '').replace(/^["']|["'],?$/g, '').trim())
          .filter((s) => s.length > 1 && s.length <= 60)
          .slice(0, 3);
      }
      return '';
    })
    .trim();
  return { bodyContent, suggestions };
}

function MarkdownBlocks({
  content,
  onCopyCode,
  copiedCodeKey,
}: {
  content: string;
  onCopyCode: (key: string, code: string) => void;
  copiedCodeKey: string | null;
}) {
  const { bodyContent } = extractSuggestionsFromReply(content);
  const segments = bodyContent.split(/(```[\w-]*\r?\n[\s\S]*?```|<svg\b[\s\S]*?<\/svg>|\$\$[\s\S]*?\$\$)/gi);

  return (
    <div className="ai-prose flex flex-col gap-3.5 text-[15px] sm:text-[16px] leading-[1.8] tracking-[-0.005em] text-[#1f1f1f] dark:text-[#e3e3e3] max-w-[74ch]">
      {segments.map((seg, sIdx) => {
        if (!seg) return null;
        const trimmedSeg = seg.trim();
        if (/^<svg\b/i.test(trimmedSeg) && /<\/svg>$/i.test(trimmedSeg)) {
          return <SvgIllustrationBlock key={sIdx} raw={trimmedSeg} />;
        }

        if (seg.startsWith('$$') && seg.endsWith('$$') && seg.length > 4) {
          const mathExpr = seg.slice(2, -2).trim();
          return (
            <div
              key={sIdx}
              className="my-1 overflow-x-auto rounded-xl border border-blue-500/20 bg-blue-50/60 dark:bg-[#141724] px-4 py-3 text-center font-mono text-[14px] italic text-blue-800 dark:text-sky-300"
            >
              {mathExpr}
            </div>
          );
        }

        if (seg.startsWith('```') && seg.endsWith('```')) {
          const firstNl = seg.indexOf('\n');
          const lang = (firstNl > 3 ? seg.slice(3, firstNl).trim() : 'text').toLowerCase();
          const codeBody =
            firstNl > -1 ? seg.slice(firstNl + 1, -3).replace(/\r?\n$/, '') : seg.slice(3, -3);

          if (lang === 'diagram' || lang === 'mermaid') {
            return <DiagramVisualBlock key={sIdx} raw={codeBody} />;
          }
          if (lang === 'chart') {
            return <ChartVisualBlock key={sIdx} raw={codeBody} />;
          }
          if (lang === 'svg' || (lang === 'xml' && /^<svg\b/i.test(codeBody.trim()))) {
            return <SvgIllustrationBlock key={sIdx} raw={codeBody} />;
          }

          const key = `${sIdx}-${codeBody.length}`;
          return (
            <div
              key={sIdx}
              className="my-1.5 overflow-hidden rounded-xl border border-zinc-200 dark:border-[#2a2a32] bg-[#0f1117] text-zinc-100"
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
                className="my-2 overflow-x-auto rounded-2xl border border-zinc-200 dark:border-[#2a2d3a] bg-white dark:bg-[#13141b]"
              >
                <table className="w-full border-collapse text-left text-[13px] sm:text-[14px]">
                  <thead className="bg-zinc-50 dark:bg-[#1a1c26] text-[#0f0f0f] dark:text-white">
                    <tr>
                      {headerCells.map((hc, cIdx) => (
                        <th
                          key={cIdx}
                          className="border-b border-zinc-200 dark:border-[#2a2d3a] px-4 py-3 font-semibold"
                        >
                          {renderInlineFormatting(hc)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-200/80 dark:divide-[#232531]">
                    {bodyRows.map((row, rIdx) => (
                      <tr key={rIdx} className="hover:bg-zinc-50/70 dark:hover:bg-[#191b24]/70 transition-colors">
                        {row.map((cell, cIdx) => (
                          <td key={cIdx} className="px-4 py-3 align-top leading-relaxed">
                            {renderInlineFormatting(cell)}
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
                className="rounded-xl border border-zinc-200 dark:border-[#2a2d3a] bg-zinc-50/85 dark:bg-[#151720] px-4 py-3 text-[14px] leading-relaxed text-[#3f3f46] dark:text-[#d4d4d8]"
              >
                {renderInlineFormatting(trimmed.slice(2))}
              </blockquote>,
            );
            i++;
            continue;
          }

          if (trimmed.startsWith('### ')) {
            blocks.push(
              <h4
                key={`h4-${i}`}
                className="mt-2.5 text-[15px] sm:text-base font-bold tracking-tight text-[#0f0f0f] dark:text-white"
              >
                {renderInlineFormatting(trimmed.slice(4))}
              </h4>,
            );
            i++;
            continue;
          }

          if (trimmed.startsWith('## ')) {
            const headingText = trimmed.slice(3).trim();
            const isSummaryHeading = /^(結論|要点|まとめ)/.test(headingText);
            if (isSummaryHeading) {
              const summaryLines: string[] = [];
              let j = i + 1;
              while (j < lines.length) {
                const nt = lines[j].trim();
                if (!nt) {
                  if (summaryLines.length > 0) break;
                  j++;
                  continue;
                }
                if (/^(?:#{1,4}\s|\||```|---|\*\*\*)/.test(nt)) break;
                summaryLines.push(nt);
                j++;
                if (summaryLines.length >= 4) break;
              }
              if (summaryLines.length > 0) {
                blocks.push(
                  <div
                    key={`sum-${i}`}
                    className="rounded-2xl border border-blue-500/25 dark:border-blue-400/20 bg-blue-50/60 dark:bg-[#131929] px-4 py-3.5 flex flex-col gap-1.5"
                  >
                    <div className="flex items-center gap-2 text-xs font-bold tracking-wide text-blue-700 dark:text-sky-400">
                      <Sparkles className="h-3.5 w-3.5 shrink-0" />
                      <span>{headingText}</span>
                    </div>
                    <div className="flex flex-col gap-1.5 text-[15.5px] leading-[1.78] font-medium text-[#0f0f0f] dark:text-[#f4f4f5]">
                      {summaryLines.map((sl, slIdx) => (
                        <p key={slIdx} className="break-words">
                          {renderInlineFormatting(sl.replace(/^[-*•]\s+/, ''))}
                        </p>
                      ))}
                    </div>
                  </div>,
                );
                i = j;
                continue;
              }
            }

            blocks.push(
              <h3
                key={`h3-${i}`}
                className="mt-3 text-[17px] sm:text-[18px] font-bold tracking-tight text-[#0f0f0f] dark:text-white border-b border-zinc-200/70 dark:border-[#242632] pb-1.5"
              >
                {renderInlineFormatting(headingText)}
              </h3>,
            );
            i++;
            continue;
          }

          if (trimmed.startsWith('# ')) {
            blocks.push(
              <h2
                key={`h2-${i}`}
                className="mt-3 text-lg sm:text-xl font-bold tracking-tight text-[#0f0f0f] dark:text-white"
              >
                {renderInlineFormatting(trimmed.slice(2))}
              </h2>,
            );
            i++;
            continue;
          }

          if (/^[-*•]\s+/.test(trimmed)) {
            blocks.push(
              <div key={`ul-${i}`} className="flex items-start gap-3 pl-1.5">
                <span className="mt-[12px] h-1.5 w-1.5 shrink-0 rounded-full bg-zinc-400 dark:bg-zinc-500" />
                <span className="flex-1 break-words leading-[1.78]">
                  {renderInlineFormatting(trimmed.replace(/^[-*•]\s+/, ''))}
                </span>
              </div>,
            );
            i++;
            continue;
          }

          if (/^\d+\.\s+/.test(trimmed)) {
            const m = trimmed.match(/^(\d+)\.\s+(.*)$/);
            blocks.push(
              <div key={`ol-${i}`} className="flex items-start gap-3 pl-0.5">
                <span className="mt-[3px] flex h-[22px] min-w-[22px] shrink-0 items-center justify-center rounded-full bg-zinc-100 dark:bg-zinc-800/80 text-[12px] font-semibold text-zinc-700 dark:text-zinc-200 tabular-nums">
                  {m?.[1]}
                </span>
                <span className="flex-1 break-words leading-[1.78]">
                  {renderInlineFormatting(m?.[2] || trimmed)}
                </span>
              </div>,
            );
            i++;
            continue;
          }

          blocks.push(
            <p key={`p-${i}`} className="break-words whitespace-pre-wrap leading-[1.8]">
              {renderInlineFormatting(line)}
            </p>,
          );
          i++;
        }

        return (
          <div key={sIdx} className="flex flex-col gap-2.5">
            {blocks}
          </div>
        );
      })}
    </div>
  );
}

export function AiChatView() {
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
  const [visualPreset, setVisualPreset] = useState<VisualOutputPreset>('auto');
  const [inputText, setInputText] = useState('');
  const [sending, setSending] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedCodeKey, setCopiedCodeKey] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);

  // Multimodal attachments shared for Chat & Builder Studio
  const [attachments, setAttachments] = useState<AiAttachment[]>([]);
  const [msgAttachmentsMap, setMsgAttachmentsMap] = useState<Record<string, AiAttachment[]>>({});
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState('');
  const chatFileInputRef = useRef<HTMLInputElement | null>(null);
  const builderFileInputRef = useRef<HTMLInputElement | null>(null);

  // AI Studio Site & Full-Stack Builder state
  const [builderPrompt, setBuilderPrompt] = useState('');
  const [builderHtml, setBuilderHtml] = useState<string>(DEFAULT_BUILDER_HTML);
  const [builderFiles, setBuilderFiles] = useState<AiBuilderFile[]>([
    { path: 'index.html', language: 'html', content: DEFAULT_BUILDER_HTML },
  ]);
  const [activeBuilderFilePath, setActiveBuilderFilePath] = useState<string>('index.html');
  const [builderSummary, setBuilderSummary] = useState<string>('');
  const [builderMeta, setBuilderMeta] = useState<{ provider: string; elapsedMs: number } | null>(null);
  const [buildingSite, setBuildingSite] = useState(false);
  const [builderError, setBuilderError] = useState<string | null>(null);
  const [iterateOnCurrent, setIterateOnCurrent] = useState(false);
  const [builderRightTab, setBuilderRightTab] = useState<BuilderRightTab>('preview');
  const [previewViewport, setPreviewViewport] = useState<PreviewViewport>('desktop');
  const [previewNonce, setPreviewNonce] = useState(0);
  const [copiedBuilderCode, setCopiedBuilderCode] = useState(false);

  // Real GitHub Integration state (default: yaju114514810/YouTubeServerBeta)
  const [ghRepoInput, setGhRepoInput] = useState(DEFAULT_GITHUB_REPO);
  const [ghBranchInput, setGhBranchInput] = useState('');
  const [ghPath, setGhPath] = useState('');
  const [ghData, setGhData] = useState<GitHubRepoResponse | null>(null);
  const [ghLoading, setGhLoading] = useState(false);
  const [ghError, setGhError] = useState<string | null>(null);
  const [ghContextFiles, setGhContextFiles] = useState<{ path: string; content: string }[]>([]);
  const [ghPushPath, setGhPushPath] = useState('index.html');
  const [ghPushMessage, setGhPushMessage] = useState('Update project via 寿司AI Studio');
  const [ghPushToken, setGhPushToken] = useState('');
  const [ghAuthLoading, setGhAuthLoading] = useState(false);
  const [ghUser, setGhUser] = useState<{ login: string; name?: string; avatarUrl?: string } | null>(null);
  const [ghUserRepos, setGhUserRepos] = useState<GitHubUserRepoSummary[]>([]);
  const [showCreateRepo, setShowCreateRepo] = useState(false);
  const [newRepoName, setNewRepoName] = useState('');
  const [newRepoPrivate, setNewRepoPrivate] = useState(false);
  const [ghCreatingRepo, setGhCreatingRepo] = useState(false);
  const [ghPushing, setGhPushing] = useState(false);
  const [ghPushResult, setGhPushResult] = useState<{ url: string; sha: string; note?: string } | null>(null);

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

    const activePresetOpt = VISUAL_PRESET_OPTIONS.find((p) => p.id === visualPreset);
    const requestMessages =
      activePresetOpt?.suffix && baseMessages.length > 0
        ? baseMessages.map((m, idx) =>
            idx === baseMessages.length - 1 && m.role === 'user'
              ? { role: m.role, content: `${m.content}${activePresetOpt.suffix}` }
              : { role: m.role, content: m.content },
          )
        : baseMessages.map((m) => ({ role: m.role, content: m.content }));

    setSending(true);
    try {
      const data = await requestAiChatUnbreakable({
        mode: activeThread.mode,
        modelId: activeModelMeta?.id || activeThread.modelId,
        enableWebSearch,
        attachments: attachedForTurn && attachedForTurn.length > 0 ? attachedForTurn : undefined,
        messages: requestMessages.slice(-14),
      });

      const aiMsg: AiChatMessage = {
        id: `a_${Date.now()}`,
        role: 'assistant',
        content: data.reply,
        createdAt: Date.now(),
        modelUsed: data.providerLabel,
        elapsedMs: data.elapsedMs,
        sitesAnalyzed: data.sitesAnalyzed,
      };
      updateActiveThread((t) => ({
        ...t,
        messages: [...baseMessages, aiMsg],
        updatedAt: Date.now(),
      }));
    } catch {
      const lastUserText = baseMessages[baseMessages.length - 1]?.content || '';
      const aiMsg: AiChatMessage = {
        id: `a_${Date.now()}`,
        role: 'assistant',
        content: buildOfflineAiReply(lastUserText),
        createdAt: Date.now(),
        modelUsed: '寿司AI (軽量モード)',
        elapsedMs: 1,
      };
      updateActiveThread((t) => ({
        ...t,
        messages: [...baseMessages, aiMsg],
        updatedAt: Date.now(),
      }));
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

  const handleResendUserMessage = async (userIndex: number) => {
    if (!activeThread || sending) return;
    const targetMsg = activeThread.messages[userIndex];
    if (!targetMsg || targetMsg.role !== 'user') return;
    const truncated = activeThread.messages.slice(0, userIndex + 1);
    const attachedForTurn = targetMsg.id ? msgAttachmentsMap[targetMsg.id] : undefined;
    await sendConversation(truncated, undefined, attachedForTurn);
  };

  const handleSaveEditAndResend = async (userIndex: number) => {
    if (!activeThread || sending) return;
    const trimmed = editingDraft.trim();
    if (!trimmed) return;
    const targetMsg = activeThread.messages[userIndex];
    if (!targetMsg || targetMsg.role !== 'user') return;
    const updatedMsg: AiChatMessage = { ...targetMsg, content: trimmed };
    const truncated = [...activeThread.messages.slice(0, userIndex), updatedMsg];
    const attachedForTurn = targetMsg.id ? msgAttachmentsMap[targetMsg.id] : undefined;
    setEditingMsgId(null);
    setEditingDraft('');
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

  const activeBuilderFile = useMemo(() => {
    return (
      builderFiles.find((f) => f.path === activeBuilderFilePath) ||
      builderFiles[0] || { path: 'index.html', language: 'html', content: builderHtml }
    );
  }, [builderFiles, activeBuilderFilePath, builderHtml]);

  const updateActiveBuilderFileContent = (newContent: string) => {
    const targetPath = activeBuilderFile.path;
    setBuilderFiles((prev) =>
      prev.map((f) => (f.path === targetPath ? { ...f, content: newContent } : f)),
    );
    if (targetPath.toLowerCase().endsWith('.html')) {
      setBuilderHtml(newContent);
    }
  };

  // --- AI Studio Builder Handlers (HTML + Node.js/Express) ---
  const handleBuildSite = async (overridePrompt?: string) => {
    const promptText = (overridePrompt ?? builderPrompt).trim();
    if (!promptText || buildingSite) return;
    setBuildingSite(true);
    setBuilderError(null);

    try {
      const data = await requestAiBuilderUnbreakable({
        prompt: promptText,
        mode: activeMode,
        modelId: activeModelMeta?.id || (activeMode === 'api' ? 'yaju-api-ultra' : 'yaju-code-architect'),
        currentHtml: iterateOnCurrent ? builderHtml : undefined,
        currentFiles: iterateOnCurrent
          ? builderFiles.map((f) => ({ path: f.path, content: f.content }))
          : undefined,
        attachments: attachments.length > 0 ? attachments : undefined,
        githubContext:
          ghContextFiles.length > 0
            ? { repo: ghRepoInput.trim() || DEFAULT_GITHUB_REPO, files: ghContextFiles }
            : undefined,
        enableWebSearch,
      });
      const nextFiles =
        Array.isArray(data.files) && data.files.length > 0
          ? data.files
          : [{ path: 'index.html', language: 'html', content: data.previewHtml }];
      setBuilderFiles(nextFiles);
      setActiveBuilderFilePath(nextFiles[0].path);
      setBuilderHtml(data.previewHtml);
      setBuilderSummary(data.summary);
      setBuilderMeta({ provider: data.providerLabel, elapsedMs: data.elapsedMs });
      setIterateOnCurrent(true);
      setBuilderRightTab('preview');
      setPreviewNonce((n) => n + 1);
    } catch (err) {
      setBuilderError(err instanceof Error ? err.message : 'サイト・サーバーコード生成に失敗しました');
    } finally {
      setBuildingSite(false);
    }
  };

  const handleDownloadActiveFile = () => {
    const f = activeBuilderFile;
    const blob = new Blob([f.content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = f.path.split('/').pop() || 'project-file.txt';
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  };

  const handleDownloadAllFilesJson = () => {
    const bundle = JSON.stringify({ files: builderFiles }, null, 2);
    const blob = new Blob([bundle], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'sushi-studio-project-files.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  };

  // --- Real GitHub Sync Handlers ---
  const loadGitHubPath = async (
    targetPath = ghPath,
    repoOverride?: string,
    branchOverride?: string,
  ) => {
    const repo = (repoOverride ?? ghRepoInput).trim() || DEFAULT_GITHUB_REPO;
    const branch = (branchOverride ?? ghBranchInput).trim();
    setGhLoading(true);
    setGhError(null);
    setGhPushResult(null);
    try {
      const qs = new URLSearchParams({ repo, path: targetPath });
      if (branch) qs.set('branch', branch);
      const headers: Record<string, string> = {};
      if (ghPushToken.trim()) {
        headers['x-github-token'] = ghPushToken.trim();
      }
      const res = await fetch(`/api/github/repo?${qs.toString()}`, { headers });
      const data = await safeResponseJson<GitHubRepoResponse>(res);
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `GitHub取得失敗 (${res.status})`);
      }
      setGhData(data);
      setGhPath(targetPath);
      if (data.branch && !branchOverride && !ghBranchInput) setGhBranchInput(data.branch);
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

  const handleGitHubLogin = async () => {
    const token = ghPushToken.trim();
    if (!token || ghAuthLoading) return;
    setGhAuthLoading(true);
    setGhError(null);
    try {
      const res = await fetch('/api/github/user', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await safeResponseJson<GitHubUserResponse>(res);
      if (!res.ok || !data.ok || !data.login) {
        throw new Error(data.error || `GitHubログインエラー (${res.status})`);
      }
      setGhUser({ login: data.login, name: data.name, avatarUrl: data.avatarUrl });
      setGhUserRepos(Array.isArray(data.repos) ? data.repos : []);
    } catch (err) {
      setGhError(err instanceof Error ? err.message : 'GitHubログインに失敗しました');
    } finally {
      setGhAuthLoading(false);
    }
  };

  const handleCreateGitHubRepo = async () => {
    const token = ghPushToken.trim();
    const name = newRepoName.trim();
    if (!token || !name || ghCreatingRepo) return;
    setGhCreatingRepo(true);
    setGhError(null);
    try {
      const res = await fetch('/api/github/create-repo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token,
          name,
          isPrivate: newRepoPrivate,
          description: 'Created from SushiTube AI Studio',
        }),
      });
      const data = await safeResponseJson<{
        ok: boolean;
        repo?: string;
        defaultBranch?: string;
        error?: string;
      }>(res);
      if (!res.ok || !data.ok || !data.repo) {
        throw new Error(data.error || `リポジトリ作成エラー (${res.status})`);
      }
      setGhRepoInput(data.repo);
      setGhBranchInput(data.defaultBranch || 'main');
      setShowCreateRepo(false);
      setNewRepoName('');
      await handleGitHubLogin();
      await loadGitHubPath('', data.repo, data.defaultBranch || 'main');
    } catch (err) {
      setGhError(err instanceof Error ? err.message : 'リポジトリ作成に失敗しました');
    } finally {
      setGhCreatingRepo(false);
    }
  };

  const handleAddGhFileToContext = () => {
    if (!ghData?.fileContent) return;
    const fc = ghData.fileContent;
    setGhContextFiles((prev) => {
      const filtered = prev.filter((x) => x.path !== fc.path);
      return [...filtered, { path: fc.path, content: fc.content }].slice(0, 6);
    });
  };

  const handleImportGhFileToEditor = () => {
    if (!ghData?.fileContent) return;
    const fc = ghData.fileContent;
    const ext = fc.path.split('.').pop()?.toLowerCase() || 'text';
    const lang = ext === 'ts' ? 'typescript' : ext === 'js' ? 'javascript' : ext;
    setBuilderFiles((prev) => {
      const exists = prev.some((f) => f.path === fc.path);
      return exists
        ? prev.map((f) => (f.path === fc.path ? { ...f, content: fc.content } : f))
        : [...prev, { path: fc.path, language: lang, content: fc.content }];
    });
    setActiveBuilderFilePath(fc.path);
    if (fc.path.toLowerCase().endsWith('.html')) {
      setBuilderHtml(fc.content);
    }
    setBuilderRightTab('code');
  };

  const handlePushToGitHub = async () => {
    if (ghPushing) return;
    setGhPushing(true);
    setGhError(null);
    setGhPushResult(null);
    try {
      const targetFile = activeBuilderFile;
      const res = await fetch('/api/github/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repo: ghRepoInput.trim() || DEFAULT_GITHUB_REPO,
          branch: ghBranchInput.trim() || 'main',
          path: ghPushPath.trim() || targetFile.path || 'index.html',
          content: targetFile.content,
          message: ghPushMessage.trim() || 'Update via 寿司AI Studio',
          token: ghPushToken.trim(),
        }),
      });
      const data = await safeResponseJson<{
        ok: boolean;
        htmlUrl?: string;
        commitSha?: string;
        error?: string;
      }>(res);
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `GitHub Pushエラー (${res.status})`);
      }
      setGhPushResult({ url: data.htmlUrl || '', sha: data.commitSha || '', note: '1ファイルをPushしました' });
    } catch (err) {
      setGhError(err instanceof Error ? err.message : 'GitHub Pushに失敗しました');
    } finally {
      setGhPushing(false);
    }
  };

  const handlePushBatchToGitHub = async () => {
    if (ghPushing || builderFiles.length === 0) return;
    setGhPushing(true);
    setGhError(null);
    setGhPushResult(null);
    try {
      const res = await fetch('/api/github/push-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repo: ghRepoInput.trim() || DEFAULT_GITHUB_REPO,
          branch: ghBranchInput.trim() || 'main',
          files: builderFiles.map((f) => ({ path: f.path, content: f.content })),
          message: ghPushMessage.trim() || 'Update project files via 寿司AI Studio',
          token: ghPushToken.trim(),
        }),
      });
      const data = await safeResponseJson<{
        ok: boolean;
        pushedCount?: number;
        repoUrl?: string;
        results?: { path: string; commitSha: string }[];
        error?: string;
      }>(res);
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `GitHub 一括Pushエラー (${res.status})`);
      }
      setGhPushResult({
        url: data.repoUrl || '',
        sha: data.results?.[0]?.commitSha || 'batch',
        note: `${data.pushedCount || builderFiles.length}ファイルを一括Pushしました`,
      });
    } catch (err) {
      setGhError(err instanceof Error ? err.message : 'GitHub 一括Pushに失敗しました');
    } finally {
      setGhPushing(false);
    }
  };

  const renderSidebarBody = () => (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between px-3.5 py-3 border-b border-zinc-200 dark:border-[#232329]">
        <div className="flex items-center gap-2.5">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#0f0f0f] dark:bg-white text-white dark:text-[#0f0f0f] font-display text-xs font-bold">
            寿
          </div>
          <span className="font-display text-sm font-bold tracking-tight text-[#0f0f0f] dark:text-white">
            寿司AI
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
        <span>寿司AI Studio</span>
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
                    <span>APIなし (寿司AI · 無料マルチソース推論)</span>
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
                      <span>APIあり (寿司AI 専用推論)</span>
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
                  <div className="flex flex-col items-center gap-2.5 text-center">
                    <div className="inline-flex h-11 w-11 items-center justify-center rounded-2xl border border-blue-500/25 bg-blue-500/10 text-blue-600 dark:text-sky-400">
                      <Sparkles className="h-5 w-5" />
                    </div>
                    <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-[#0f0f0f] dark:text-white">
                      寿司AI
                    </h1>
                    <p className="max-w-lg text-[14px] leading-relaxed text-[#52525b] dark:text-[#a1a1aa]">
                      論理的な要点整理・図解フロー・SVGイラスト・比較表を組み合わせて、知りたい答えをひと目で分かる形にまとめます。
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
                          className="group flex flex-col gap-1.5 rounded-2xl border border-zinc-200 dark:border-[#25252d] bg-white dark:bg-[#141418] p-4 text-left hover:border-blue-500/50 dark:hover:border-blue-400/40 transition-colors"
                        >
                          <div className="flex items-center gap-2 text-xs font-medium text-[#71717a]">
                            <Icon className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
                            <span>{card.category}</span>
                          </div>
                          <span className="text-[14px] font-bold text-[#0f0f0f] dark:text-white group-hover:text-blue-600 dark:group-hover:text-sky-400 transition-colors leading-snug">
                            {card.title}
                          </span>
                          <span className="text-xs leading-relaxed text-[#52525b] dark:text-[#9ca3af] line-clamp-2">
                            {card.prompt}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div className="mx-auto flex max-w-3xl flex-col gap-8 py-6 sm:py-8">
                  {activeThread.messages.map((msg, msgIdx) => {
                    const isUser = msg.role === 'user';
                    const turnAtts = msg.id ? msgAttachmentsMap[msg.id] : undefined;
                    if (isUser) {
                      const isEditing = editingMsgId === (msg.id || String(msgIdx));
                      return (
                        <div key={msg.id || msgIdx} className="group flex flex-col items-end gap-1.5">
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

                          {isEditing ? (
                            <div className="w-full max-w-[85%] rounded-2xl border border-blue-500 bg-white dark:bg-[#17171d] p-3 flex flex-col gap-2">
                              <textarea
                                rows={3}
                                value={editingDraft}
                                onChange={(e) => setEditingDraft(e.target.value)}
                                className="w-full resize-none bg-transparent text-[15px] text-[#0f0f0f] dark:text-white focus:outline-none"
                              />
                              <div className="flex items-center justify-end gap-2 text-xs">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingMsgId(null);
                                    setEditingDraft('');
                                  }}
                                  className="rounded-lg border border-zinc-200 dark:border-[#2e2e36] px-3 py-1.5 font-medium text-[#52525b] dark:text-[#a1a1aa]"
                                >
                                  キャンセル
                                </button>
                                <button
                                  type="button"
                                  disabled={!editingDraft.trim() || sending}
                                  onClick={() => handleSaveEditAndResend(msgIdx)}
                                  className="rounded-lg bg-blue-600 px-3 py-1.5 font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                                >
                                  保存して再送信
                                </button>
                              </div>
                            </div>
                          ) : (
                            <>
                              <div className="max-w-[82%] rounded-2xl bg-[#f4f4f5] dark:bg-[#1c1d24] px-4 py-3 text-[15px] leading-relaxed text-[#0f0f0f] dark:text-white whitespace-pre-wrap break-words">
                                {msg.content}
                              </div>
                              <div className="flex items-center gap-1 text-[11px] text-[#71717a] opacity-90 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity">
                                <button
                                  type="button"
                                  disabled={sending}
                                  onClick={() => handleResendUserMessage(msgIdx)}
                                  className="inline-flex min-h-[26px] items-center gap-1 rounded-md px-2 py-0.5 hover:bg-zinc-100 dark:hover:bg-[#1a1a20] hover:text-[#0f0f0f] dark:hover:text-white disabled:opacity-40"
                                >
                                  <RotateCcw className="h-3 w-3" />
                                  <span>再送信</span>
                                </button>
                                <button
                                  type="button"
                                  disabled={sending}
                                  onClick={() => {
                                    setEditingMsgId(msg.id || String(msgIdx));
                                    setEditingDraft(msg.content);
                                  }}
                                  className="inline-flex min-h-[26px] items-center gap-1 rounded-md px-2 py-0.5 hover:bg-zinc-100 dark:hover:bg-[#1a1a20] hover:text-[#0f0f0f] dark:hover:text-white disabled:opacity-40"
                                >
                                  <Pencil className="h-3 w-3" />
                                  <span>編集して再送信</span>
                                </button>
                              </div>
                            </>
                          )}
                        </div>
                      );
                    }

                    const { bodyContent: replyBody, suggestions: followUps } =
                      extractSuggestionsFromReply(msg.content);
                    const isLastAssistant = msgIdx === activeThread.messages.length - 1;

                    return (
                      <article key={msg.id} className="flex items-start gap-3.5">
                        <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-blue-500/25 bg-blue-500/10 text-blue-600 dark:text-sky-400">
                          <Sparkles className="h-3.5 w-3.5" />
                        </div>

                        <div className="flex flex-1 min-w-0 flex-col gap-3">
                          <div className="flex flex-wrap items-center gap-2 text-xs text-[#71717a]">
                            <span className="font-semibold text-[#0f0f0f] dark:text-[#e4e4e7]">
                              {normalizeModelUsedLabel(msg.modelUsed) || activeModelMeta?.name}
                            </span>
                            {msg.elapsedMs !== undefined && (
                              <span className="font-mono text-[11px] tabular-nums">
                                · {(msg.elapsedMs / 1000).toFixed(2)}s
                              </span>
                            )}
                          </div>

                          <MarkdownBlocks
                            content={replyBody}
                            onCopyCode={handleCopyCode}
                            copiedCodeKey={copiedCodeKey}
                          />

                          {isLastAssistant && followUps.length > 0 && !sending && (
                            <div className="flex flex-wrap items-center gap-1.5 pt-1">
                              {followUps.map((sug, sugIdx) => (
                                <button
                                  key={sugIdx}
                                  type="button"
                                  onClick={() => handleSend(sug)}
                                  className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-200 dark:border-[#2a2d3a] bg-zinc-50 dark:bg-[#151720] px-3 py-1.5 text-xs font-medium text-[#27272a] dark:text-[#d4d4d8] hover:border-blue-500/50 hover:text-blue-600 dark:hover:text-sky-400 transition-colors text-left"
                                >
                                  <ArrowRight className="h-3 w-3 shrink-0 text-blue-500" />
                                  <span>{sug}</span>
                                </button>
                              ))}
                            </div>
                          )}

                          <div className="flex items-center gap-1 pt-0.5 text-xs text-[#71717a]">
                            <button
                              type="button"
                              onClick={() => handleCopyMessage(msg.id || String(msgIdx), replyBody)}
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
                      <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-blue-500/30 bg-blue-500/10 text-blue-600 dark:text-sky-400">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      </div>
                      <div className="flex flex-1 flex-col gap-2.5 py-1">
                        <span className="text-xs font-medium text-[#71717a]">
                          {activeModelMeta?.name} が論理推論＆図解を作成中...
                        </span>
                        <div className="h-14 w-full rounded-2xl bg-zinc-100 dark:bg-[#171923] animate-pulse" />
                        <div className="h-3.5 w-3/4 rounded bg-zinc-200 dark:bg-[#222430] animate-pulse" />
                        <div className="h-3.5 w-1/2 rounded bg-zinc-200 dark:bg-[#222430] animate-pulse" />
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

                <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    <input
                      ref={chatFileInputRef}
                      type="file"
                      multiple
                      accept="image/*,.pdf,.txt,.md,.json,.js,.ts,.tsx,.jsx,.html,.css,.py,.csv,.xml,.yaml,.yml,.sql,.log"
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

                    <div className="flex items-center gap-1 rounded-lg border border-zinc-200 dark:border-[#2b2d38] bg-white/80 dark:bg-[#1a1b22] p-0.5">
                      {VISUAL_PRESET_OPTIONS.map((opt) => {
                        const active = visualPreset === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => setVisualPreset(opt.id)}
                            className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors whitespace-nowrap ${
                              active
                                ? 'bg-blue-600 text-white'
                                : 'text-[#52525b] dark:text-[#a1a1aa] hover:text-[#0f0f0f] dark:hover:text-white'
                            }`}
                          >
                            {opt.id === 'auto'
                              ? '標準'
                              : opt.id === 'diagram'
                                ? '図解重視'
                                : opt.id === 'table'
                                  ? '比較表'
                                  : '手順'}
                          </button>
                        );
                      })}
                    </div>

                    <span className="hidden md:inline text-[11px] text-[#71717a] truncate">
                      {enableWebSearch ? '最新情報検索ON' : '推論のみ'}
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
                    要件を書くだけで HTML5 / Tailwind CSS / Node.js Express サーバーコードを自動生成し、右側で即プレビュー＆コード編集＆GitHubへ実Pushできます。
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

                {/* Generated Files Summary */}
                {builderFiles.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono text-[#52525b] dark:text-[#a1a1aa]">
                    <Files className="h-3.5 w-3.5 text-blue-500 shrink-0" />
                    <span>生成ファイル ({builderFiles.length}):</span>
                    {builderFiles.map((bf) => (
                      <button
                        key={bf.path}
                        type="button"
                        onClick={() => {
                          setActiveBuilderFilePath(bf.path);
                          setBuilderRightTab('code');
                        }}
                        className="rounded border border-zinc-200 dark:border-[#2a2a32] bg-white dark:bg-[#17171c] px-2 py-0.5 hover:border-blue-500"
                      >
                        {bf.path}
                      </button>
                    ))}
                  </div>
                )}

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
                    現在のスタジオコード ({builderFiles.length}ファイル) をベースに機能追加・修正する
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
                  placeholder="作りたいサイト、Webアプリ、Node.jsサーバーの仕様を入力... (Ctrl+Enter でビルド)"
                  className="w-full resize-none rounded-xl border border-zinc-200 dark:border-[#2c2c35] bg-[#f8f9fa] dark:bg-[#0e0e11] p-3 text-sm text-[#0f0f0f] dark:text-white placeholder:text-[#71717a] focus:border-blue-500 focus:outline-none"
                />

                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <input
                      ref={builderFileInputRef}
                      type="file"
                      multiple
                      accept="image/*,.pdf,.txt,.md,.json,.js,.ts,.tsx,.jsx,.html,.css,.py,.csv,.xml,.yaml,.yml,.sql"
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
                        <span>{iterateOnCurrent ? '改良ビルド' : 'サイト/コード生成'}</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            </div>

            {/* Right Column: Live Preview / Multi-File Code Editor / Real GitHub Sync */}
            <div className="lg:col-span-7 flex flex-1 min-h-0 flex-col bg-zinc-100 dark:bg-[#0b0b0e]">
              {/* Right Top Toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 dark:border-[#232329] bg-white dark:bg-[#131317] px-3 py-2 text-xs">
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setBuilderRightTab('preview')}
                    className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 font-semibold transition-colors whitespace-nowrap ${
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
                    className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 font-semibold transition-colors whitespace-nowrap ${
                      builderRightTab === 'code'
                        ? 'bg-zinc-900 dark:bg-white text-white dark:text-black'
                        : 'text-[#52525b] dark:text-[#a1a1aa] hover:bg-zinc-100 dark:hover:bg-[#1f1f26]'
                    }`}
                  >
                    <Code2 className="h-3.5 w-3.5" />
                    <span>コード ({builderFiles.length})</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setBuilderRightTab('github')}
                    className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 font-semibold transition-colors whitespace-nowrap ${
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
                    onClick={handleDownloadActiveFile}
                    className="flex h-8 items-center gap-1 rounded-lg border border-zinc-200 dark:border-[#2e2e36] bg-white dark:bg-[#1c1c23] px-2.5 font-semibold hover:bg-zinc-50 dark:hover:bg-[#26262f] whitespace-nowrap"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>保存 ({activeBuilderFile.path.split('/').pop()})</span>
                  </button>

                  {builderFiles.length > 1 && (
                    <button
                      type="button"
                      onClick={handleDownloadAllFilesJson}
                      title="全ファイルをJSON形式で一括保存"
                      className="flex h-8 items-center gap-1 rounded-lg border border-zinc-200 dark:border-[#2e2e36] bg-white dark:bg-[#1c1c23] px-2.5 font-semibold hover:bg-zinc-50 dark:hover:bg-[#26262f] whitespace-nowrap"
                    >
                      <Files className="h-3.5 w-3.5" />
                      <span>一括保存</span>
                    </button>
                  )}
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
                      srcDoc={rewriteBuilderPreviewHtml(builderHtml)}
                      sandbox="allow-scripts allow-forms allow-modals allow-pointer-lock"
                      className="h-full w-full border-0 bg-white"
                    />
                  </div>
                </div>
              )}

              {builderRightTab === 'code' && (
                <div className="flex flex-1 min-h-[360px] flex-col p-3 gap-2">
                  {/* Multi-File Tabs */}
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-1 overflow-x-auto no-scrollbar">
                      {builderFiles.map((bf) => (
                        <button
                          key={bf.path}
                          type="button"
                          onClick={() => setActiveBuilderFilePath(bf.path)}
                          className={`rounded-lg px-2.5 py-1 font-mono text-xs transition-colors whitespace-nowrap ${
                            activeBuilderFile.path === bf.path
                              ? 'bg-blue-600 text-white font-semibold'
                              : 'border border-zinc-200 dark:border-[#2c2c35] bg-white dark:bg-[#17171d] text-[#52525b] dark:text-[#a1a1aa]'
                          }`}
                        >
                          {bf.path}
                        </button>
                      ))}
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        navigator.clipboard.writeText(activeBuilderFile.content);
                        setCopiedBuilderCode(true);
                        window.setTimeout(() => setCopiedBuilderCode(false), 1600);
                      }}
                      className="flex h-8 items-center gap-1 rounded-lg border border-zinc-200 dark:border-[#2c2c35] bg-white dark:bg-[#1a1a20] px-2.5 text-xs font-semibold text-[#0f0f0f] dark:text-white shrink-0"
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

                  <div className="text-[11px] font-mono text-[#71717a] flex items-center justify-between">
                    <span>
                      {activeBuilderFile.path} ({activeBuilderFile.language})
                    </span>
                    <span className="tabular-nums">{activeBuilderFile.content.length} chars</span>
                  </div>

                  <textarea
                    value={activeBuilderFile.content}
                    onChange={(e) => updateActiveBuilderFileContent(e.target.value)}
                    spellCheck={false}
                    className="kuro-scroll flex-1 w-full resize-none rounded-xl border border-zinc-200 dark:border-[#2a2a32] bg-[#0f1117] p-4 font-mono text-xs leading-relaxed text-zinc-100 focus:outline-none"
                  />
                </div>
              )}

              {builderRightTab === 'github' && (
                <div className="kuro-scroll flex flex-1 min-h-[360px] flex-col gap-4 overflow-y-auto p-4 text-xs">
                  {/* Real GitHub Account PAT Auth & Repo Creator */}
                  <div className="rounded-xl border border-zinc-200 dark:border-[#26262e] bg-white dark:bg-[#16161b] p-3.5 flex flex-col gap-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-bold text-[#0f0f0f] dark:text-white flex items-center gap-1.5">
                        <KeyRound className="h-4 w-4 text-emerald-500" />
                        <span>GitHub アカウント認証 (実API連携)</span>
                      </span>
                      {ghUser && (
                        <div className="flex items-center gap-2 text-xs font-semibold text-emerald-600 dark:text-emerald-400">
                          {ghUser.avatarUrl && (
                            <img
                              src={toProxyImageUrl(ghUser.avatarUrl, 2)}
                              alt={ghUser.login}
                              referrerPolicy="no-referrer"
                              className="h-5 w-5 rounded-full"
                            />
                          )}
                          <span>@{ghUser.login} でログイン中</span>
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap gap-2">
                      <input
                        type="password"
                        value={ghPushToken}
                        onChange={(e) => setGhPushToken(e.target.value)}
                        placeholder="GitHub Personal Access Token (repo権限)"
                        className="h-9 flex-1 min-w-[200px] rounded-lg border border-zinc-200 dark:border-[#2e2e36] bg-zinc-50 dark:bg-[#101014] px-3 font-mono text-xs"
                      />
                      <button
                        type="button"
                        disabled={ghAuthLoading || !ghPushToken.trim()}
                        onClick={handleGitHubLogin}
                        className="flex h-9 items-center gap-1.5 rounded-lg bg-zinc-900 dark:bg-white px-3.5 font-semibold text-white dark:text-zinc-900 hover:opacity-90 disabled:opacity-50"
                      >
                        {ghAuthLoading ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <LogIn className="h-3.5 w-3.5" />
                        )}
                        <span>{ghAuthLoading ? '認証中...' : 'ログイン・リポ取得'}</span>
                      </button>

                      {ghUser && (
                        <button
                          type="button"
                          onClick={() => setShowCreateRepo((v) => !v)}
                          className="flex h-9 items-center gap-1 rounded-lg border border-zinc-200 dark:border-[#2e2e36] px-3 font-semibold hover:bg-zinc-100 dark:hover:bg-[#22222b]"
                        >
                          <FolderPlus className="h-3.5 w-3.5 text-blue-500" />
                          <span>新規リポジトリ作成</span>
                        </button>
                      )}
                    </div>

                    {ghUserRepos.length > 0 && (
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[11px] text-[#71717a] shrink-0">自分のリポジトリ:</span>
                        <select
                          value={ghRepoInput}
                          onChange={(e) => {
                            const selected = ghUserRepos.find((r) => r.fullName === e.target.value);
                            setGhRepoInput(e.target.value);
                            if (selected?.defaultBranch) setGhBranchInput(selected.defaultBranch);
                            void loadGitHubPath('', e.target.value, selected?.defaultBranch);
                          }}
                          className="h-8 flex-1 min-w-[200px] rounded-lg border border-zinc-200 dark:border-[#2e2e36] bg-zinc-50 dark:bg-[#101014] px-2.5 font-mono text-xs"
                        >
                          <option value={DEFAULT_GITHUB_REPO}>{DEFAULT_GITHUB_REPO} (標準)</option>
                          {ghUserRepos.map((r) => (
                            <option key={r.fullName} value={r.fullName}>
                              {r.fullName} ({r.isPrivate ? 'Private' : 'Public'})
                            </option>
                          ))}
                        </select>
                      </div>
                    )}

                    {showCreateRepo && ghUser && (
                      <div className="mt-1 flex flex-wrap items-center gap-2 rounded-lg border border-zinc-200 dark:border-[#2a2a32] bg-zinc-50 dark:bg-[#121217] p-2.5">
                        <input
                          type="text"
                          value={newRepoName}
                          onChange={(e) => setNewRepoName(e.target.value)}
                          placeholder="新規リポジトリ名 (例: my-sushi-app)"
                          className="h-8 flex-1 min-w-[160px] rounded-md border border-zinc-200 dark:border-[#2e2e36] bg-white dark:bg-[#0e0e11] px-2.5 font-mono text-xs"
                        />
                        <label className="flex items-center gap-1.5 text-xs">
                          <input
                            type="checkbox"
                            checked={newRepoPrivate}
                            onChange={(e) => setNewRepoPrivate(e.target.checked)}
                          />
                          <span>非公開</span>
                        </label>
                        <button
                          type="button"
                          disabled={ghCreatingRepo || !newRepoName.trim()}
                          onClick={handleCreateGitHubRepo}
                          className="h-8 rounded-md bg-blue-600 px-3 font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                        >
                          {ghCreatingRepo ? '作成中...' : '作成して接続'}
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Repo Selector & File Browser */}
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
                          <span className="font-mono inline-flex items-center gap-1.5">
                            <span>
                              {ghData.repo} ({ghData.branch})
                            </span>
                            <span aria-hidden="true">·</span>
                            <span className="inline-flex items-center gap-0.5 tabular-nums">
                              <Star className="h-3 w-3 text-amber-500 fill-amber-500" />
                              {ghData.stars || 0}
                            </span>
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
                              上の階層へ戻る ({ghPath})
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
                                  <span className="font-mono text-[10px] text-[#71717a] tabular-nums">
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
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={handleAddGhFileToContext}
                                  className="rounded-md bg-purple-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-purple-700"
                                >
                                  AI参照に追加
                                </button>
                                <button
                                  type="button"
                                  onClick={handleImportGhFileToEditor}
                                  className="rounded-md bg-blue-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-blue-700"
                                >
                                  エディタに取込
                                </button>
                              </div>
                            </div>
                            <pre className="max-h-40 overflow-auto kuro-scroll font-mono text-[11px] leading-relaxed text-zinc-300">
                              {ghData.fileContent.content.slice(0, 4000)}
                            </pre>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Push Generated Single File or Full Project to GitHub */}
                  <div className="rounded-xl border border-zinc-200 dark:border-[#26262e] bg-white dark:bg-[#16161b] p-3.5 flex flex-col gap-2.5">
                    <span className="font-bold text-[#0f0f0f] dark:text-white flex items-center gap-1.5">
                      <UploadCloud className="h-4 w-4 text-emerald-500" />
                      <span>生成コードを GitHub へ直接 Push</span>
                    </span>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <input
                        type="text"
                        value={ghPushPath}
                        onChange={(e) => setGhPushPath(e.target.value)}
                        placeholder={`保存先パス (例: ${activeBuilderFile.path})`}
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
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={ghPushing || !ghPushToken.trim()}
                        onClick={handlePushToGitHub}
                        className="h-9 rounded-lg bg-emerald-600 px-4 font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                      >
                        {ghPushing
                          ? 'Push中...'
                          : `${activeBuilderFile.path} をPush`}
                      </button>

                      {builderFiles.length > 1 && (
                        <button
                          type="button"
                          disabled={ghPushing || !ghPushToken.trim()}
                          onClick={handlePushBatchToGitHub}
                          className="h-9 rounded-lg bg-blue-600 px-4 font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                        >
                          {ghPushing
                            ? 'Push中...'
                            : `全${builderFiles.length}ファイルを一括Push`}
                        </button>
                      )}
                    </div>
                    {!ghPushToken.trim() && (
                      <p className="text-[11px] text-[#71717a]">
                        Push するには上の認証欄に GitHub Personal Access Token (repo権限) を入力してください。
                      </p>
                    )}
                    {ghPushResult && (
                      <div className="rounded-lg bg-emerald-500/15 border border-emerald-500/30 p-2.5 text-emerald-700 dark:text-emerald-300 font-mono text-[11px] flex items-center justify-between gap-2">
                        <span>
                          {ghPushResult.note || 'Push完了'} ({ghPushResult.sha.slice(0, 7)})
                        </span>
                        {ghPushResult.url && (
                          <a
                            href={ghPushResult.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="underline shrink-0"
                          >
                            GitHubで確認
                          </a>
                        )}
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
