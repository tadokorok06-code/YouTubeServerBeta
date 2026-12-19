import Hls, { type HlsConfig } from 'hls.js';

export interface FastAttachOptions {
  video: HTMLVideoElement;
  src: string;
  isHls?: boolean;
  hlsLoader?: HlsConfig['loader'];
  fallbackUrls?: string[];
  startAtSeconds?: number;
  minBufferTriggerSeconds?: number;
  autoPlay?: boolean;
  stallTimeoutMs?: number;
  onAutoMuted?: () => void;
  onInstantStarted?: (bufferedSeconds: number) => void;
  onFatalError?: (message: string) => void;
  onHlsInstance?: (hls: Hls | null) => void;
}

export interface FastAttachHandle {
  destroy: () => void;
}

function looksLikeHlsUrl(url: string): boolean {
  const low = url.toLowerCase();
  return (
    low.includes('.m3u8') ||
    low.includes('hls-proxy') ||
    low.startsWith('/api/h/') ||
    (low.startsWith('/api/p/') && !low.includes('type=mp4'))
  );
}

export function getVideoBufferedAhead(video: HTMLVideoElement): number {
  try {
    if (!video.buffered || video.buffered.length === 0) return 0;
    const t = video.currentTime || 0;
    for (let i = 0; i < video.buffered.length; i++) {
      const start = video.buffered.start(i);
      const end = video.buffered.end(i);
      if (t >= start - 0.5 && t <= end + 0.5) {
        return Math.max(0, end - t);
      }
    }
    return Math.max(0, video.buffered.end(0) - t);
  } catch {
    return 0;
  }
}

