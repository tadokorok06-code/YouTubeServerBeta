import { useEffect, useState } from 'react';

export interface DeployUrlInfo {
  ok: boolean;
  currentOrigin: string;
  deployedUrl: string;
  devUrl?: string;
  isDeployed: boolean;
  updatedAt: string;
  updateCount: number;
}

export function useRealtimeDeployUrl(): DeployUrlInfo | null {
  const [info, setInfo] = useState<DeployUrlInfo | null>(() => {
    if (typeof window === 'undefined') return null;
    const origin = window.location.origin;
    const isDeployed = !/localhost|127\.0\.0\.1|ais-dev-/i.test(origin);
    return {
      ok: true,
      currentOrigin: origin,
      deployedUrl: origin,
      isDeployed,
      updatedAt: new Date().toISOString(),
      updateCount: 0,
    };
  });

  useEffect(() => {
    let closed = false;
    let es: EventSource | null = null;
    let pollTimer: number | null = null;

    const applyUpdate = (data: Partial<DeployUrlInfo>) => {
      if (closed || !data?.deployedUrl) return;
      setInfo((prev) => {
        if (
          prev &&
          prev.deployedUrl === data.deployedUrl &&
          prev.currentOrigin === data.currentOrigin &&
          prev.isDeployed === data.isDeployed &&
          prev.updateCount === data.updateCount
        ) {
          return prev;
        }
        return {
          ok: true,
          currentOrigin: data.currentOrigin || prev?.currentOrigin || window.location.origin,
          deployedUrl: data.deployedUrl || prev?.deployedUrl || window.location.origin,
          devUrl: data.devUrl,
          isDeployed: Boolean(data.isDeployed),
          updatedAt: data.updatedAt || new Date().toISOString(),
          updateCount: typeof data.updateCount === 'number' ? data.updateCount : (prev?.updateCount ?? 0),
        };
      });
    };

    const fetchOnce = () => {
      fetch('/api/system/deploy-url', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (d && typeof d === 'object') applyUpdate(d as Partial<DeployUrlInfo>);
        })
        .catch(() => {});
    };

    fetchOnce();

    if (typeof EventSource !== 'undefined') {
      try {
        es = new EventSource('/api/system/deploy-url/stream');
        es.onmessage = (ev) => {
          try {
            const parsed = JSON.parse(ev.data) as Partial<DeployUrlInfo>;
            applyUpdate(parsed);
          } catch {
            // ignore malformed event
          }
        };
      } catch {
        // fall through to polling
      }
    }

    pollTimer = window.setInterval(fetchOnce, 15_000);

    return () => {
      closed = true;
      if (es) es.close();
      if (pollTimer !== null) window.clearInterval(pollTimer);
    };
  }, []);

  return info;
}
