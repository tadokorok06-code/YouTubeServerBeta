import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Bomb,
  ExternalLink,
  Flag,
  Gamepad2,
  Globe,
  Layers,
  Loader2,
  Maximize2,
  Minimize2,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Trophy,
  X,
  Zap,
} from 'lucide-react';
import type { ArcadeGameItem, GamePlatform, GamesCatalogResponse } from '../types/invidious';
import { probeApi } from '../lib/api';
import { encodeUvProxyUrl, ensureUvRuntimeReady } from '../lib/uvProxy';

type PlatformFilter = 'all' | GamePlatform;

const SCORE_KEY_PREFIX = 'sushitube_game_best_';

function getBestScore(gameId: string): number {
  if (typeof window === 'undefined') return 0;
  return Number(window.localStorage.getItem(`${SCORE_KEY_PREFIX}${gameId}`) || 0) || 0;
}

function saveBestScore(gameId: string, score: number): number {
  const prev = getBestScore(gameId);
  const next = Math.max(prev, score);
  if (typeof window !== 'undefined') {
    window.localStorage.setItem(`${SCORE_KEY_PREFIX}${gameId}`, String(next));
  }
  return next;
}

// ============================================================================
// Built-in Game 1: 2048
// ============================================================================
function Game2048() {
  const spawnTile = (grid: number[][]): number[][] => {
    const empty: [number, number][] = [];
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        if (grid[r][c] === 0) empty.push([r, c]);
      }
    }
    if (empty.length === 0) return grid;
    const [rr, cc] = empty[Math.floor(Math.random() * empty.length)];
    const copy = grid.map((row) => [...row]);
    copy[rr][cc] = Math.random() < 0.9 ? 2 : 4;
    return copy;
  };

  const makeInitial = () => {
    const empty = Array.from({ length: 4 }, () => [0, 0, 0, 0]);
    return spawnTile(spawnTile(empty));
  };

  const [board, setBoard] = useState<number[][]>(makeInitial);
  const [score, setScore] = useState(0);
  const [best, setBest] = useState(() => getBestScore('2048'));
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);

  const slideLine = (line: number[]): { next: number[]; gained: number } => {
    const compact = line.filter((n) => n !== 0);
    const out: number[] = [];
    let gained = 0;
    for (let i = 0; i < compact.length; i++) {
      if (i + 1 < compact.length && compact[i] === compact[i + 1]) {
        const merged = compact[i] * 2;
        out.push(merged);
        gained += merged;
        i++;
      } else {
        out.push(compact[i]);
      }
    }
    while (out.length < 4) out.push(0);
    return { next: out, gained };
  };

  const move = useCallback(
    (dir: 'left' | 'right' | 'up' | 'down') => {
      setBoard((prev) => {
        let work = prev.map((r) => [...r]);
        let gainedTotal = 0;
        let changed = false;

        if (dir === 'left' || dir === 'right') {
          work = work.map((row) => {
            const ordered = dir === 'right' ? [...row].reverse() : row;
            const { next, gained } = slideLine(ordered);
            gainedTotal += gained;
            const restored = dir === 'right' ? next.reverse() : next;
            if (restored.some((v, idx) => v !== row[idx])) changed = true;
            return restored;
          });
        } else {
          for (let c = 0; c < 4; c++) {
            const col = [work[0][c], work[1][c], work[2][c], work[3][c]];
            const ordered = dir === 'down' ? [...col].reverse() : col;
            const { next, gained } = slideLine(ordered);
            gainedTotal += gained;
            const restored = dir === 'down' ? next.reverse() : next;
            for (let r = 0; r < 4; r++) {
              if (restored[r] !== work[r][c]) changed = true;
              work[r][c] = restored[r];
            }
          }
        }

        if (!changed) return prev;
        if (gainedTotal > 0) {
          setScore((s) => {
            const ns = s + gainedTotal;
            setBest(saveBestScore('2048', ns));
            return ns;
          });
        }
        return spawnTile(work);
      });
    },
    [],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
        e.preventDefault();
        if (e.key === 'ArrowLeft') move('left');
        if (e.key === 'ArrowRight') move('right');
        if (e.key === 'ArrowUp') move('up');
        if (e.key === 'ArrowDown') move('down');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [move]);

  const tileColor = (val: number) => {
    const map: Record<number, string> = {
      0: 'bg-zinc-200/70 dark:bg-[#23232c] text-transparent',
      2: 'bg-amber-50 dark:bg-zinc-800 text-zinc-900 dark:text-white',
      4: 'bg-amber-100 dark:bg-zinc-700 text-zinc-900 dark:text-white',
      8: 'bg-orange-400 text-white',
      16: 'bg-orange-500 text-white',
      32: 'bg-rose-500 text-white',
      64: 'bg-red-600 text-white',
      128: 'bg-yellow-400 text-zinc-950',
      256: 'bg-yellow-500 text-zinc-950',
      512: 'bg-amber-500 text-white',
      1024: 'bg-emerald-500 text-white',
      2048: 'bg-blue-600 text-white',
    };
    return map[val] || 'bg-purple-600 text-white';
  };

  return (
    <div className="flex flex-col items-center gap-4 w-full">
      <div className="flex w-full max-w-[440px] items-center justify-between gap-2">
        <div className="flex gap-2 font-mono text-xs sm:text-sm">
          <div className="rounded-xl bg-zinc-100 dark:bg-[#1e1e26] px-3.5 py-2">
            <span className="text-[#71717a] mr-1">SCORE</span>
            <strong className="text-[#0f0f0f] dark:text-white tabular-nums">{score}</strong>
          </div>
          <div className="rounded-xl bg-zinc-100 dark:bg-[#1e1e26] px-3.5 py-2">
            <span className="text-[#71717a] mr-1">BEST</span>
            <strong className="text-amber-500 tabular-nums">{best}</strong>
          </div>
        </div>
        <button
          type="button"
          onClick={() => {
            setBoard(makeInitial());
            setScore(0);
          }}
          className="flex h-10 items-center gap-1.5 rounded-xl bg-zinc-900 dark:bg-white px-4 text-xs font-bold text-white dark:text-black"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          <span>やり直す</span>
        </button>
      </div>

      <div
        onTouchStart={(e) => {
          const t = e.touches[0];
          touchStartRef.current = { x: t.clientX, y: t.clientY };
        }}
        onTouchEnd={(e) => {
          if (!touchStartRef.current) return;
          const t = e.changedTouches[0];
          const dx = t.clientX - touchStartRef.current.x;
          const dy = t.clientY - touchStartRef.current.y;
          touchStartRef.current = null;
          if (Math.max(Math.abs(dx), Math.abs(dy)) < 24) return;
          if (Math.abs(dx) > Math.abs(dy)) move(dx > 0 ? 'right' : 'left');
          else move(dy > 0 ? 'down' : 'up');
        }}
        className="grid grid-cols-4 gap-3 rounded-2xl bg-zinc-300 dark:bg-[#15151c] p-3.5 select-none touch-none"
      >
        {board.flat().map((val, idx) => (
          <div
            key={idx}
            className={`flex h-20 w-20 sm:h-24 sm:w-24 items-center justify-center rounded-xl font-mono text-2xl sm:text-3xl font-extrabold transition-colors ${tileColor(val)}`}
          >
            {val > 0 ? val : ''}
          </div>
        ))}
      </div>

      {/* Touch D-Pad for iPad */}
      <div className="grid grid-cols-3 gap-1.5 sm:hidden">
        <div />
        <button
          type="button"
          onClick={() => move('up')}
          className="flex h-11 w-11 items-center justify-center rounded-xl bg-zinc-200 dark:bg-[#23232c]"
        >
          <ArrowUp className="h-5 w-5" />
        </button>
        <div />
        <button
          type="button"
          onClick={() => move('left')}
          className="flex h-11 w-11 items-center justify-center rounded-xl bg-zinc-200 dark:bg-[#23232c]"
        >
          <ArrowLeft className="h-5 w-5" />
        </button>
        <button
          type="button"
          onClick={() => move('down')}
          className="flex h-11 w-11 items-center justify-center rounded-xl bg-zinc-200 dark:bg-[#23232c]"
        >
          <ArrowDown className="h-5 w-5" />
        </button>
        <button
          type="button"
          onClick={() => move('right')}
          className="flex h-11 w-11 items-center justify-center rounded-xl bg-zinc-200 dark:bg-[#23232c]"
        >
          <ArrowRight className="h-5 w-5" />
        </button>
      </div>
    </div>
  );
}

