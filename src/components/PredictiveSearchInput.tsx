import { useEffect, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import type { ProxySuggestResponse } from '../types/invidious';
import { probeApi } from '../lib/api';

export type PredictiveSearchPlatform =
  | 'youtube'
  | 'pixiv'
  | 'niconico'
  | 'manga'
  | 'scratch'
  | 'proxy';

interface PredictiveSearchInputProps {
  platform: PredictiveSearchPlatform;
  value: string;
  onChange: (val: string) => void;
  onSubmit: (term?: string) => void;
  onClear?: () => void;
  placeholder?: string;
  submitLabel?: string;
  showSubmitIcon?: boolean;
  hideSubmitButton?: boolean;
  formClassName?: string;
  inputClassName?: string;
  submitClassName?: string;
  leadingIcon?: React.ReactNode;
  extraRightSlot?: React.ReactNode;
  wrapperClassName?: string;
  dropdownClassName?: string;
}

export function PredictiveSearchInput({
  platform,
  value,
  onChange,
  onSubmit,
  onClear,
  placeholder = 'キーワードを入力...',
  submitLabel = '検索',
  showSubmitIcon = true,
  hideSubmitButton = false,
  formClassName = 'flex h-11 w-full items-center rounded-full border border-zinc-300 dark:border-[#303030] bg-[#f8f8f8] dark:bg-[#121212] overflow-hidden focus-within:border-blue-500 transition-colors',
  inputClassName = 'h-full flex-1 min-w-0 bg-transparent px-4 text-sm text-[#0f0f0f] dark:text-[#f1f1f1] placeholder:text-[#707070] focus:outline-none',
  submitClassName = 'flex h-full items-center gap-1.5 bg-[#0f0f0f] dark:bg-white px-5 text-xs font-semibold text-white dark:text-[#0f0f0f] hover:opacity-90 shrink-0',
  leadingIcon,
  extraRightSlot,
  wrapperClassName = 'relative flex-1 min-w-0',
  dropdownClassName = 'absolute left-0 right-0 top-[calc(100%+6px)] z-50 rounded-xl border border-zinc-200 dark:border-[#303030] bg-white dark:bg-[#1f1f23] py-1.5 shadow-xl',
}: PredictiveSearchInputProps) {
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [showSug, setShowSug] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);

  const timerRef = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const isComposingRef = useRef(false);

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    setSuggestions([]);
    setShowSug(false);
    setActiveIdx(-1);
  }, [platform]);

  const fetchSuggest = (rawTerm: string) => {
    if (timerRef.current) window.clearTimeout(timerRef.current);
    abortRef.current?.abort();

    const clean = rawTerm.trim();
    if (!clean || /^https?:\/\//i.test(clean)) {
      setSuggestions([]);
      setShowSug(false);
      setActiveIdx(-1);
      return;
    }

    timerRef.current = window.setTimeout(async () => {
      const controller = new AbortController();
      abortRef.current = controller;
      try {
        const res = await probeApi<{ suggestions?: string[] } & Partial<ProxySuggestResponse>>(
          `/api/suggest?platform=${encodeURIComponent(platform)}&q=${encodeURIComponent(clean)}`,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        const list = (res.data.suggestions || []).filter(Boolean).slice(0, 8);
        setSuggestions(list);
        setActiveIdx(-1);
        setShowSug(list.length > 0);
      } catch {
        if (!controller.signal.aborted) {
          setSuggestions([]);
        }
      }
    }, 105);
  };

  const handleConfirm = (override?: string) => {
    setShowSug(false);
    setActiveIdx(-1);
    onSubmit(override ?? value);
  };

  return (
    <div className={wrapperClassName}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          handleConfirm();
        }}
        className={formClassName}
      >
        {leadingIcon}

        <input
          type="text"
          value={value}
          onChange={(e) => {
            const next = e.target.value;
            onChange(next);
            if (!isComposingRef.current) {
              fetchSuggest(next);
            }
          }}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={(e) => {
            isComposingRef.current = false;
            fetchSuggest(e.currentTarget.value);
          }}
          onKeyDown={(e) => {
            if (isComposingRef.current) return;
            if (!showSug || suggestions.length === 0) return;
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActiveIdx((p) => (p + 1) % suggestions.length);
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActiveIdx((p) => (p <= 0 ? suggestions.length - 1 : p - 1));
            } else if (e.key === 'Escape') {
              setShowSug(false);
              setActiveIdx(-1);
            } else if (e.key === 'Enter' && activeIdx >= 0 && suggestions[activeIdx]) {
              e.preventDefault();
              const picked = suggestions[activeIdx];
              onChange(picked);
              handleConfirm(picked);
            }
          }}
          onFocus={() => {
            if (suggestions.length > 0) setShowSug(true);
            else if (value.trim().length > 0) fetchSuggest(value);
          }}
          onBlur={() => {
            window.setTimeout(() => setShowSug(false), 160);
          }}
          placeholder={placeholder}
          autoComplete="off"
          className={inputClassName}
        />

        {value && (
          <button
            type="button"
            onClick={() => {
              onChange('');
              setSuggestions([]);
              setShowSug(false);
              setActiveIdx(-1);
              onClear?.();
            }}
            aria-label="クリア"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[#606060] hover:text-[#0f0f0f] dark:text-[#aaaaaa] dark:hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        )}

        {extraRightSlot}

        {!hideSubmitButton && (
          <button type="submit" className={submitClassName}>
            {showSubmitIcon && <Search className="h-4 w-4 shrink-0" />}
            {submitLabel && <span>{submitLabel}</span>}
          </button>
        )}
      </form>

      {showSug && suggestions.length > 0 && (
        <div role="listbox" className={dropdownClassName}>
          {suggestions.map((s, idx) => (
            <button
              key={`${s}-${idx}`}
              type="button"
              role="option"
              aria-selected={idx === activeIdx}
              onMouseDown={(e) => {
                e.preventDefault();
                onChange(s);
                handleConfirm(s);
              }}
              className={`flex min-h-[44px] w-full items-center gap-3 px-4 py-2 text-left text-sm transition-colors ${
                idx === activeIdx
                  ? 'bg-[#f2f2f2] dark:bg-[#32323a] text-[#0f0f0f] dark:text-white font-medium'
                  : 'text-[#0f0f0f] dark:text-[#e5e5e5] hover:bg-[#f2f2f2] dark:hover:bg-[#2c2c34]'
              }`}
            >
              <Search className="h-3.5 w-3.5 text-[#606060] dark:text-[#9ca3af] shrink-0" />
              <span className="truncate">{s}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
