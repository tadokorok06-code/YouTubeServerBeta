/**
 * Universal client-side date formatter that cleans ISO dates, Unix epochs,
 * English relative strings, and rejects garbled / mojibake / non-Japanese strings.
 */
export function formatSafeDate(rawInput?: string | number | null, fallbackEpochSec?: number): string {
  const fromEpoch = (epoch?: number): string => {
    if (!epoch || !Number.isFinite(epoch) || epoch <= 946_684_800) return '';
    const d = new Date(epoch > 1e12 ? epoch : epoch * 1000);
    if (Number.isNaN(d.getTime())) return '';
    const y = d.getFullYear();
    if (y < 2004 || y > 2035) return '';
    return `${y}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
  };

  if (typeof rawInput === 'number') {
    return fromEpoch(rawInput);
  }

  let s = String(rawInput || '')
    .replace(/\uFEFF/g, '')
    .replace(/\uFFFD+/g, '')
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069]/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!s) return fromEpoch(fallbackEpochSec);

  // Strip prefix like "Streamed 2 days ago" / "Premiered Oct 3, 2024" / "Streamed live on"
  s = s.replace(/^(Streamed\s+live\s+on|Streamed|Premiered|Published\s+on|Updated|Edited)\s+/i, '').trim();

  // Check if string looks garbled or contains mojibake / non-Japanese scripts (Arabic, Cyrillic, Thai, Greek, Hebrew, Devanagari, Latin-1 double-decode)
  const hasWeirdScript =
    /[\u0600-\u06FF\u0400-\u04FF\u0590-\u05FF\u0370-\u03FF\u0900-\u097F\u0E00-\u0E7F\u1000-\u109F\u00C0-\u00FF\u0152\u0153\u0160\u0161\u0178\u017D\u017E\u201A\u201E\u2020\u2021\u2030\u2039\u203A]/.test(s) ||
    /\?{2,}/.test(s) ||
    /\d\?\d/.test(s);
  if (hasWeirdScript) {
    return fromEpoch(fallbackEpochSec) || '最近';
  }

  // Already clean Japanese date or relative string (including spaced variants like "2024 年 9 月 27 日" or "2 年 前")
  const jpAbs = s.match(/^(\d{4})\s*[\/\-年]\s*(\d{1,2})\s*[\/\-月]\s*(\d{1,2})\s*日?/);
  if (jpAbs) {
    return `${jpAbs[1]}/${jpAbs[2].padStart(2, '0')}/${jpAbs[3].padStart(2, '0')}`;
  }

  const jpRel = s.match(/(\d+)\s*(秒|分|時間|日|週間|か?月|ヶ?月|年)\s*前/);
  if (jpRel) {
    const edited = /編集/.test(s) ? ' (編集済み)' : '';
    return `${jpRel[1]}${jpRel[2].replace('ヶ月', 'か月')}前${edited}`;
  }

  if (s === 'たった今' || s === '今日' || s === '昨日' || s === '最近') {
    return s;
  }

  // English relative date e.g. "2 years ago", "11 months ago", "3 days ago"
  const relEn = s.match(/(\d+)\s*(second|minute|hour|day|week|month|year)s?\s+ago/i);
  if (relEn) {
    const num = relEn[1];
    const unitMap: Record<string, string> = {
      second: '秒前',
      minute: '分前',
      hour: '時間前',
      day: '日前',
      week: '週間前',
      month: 'か月前',
      year: '年前',
    };
    return `${num}${unitMap[relEn[2].toLowerCase()] || '日前'}`;
  }

  // ISO timestamp or RFC date
  const parsed = Date.parse(s);
  if (!Number.isNaN(parsed)) {
    const formatted = fromEpoch(Math.floor(parsed / 1000));
    if (formatted) return formatted;
  }

  // Guard against any leftover unexpected garbled symbols
  if (!/^[\u3040-\u30FF\u4E00-\u9FFFa-zA-Z0-9\s/.\-:()年月日編集済み]+$/.test(s)) {
    return fromEpoch(fallbackEpochSec) || '';
  }

  return fromEpoch(fallbackEpochSec) || s;
}