// ============================================================================
// Built-in Game 2: Neon Snake Arcade
// ============================================================================
function GameSnake() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [score, setScore] = useState(0);
  const [best, setBest] = useState(() => getBestScore('snake'));
  const [gameOver, setGameOver] = useState(false);
  const [nonce, setNonce] = useState(0);
  const dirRef = useRef<{ x: number; y: number }>({ x: 1, y: 0 });
  const nextDirRef = useRef<{ x: number; y: number }>({ x: 1, y: 0 });

  const setDir = useCallback((nx: number, ny: number) => {
    const cur = dirRef.current;
    if (cur.x + nx === 0 && cur.y + ny === 0) return;
    nextDirRef.current = { x: nx, y: ny };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
        e.preventDefault();
      }
      if (e.key === 'ArrowUp' || e.key.toLowerCase() === 'w') setDir(0, -1);
      if (e.key === 'ArrowDown' || e.key.toLowerCase() === 's') setDir(0, 1);
      if (e.key === 'ArrowLeft' || e.key.toLowerCase() === 'a') setDir(-1, 0);
      if (e.key === 'ArrowRight' || e.key.toLowerCase() === 'd') setDir(1, 0);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setDir]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const cells = 18;
    const cellSize = 20;
    let snake = [
      { x: 8, y: 9 },
      { x: 7, y: 9 },
      { x: 6, y: 9 },
    ];
    let food = { x: 13, y: 9 };
    dirRef.current = { x: 1, y: 0 };
    nextDirRef.current = { x: 1, y: 0 };
    let localScore = 0;
    setScore(0);
    setGameOver(false);

    const draw = () => {
      ctx.fillStyle = '#0b0c12';
      ctx.fillRect(0, 0, cells * cellSize, cells * cellSize);

      ctx.strokeStyle = 'rgba(255,255,255,0.04)';
      for (let i = 0; i <= cells; i++) {
        ctx.beginPath();
        ctx.moveTo(i * cellSize, 0);
        ctx.lineTo(i * cellSize, cells * cellSize);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(0, i * cellSize);
        ctx.lineTo(cells * cellSize, i * cellSize);
        ctx.stroke();
      }

      ctx.fillStyle = '#ff0033';
      ctx.beginPath();
      ctx.arc(food.x * cellSize + cellSize / 2, food.y * cellSize + cellSize / 2, cellSize / 2.4, 0, Math.PI * 2);
      ctx.fill();

      snake.forEach((seg, idx) => {
        ctx.fillStyle = idx === 0 ? '#34d399' : '#10b981';
        ctx.fillRect(seg.x * cellSize + 2, seg.y * cellSize + 2, cellSize - 4, cellSize - 4);
      });
    };

    draw();
    const timer = window.setInterval(() => {
      dirRef.current = nextDirRef.current;
      const head = {
        x: snake[0].x + dirRef.current.x,
        y: snake[0].y + dirRef.current.y,
      };
      if (
        head.x < 0 ||
        head.x >= cells ||
        head.y < 0 ||
        head.y >= cells ||
        snake.some((s) => s.x === head.x && s.y === head.y)
      ) {
        setGameOver(true);
        window.clearInterval(timer);
        return;
      }
      snake.unshift(head);
      if (head.x === food.x && head.y === food.y) {
        localScore += 10;
        setScore(localScore);
        setBest(saveBestScore('snake', localScore));
        food = {
          x: Math.floor(Math.random() * cells),
          y: Math.floor(Math.random() * cells),
        };
      } else {
        snake.pop();
      }
      draw();
    }, 115);

    return () => window.clearInterval(timer);
  }, [nonce]);

  return (
    <div className="flex flex-col items-center gap-4 w-full">
      <div className="flex w-full max-w-[520px] items-center justify-between font-mono text-xs sm:text-sm">
        <div className="flex gap-2">
          <span className="rounded-lg bg-zinc-100 dark:bg-[#1e1e26] px-3 py-1.5">
            SCORE: <strong>{score}</strong>
          </span>
          <span className="rounded-lg bg-zinc-100 dark:bg-[#1e1e26] px-3 py-1.5 text-amber-500">
            BEST: <strong>{best}</strong>
          </span>
        </div>
        <button
          type="button"
          onClick={() => setNonce((n) => n + 1)}
          className="flex h-9 items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 font-bold text-white"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          <span>リスタート</span>
        </button>
      </div>

      <div className="relative overflow-hidden rounded-2xl border border-zinc-700 bg-[#0b0c12]">
        <canvas
          ref={canvasRef}
          width={360}
          height={360}
          className="block w-[min(62vh,520px)] h-[min(62vh,520px)] max-w-full"
        />
        {gameOver && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/75 text-white">
            <span className="text-2xl font-extrabold">GAME OVER</span>
            <span className="font-mono text-sm">SCORE: {score}</span>
            <button
              type="button"
              onClick={() => setNonce((n) => n + 1)}
              className="rounded-full bg-emerald-500 px-6 py-2.5 text-xs font-bold text-black"
            >
              もう一度プレイ
            </button>
          </div>
        )}
      </div>

      <div className="grid grid-cols-3 gap-1.5">
        <div />
        <button
          type="button"
          onClick={() => setDir(0, -1)}
          className="flex h-11 w-11 items-center justify-center rounded-xl bg-zinc-200 dark:bg-[#23232c]"
        >
          <ArrowUp className="h-5 w-5" />
        </button>
        <div />
        <button
          type="button"
          onClick={() => setDir(-1, 0)}
          className="flex h-11 w-11 items-center justify-center rounded-xl bg-zinc-200 dark:bg-[#23232c]"
        >
          <ArrowLeft className="h-5 w-5" />
        </button>
        <button
          type="button"
          onClick={() => setDir(0, 1)}
          className="flex h-11 w-11 items-center justify-center rounded-xl bg-zinc-200 dark:bg-[#23232c]"
        >
          <ArrowDown className="h-5 w-5" />
        </button>
        <button
          type="button"
          onClick={() => setDir(1, 0)}
          className="flex h-11 w-11 items-center justify-center rounded-xl bg-zinc-200 dark:bg-[#23232c]"
        >
          <ArrowRight className="h-5 w-5" />
        </button>
      </div>
    </div>
  );
}

