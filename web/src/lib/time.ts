/*
 * 本地时区的时间格式化,全站只有这一份。分天与时分一律按浏览器本地时区:UTC 日在
 * 东八区会把 16:00 之后的时刻归到前一天。不用 `toLocaleString()`——它给的是
 * `8/14/2026, 6:25:21 PM`,与全站的 ISO 风格对不上。
 */

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** 日历控件直接给 `Date`:按 UTC 转字符串会把东八区选的日子挪前一天。 */
export function localDay(iso: string | Date): string {
  const date = typeof iso === "string" ? new Date(iso) : iso;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 往前数 `days` 个日历日。按日历字段减,不减毫秒:夏令时切换那天不是 24 小时。 */
export function daysBefore(date: Date, days: number): Date {
  const result = new Date(date);
  result.setDate(result.getDate() - days);
  return result;
}

/** `年-月-日` 那个本地日开始的时刻(ISO)。不带时区的日期时间串按本地时区解析。 */
export function localDayStart(day: string): string {
  return new Date(`${day}T00:00:00.000`).toISOString();
}

/** `年-月-日` 那个本地日的最后一毫秒(ISO)。 */
export function localDayEnd(day: string): string {
  return new Date(`${day}T23:59:59.999`).toISOString();
}

export function localClock(iso: string): string {
  const date = new Date(iso);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 「时:分:秒」。审查轨迹是全站唯一带秒的地方:一轮里几十条事件都落在同一两分钟内,
 * 只到分钟会让整列时间戳读成一串相同的数。
 */
export function localSecond(iso: string): string {
  const date = new Date(iso);
  return `${localClock(iso)}:${pad(date.getSeconds())}`;
}

/** 「年-月-日 时:分」一整串。日期与时分同时要显示的地方用它。 */
export function localMinute(iso: string): string {
  return `${localDay(iso)} ${localClock(iso)}`;
}

/** 一段耗时。满一小时按时分写,不满的带秒:「313m1s」没人换算得过来。 */
export function durationText(durationMs: number): string {
  const seconds = Math.round(durationMs / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  if (hours > 0) return `${hours}h${minutes % 60}m`;
  return minutes > 0 ? `${minutes}m${seconds % 60}s` : `${seconds}s`;
}

/** 「多久以前」。列表里扫读用;要精确时刻的地方把 `localMinute` 放在 `title` 上。 */
export function since(iso: string): string {
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}
