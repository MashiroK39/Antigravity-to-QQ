export const TASK_HISTORY_PAGE_SIZE = 50;
export const TASK_HISTORY_MAX_PAGE = 1_000_000;
export const TASK_HISTORY_TIME_ZONE = 'Asia/Shanghai';
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** This project's supported dates start after China's last daylight-saving period. */
export function parseTaskHistoryQuery(parameters: URLSearchParams, now = Date.now()): {
  date: string; page: number; startInclusive: number; endExclusive: number;
} {
  const seen = new Set<string>();
  for (const key of parameters.keys()) {
    if ((key !== 'date' && key !== 'page') || seen.has(key)) throw new Error('任务查询仅接受各一次的 date 和 page 参数');
    seen.add(key);
  }
  const date = parameters.get('date') ?? new Date(now + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('日期必须为 YYYY-MM-DD 格式，范围为 2000–9999 年');
  const [year, month, day] = date.split('-').map(Number);
  const midnight = Date.UTC(year, month - 1, day);
  const checked = new Date(midnight);
  if (year < 2000 || year > 9999 || checked.getUTCFullYear() !== year || checked.getUTCMonth() !== month - 1 || checked.getUTCDate() !== day)
    throw new Error('日期必须是真实日历日期，范围为 2000–9999 年');
  const rawPage = parameters.get('page') ?? '1';
  if (!/^[1-9]\d{0,6}$/.test(rawPage) || Number(rawPage) > TASK_HISTORY_MAX_PAGE)
    throw new Error('页码必须为 1–1000000 的整数，不接受前导零');
  const startInclusive = midnight - BEIJING_OFFSET_MS;
  return { date, page: Number(rawPage), startInclusive, endExclusive: startInclusive + DAY_MS };
}