export function attachFastHlsVideo(opts: FastAttachOptions): FastAttachHandle {
  const {
    video,
    src,
    isHls = looksLikeHlsUrl(src),
    hlsLoader,
    fallbackUrls = [],
    startAtSeconds = 0,
    minBufferTriggerSeconds = 0.15,
    autoPlay = true,
    stallTimeoutMs = 5500,
    onAutoMuted,
    onInstantStarted,
    onFatalError,
    onHlsInstance,
  } = opts;

  const sourcesQueue: { url: string; mode: 'hlsjs' | 'native' | 'direct' }[] = [];
  const pushSource = (url: string, wantHls?: boolean) => {
    const clean = (url || '').trim();
    if (!clean) return;
    const hlsLike = wantHls !== undefined ? wantHls : looksLikeHlsUrl(clean);
    if (hlsLike) {
      if (Hls.isSupported() && !sourcesQueue.some((s) => s.url === clean && s.mode === 'hlsjs')) {
        sourcesQueue.push({ url: clean, mode: 'hlsjs' });
      }
      const canNat =
        Boolean(video.canPlayType('application/vnd.apple.mpegurl')) ||
        Boolean(video.canPlayType('application/x-mpegURL'));
      if (canNat && !sourcesQueue.some((s) => s.url === clean && s.mode === 'native')) {
        sourcesQueue.push({ url: clean, mode: 'native' });
      }
    } else if (!sourcesQueue.some((s) => s.url === clean && s.mode === 'direct')) {
      sourcesQueue.push({ url: clean, mode: 'direct' });
    }
  };

  pushSource(src, isHls);
  for (const fb of fallbackUrls) {
    if (fb && fb !== src) pushSource(fb);
  }
  if (sourcesQueue.length === 0) {
    sourcesQueue.push({ url: src, mode: 'direct' });
  }

  let destroyed = false;
  let started = false;
  let hls: Hls | null = null;
  let seekApplied = startAtSeconds <= 0;
  let activeIdx = 0;
  let stallTimer: number | null = null;
  let networkRetryCount = 0;
  let mediaRetryCount = 0;
  let workerDisabled = false;

  const clearStallTimer = () => {
    if (stallTimer !== null) {
      window.clearTimeout(stallTimer);
      stallTimer = null;
    }
  };

  const destroyCurrentHls = () => {
    if (hls) {
      try {
        hls.destroy();
      } catch {
        // ignore
      }
      hls = null;
    }
    onHlsInstance?.(null);
  };

  const tryStartPlayback = () => {
    if (destroyed || !autoPlay || started) return;
    const bufferedAhead = getVideoBufferedAhead(video);
    const hasEnoughBuffer =
      bufferedAhead >= minBufferTriggerSeconds ||
      video.readyState >= 2;
    if (!hasEnoughBuffer) return;

    started = true;
    clearStallTimer();
    if (!seekApplied && startAtSeconds > 0 && Number.isFinite(startAtSeconds)) {
      seekApplied = true;
      try {
        video.currentTime = startAtSeconds;
      } catch {
        // ignore
      }
    }
    onInstantStarted?.(bufferedAhead);

    const p = video.play();
    if (p && typeof p.catch === 'function') {
      p.catch(() => {
        if (destroyed) return;
        if (!video.muted) {
          video.muted = true;
          onAutoMuted?.();
          video.play().catch(() => {});
        }
      });
    }
  };

  const advanceOrFail = (reason: string) => {
    if (destroyed) return;
    clearStallTimer();
    destroyCurrentHls();
    if (activeIdx + 1 < sourcesQueue.length) {
      activeIdx += 1;
      started = false;
      networkRetryCount = 0;
      mediaRetryCount = 0;
      mountCurrent();
      return;
    }
    onFatalError?.(reason || '再生エラーが発生しました');
  };

  const armStallWatchdog = () => {
    clearStallTimer();
    if (stallTimeoutMs <= 0) return;
    stallTimer = window.setTimeout(() => {
      if (destroyed || started || video.readyState >= 2) return;
      advanceOrFail('読み込みがタイムアウトしました');
    }, stallTimeoutMs);
  };

  const mountCurrent = () => {
    if (destroyed) return;
    const entry = sourcesQueue[activeIdx];
    if (!entry) return;
    armStallWatchdog();

    if (entry.mode === 'hlsjs' && Hls.isSupported()) {
      hls = new Hls({
        enableWorker: !workerDisabled,
        lowLatencyMode: false,
        startFragPrefetch: true,
        capLevelToPlayerSize: false,
        maxBufferLength: 14,
        maxMaxBufferLength: 40,
        maxBufferSize: 36 * 1024 * 1024,
        backBufferLength: 12,
        maxBufferHole: 0.6,
        maxFragLookUpTolerance: 0.25,
        nudgeMaxRetry: 5,
        fragLoadingMaxRetry: 4,
        fragLoadingRetryDelay: 160,
        manifestLoadingMaxRetry: 4,
        manifestLoadingRetryDelay: 140,
        abrEwmaDefaultEstimate: 6_500_000,
        startPosition: startAtSeconds > 0 ? startAtSeconds : 0,
        xhrSetup: (xhr: XMLHttpRequest) => {
          xhr.withCredentials = false;
        },
        ...(hlsLoader ? { loader: hlsLoader } : {}),
      });
      onHlsInstance?.(hls);

      hls.on(Hls.Events.FRAG_BUFFERED, () => {
        networkRetryCount = 0;
        tryStartPlayback();
      });

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (destroyed) return;
        tryStartPlayback();
      });

      hls.on(Hls.Events.ERROR, (_ev, data) => {
        if (destroyed || !data.fatal) return;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRetryCount < 3) {
          networkRetryCount += 1;
          window.setTimeout(() => {
            if (!destroyed) hls?.startLoad();
          }, 260 * networkRetryCount);
          return;
        }
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRetryCount < 2) {
          mediaRetryCount += 1;
          hls?.recoverMediaError();
          return;
        }
        if (!workerDisabled) {
          workerDisabled = true;
          destroyCurrentHls();
          networkRetryCount = 0;
          mediaRetryCount = 0;
          mountCurrent();
          return;
        }
        advanceOrFail(data.details || 'HLS再生エラーが発生しました');
      });

      hls.loadSource(entry.url);
      hls.attachMedia(video);
    } else {
      onHlsInstance?.(null);
      video.src = entry.url;
      video.load();
    }
  };

  const onProgress = () => tryStartPlayback();
  const onLoadedData = () => tryStartPlayback();
  const onCanPlay = () => tryStartPlayback();
  const onLoadedMetadata = () => {
    if (!seekApplied && startAtSeconds > 0 && Number.isFinite(startAtSeconds)) {
      seekApplied = true;
      try {
        video.currentTime = startAtSeconds;
      } catch {
        // ignore
      }
    }
    tryStartPlayback();
  };
  const onNativeError = () => {
    if (destroyed) return;
    const entry = sourcesQueue[activeIdx];
    if (entry && entry.mode !== 'hlsjs') {
      advanceOrFail('動画ストリームの読み込みに失敗しました');
    }
  };

  video.addEventListener('progress', onProgress);
  video.addEventListener('loadeddata', onLoadedData);
  video.addEventListener('canplay', onCanPlay);
  video.addEventListener('loadedmetadata', onLoadedMetadata);
  video.addEventListener('error', onNativeError);
  video.preload = 'auto';
  video.playsInline = true;

  mountCurrent();

  return {
    destroy: () => {
      destroyed = true;
      clearStallTimer();
      video.removeEventListener('progress', onProgress);
      video.removeEventListener('loadeddata', onLoadedData);
      video.removeEventListener('canplay', onCanPlay);
      video.removeEventListener('loadedmetadata', onLoadedMetadata);
      video.removeEventListener('error', onNativeError);
      destroyCurrentHls();
    },
  };
}

