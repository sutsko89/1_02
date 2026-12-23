package site.zai_ai.kaznachei_si8l.twa;

import org.json.JSONObject;

/**
 * T4.3 (v2.0.0): суточный пересчёт Android-виджета «Свободно сегодня» —
 * ЧИСТЫЕ функции для JVM-тестов (gradle :app:testDebugUnitTest).
 *
 * Правила ТЗ T4.3.3 (с поправкой B2 v2.0.1):
 *  - остаток берётся из снимка КАК ЕСТЬ: freeToSpendMinor уже вычел
 *    remainingPlanned за (snapshotDate..periodEnd] на момент снимка;
 *    повторное вычитание scheduled (snapshotDate..today] было двойным
 *    учётом и убрано — пересчитываются только daysLeft/safePerDay;
 *  - daysLeft = max(1, diffCalendarDays(today, periodEndDate) + 1);
 *  - safePerDay = floor(remaining / daysLeft);
 *  - today > periodEndDate — период истёк («Откройте для нового периода»);
 *  - v2.1.0 (C21): снимок старше 1 СУТОК — «данные от DD MMM» (раньше 48 ч —
 *    вчерашний снимок выглядел «свежим» без даты);
 *  - hideAmounts — «•••» вместо сумм (проверяется в WidgetUpdater).
 *
 * Без java.time (minSdk 24): календарная разница через java.util.Calendar
 * в UTC; ISO-даты "YYYY-MM-DD" сравниваются лексикографически.
 */
public final class WidgetMath {

    private WidgetMath() {
    }

    /** Дней до конца периода ВКЛЮЧАЯ сегодня: max(1, diff + 1). */
    public static int daysLeft(String periodEndDate, String today) {
        return Math.max(1, diffCalendarDays(today, periodEndDate) + 1);
    }

    /** Сколько можно тратить в день: floor(remaining / daysLeft). */
    public static long safePerDay(long remainingMinor, int daysLeft) {
        if (daysLeft <= 0) return remainingMinor;
        return Math.floorDiv(remainingMinor, daysLeft);
    }

    /** today строго позже конца периода — расчётный период истёк. */
    public static boolean periodExpired(String periodEndDate, String today) {
        if (periodEndDate == null || today == null) return false;
        return today.compareTo(periodEndDate) > 0;
    }

    /** Снимок старше 1 суток (вчерашний и более — v2.1.0 C21, было 48 ч / >= 2 дат). */
    public static boolean stale(String snapshotDate, String today) {
        if (snapshotDate == null || today == null) return true;
        return diffCalendarDays(snapshotDate, today) >= 1;
    }

    /** Календарная разница (to − from) в днях, без java.time (minSdk 24). */
    public static int diffCalendarDays(String fromIso, String toIso) {
        long from = dayMillis(fromIso);
        long to = dayMillis(toIso);
        return (int) Math.round((to - from) / 86400000.0);
    }

    private static long dayMillis(String iso) {
        if (iso == null) return 0;
        String[] parts = iso.split("-");
        if (parts.length != 3) return 0;
        try {
            java.util.Calendar cal = java.util.Calendar.getInstance(java.util.TimeZone.getTimeZone("UTC"));
            cal.clear();
            cal.set(
                    Integer.parseInt(parts[0].trim()),
                    Integer.parseInt(parts[1].trim()) - 1,
                    Integer.parseInt(parts[2].trim()),
                    12, 0, 0);
            return cal.getTimeInMillis();
        } catch (NumberFormatException e) {
            return 0;
        }
    }
}
