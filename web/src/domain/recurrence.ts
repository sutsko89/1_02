/**
 * Повторяющиеся операции (RecurringRule v2). Семантика v1.4.0 сохранена:
 * приложение при каждом запуске создаёт все пропущенные операции до
 * сегодняшнего дня. Детерминированные ID `rec:<ruleId>:<date>` делают
 * процесс идемпотентным (повторный запуск не создаёт дубликаты).
 */
import { RecurringRule } from "@/db/schema";
import { localTodayIso } from "./format";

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

/**
 * Сегодняшняя дата — ЛОКАЛЬНЫЙ календарный день (v1.5.1: во Владивостоке
 * (UTC+10) UTC-вариант до 10:00 утра давал «вчерашний» день — автоплатежи
 * создавались за завтра/вчера).
 */
export function todayIso(): string {
  return localTodayIso();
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
export function nextOccurrence(
  rule: Pick<RecurringRule, "frequency" | "interval" | "daysOfWeek" | "dayOfMonth" | "startDate">,
  from: string,
): string {
  switch (rule.frequency) {
    case "daily":
      return addDays(from, Math.max(1, rule.interval));
    case "weekly": {
      // weekly + daysOfWeek: шаг interval — это НЕДЕЛИ, а не дни. `from` — прошлый
      // повтор (его неделя активна). Сначала — поздний выбранный день той же
      // активной недели; если таких нет — первая выбранная дата через interval
      // недель. (Раньше цикл i = 1..7*interval возвращал ближайший выбранный
      // день, игнорируя шаг: «раз в 2 недели» превращалось в «каждую неделю».)
      const days = rule.daysOfWeek && rule.daysOfWeek.length ? [...rule.daysOfWeek].sort((a, b) => a - b) : null;
      if (!days) return addDays(from, 7 * Math.max(1, rule.interval));
      const wdFrom = isoWeekday(from);
      for (const d of days) {
        if (d > wdFrom) return addDays(from, d - wdFrom);
      }
      const nextActiveMonday = addDays(from, 1 - wdFrom + 7 * Math.max(1, rule.interval));
      return addDays(nextActiveMonday, days[0] - 1);
    }
    case "monthly":
      return nextMonthly(from, rule.dayOfMonth ?? Number(from.slice(8, 10)), Math.max(1, rule.interval));
    case "yearly": {
      // T1.4.1: юбилей — MM-DD из startDate (не от последней даты):
      // 29 февраля → 28 февраля в невисокосный год.
      const start = isoToDate(rule.startDate);
      const y = isoToDate(from).getUTCFullYear() + Math.max(1, rule.interval);
      const lastDay = daysInMonth(y, start.getUTCMonth());
      const day = Math.min(start.getUTCDate(), lastDay);
      return dateToIso(new Date(Date.UTC(y, start.getUTCMonth(), day)));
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
 *
 * v1.5.1 (P1): правило с endDate не создаёт операции после даты окончания —
 * раньше endDate игнорировался, и «завершённые» правила продолжали заливать
 * пропущенные даты (до капа 200).
 */
export function dueDates(rule: RecurringRule, today: string, cap = 200): string[] {
  const dates: string[] = [];
  let cursor = rule.lastAppliedDate ? nextOccurrence(rule, rule.lastAppliedDate) : rule.startDate;
  let guard = 0;
  while (cursor <= today && dates.length < cap && guard < cap * 2) {
    if (rule.endDate && cursor > rule.endDate) break;
    if (!rule.skippedDates.includes(cursor)) dates.push(cursor);
    cursor = nextOccurrence(rule, cursor);
    guard++;
  }
  return dates;
}
