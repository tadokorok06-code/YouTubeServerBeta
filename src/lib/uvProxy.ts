// Shared Ultraviolet (UV) + BareMux runtime initializer for ProxyView and GamesView

declare global {
  interface Window {
    __uv$config?: {
      prefix: string;
      encodeUrl: (url: string) => string;
      decodeUrl: (url: string) => string;
      handler: string;
      client: string;
      bundle: string;
      config: string;
      sw: string;
    };
    BareMux?: {
      BareMuxConnection: new (workerPath: string) => {
        getTransport: () => Promise<string | null>;
        setTransport: (path: string, args: unknown[]) => Promise<void>;
      };
    };
  }
}

let uvRuntimeInitPromise: Promise<boolean> | null = null;
let currentBareMuxTransport: 'wisp' | 'bare' | null = null;

function loadScriptOnce(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[data-sushi-proxy-src="${src}"]`) as HTMLScriptElement | null;
    if (existing) {
      if (existing.dataset.loaded === '1') {
        resolve();
        return;
      }
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error(`Failed to load ${src}`)), { once: true });
      return;
    }
    const sc = document.createElement('script');
    sc.src = src;
    sc.async = false;
    sc.dataset.sushiProxySrc = src;
    sc.onload = () => {
      sc.dataset.loaded = '1';
      resolve();
    };
    sc.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.head.appendChild(sc);
  });
}

export async function ensureUvRuntimeReady(transportKind: 'wisp' | 'bare' = 'wisp'): Promise<boolean> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return false;
  }

  if (!uvRuntimeInitPromise) {
    uvRuntimeInitPromise = (async () => {
      try {
        await loadScriptOnce('/uv/uv.bundle.js');
        await loadScriptOnce('/uv/uv.config.js');
        await loadScriptOnce('/baremux/index.js');

        const reg = await navigator.serviceWorker.register('/uv/sw.js', { scope: '/uv/' });
        if (reg.installing) {
          await new Promise<void>((resolve) => {
            const timer = window.setTimeout(resolve, 2500);
            reg.installing?.addEventListener('statechange', () => {
              if (reg.installing?.state === 'activated' || reg.active) {
                window.clearTimeout(timer);
                resolve();
              }
            });
          });
        }
        await Promise.race([
          navigator.serviceWorker.ready,
          new Promise((_, rej) => window.setTimeout(() => rej(new Error('SW timeout')), 3000)),
        ]);
        return Boolean(window.__uv$config && window.BareMux);
      } catch {
        return false;
      }
    })();
  }

  const baseOk = await uvRuntimeInitPromise;
  if (!baseOk || !window.BareMux) return false;

  try {
    if (currentBareMuxTransport !== transportKind) {
      const conn = new window.BareMux.BareMuxConnection('/baremux/worker.js');
      if (transportKind === 'wisp') {
        const wsProto = window.location.protocol === 'https:' ? 'wss' : 'ws';
        const wispUrl = `${wsProto}://${window.location.host}/wisp/`;
        await conn.setTransport('/epoxy/index.mjs', [{ wisp: wispUrl }]);
      } else {
        const bareUrl = `${window.location.origin}/bare/`;
        await conn.setTransport('/baremod/index.mjs', [bareUrl]);
      }
      currentBareMuxTransport = transportKind;
    }
    return true;
  } catch {
    return false;
  }
}

export function encodeUvProxyUrl(targetUrl: string): string | null {
  if (typeof window === 'undefined' || !window.__uv$config || !targetUrl) return null;
  try {
    return window.__uv$config.prefix + window.__uv$config.encodeUrl(targetUrl);
  } catch {
    return null;
  }
}
