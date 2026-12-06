/**
 * The period a chat question asks about ("過去1週間", "昨日", "last 3 days").
 *
 * The chat used to analyze only the period chosen on the dashboard, so
 * "過去1週間の状況は？" with "1時間以内" selected was answered from one hour
 * of data. When the question names a period, that period is analyzed instead;
 * otherwise the dashboard period is kept. The Hub caps one analysis at 14
 * days, so a longer request is narrowed to the latest 14 days and flagged.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_RANGE_MS = 14 * DAY_MS;

const UNIT_MS = {
  hour: HOUR_MS,
  day: DAY_MS,
  week: 7 * DAY_MS,
  month: 30 * DAY_MS,
};

const KANJI_DIGITS = { 〇: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

// "十四" -> 14, "二十" -> 20, "三" -> 3. Enough for the periods people ask about.
function kanjiNumber(text) {
  if (!/^[〇一二三四五六七八九十]+$/.test(text)) return null;
  const tenAt = text.indexOf('十');
  if (tenAt < 0) return text.length === 1 ? KANJI_DIGITS[text] : null;
  const tens = tenAt === 0 ? 1 : KANJI_DIGITS[text.slice(0, tenAt)];
  const ones = text.length > tenAt + 1 ? KANJI_DIGITS[text.slice(tenAt + 1)] : 0;
  return tens == null || ones == null ? null : tens * 10 + ones;
}

function toNumber(text) {
  if (/^\d+$/.test(text)) return Number(text);
  return kanjiNumber(text);
}

function jaUnit(text) {
  if (text.startsWith('時間')) return 'hour';
  if (text.startsWith('日')) return 'day';
  if (text.startsWith('週')) return 'week';
  return 'month';
}

function enUnit(text) {
  if (text.startsWith('hour')) return 'hour';
  if (text.startsWith('day')) return 'day';
  if (text.startsWith('week')) return 'week';
  return 'month';
}

function startOfDay(ts) {
  const date = new Date(ts);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

// Monday 00:00 of the week that contains ts (local time).
function startOfWeek(ts) {
  const start = startOfDay(ts);
  const weekday = (new Date(start).getDay() + 6) % 7;
  const date = new Date(start);
  date.setDate(date.getDate() - weekday);
  return date.getTime();
}

function shiftDays(ts, days) {
  const date = new Date(ts);
  date.setDate(date.getDate() + days);
  return date.getTime();
}

function bounded(from, to) {
  if (to - from > MAX_RANGE_MS) return { from: to - MAX_RANGE_MS, to, clamped: true };
  return { from, to, clamped: false };
}

const NUM = '(\\d+|[〇一二三四五六七八九十]+)';

/**
 * @param {string} question
 * @param {number} [now]
 * @returns {{ from: number, to: number, clamped: boolean } | null}
 */
function rangeFromQuestion(question, now = Date.now()) {
  const text = String(question || '').normalize('NFKC').toLowerCase();
  if (!text) return null;

  // Rolling periods: "過去1週間", "直近3日", "24時間", "past 2 weeks".
  const rolling = [
    { re: new RegExp(`(?:過去|直近|ここ|最近|この)\\s*${NUM}\\s*(時間|日|週|か月|ヶ月|カ月|ヵ月|ケ月)`), unit: jaUnit },
    { re: new RegExp(`${NUM}\\s*(時間|日間|週間|か月間?|ヶ月間?|カ月間?|ヵ月間?)`), unit: jaUnit },
    { re: /(?:last|past|previous)\s+(\d+)\s*(hours?|days?|weeks?|months?)/, unit: enUnit },
  ];
  for (const { re, unit } of rolling) {
    const match = text.match(re);
    if (!match) continue;
    const count = toNumber(match[1]);
    if (!count) continue;
    return bounded(now - count * UNIT_MS[unit(match[2])], now);
  }
  const single = text.match(/(?:last|past) (hour|day|24 hours|month)\b/)
    || text.match(/\bpast week\b/);
  if (single) {
    const word = single[1] || 'week';
    const span = word === '24 hours' ? DAY_MS : UNIT_MS[enUnit(word)];
    return bounded(now - span, now);
  }

  // Calendar periods in local time.
  const today = startOfDay(now);
  if (/一昨日|おととい|day before yesterday/.test(text)) return bounded(shiftDays(today, -2), shiftDays(today, -1));
  if (/昨日|きのう|yesterday/.test(text)) return bounded(shiftDays(today, -1), today);
  if (/今日|本日|きょう|today/.test(text)) return bounded(today, now);
  const week = startOfWeek(now);
  if (/先週|last week/.test(text)) return bounded(shiftDays(week, -7), week);
  if (/今週|this week/.test(text)) return bounded(week, now);
  return null;
}

export { rangeFromQuestion, MAX_RANGE_MS };
