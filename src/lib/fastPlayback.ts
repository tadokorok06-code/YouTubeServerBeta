import Hls, { type HlsConfig } from 'hls.js';

export interface FastAttachOptions {
  video: HTMLVideoElement;
  src: string;
  isHls?: boolean;
  hlsLoader?: HlsConfig['loader'];
  startAtSeconds?: number;
  minBufferTriggerSeconds?: number;
  autoPlay?: boolean;
  onAutoMuted?: () => void;
  onInstantStarted?: (bufferedSeconds: number) => void;
  onFatalError?: (message: string) => void;
  onHlsInstance?: (hls: Hls | null) => void;
}

export interface FastAttachHandle {
  destroy: () => void;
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
    isHls = src.includes('.m3u8') || src.includes('hls-proxy'),
    hlsLoader,
    startAtSeconds = 0,
    minBufferTriggerSeconds = 1.6,
    autoPlay = true,
    onAutoMuted,
    onInstantStarted,
    onFatalError,
    onHlsInstance,
  } = opts;

  let destroyed = false;
  let started = false;
  let hls: Hls | null = null;
  let seekApplied = startAtSeconds <= 0;

  const tryStartPlayback = () => {
    if (destroyed || !autoPlay || started) return;
    const bufferedAhead = getVideoBufferedAhead(video);
    const hasEnoughBuffer =
      bufferedAhead >= minBufferTriggerSeconds ||
      video.readyState >= 3; // HAVE_FUTURE_DATA (ready for instant playback)
    if (!hasEnoughBuffer) return;

    started = true;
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

  video.addEventListener('progress', onProgress);
  video.addEventListener('loadeddata', onLoadedData);
  video.addEventListener('canplay', onCanPlay);
  video.addEventListener('loadedmetadata', onLoadedMetadata);
  video.preload = 'auto';
  video.playsInline = true;

  const canNativeHls =
    Boolean(video.canPlayType('application/vnd.apple.mpegurl')) ||
    Boolean(video.canPlayType('application/x-mpegURL'));

  if (isHls && Hls.isSupported()) {
    hls = new Hls({
      enableWorker: true,
      lowLatencyMode: false,
      startFragPrefetch: true,
      maxBufferLength: 6,
      maxMaxBufferLength: 24,
      maxBufferSize: 18 * 1024 * 1024,
      maxBufferHole: 0.5,
      fragLoadingMaxRetry: 3,
      manifestLoadingMaxRetry: 3,
      abrEwmaDefaultEstimate: 4_500_000,
      startPosition: startAtSeconds > 0 ? startAtSeconds : 0,
      ...(hlsLoader ? { loader: hlsLoader } : {}),
    });
    onHlsInstance?.(hls);

    hls.on(Hls.Events.FRAG_BUFFERED, () => {
      tryStartPlayback();
    });

    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      if (destroyed) return;
      tryStartPlayback();
    });

    hls.on(Hls.Events.ERROR, (_ev, data) => {
      if (destroyed || !data.fatal) return;
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
        hls?.startLoad();
        return;
      }
      if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
        hls?.recoverMediaError();
        return;
      }
      onFatalError?.(data.details || 'HLS再生エラーが発生しました');
    });

    hls.loadSource(src);
    hls.attachMedia(video);
  } else if (isHls && canNativeHls) {
    onHlsInstance?.(null);
    video.src = src;
    video.load();
  } else {
    onHlsInstance?.(null);
    video.src = src;
    video.load();
  }

  return {
    destroy: () => {
      destroyed = true;
      video.removeEventListener('progress', onProgress);
      video.removeEventListener('loadeddata', onLoadedData);
      video.removeEventListener('canplay', onCanPlay);
      video.removeEventListener('loadedmetadata', onLoadedMetadata);
      if (hls) {
        try {
          hls.destroy();
        } catch {
          // ignore
        }
        hls = null;
      }
      onHlsInstance?.(null);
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
    isHls = src.includes('.m3u8') || src.includes('hls-proxy'),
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
        enableWorker: true,
        startFragPrefetch: true,
        maxBufferLength: 4,
        maxMaxBufferLength: 6,
        maxBufferSize: 8 * 1024 * 1024,
        abrEwmaDefaultEstimate: 4_000_000,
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

    // Safety cap: stop active decoding after 6s even if buffer check didn't trigger pause
    entry.timerId = window.setTimeout(() => {
      const e = this.entries.get(key);
      if (!e) return;
      try {
        e.video.pause();
      } catch {
        // ignore
      }
    }, 6000);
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