// ============================================================================
// Built-in Game 3: Flappy Wing
// ============================================================================
function GameFlappy() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [score, setScore] = useState(0);
  const [best, setBest] = useState(() => getBestScore('flappy'));
  const [dead, setDead] = useState(false);
  const [nonce, setNonce] = useState(0);
  const flapRef = useRef<() => void>(() => {});

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const W = 380;
    const H = 400;
    let birdY = 180;
    let vel = 0;
    let started = false;
    let over = false;
    let pts = 0;
    const pipes: { x: number; gapY: number; passed: boolean }[] = [
      { x: 380, gapY: 160, passed: false },
      { x: 580, gapY: 220, passed: false },
    ];
    setScore(0);
    setDead(false);

    flapRef.current = () => {
      if (over) return;
      started = true;
      vel = -6.2;
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.code === 'Space' || e.key === 'ArrowUp') {
        e.preventDefault();
        flapRef.current();
      }
    };
    window.addEventListener('keydown', onKey);

    let rafId = 0;
    const tick = () => {
      ctx.fillStyle = '#0ea5e9';
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#0284c7';
      ctx.fillRect(0, H - 36, W, 36);

      if (started && !over) {
        vel += 0.32;
        birdY += vel;
        for (const p of pipes) {
          p.x -= 2.4;
          if (p.x < -54) {
            p.x = 390;
            p.gapY = 85 + Math.random() * 190;
            p.passed = false;
          }
          if (!p.passed && p.x + 50 < 90) {
            p.passed = true;
            pts += 1;
            setScore(pts);
            setBest(saveBestScore('flappy', pts));
          }
          const inX = 90 + 12 > p.x && 90 - 12 < p.x + 48;
          if (inX && (birdY - 12 < p.gapY - 56 || birdY + 12 > p.gapY + 56)) {
            over = true;
            setDead(true);
          }
        }
        if (birdY > H - 48 || birdY < 12) {
          over = true;
          setDead(true);
        }
      }

      ctx.fillStyle = '#22c55e';
      for (const p of pipes) {
        ctx.fillRect(p.x, 0, 48, p.gapY - 56);
        ctx.fillRect(p.x, p.gapY + 56, 48, H - (p.gapY + 56) - 36);
      }

      ctx.fillStyle = '#facc15';
      ctx.beginPath();
      ctx.arc(90, birdY, 13, 0, Math.PI * 2);
      ctx.fill();

      if (!started && !over) {
        ctx.fillStyle = 'rgba(0,0,0,0.45)';
        ctx.fillRect(60, 165, 260, 48);
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 14px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('タップ または Space でスタート', W / 2, 195);
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);

    return () => {
      window.removeEventListener('keydown', onKey);
      window.cancelAnimationFrame(rafId);
    };
  }, [nonce]);

  return (
    <div className="flex flex-col items-center gap-4 w-full">
      <div className="flex w-full max-w-[500px] items-center justify-between font-mono text-xs sm:text-sm">
        <div className="flex gap-2">
          <span className="rounded-lg bg-zinc-100 dark:bg-[#1e1e26] px-3 py-1.5">
            SCORE: <strong>{score}</strong>
          </span>
          <span className="rounded-lg bg-zinc-100 dark:bg-[#1e1e26] px-3 py-1.5 text-amber-500">
            BEST: <strong>{best}</strong>
          </span>
        </div>
        <button
          type="button"
          onClick={() => setNonce((n) => n + 1)}
          className="flex h-9 items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 font-bold text-white"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          <span>リセット</span>
        </button>
      </div>

      <div className="relative overflow-hidden rounded-2xl border border-zinc-700">
        <canvas
          ref={canvasRef}
          width={380}
          height={400}
          onPointerDown={() => flapRef.current()}
          className="block w-[min(64vh,480px)] h-auto max-w-full aspect-[380/400] cursor-pointer touch-none"
        />
        {dead && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/70 text-white">
            <span className="text-2xl font-extrabold">CRASH!</span>
            <span className="font-mono text-sm">SCORE: {score}</span>
            <button
              type="button"
              onClick={() => setNonce((n) => n + 1)}
              className="rounded-full bg-amber-400 px-6 py-2.5 text-xs font-bold text-black"
            >
              リトライ
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// Built-in Game 4: Cyber Brick Breaker
// ============================================================================
function GameBreaker() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [score, setScore] = useState(0);
  const [best, setBest] = useState(() => getBestScore('breaker'));
  const [status, setStatus] = useState<'playing' | 'won' | 'lost'>('playing');
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const W = 420;
    const H = 360;
    let paddleX = W / 2 - 42;
    const paddleW = 84;
    let bx = W / 2;
    let by = H - 40;
    let vx = 3.2;
    let vy = -3.4;
    let pts = 0;
    let ended = false;
    setScore(0);
    setStatus('playing');

    const rows = 5;
    const cols = 7;
    const bricks: { x: number; y: number; alive: boolean; color: string }[] = [];
    const palette = ['#ef4444', '#f97316', '#eab308', '#22c55e', '#3b82f6'];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        bricks.push({ x: 14 + c * 57, y: 28 + r * 24, alive: true, color: palette[r] });
      }
    }

    const onPointerMove = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      const relX = ((e.clientX - rect.left) / rect.width) * W;
      paddleX = Math.max(0, Math.min(W - paddleW, relX - paddleW / 2));
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') paddleX = Math.max(0, paddleX - 28);
      if (e.key === 'ArrowRight') paddleX = Math.min(W - paddleW, paddleX + 28);
    };
    canvas.addEventListener('pointermove', onPointerMove);
    window.addEventListener('keydown', onKey);

    let rafId = 0;
    const tick = () => {
      ctx.fillStyle = '#0d0e14';
      ctx.fillRect(0, 0, W, H);

      if (!ended) {
        bx += vx;
        by += vy;
        if (bx < 7 || bx > W - 7) vx = -vx;
        if (by < 7) vy = -vy;
        if (by > H - 24 && bx >= paddleX && bx <= paddleX + paddleW && vy > 0) {
          const hitPos = (bx - (paddleX + paddleW / 2)) / (paddleW / 2);
          vx = hitPos * 4.5;
          vy = -Math.abs(vy);
        }
        if (by > H + 10) {
          ended = true;
          setStatus('lost');
        }
        for (const b of bricks) {
          if (!b.alive) continue;
          if (bx > b.x && bx < b.x + 50 && by > b.y && by < b.y + 16) {
            b.alive = false;
            vy = -vy;
            pts += 10;
            setScore(pts);
            setBest(saveBestScore('breaker', pts));
            if (bricks.every((k) => !k.alive)) {
              ended = true;
              setStatus('won');
            }
            break;
          }
        }
      }

      for (const b of bricks) {
        if (!b.alive) continue;
        ctx.fillStyle = b.color;
        ctx.fillRect(b.x, b.y, 50, 16);
      }

      ctx.fillStyle = '#ffffff';
      ctx.fillRect(paddleX, H - 20, paddleW, 10);

      ctx.fillStyle = '#38bdf8';
      ctx.beginPath();
      ctx.arc(bx, by, 7, 0, Math.PI * 2);
      ctx.fill();

      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);

    return () => {
      canvas.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('keydown', onKey);
      window.cancelAnimationFrame(rafId);
    };
  }, [nonce]);

  return (
    <div className="flex flex-col items-center gap-4 w-full">
      <div className="flex w-full max-w-[680px] items-center justify-between font-mono text-xs sm:text-sm">
        <div className="flex gap-2">
          <span className="rounded-lg bg-zinc-100 dark:bg-[#1e1e26] px-3 py-1.5">
            SCORE: <strong>{score}</strong>
          </span>
          <span className="rounded-lg bg-zinc-100 dark:bg-[#1e1e26] px-3 py-1.5 text-amber-500">
            BEST: <strong>{best}</strong>
          </span>
        </div>
        <button
          type="button"
          onClick={() => setNonce((n) => n + 1)}
          className="flex h-9 items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 font-bold text-white"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          <span>リセット</span>
        </button>
      </div>

      <div className="relative overflow-hidden rounded-2xl border border-zinc-700">
        <canvas
          ref={canvasRef}
          width={420}
          height={360}
          className="block w-[min(82vw,680px)] max-h-[68vh] h-auto aspect-[420/360] touch-none"
        />
        {status !== 'playing' && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/75 text-white">
            <span className="text-2xl font-extrabold">
              {status === 'won' ? 'STAGE CLEAR!' : 'GAME OVER'}
            </span>
            <button
              type="button"
              onClick={() => setNonce((n) => n + 1)}
              className="rounded-full bg-blue-600 px-6 py-2.5 text-xs font-bold text-white"
            >
              もう一度プレイ
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// Built-in Game 5: Minesweeper Pro
// ============================================================================
function GameMinesweeper() {
  type Cell = { mine: boolean; open: boolean; flag: boolean; adj: number };
  const SIZE = 9;
  const MINES = 10;

  const createGrid = (): Cell[][] => {
    const g: Cell[][] = Array.from({ length: SIZE }, () =>
      Array.from({ length: SIZE }, () => ({ mine: false, open: false, flag: false, adj: 0 })),
    );
    let placed = 0;
    while (placed < MINES) {
      const r = Math.floor(Math.random() * SIZE);
      const c = Math.floor(Math.random() * SIZE);
      if (!g[r][c].mine) {
        g[r][c].mine = true;
        placed++;
      }
    }
    for (let r = 0; r < SIZE; r++) {
      for (let c = 0; c < SIZE; c++) {
        let count = 0;
        for (let dr = -1; dr <= 1; dr++) {
          for (let dc = -1; dc <= 1; dc++) {
            const nr = r + dr;
            const nc = c + dc;
            if (nr >= 0 && nr < SIZE && nc >= 0 && nc < SIZE && g[nr][nc].mine) count++;
          }
        }
        g[r][c].adj = count;
      }
    }
    return g;
  };

  const [grid, setGrid] = useState<Cell[][]>(createGrid);
  const [flagMode, setFlagMode] = useState(false);
  const [state, setState] = useState<'playing' | 'won' | 'lost'>('playing');

  const reveal = (r: number, c: number) => {
    if (state !== 'playing') return;
    setGrid((prev) => {
      const copy = prev.map((row) => row.map((cell) => ({ ...cell })));
      const target = copy[r][c];
      if (target.open) return prev;
      if (flagMode) {
        target.flag = !target.flag;
        return copy;
      }
      if (target.flag) return prev;
      if (target.mine) {
        copy.forEach((row) => row.forEach((cell) => { if (cell.mine) cell.open = true; }));
        setState('lost');
        return copy;
      }
      const stack: [number, number][] = [[r, c]];
      while (stack.length > 0) {
        const [cr, cc] = stack.pop()!;
        const cell = copy[cr][cc];
        if (cell.open || cell.flag) continue;
        cell.open = true;
        if (cell.adj === 0) {
          for (let dr = -1; dr <= 1; dr++) {
            for (let dc = -1; dc <= 1; dc++) {
              const nr = cr + dr;
              const nc = cc + dc;
              if (nr >= 0 && nr < SIZE && nc >= 0 && nc < SIZE && !copy[nr][nc].open) {
                stack.push([nr, nc]);
              }
            }
          }
        }
      }
      const safeLeft = copy.flat().filter((cCell) => !cCell.mine && !cCell.open).length;
      if (safeLeft === 0) setState('won');
      return copy;
    });
  };

  return (
    <div className="flex flex-col items-center gap-4 w-full">
      <div className="flex w-full max-w-[480px] items-center justify-between text-xs sm:text-sm">
        <button
          type="button"
          onClick={() => setFlagMode((f) => !f)}
          className={`flex h-10 items-center gap-1.5 rounded-xl px-3.5 font-semibold border ${
            flagMode
              ? 'border-amber-500 bg-amber-500 text-black'
              : 'border-zinc-200 dark:border-[#32323c] bg-white dark:bg-[#1c1c22]'
          }`}
        >
          <Flag className="h-3.5 w-3.5" />
          <span>{flagMode ? '旗立てモード ON' : '開くモード'}</span>
        </button>

        <span className="font-bold">
          {state === 'won' ? 'クリア！' : state === 'lost' ? '地雷ヒット' : '残り地雷 10個'}
        </span>

        <button
          type="button"
          onClick={() => {
            setGrid(createGrid());
            setState('playing');
          }}
          className="flex h-10 items-center gap-1.5 rounded-xl bg-zinc-900 dark:bg-white px-4 font-bold text-white dark:text-black"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          <span>新規</span>
        </button>
      </div>

      <div className="grid grid-cols-9 gap-1.5 rounded-2xl bg-zinc-200 dark:bg-[#17171f] p-3">
        {grid.map((row, rIdx) =>
          row.map((cell, cIdx) => (
            <button
              key={`${rIdx}-${cIdx}`}
              type="button"
              onClick={() => reveal(rIdx, cIdx)}
              onContextMenu={(e) => {
                e.preventDefault();
                if (state !== 'playing' || cell.open) return;
                setGrid((prev) => {
                  const copy = prev.map((rw) => rw.map((cl) => ({ ...cl })));
                  copy[rIdx][cIdx].flag = !copy[rIdx][cIdx].flag;
                  return copy;
                });
              }}
              className={`flex h-9 w-9 sm:h-12 sm:w-12 items-center justify-center rounded-lg font-mono text-sm sm:text-base font-bold ${
                cell.open
                  ? cell.mine
                    ? 'bg-red-600 text-white'
                    : 'bg-white dark:bg-[#24242d] text-[#0f0f0f] dark:text-white'
                  : 'bg-zinc-400/80 dark:bg-[#32323f] hover:opacity-90'
              }`}
            >
              {cell.open ? (
                cell.mine ? (
                  <Bomb className="h-5 w-5" />
                ) : cell.adj > 0 ? (
                  cell.adj
                ) : (
                  ''
                )
              ) : cell.flag ? (
                <Flag className="h-4 w-4 text-amber-500" />
              ) : (
                ''
              )}
            </button>
          )),
        )}
      </div>
    </div>
  );
}

// ============================================================================
// Built-in Game 6: Othello / Reversi vs CPU
// ============================================================================
function GameOthello() {
  type Disc = 0 | 1 | 2; // 0 empty, 1 black (player), 2 white (CPU)
  const makeInit = (): Disc[][] => {
    const b: Disc[][] = Array.from({ length: 8 }, () => Array(8).fill(0) as Disc[]);
    b[3][3] = 2;
    b[3][4] = 1;
    b[4][3] = 1;
    b[4][4] = 2;
    return b;
  };

  const [board, setBoard] = useState<Disc[][]>(makeInit);
  const [turn, setTurn] = useState<1 | 2>(1);

  const getFlips = (b: Disc[][], r: number, c: number, player: 1 | 2): [number, number][] => {
    if (b[r][c] !== 0) return [];
    const opp = player === 1 ? 2 : 1;
    const dirs = [
      [-1, -1], [-1, 0], [-1, 1],
      [0, -1], [0, 1],
      [1, -1], [1, 0], [1, 1],
    ];
    const all: [number, number][] = [];
    for (const [dr, dc] of dirs) {
      const line: [number, number][] = [];
      let nr = r + dr;
      let nc = c + dc;
      while (nr >= 0 && nr < 8 && nc >= 0 && nc < 8 && b[nr][nc] === opp) {
        line.push([nr, nc]);
        nr += dr;
        nc += dc;
      }
      if (line.length > 0 && nr >= 0 && nr < 8 && nc >= 0 && nc < 8 && b[nr][nc] === player) {
        all.push(...line);
      }
    }
    return all;
  };

  const validMoves = (b: Disc[][], player: 1 | 2) => {
    const res: { r: number; c: number; flips: [number, number][] }[] = [];
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const flips = getFlips(b, r, c, player);
        if (flips.length > 0) res.push({ r, c, flips });
      }
    }
    return res;
  };

  const handlePlace = (r: number, c: number) => {
    if (turn !== 1) return;
    const flips = getFlips(board, r, c, 1);
    if (flips.length === 0) return;
    const next = board.map((rw) => [...rw]);
    next[r][c] = 1;
    flips.forEach(([fr, fc]) => { next[fr][fc] = 1; });
    setBoard(next);
    setTurn(2);
  };

  useEffect(() => {
    if (turn !== 2) return;
    const t = window.setTimeout(() => {
      const moves = validMoves(board, 2);
      if (moves.length === 0) {
        setTurn(1);
        return;
      }
      moves.sort((a, b) => {
        const aCorner = (a.r === 0 || a.r === 7) && (a.c === 0 || a.c === 7) ? 20 : 0;
        const bCorner = (b.r === 0 || b.r === 7) && (b.c === 0 || b.c === 7) ? 20 : 0;
        return b.flips.length + bCorner - (a.flips.length + aCorner);
      });
      const pick = moves[0];
      const next = board.map((rw) => [...rw]);
      next[pick.r][pick.c] = 2;
      pick.flips.forEach(([fr, fc]) => { next[fr][fc] = 2; });
      setBoard(next);
      setTurn(1);
    }, 420);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [turn, board]);

  const blackCount = board.flat().filter((v) => v === 1).length;
  const whiteCount = board.flat().filter((v) => v === 2).length;

  return (
    <div className="flex flex-col items-center gap-4 w-full">
      <div className="flex w-full max-w-[460px] items-center justify-between text-xs sm:text-sm font-mono">
        <span className="inline-flex items-center gap-1.5">
          <span className="h-3.5 w-3.5 rounded-full bg-zinc-950 border border-zinc-400 shrink-0" />
          <span>あなた: <strong>{blackCount}</strong></span>
        </span>
        <span className="font-sans font-bold text-emerald-500">
          {turn === 1 ? 'あなたの番' : 'CPU思考中...'}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-3.5 w-3.5 rounded-full bg-white border border-zinc-400 shrink-0" />
          <span>CPU: <strong>{whiteCount}</strong></span>
        </span>
        <button
          type="button"
          onClick={() => {
            setBoard(makeInit());
            setTurn(1);
          }}
          className="rounded-lg bg-zinc-900 dark:bg-white px-3.5 py-1.5 font-sans font-bold text-white dark:text-black"
        >
          新規
        </button>
      </div>

      <div className="grid grid-cols-8 gap-1.5 rounded-2xl bg-emerald-800 p-3 shadow-inner">
        {board.map((row, r) =>
          row.map((cell, c) => {
            const canPlay = turn === 1 && getFlips(board, r, c, 1).length > 0;
            return (
              <button
                key={`${r}-${c}`}
                type="button"
                onClick={() => handlePlace(r, c)}
                className="flex h-10 w-10 sm:h-13 sm:w-13 items-center justify-center rounded-md bg-emerald-700 hover:bg-emerald-600/90"
              >
                {cell === 1 && <span className="h-8 w-8 sm:h-10 sm:w-10 rounded-full bg-zinc-950 shadow-md" />}
                {cell === 2 && <span className="h-8 w-8 sm:h-10 sm:w-10 rounded-full bg-white shadow-md" />}
                {cell === 0 && canPlay && (
                  <span className="h-3 w-3 rounded-full bg-emerald-300/65" />
                )}
              </button>
            );
          }),
        )}
      </div>
    </div>
  );
}

// ============================================================================
// Main GamesView Hub (Built-in HTML5 + PeteZah Games)
// ============================================================================
const GAME_CATEGORIES = [
  'すべて',
  'アクション',
  'アーケード',
  'パズル',
  'レーシング',
  'スポーツ',
  'マルチ対戦',
  'シューティング',
  'ストラテジー',
] as const;

export function GamesView() {
  const [platform, setPlatform] = useState<PlatformFilter>('all');
  const [category, setCategory] = useState<string>('すべて');
  const [searchInput, setSearchInput] = useState('');
  const [games, setGames] = useState<ArcadeGameItem[]>([]);
  const [totalCount, setTotalCount] = useState<number>(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [activeGame, setActiveGame] = useState<ArcadeGameItem | null>(null);
  const [launchMode, setLaunchMode] = useState<'proxy' | 'uv' | 'embed'>('proxy');
  const [uvGameUrl, setUvGameUrl] = useState<string | null>(null);
  const [uvInitializing, setUvInitializing] = useState(false);
  const [iframeNonce, setIframeNonce] = useState(0);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const stageRef = useRef<HTMLDivElement | null>(null);

  const loadCatalog = useCallback(
    async (
      targetPlatform: PlatformFilter,
      q = '',
      targetCategory = 'すべて',
      offset = 0,
      append = false,
    ) => {
      if (append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      try {
        const cleanQ = q.trim();
        let endpoint = '';
        if (cleanQ) {
          endpoint = `/api/games/search?platform=${encodeURIComponent(targetPlatform)}&q=${encodeURIComponent(cleanQ)}&limit=48&offset=${offset}`;
        } else {
          const catParam =
            targetCategory && targetCategory !== 'すべて'
              ? `&category=${encodeURIComponent(targetCategory)}`
              : '';
          endpoint = `/api/games/catalog?platform=${encodeURIComponent(targetPlatform)}${catParam}&limit=48&offset=${offset}`;
        }
        const res = await probeApi<GamesCatalogResponse>(endpoint);
        let items = res.data.items || [];
        if (cleanQ && targetCategory && targetCategory !== 'すべて') {
          items = items.filter(
            (g) =>
              g.category === targetCategory ||
              g.tags.some((t) => t.toLowerCase() === targetCategory.toLowerCase()),
          );
        }
        setGames((prev) =>
          append
            ? [...prev, ...items.filter((it) => !prev.some((p) => p.id === it.id))]
            : items,
        );
        setTotalCount(res.data.totalCount ?? res.data.total ?? items.length);
        setHasMore(Boolean(res.data.hasMore));
      } catch {
        if (!append) {
          setGames([]);
          setTotalCount(0);
          setHasMore(false);
        }
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [],
  );

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadCatalog(platform, searchInput, category, 0, false);
    }, searchInput.trim() ? 220 : 0);
    return () => window.clearTimeout(timer);
  }, [platform, category, searchInput, loadCatalog]);

  const handleOpenGame = (item: ArcadeGameItem) => {
    setActiveGame(item);
    setLaunchMode('proxy');
    setUvGameUrl(null);
    setIframeNonce((n) => n + 1);
    if (item.platform !== 'builtin' && item.playUrl) {
      setUvInitializing(true);
      void ensureUvRuntimeReady('wisp')
        .then((ok) => {
          if (ok) {
            const encoded = encodeUvProxyUrl(item.playUrl);
            if (encoded) setUvGameUrl(encoded);
          }
        })
        .catch(() => {})
        .finally(() => setUvInitializing(false));
    }
  };

  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && activeGame && !document.fullscreenElement) {
        setActiveGame(null);
      }
    };
    document.addEventListener('fullscreenchange', onFsChange);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [activeGame]);

  const handleToggleFullscreen = () => {
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
    } else {
      stageRef.current?.requestFullscreen?.().catch(() => {});
    }
  };

  return (
    <div className="flex flex-col gap-5">
      {/* Header & Live Search */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-zinc-200 dark:border-[#27272e] bg-white dark:bg-[#151519] p-4 sm:p-5">
        <div className="flex items-center gap-3.5 min-w-0">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-zinc-900 dark:bg-white text-white dark:text-zinc-900 shrink-0">
            <Gamepad2 className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2.5">
              <h1 className="font-display text-lg sm:text-xl font-bold tracking-tight text-[#0f0f0f] dark:text-white truncate">
                PeteZah Games &amp; 内蔵アーケード
              </h1>
              <span className="font-mono text-xs text-[#71717a] tabular-nums shrink-0">
                {totalCount > 0 ? `${totalCount} タイトル` : ''}
              </span>
            </div>
            <p className="text-xs text-[#606060] dark:text-[#9ca3af]">
              学校規制を回避する高速ステルス中継で動く PeteZah Games と、完全オフライン動作の内蔵HTML5ゲーム6種を収録。
            </p>
          </div>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void loadCatalog(platform, searchInput, category, 0, false);
          }}
          className="flex w-full sm:w-auto min-w-[270px] gap-2"
        >
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[#71717a]" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="PeteZah ゲームを検索..."
              className="h-10 w-full rounded-xl border border-zinc-200 dark:border-[#2e2e36] bg-zinc-50 dark:bg-[#0f0f13] pl-9 pr-8 text-xs text-[#0f0f0f] dark:text-white focus:border-blue-500 focus:outline-none"
            />
            {searchInput && (
              <button
                type="button"
                onClick={() => setSearchInput('')}
                aria-label="検索をクリア"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#71717a] hover:text-[#0f0f0f] dark:hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          <button
            type="submit"
            className="h-10 rounded-xl bg-blue-600 px-4 text-xs font-semibold text-white hover:bg-blue-700 whitespace-nowrap shrink-0"
          >
            検索
          </button>
        </form>
      </div>

      {/* Platform Tabs & Category Filter Strip */}
      <div className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center rounded-xl border border-zinc-200 dark:border-[#2b2b33] bg-zinc-100 dark:bg-[#17171c] p-1 gap-1">
            {(
              [
                { id: 'all', label: 'すべて表示', icon: Layers },
                { id: 'petezah', label: 'PeteZah Games', icon: Globe },
                { id: 'builtin', label: '即プレイ内蔵 (6種)', icon: Gamepad2 },
              ] as const
            ).map((tab) => {
              const TabIcon = tab.icon;
              const active = platform === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setPlatform(tab.id)}
                  className={`flex min-h-[36px] items-center gap-1.5 rounded-lg px-3.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-white dark:bg-[#26262f] text-[#0f0f0f] dark:text-white shadow-xs'
                      : 'text-[#52525b] dark:text-[#a1a1aa] hover:text-[#0f0f0f] dark:hover:text-white'
                  }`}
                >
                  <TabIcon className="h-3.5 w-3.5 shrink-0" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
          {GAME_CATEGORIES.map((cat) => {
            const active = category === cat;
            return (
              <button
                key={cat}
                type="button"
                onClick={() => setCategory(cat)}
                className={`min-h-[34px] rounded-lg px-3 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'bg-[#0f0f0f] dark:bg-white text-white dark:text-[#0f0f0f]'
                    : 'border border-zinc-200 dark:border-[#282830] bg-white dark:bg-[#15151a] text-[#52525b] dark:text-[#a1a1aa] hover:bg-zinc-100 dark:hover:bg-[#202028]'
                }`}
              >
                {cat}
              </button>
            );
          })}
        </div>
      </div>

      {/* Active Game Play Full-Viewport Theater Overlay */}
      {activeGame && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 backdrop-blur-xs p-2 sm:p-4"
          onClick={() => {
            if (!document.fullscreenElement) setActiveGame(null);
          }}
        >
          <section
            ref={stageRef}
            onClick={(e) => e.stopPropagation()}
            className="w-[96vw] max-w-[1440px] h-[92vh] rounded-2xl border border-zinc-200 dark:border-[#2a2a34] bg-white dark:bg-[#141418] p-3 sm:p-4 flex flex-col gap-3 shadow-2xl overflow-hidden"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 dark:border-[#25252d] pb-2.5 shrink-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <Trophy className="h-5 w-5 text-amber-500 shrink-0" />
                <div className="min-w-0">
                  <h2 className="text-base font-bold text-[#0f0f0f] dark:text-white truncate">
                    {activeGame.title}
                  </h2>
                  <span className="text-xs text-[#71717a]">
                    {activeGame.platform === 'builtin'
                      ? '内蔵 HTML5 エンジン · 完全オフライン対応'
                      : `PeteZah Games · ${activeGame.category}`}
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                {activeGame.platform !== 'builtin' && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setLaunchMode('proxy');
                        setIframeNonce((n) => n + 1);
                      }}
                      className={`flex h-9 items-center gap-1.5 rounded-lg px-3 font-semibold whitespace-nowrap shrink-0 ${
                        launchMode === 'proxy'
                          ? 'bg-emerald-600 text-white'
                          : 'border border-zinc-200 dark:border-[#2e2e36] text-[#52525b] dark:text-[#d4d4d8]'
                      }`}
                    >
                      <ShieldCheck className="h-3.5 w-3.5" />
                      <span>サーバー中継</span>
                    </button>

                    <button
                      type="button"
                      onClick={async () => {
                        if (!uvGameUrl && !uvInitializing) {
                          setUvInitializing(true);
                          const ok = await ensureUvRuntimeReady('wisp');
                          setUvInitializing(false);
                          if (ok) {
                            const encoded = encodeUvProxyUrl(activeGame.playUrl);
                            if (encoded) setUvGameUrl(encoded);
                          }
                        }
                        setLaunchMode('uv');
                        setIframeNonce((n) => n + 1);
                      }}
                      className={`flex h-9 items-center gap-1.5 rounded-lg px-3 font-semibold whitespace-nowrap shrink-0 ${
                        launchMode === 'uv'
                          ? 'bg-purple-600 text-white'
                          : 'border border-zinc-200 dark:border-[#2e2e36] text-[#52525b] dark:text-[#d4d4d8]'
                      }`}
                    >
                      <Zap className="h-3.5 w-3.5" />
                      <span>{uvInitializing ? 'UV準備中...' : '高速UVプロキシ'}</span>
                    </button>

                    {activeGame.embedUrl && (
                      <button
                        type="button"
                        onClick={() => {
                          setLaunchMode('embed');
                          setIframeNonce((n) => n + 1);
                        }}
                        className={`flex h-9 items-center gap-1.5 rounded-lg px-3 font-semibold whitespace-nowrap shrink-0 ${
                          launchMode === 'embed'
                            ? 'bg-blue-600 text-white'
                            : 'border border-zinc-200 dark:border-[#2e2e36] text-[#52525b] dark:text-[#d4d4d8]'
                        }`}
                      >
                        <Globe className="h-3.5 w-3.5" />
                        <span>直接ソース</span>
                      </button>
                    )}

                    <a
                      href={activeGame.proxyPlayUrl || activeGame.playUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex h-9 items-center gap-1.5 rounded-lg border border-zinc-200 dark:border-[#2e2e36] px-3 font-semibold text-[#52525b] dark:text-[#d4d4d8] hover:bg-zinc-100 dark:hover:bg-[#22222a] whitespace-nowrap shrink-0"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      <span>別タブで開く</span>
                    </a>
                  </>
                )}

                <button
                  type="button"
                  onClick={handleToggleFullscreen}
                  title={isFullscreen ? '全画面を解除' : '全画面表示'}
                  className="flex h-9 items-center gap-1.5 rounded-lg bg-zinc-900 dark:bg-white px-3 font-semibold text-white dark:text-zinc-900 hover:opacity-90 whitespace-nowrap shrink-0"
                >
                  {isFullscreen ? (
                    <Minimize2 className="h-3.5 w-3.5" />
                  ) : (
                    <Maximize2 className="h-3.5 w-3.5" />
                  )}
                  <span>{isFullscreen ? '解除' : '全画面'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => setIframeNonce((n) => n + 1)}
                  title="再読み込み"
                  aria-label="再読み込み"
                  className="flex h-9 w-9 items-center justify-center rounded-lg border border-zinc-200 dark:border-[#2e2e36] hover:bg-zinc-100 dark:hover:bg-[#22222a]"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                </button>

                <button
                  type="button"
                  onClick={() => {
                    if (document.fullscreenElement) {
                      document.exitFullscreen?.().catch(() => {});
                    }
                    setActiveGame(null);
                  }}
                  aria-label="閉じる"
                  className="flex h-9 w-9 items-center justify-center rounded-lg bg-zinc-100 dark:bg-[#23232b] hover:bg-red-500/15 hover:text-red-500"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            {activeGame.platform === 'builtin' ? (
              <div className="flex-1 min-h-0 overflow-y-auto kuro-scroll py-2 flex items-center justify-center">
                {activeGame.builtinId === '2048' && <Game2048 />}
                {activeGame.builtinId === 'snake' && <GameSnake />}
                {activeGame.builtinId === 'flappy' && <GameFlappy />}
                {activeGame.builtinId === 'breaker' && <GameBreaker />}
                {activeGame.builtinId === 'minesweeper' && <GameMinesweeper />}
                {activeGame.builtinId === 'othello' && <GameOthello />}
              </div>
            ) : (
              <div className="flex-1 min-h-0 flex flex-col gap-2">
                <div className="flex-1 min-h-0 w-full overflow-hidden rounded-xl border border-zinc-200 dark:border-[#2a2a32] bg-black">
                  <iframe
                    key={`${activeGame.id}-${launchMode}-${launchMode === 'uv' ? uvGameUrl || 'pending' : 'direct'}-${iframeNonce}`}
                    src={
                      launchMode === 'uv' && uvGameUrl
                        ? uvGameUrl
                        : launchMode === 'embed'
                          ? (activeGame.embedUrl || activeGame.playUrl)
                          : activeGame.proxyPlayUrl
                    }
                    title={activeGame.title}
                    sandbox="allow-forms allow-scripts allow-same-origin allow-popups allow-pointer-lock allow-modals allow-downloads allow-orientation-lock"
                    allow="autoplay; fullscreen; gamepad; pointer-lock; accelerometer; gyroscope; clipboard-read; clipboard-write"
                    allowFullScreen
                    referrerPolicy="no-referrer"
                    className="h-full w-full border-0"
                  />
                </div>
                <p className="text-xs text-[#71717a] shrink-0">
                  「サーバー中継」または「高速UVプロキシ」で学校フィルタを回避して動作します。動かないゲームは上部ボタンでモードを切り替えてください。
                </p>
              </div>
            )}
          </section>
        </div>
      )}

      {/* Games Catalog Grid */}
      {loading ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {Array.from({ length: 8 }).map((_, idx) => (
            <div
              key={idx}
              className="flex flex-col overflow-hidden rounded-2xl border border-zinc-200 dark:border-[#26262e] bg-white dark:bg-[#16161b]"
            >
              <div className="aspect-[16/10] w-full bg-zinc-200 dark:bg-[#23232b] animate-pulse" />
              <div className="p-3.5 flex flex-col gap-2">
                <div className="h-4 w-2/3 rounded bg-zinc-200 dark:bg-[#23232b] animate-pulse" />
                <div className="h-3 w-full rounded bg-zinc-100 dark:bg-[#1e1e24] animate-pulse" />
              </div>
            </div>
          ))}
        </div>
      ) : games.length === 0 ? (
        <div className="rounded-2xl border border-zinc-200 dark:border-[#26262e] bg-zinc-50 dark:bg-[#15151a] py-14 text-center flex flex-col items-center gap-3">
          <p className="text-sm text-[#606060] dark:text-[#aaaaaa]">
            該当するゲームが見つかりませんでした。検索ワードやカテゴリを変更してください。
          </p>
          {(searchInput || category !== 'すべて' || platform !== 'all') && (
            <button
              type="button"
              onClick={() => {
                setSearchInput('');
                setCategory('すべて');
                setPlatform('all');
              }}
              className="rounded-xl border border-zinc-300 dark:border-[#32323c] bg-white dark:bg-[#1d1d24] px-4 py-2 text-xs font-semibold text-[#0f0f0f] dark:text-white hover:bg-zinc-100 dark:hover:bg-[#272730]"
            >
              フィルタをリセット
            </button>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
            {games.map((g) => {
              const fallbackSvg = `/api/games/cover/${encodeURIComponent(g.id)}.svg?title=${encodeURIComponent(g.title)}&cat=${encodeURIComponent(g.category)}`;
              return (
                <button
                  key={g.id}
                  type="button"
                  onClick={() => handleOpenGame(g)}
                  className="group flex flex-col overflow-hidden rounded-2xl border border-zinc-200 dark:border-[#26262e] bg-white dark:bg-[#16161b] text-left hover:border-blue-500/60 transition-colors"
                >
                  <div className="relative aspect-[16/10] w-full overflow-hidden bg-zinc-900 flex items-center justify-center">
                    <img
                      src={g.thumbnailUrl || fallbackSvg}
                      alt={g.title}
                      loading="lazy"
                      decoding="async"
                      referrerPolicy="no-referrer"
                      onError={(e) => {
                        if (!e.currentTarget.src.includes('/api/games/cover/')) {
                          e.currentTarget.src = fallbackSvg;
                        }
                      }}
                      className="h-full w-full object-cover group-hover:scale-[1.03] transition-transform duration-200"
                    />
                    <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-black/60 to-transparent" />
                    <div className="absolute right-2.5 bottom-2.5 flex h-8 w-8 items-center justify-center rounded-full bg-black/75 text-white group-hover:bg-blue-600 transition-colors">
                      <Play className="h-4 w-4 fill-current" />
                    </div>
                  </div>

                  <div className="flex flex-1 flex-col gap-1 p-3.5">
                    <h3 className="text-sm font-bold text-[#0f0f0f] dark:text-white truncate">
                      {g.title}
                    </h3>
                    <div className="flex items-center gap-1.5 text-[11px] text-[#71717a] truncate">
                      <span
                        className={
                          g.platform === 'builtin'
                            ? 'font-semibold text-emerald-600 dark:text-emerald-400'
                            : 'font-semibold text-blue-600 dark:text-blue-400'
                        }
                      >
                        {g.platform === 'builtin' ? '即プレイ内蔵' : 'PeteZah'}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="truncate">{g.category}</span>
                    </div>
                    <p className="text-xs text-[#606060] dark:text-[#9ca3af] line-clamp-2 leading-relaxed mt-0.5">
                      {g.description}
                    </p>
                  </div>
                </button>
              );
            })}
          </div>

          {hasMore && (
            <div className="flex justify-center pt-1">
              <button
                type="button"
                disabled={loadingMore}
                onClick={() => void loadCatalog(platform, searchInput, category, games.length, true)}
                className="flex min-h-[42px] items-center gap-2 rounded-xl border border-zinc-200 dark:border-[#2e2e36] bg-white dark:bg-[#191920] px-6 text-xs font-semibold text-[#0f0f0f] dark:text-white hover:bg-zinc-100 dark:hover:bg-[#23232c] disabled:opacity-50"
              >
                {loadingMore ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Plus className="h-4 w-4" />
                )}
                <span>
                  {loadingMore
                    ? 'さらに読み込み中...'
                    : `もっと読み込む (${games.length} / ${totalCount})`}
                </span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

