package site.zai_ai.kaznachei_si8l.twa;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * T4.3 (v2.0.0): суточный пересчёт Android-виджета «Свободно сегодня» —
 * ЧИСТЫЕ функции для JVM-тестов (gradle :app:testDebugUnitTest).
 *
 * Правила ТЗ T4.3.3:
 *  - ежедневно (~00:05 WorkManager) вычитаются запланированные регулярные
 *    платежи в интервале (snapshotDate..today];
 *  - daysLeft = max(1, diffCalendarDays(today, periodEndDate) + 1);
 *  - safePerDay = floor(remaining / daysLeft);
 *  - today > periodEndDate — период истёк («Откройте для нового периода»);
 *  - снимок старше 48 ч — «данные от DD MMM»;
 *  - hideAmounts — «•••» вместо сумм (проверяется в WidgetUpdater).
 *
 * Без java.time (minSdk 24): календарная разница через java.util.Calendar
 * в UTC; ISO-даты "YYYY-MM-DD" сравниваются лексикографически.
 */
public final class WidgetMath {

    private WidgetMath() {
    }

    /** Сумма запланированных платежей в (snapshotDate..today], минорные. */
    public static long scheduledBetween(JSONArray scheduled, String snapshotDate, String today) {
        long sum = 0;
        if (scheduled == null || snapshotDate == null || today == null) return 0;
        for (int i = 0; i < scheduled.length(); i++) {
            JSONObject item = scheduled.optJSONObject(i);
            if (item == null) continue;
            String date = item.optString("date", "");
            if (date.compareTo(snapshotDate) > 0 && date.compareTo(today) <= 0) {
                sum += item.optLong("amountMinor", 0);
            }
        }
        return sum;
    }

    /** Остаток: «свободно» минус уже наступившие запланированные платежи. */
    public static long remaining(long freeToSpendMinor, long consumedScheduled) {
        return freeToSpendMinor - consumedScheduled;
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

    /** Снимок старше 48 ч (две и более календарных даты назад). */
    public static boolean stale(String snapshotDate, String today) {
        if (snapshotDate == null || today == null) return true;
        return diffCalendarDays(snapshotDate, today) >= 2;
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
