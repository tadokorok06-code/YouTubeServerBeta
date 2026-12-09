import { useState } from 'react';
import { Check, CloudUpload, LogIn, LogOut, ShieldCheck, UserCheck, UserPlus, X } from 'lucide-react';
import { loginUser, logoutUser, registerUser, syncUserFavorites } from '../lib/auth';
import { loadFavorites } from '../lib/favorites';
import type { AuthUser } from '../types/invidious';

interface AuthModalProps {
  open: boolean;
  user: AuthUser | null;
  onClose: () => void;
  onUserChanged: (user: AuthUser | null) => void;
}

export function AuthModal({ open, user, onClose, onUserChanged }: AuthModalProps) {
  const [mode, setMode] = useState<'login' | 'register'>('register');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNote(null);
    setBusy(true);
    try {
      const nextUser =
        mode === 'register'
          ? await registerUser(username, password)
          : await loginUser(username, password);
      onUserChanged(nextUser);
      setPassword('');
      setNote(mode === 'register' ? '登録してログインしました！' : 'ログインしました！');
    } catch (err) {
      setError(err instanceof Error ? err.message : '認証エラーが発生しました');
    } finally {
      setBusy(false);
    }
  };

  const handleSyncFavorites = async () => {
    setError(null);
    setNote(null);
    setBusy(true);
    try {
      const store = loadFavorites();
      const ids = [
        ...store.youtubeVideos.map((v) => `yt:${v.videoId}`),
        ...store.niconicoVideos.map((n) => `nico:${n.contentId}`),
        ...store.pixivIllusts.map((p) => `pixiv:${p.id}`),
        ...store.mangaItems.map((m) => `manga:${m.source}:${m.id}`),
      ];
      const updated = await syncUserFavorites(ids);
      if (updated) onUserChanged(updated);
      setNote(`お気に入り (${ids.length}件) をアカウントに保存しました`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '同期に失敗しました');
    } finally {
      setBusy(false);
    }
  };

  const handleLogout = async () => {
    setBusy(true);
    try {
      await logoutUser();
      onUserChanged(null);
      setNote('ログアウトしました');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label="寿司tube アカウント"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex w-full max-w-md flex-col overflow-hidden rounded-2xl border border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#181818] shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-zinc-200 dark:border-[#2a2a2a] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-full bg-[#ff0033]/15 text-[#ff0033]">
              <UserCheck className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-bold text-[#0f0f0f] dark:text-white">
                寿司tube アカウント
              </h2>
              <p className="text-[11px] text-[#606060] dark:text-[#aaaaaa]">
                名前とパスワードだけで簡単登録（メール不要）
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="閉じる"
            className="flex h-10 w-10 items-center justify-center rounded-full text-[#606060] hover:bg-[#f2f2f2] dark:text-[#aaaaaa] dark:hover:bg-[#272727]"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex flex-col gap-4 p-5">
          {user ? (
            <>
              <div className="flex items-center gap-3 rounded-xl bg-[#f4f4f6] dark:bg-[#222226] p-4">
                <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-[#ff0033] text-lg font-extrabold text-white">
                  {user.username.charAt(0).toUpperCase()}
                </div>
                <div className="flex flex-col min-w-0 flex-1">
                  <span className="text-sm font-bold text-[#0f0f0f] dark:text-white truncate">
                    {user.username}
                  </span>
                  <span className="text-xs text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
                    <ShieldCheck className="h-3.5 w-3.5" />
                    ログイン中 · 保存済みID {user.favorites?.length || 0}件
                  </span>
                </div>
              </div>

              {error && (
                <p className="rounded-lg bg-red-50 dark:bg-red-950/30 px-3 py-2 text-xs text-red-600 dark:text-red-400">
                  {error}
                </p>
              )}
              {note && (
                <p className="flex items-center gap-1.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/30 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-400">
                  <Check className="h-3.5 w-3.5" />
                  <span>{note}</span>
                </p>
              )}

              <div className="flex flex-col gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleSyncFavorites}
                  className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-full bg-blue-600 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  <CloudUpload className="h-4 w-4" />
                  <span>現在のお気に入りをアカウントに同期</span>
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleLogout}
                  className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-full bg-[#f2f2f2] dark:bg-[#272727] text-xs font-semibold text-[#0f0f0f] dark:text-white hover:bg-[#e5e5e5] dark:hover:bg-[#3a3a3a] disabled:opacity-50"
                >
                  <LogOut className="h-4 w-4" />
                  <span>ログアウト</span>
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-1 rounded-full bg-[#f2f2f2] dark:bg-[#272727] p-1 text-xs">
                <button
                  type="button"
                  onClick={() => {
                    setMode('register');
                    setError(null);
                  }}
                  className={`flex min-h-[38px] items-center justify-center gap-1.5 rounded-full font-semibold transition-colors ${
                    mode === 'register'
                      ? 'bg-[#0f0f0f] text-white dark:bg-white dark:text-[#0f0f0f]'
                      : 'text-[#606060] dark:text-[#aaaaaa]'
                  }`}
                >
                  <UserPlus className="h-3.5 w-3.5" />
                  <span>新規登録</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMode('login');
                    setError(null);
                  }}
                  className={`flex min-h-[38px] items-center justify-center gap-1.5 rounded-full font-semibold transition-colors ${
                    mode === 'login'
                      ? 'bg-[#0f0f0f] text-white dark:bg-white dark:text-[#0f0f0f]'
                      : 'text-[#606060] dark:text-[#aaaaaa]'
                  }`}
                >
                  <LogIn className="h-3.5 w-3.5" />
                  <span>ログイン</span>
                </button>
              </div>

              <form onSubmit={handleSubmit} className="flex flex-col gap-3">
                <label className="flex flex-col gap-1 text-xs">
                  <span className="font-semibold text-[#606060] dark:text-[#aaaaaa]">
                    名前 (2〜28文字)
                  </span>
                  <input
                    type="text"
                    required
                    minLength={2}
                    maxLength={28}
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="例: sushitaro"
                    autoComplete="username"
                    className="h-11 rounded-xl border border-zinc-300 dark:border-[#343434] bg-[#f8f8f8] dark:bg-[#121212] px-3.5 text-sm text-[#0f0f0f] dark:text-white focus:border-blue-500 focus:outline-none"
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span className="font-semibold text-[#606060] dark:text-[#aaaaaa]">
                    パスワード (4文字以上)
                  </span>
                  <input
                    type="password"
                    required
                    minLength={4}
                    maxLength={100}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="パスワードを入力"
                    autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                    className="h-11 rounded-xl border border-zinc-300 dark:border-[#343434] bg-[#f8f8f8] dark:bg-[#121212] px-3.5 text-sm text-[#0f0f0f] dark:text-white focus:border-blue-500 focus:outline-none"
                  />
                </label>

                {error && (
                  <p className="rounded-lg bg-red-50 dark:bg-red-950/30 px-3 py-2 text-xs text-red-600 dark:text-red-400">
                    {error}
                  </p>
                )}
                {note && (
                  <p className="rounded-lg bg-emerald-50 dark:bg-emerald-950/30 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-400">
                    {note}
                  </p>
                )}

                <button
                  type="submit"
                  disabled={busy}
                  className="mt-1 flex min-h-[44px] w-full items-center justify-center gap-2 rounded-full bg-[#ff0033] text-xs sm:text-sm font-bold text-white hover:opacity-90 disabled:opacity-50"
                >
                  {mode === 'register' ? <UserPlus className="h-4 w-4" /> : <LogIn className="h-4 w-4" />}
                  <span>
                    {busy
                      ? '処理中...'
                      : mode === 'register'
                        ? 'この名前とパスワードで登録'
                        : 'ログイン'}
                  </span>
                </button>
              </form>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
