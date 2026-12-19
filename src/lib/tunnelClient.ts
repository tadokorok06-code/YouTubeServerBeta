import { safeParseJson } from './api';

export type TunnelTarget =
  | 'chat'
  | 'builder'
  | 'manga-list'
  | 'manga-search'
  | 'manga-detail'
  | 'manga-image'
  | 'adult-list'
  | 'adult-search'
  | 'adult-detail'
  | 'adult-author'
  | 'x-posts-search'
  | 'x-posts-user';

function encodeBase64Utf8(obj: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = '';
  const chunk = 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function isProbablyHtml(text: string): boolean {
  const trimmed = (text || '').trim().replace(/^\uFEFF/, '');
  return trimmed.startsWith('<!') || /^<html\b/i.test(trimmed);
}

export interface TunnelTextResult {
  res: Response;
  text: string;
}

/**
 * Reads each fetch response body ONCE via res.text() (never res.clone().text(),
 * which returns empty/fails on Safari/WebKit and certain HTTP/2 chunked proxies).
 * Retries with text/plain Content-Type to bypass CORS preflight and JSON WAFs.
 */
export async function postOpaqueTunnelText(
  target: TunnelTarget,
  payload: Record<string, unknown>,
  timeoutMs = 28_000,
): Promise<TunnelTextResult> {
  const encoded = encodeBase64Utf8({ t: target, p: payload });
  const body = JSON.stringify({ d: encoded });
  const attempts: { endpoint: string; contentType: string }[] = [
    { endpoint: '/api/t', contentType: 'application/json' },
    { endpoint: '/api/proxy/tunnel', contentType: 'text/plain;charset=UTF-8' },
    { endpoint: '/api/t', contentType: 'text/plain;charset=UTF-8' },
  ];
  let lastErr: unknown = null;

  for (let i = 0; i < attempts.length; i++) {
    const { endpoint, contentType } = attempts[i];
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': contentType,
          Accept: 'application/json, text/plain, */*',
        },
        credentials: 'omit',
        mode: 'cors',
        cache: 'no-store',
        body,
        signal: controller.signal,
      });

      const text = await res.text().catch(() => '');
      const trimmed = text.trim().replace(/^\uFEFF/, '');

      if (res.ok) {
        if (trimmed && !isProbablyHtml(trimmed)) {
          try {
            safeParseJson(trimmed, res.status);
            return { res, text: trimmed };
          } catch {
            lastErr = new Error('Non-JSON response (200)');
          }
        } else {
          lastErr = new Error(trimmed ? 'HTML intercepted response' : 'Empty response (200)');
        }
      } else if (res.status < 500 && res.status !== 404 && res.status !== 405 && res.status !== 429) {
        return { res, text };
      } else {
        lastErr = new Error(`HTTP ${res.status}`);
      }
    } catch (err) {
      lastErr = err;
    } finally {
      window.clearTimeout(timer);
    }

    if (i < attempts.length - 1) {
      await new Promise((r) => window.setTimeout(r, 180 * (i + 1)));
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error('通信に失敗しました');
}

export async function postOpaqueTunnelRaw(
  target: TunnelTarget,
  payload: Record<string, unknown>,
  timeoutMs = 28_000,
): Promise<Response> {
  const { res, text } = await postOpaqueTunnelText(target, payload, timeoutMs);
  return new Response(text, {
    status: res.status,
    statusText: res.statusText,
    headers: {
      'Content-Type': res.headers.get('content-type') || 'application/json; charset=utf-8',
    },
  });
}

export async function postOpaqueTunnelJson<T>(
  target: TunnelTarget,
  payload: Record<string, unknown>,
  timeoutMs = 25_000,
): Promise<T> {
  const { res, text } = await postOpaqueTunnelText(target, payload, timeoutMs);
  const data = safeParseJson<T>(text, res.status);
  if (!res.ok) {
    const msg =
      typeof data === 'object' && data !== null && 'error' in data
        ? String((data as { error?: unknown }).error)
        : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}
