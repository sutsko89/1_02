package site.zai_ai.kaznachei_si8l.twa;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

/**
 * v2.0.0 (T4.3.3): суточный пересчёт виджета — чистые функции WidgetMath.
 */
public class WidgetMathTest {

    private static JSONArray scheduled(String... datesAndAmounts) {
        JSONArray arr = new JSONArray();
        for (int i = 0; i + 1 < datesAndAmounts.length; i += 2) {
            JSONObject o = new JSONObject();
            try {
                o.put("date", datesAndAmounts[i]);
                o.put("amountMinor", Long.parseLong(datesAndAmounts[i + 1]));
            } catch (Exception e) {
                throw new RuntimeException(e);
            }
            arr.put(o);
        }
        return arr;
    }

    @Test
    public void scheduledBetween_subtractsOnlyDatesAfterSnapshotUpToToday() {
        // (snapshotDate..today]: снимок 2026-12-20, сегодня 2026-12-23.
        JSONArray s = scheduled("2026-12-20", "5000", "2026-12-21", "10000", "2026-12-23", "7000", "2026-12-24", "3000");
        assertEquals(17000L, WidgetMath.scheduledBetween(s, "2026-12-20", "2026-12-23"));
    }

    @Test
    public void scheduledBetween_emptyAndNull() {
        assertEquals(0L, WidgetMath.scheduledBetween(null, "2026-12-20", "2026-12-23"));
        assertEquals(0L, WidgetMath.scheduledBetween(new JSONArray(), "2026-12-20", "2026-12-23"));
    }

    @Test
    public void remaining_and_safePerDay() {
        long remaining = WidgetMath.remaining(35000, 5000);
        assertEquals(30000L, remaining);
        // 30000 / 9 дней → 3333 в день
        assertEquals(3333L, WidgetMath.safePerDay(remaining, WidgetMath.daysLeft("2026-12-31", "2026-12-23")));
        // Отрицательный остаток — отрицательный safePerDay (перерасход виден)
        assertEquals(-1000L, WidgetMath.safePerDay(-3000, 3));
        // daysLeft <= 0 — защита
        assertEquals(5000L, WidgetMath.safePerDay(5000, 0));
    }

    @Test
    public void daysLeft_includesToday_andNeverBelowOne() {
        assertEquals(9, WidgetMath.daysLeft("2026-12-31", "2026-12-23"));
        assertEquals(1, WidgetMath.daysLeft("2026-12-23", "2026-12-23"));
        assertEquals(1, WidgetMath.daysLeft("2026-12-20", "2026-12-23"));
    }

    @Test
    public void periodExpired_matchesSpec() {
        assertTrue(WidgetMath.periodExpired("2027-01-09", "2027-01-10"));
        assertFalse(WidgetMath.periodExpired("2027-01-09", "2027-01-09"));
        assertFalse(WidgetMath.periodExpired("2027-01-09", "2027-01-01"));
    }

    @Test
    public void stale_afterTwoDays() {
        assertFalse(WidgetMath.stale("2026-12-23", "2026-12-23")); // сегодня — свежий снимок
        assertFalse(WidgetMath.stale("2026-12-22", "2026-12-23")); // 1 день назад — ещё свежий
        assertTrue(WidgetMath.stale("2026-12-21", "2026-12-23"));  // 2 дня (48 ч) — устарел
        assertTrue(WidgetMath.stale("2026-12-20", "2026-12-23"));
    }

    @Test
    public void diffCalendarDays_crossMonth() {
        assertEquals(8, WidgetMath.diffCalendarDays("2026-12-23", "2026-12-31"));
        assertEquals(31, WidgetMath.diffCalendarDays("2026-11-30", "2026-12-31"));
        assertEquals(-8, WidgetMath.diffCalendarDays("2026-12-31", "2026-12-23"));
    }
}