interface BackgroundPreplayEntry {
  key: string;
  src: string;
  video: HTMLVideoElement;
  hls: Hls | null;
  bufferedSeconds: number;
  ready: boolean;
  timerId: number | null;
}

/**
 * Background pre-buffer & silent muted pre-playback manager.
 * Loads & silently pre-plays upcoming videos into their first ~2.2 seconds in an
 * offscreen muted <video> so switching to the next video plays instantaneously.
 */
export class BackgroundPreplayPool {
  private entries = new Map<string, BackgroundPreplayEntry>();
  private maxEntries: number;

  constructor(maxEntries = 2) {
    this.maxEntries = maxEntries;
  }

  warm(
    key: string,
    src: string,
    isHls = src.includes('.m3u8') || src.includes('hls-proxy') || src.startsWith('/api/p/') || src.startsWith('/api/h/'),
    hlsLoader?: HlsConfig['loader'],
  ): void {
    if (typeof document === 'undefined' || !key || !src) return;
    const existing = this.entries.get(key);
    if (existing && existing.src === src) return;
    if (existing) this.evict(key);

    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      this.evict(oldestKey);
    }

    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.setAttribute('referrerpolicy', 'no-referrer');
    video.style.position = 'fixed';
    video.style.left = '-9999px';
    video.style.top = '-9999px';
    video.style.width = '2px';
    video.style.height = '2px';
    video.style.opacity = '0';
    video.style.pointerEvents = 'none';
    document.body.appendChild(video);

    const entry: BackgroundPreplayEntry = {
      key,
      src,
      video,
      hls: null,
      bufferedSeconds: 0,
      ready: false,
      timerId: null,
    };
    this.entries.set(key, entry);

    const checkAndPauseWarm = () => {
      const currentEntry = this.entries.get(key);
      if (!currentEntry) return;
      const buf = getVideoBufferedAhead(video);
      currentEntry.bufferedSeconds = Math.max(currentEntry.bufferedSeconds, buf);
      if (buf >= 2.2 || video.currentTime >= 1.6) {
        currentEntry.ready = true;
        try {
          video.pause();
          video.currentTime = 0;
        } catch {
          // ignore
        }
      } else if (video.paused && video.readyState >= 2) {
        video.play().catch(() => {});
      }
    };

    video.addEventListener('progress', checkAndPauseWarm);
    video.addEventListener('timeupdate', checkAndPauseWarm);
    video.addEventListener('canplay', () => {
      if (!entry.ready) {
        video.play().catch(() => {});
      }
      checkAndPauseWarm();
    });

    if (isHls && Hls.isSupported()) {
      const hls = new Hls({
        enableWorker: false,
        startFragPrefetch: true,
        maxBufferLength: 6,
        maxMaxBufferLength: 12,
        maxBufferSize: 14 * 1024 * 1024,
        abrEwmaDefaultEstimate: 4_000_000,
        xhrSetup: (xhr: XMLHttpRequest) => {
          xhr.withCredentials = false;
        },
        ...(hlsLoader ? { loader: hlsLoader } : {}),
      });
      entry.hls = hls;
      hls.on(Hls.Events.FRAG_BUFFERED, checkAndPauseWarm);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        video.play().catch(() => {});
      });
      hls.loadSource(src);
      hls.attachMedia(video);
    } else {
      video.src = src;
      video.load();
      video.play().catch(() => {});
    }

    // Safety cap: stop active decoding after 12s even if buffer check didn't trigger pause
    entry.timerId = window.setTimeout(() => {
      const e = this.entries.get(key);
      if (!e) return;
      try {
        e.video.pause();
      } catch {
        // ignore
      }
    }, 12000);
  }

  hasWarmed(key: string): boolean {
    const e = this.entries.get(key);
    return Boolean(e && (e.ready || e.bufferedSeconds >= 1.5));
  }

  evict(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    if (entry.timerId !== null) window.clearTimeout(entry.timerId);
    if (entry.hls) {
      try {
        entry.hls.destroy();
      } catch {
        // ignore
      }
    }
    try {
      entry.video.pause();
      entry.video.removeAttribute('src');
      entry.video.load();
      entry.video.remove();
    } catch {
      // ignore
    }
    this.entries.delete(key);
  }

  dispose(): void {
    for (const key of [...this.entries.keys()]) {
      this.evict(key);
    }
  }
}
