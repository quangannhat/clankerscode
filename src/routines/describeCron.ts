import { Predicate } from "effect";

const WEEKDAY_FULL = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

const MONTH_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const pad2 = (n: number): string => String(n).padStart(2, "0");

const parseIntInRange = (raw: string, min: number, max: number): number | undefined => {
  if (!/^\d+$/.test(raw)) return undefined;
  const n = Number.parseInt(raw, 10);
  return n >= min && n <= max ? n : undefined;
};

const parseStep = (raw: string): number | undefined => {
  const match = /^\*\/(\d+)$/.exec(raw);
  if (Predicate.isNull(match)) return undefined;
  const n = Number.parseInt(match[1] ?? "", 10);
  return n > 0 ? n : undefined;
};

const ordinal = (n: number): string => {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
};

const normalizeWeekday = (n: number): number => (n === 7 ? 0 : n);

const describeWeekdays = (dow: string): string | undefined => {
  if (dow === "1-5") return "Weekdays";
  if (dow === "0,6" || dow === "6,0" || dow === "6-7" || dow === "6,7" || dow === "7,6") {
    return "Weekends";
  }

  const single = parseIntInRange(dow, 0, 7);
  if (Predicate.isNotUndefined(single)) {
    return `Every ${WEEKDAY_FULL[normalizeWeekday(single)]}`;
  }

  const rangeMatch = /^(\d)-(\d)$/.exec(dow);
  if (Predicate.isNotNull(rangeMatch)) {
    const start = parseIntInRange(rangeMatch[1] ?? "", 0, 7);
    const end = parseIntInRange(rangeMatch[2] ?? "", 0, 7);
    if (Predicate.isNotUndefined(start) && Predicate.isNotUndefined(end)) {
      return `${WEEKDAY_SHORT[normalizeWeekday(start)]}–${WEEKDAY_SHORT[normalizeWeekday(end)]}`;
    }
  }

  if (dow.includes(",")) {
    const parts = dow.split(",").map((p) => parseIntInRange(p, 0, 7));
    if (parts.every(Predicate.isNotUndefined)) {
      return parts.map((p) => WEEKDAY_SHORT[normalizeWeekday(p)]).join(", ");
    }
  }

  return undefined;
};

/**
 * Convert a standard 5-field cron expression into a concise human-readable
 * schedule (e.g. `"0 17 * * 5"` → `"Every Friday at 17:00"`). Falls back to
 * the raw expression for complex/unusual patterns.
 */
export const describeCron = (expression: string): string => {
  const trimmed = expression.trim();
  const parts = trimmed.split(/\s+/);
  const [minRaw, hourRaw, domRaw, monRaw, dowRaw] = parts;
  if (
    parts.length !== 5 ||
    Predicate.isUndefined(minRaw) ||
    Predicate.isUndefined(hourRaw) ||
    Predicate.isUndefined(domRaw) ||
    Predicate.isUndefined(monRaw) ||
    Predicate.isUndefined(dowRaw)
  ) {
    return trimmed;
  }

  // Every minute / every N minutes
  if (hourRaw === "*" && domRaw === "*" && monRaw === "*" && dowRaw === "*") {
    if (minRaw === "*") return "Every minute";
    const minStep = parseStep(minRaw);
    if (Predicate.isNotUndefined(minStep)) {
      return minStep === 1 ? "Every minute" : `Every ${minStep} minutes`;
    }
    const min = parseIntInRange(minRaw, 0, 59);
    if (Predicate.isNotUndefined(min)) {
      return min === 0 ? "Every hour" : `Hourly at :${pad2(min)}`;
    }
  }

  // Every N hours
  const hourStep = parseStep(hourRaw);
  const fixedMin = parseIntInRange(minRaw, 0, 59);
  if (
    Predicate.isNotUndefined(hourStep) &&
    Predicate.isNotUndefined(fixedMin) &&
    domRaw === "*" &&
    monRaw === "*" &&
    dowRaw === "*"
  ) {
    const base = hourStep === 1 ? "Every hour" : `Every ${hourStep} hours`;
    return fixedMin === 0 ? base : `${base} at :${pad2(fixedMin)}`;
  }

  // Fixed time of day (HH:MM)
  const hour = parseIntInRange(hourRaw, 0, 23);
  if (Predicate.isNotUndefined(fixedMin) && Predicate.isNotUndefined(hour)) {
    const time = `${pad2(hour)}:${pad2(fixedMin)}`;

    // Daily
    if (domRaw === "*" && monRaw === "*" && dowRaw === "*") {
      return `Daily at ${time}`;
    }

    // Weekly / weekdays / specific days of week
    if (domRaw === "*" && monRaw === "*" && dowRaw !== "*") {
      const days = describeWeekdays(dowRaw);
      if (Predicate.isNotUndefined(days)) return `${days} at ${time}`;
    }

    // Monthly on a specific day
    const dom = parseIntInRange(domRaw, 1, 31);
    if (Predicate.isNotUndefined(dom) && monRaw === "*" && dowRaw === "*") {
      return `Monthly on the ${ordinal(dom)} at ${time}`;
    }

    // Yearly on a specific month & day
    const mon = parseIntInRange(monRaw, 1, 12);
    if (Predicate.isNotUndefined(dom) && Predicate.isNotUndefined(mon) && dowRaw === "*") {
      return `Yearly on ${MONTH_SHORT[mon - 1]} ${dom} at ${time}`;
    }
  }

  return trimmed;
};

/**
 * Format the relative countdown until `nextRunAt` (e.g. `"in 32m"`, `"in 2h 15m"`,
 * `"in 6d 4h"`).
 */
export const formatTimeUntil = (nextRunAt: number, nowMs: number = Date.now()): string => {
  const diffMs = Math.max(0, nextRunAt - nowMs);
  const totalMinutes = Math.floor(diffMs / 60_000);
  if (totalMinutes < 1) return "in <1m";
  if (totalMinutes < 60) return `in ${totalMinutes}m`;

  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes > 0 ? `in ${totalHours}h ${remMinutes}m` : `in ${totalHours}h`;
  }

  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `in ${days}d ${remHours}h` : `in ${days}d`;
};
