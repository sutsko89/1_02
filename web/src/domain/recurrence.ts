/**
 * Повторяющиеся операции (RecurringRule v2). Семантика v1.4.0 сохранена:
 * приложение при каждом запуске создаёт все пропущенные операции до
 * сегодняшнего дня. Детерминированные ID `rec:<ruleId>:<date>` делают
 * процесс идемпотентным (повторный запуск не создаёт дубликаты).
 */
import { RecurringRule } from "@/db/schema";

export type Frequency = RecurringRule["frequency"];

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function dateToIso(d: Date): string {
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

export function isoToDate(iso: string): Date {
  return new Date(`${iso}T00:00:00Z`);
}

export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

export function addDays(iso: string, days: number): string {
  const d = isoToDate(iso);
  d.setUTCDate(d.getUTCDate() + days);
  return dateToIso(d);
}

function daysInMonth(year: number, monthIdx: number): number {
  return new Date(Date.UTC(year, monthIdx + 1, 0)).getUTCDate();
}

/** Следующая дата после `from` для monthly с фиксированным днём (клампится к длине месяца). */
function nextMonthly(from: string, dayOfMonth: number, interval: number): string {
  const d = isoToDate(from);
  const targetDay = dayOfMonth === -1 ? -1 : Math.min(Math.max(dayOfMonth, 1), 31);
  const nextMonthIdx = d.getUTCMonth() + interval;
  const date = new Date(Date.UTC(d.getUTCFullYear(), nextMonthIdx, 1));
  const lastDay = daysInMonth(date.getUTCFullYear(), date.getUTCMonth());
  const day = targetDay === -1 ? lastDay : Math.min(targetDay, lastDay);
  date.setUTCDate(day);
  return dateToIso(date);
}

/** Следующая дата повтора строго после `from` (реплика логики v1.4.0 + v2-поля). */
export function nextOccurrence(rule: Pick<RecurringRule, "frequency" | "interval" | "daysOfWeek" | "dayOfMonth">, from: string): string {
  switch (rule.frequency) {
    case "daily":
      return addDays(from, Math.max(1, rule.interval));
    case "weekly": {
      const days = rule.daysOfWeek && rule.daysOfWeek.length ? [...rule.daysOfWeek].sort((a, b) => a - b) : null;
      if (!days) return addDays(from, 7 * Math.max(1, rule.interval));
      for (let i = 1; i <= 7 * Math.max(1, rule.interval); i++) {
        const cand = addDays(from, i);
        const wd = isoWeekday(cand);
        if (days.includes(wd)) return cand;
      }
      return addDays(from, 7);
    }
    case "monthly":
      return nextMonthly(from, rule.dayOfMonth ?? Number(from.slice(8, 10)), Math.max(1, rule.interval));
    case "yearly": {
      const d = isoToDate(from);
      const y = d.getUTCFullYear() + Math.max(1, rule.interval);
      const lastDay = daysInMonth(y, d.getUTCMonth());
      const day = Math.min(d.getUTCDate(), lastDay);
      return dateToIso(new Date(Date.UTC(y, d.getUTCMonth(), day)));
    }
  }
}

/** ISO-день недели (1=Пн .. 7=Вс). */
export function isoWeekday(iso: string): number {
  const wd = isoToDate(iso).getUTCDay();
  return wd === 0 ? 7 : wd;
}

/**
 * Даты к применению: (lastAppliedDate, today] либо [startDate, today],
 * если правило ещё ни разу не применялось.
 */
export function dueDates(rule: RecurringRule, today: string, cap = 200): string[] {
  const dates: string[] = [];
  let cursor = rule.lastAppliedDate ? nextOccurrence(rule, rule.lastAppliedDate) : rule.startDate;
  let guard = 0;
  while (cursor <= today && dates.length < cap && guard < cap * 2) {
    if (!rule.skippedDates.includes(cursor)) dates.push(cursor);
    cursor = nextOccurrence(rule, cursor);
    guard++;
  }
  return dates;
}
