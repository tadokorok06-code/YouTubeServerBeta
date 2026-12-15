import type { AuthSessionResponse, AuthUser } from '../types/invidious';
import { safeResponseJson } from './api';

const AUTH_EVENT = 'sushitube:auth-updated';

function emitAuthUpdate(user: AuthUser | null): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<AuthUser | null>(AUTH_EVENT, { detail: user }));
  }
}

export async function fetchCurrentUser(): Promise<AuthUser | null> {
  try {
    const res = await fetch('/api/auth/me', { credentials: 'include' });
    if (!res.ok) return null;
    const data = await safeResponseJson<AuthSessionResponse>(res);
    const user = data.ok ? data.user : null;
    emitAuthUpdate(user);
    return user;
  } catch {
    return null;
  }
}

export async function registerUser(username: string, password: string): Promise<AuthUser> {
  const res = await fetch('/api/auth/register', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: username.trim(), password }),
  });
  const data = await safeResponseJson<AuthSessionResponse>(res);
  if (!res.ok || !data.ok || !data.user) {
    throw new Error(data.error || 'アカウント登録に失敗しました');
  }
  emitAuthUpdate(data.user);
  return data.user;
}

export async function loginUser(username: string, password: string): Promise<AuthUser> {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: username.trim(), password }),
  });
  const data = await safeResponseJson<AuthSessionResponse>(res);
  if (!res.ok || !data.ok || !data.user) {
    throw new Error(data.error || 'ログインに失敗しました');
  }
  emitAuthUpdate(data.user);
  return data.user;
}

export async function logoutUser(): Promise<void> {
  await fetch('/api/auth/logout', {
    method: 'POST',
    credentials: 'include',
  }).catch(() => {});
  emitAuthUpdate(null);
}

export async function syncUserFavorites(favoriteIds: string[]): Promise<AuthUser | null> {
  const res = await fetch('/api/auth/favorites', {
    method: 'PUT',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ favorites: favoriteIds }),
  });
  if (!res.ok) {
    const err = await safeResponseJson<{ error?: string }>(res).catch(() => ({ error: undefined }));
    throw new Error(err.error || 'お気に入りのクラウド同期に失敗しました');
  }
  const data = await safeResponseJson<AuthSessionResponse>(res);
  if (data.user) emitAuthUpdate(data.user);
  return data.user;
}

export function subscribeAuthUpdates(cb: (user: AuthUser | null) => void): () => void {
  const handler = (ev: Event) => {
    cb((ev as CustomEvent<AuthUser | null>).detail ?? null);
  };
  window.addEventListener(AUTH_EVENT, handler);
  return () => window.removeEventListener(AUTH_EVENT, handler);
}
