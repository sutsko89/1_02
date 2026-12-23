package site.zai_ai.kaznachei_si8l.twa;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/**
 * v2.0.0 (T4.3.3): суточный пересчёт виджета — чистые функции WidgetMath.
 * B2 (v2.0.1): scheduledBetween/remaining удалены — остаток виджета берётся
 * из снимка как есть (без двойного вычета запланированных), см. freeToSpendAsIs.
 */
public class WidgetMathTest {

    @Test
    public void freeToSpendAsIs_withoutResubtraction() {
        // B2 (v2.0.1): freeToSpendMinor УЖЕ вычел remainingPlanned
        // (snapshotDate..periodEnd] на момент снимка — нативный пересчёт
        // НЕ вычитает scheduled повторно. Остаток 35000 на 9 дней → 3888/день.
        long remaining = 35000; // как в снимке WidgetState, без вычитаний
        assertEquals(9, WidgetMath.daysLeft("2026-12-31", "2026-12-23"));
        assertEquals(3888L, WidgetMath.safePerDay(remaining, WidgetMath.daysLeft("2026-12-31", "2026-12-23")));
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
    public void stale_afterOneDay() {
        assertFalse(WidgetMath.stale("2026-12-23", "2026-12-23")); // сегодня — свежий снимок
        assertTrue(WidgetMath.stale("2026-12-22", "2026-12-23"));  // 1 день назад — уже с датой (C21, было 48 ч)
        assertTrue(WidgetMath.stale("2026-12-21", "2026-12-23"));  // 2 дня — устарел
        assertTrue(WidgetMath.stale("2026-12-20", "2026-12-23"));
    }

    @Test
    public void diffCalendarDays_crossMonth() {
        assertEquals(8, WidgetMath.diffCalendarDays("2026-12-23", "2026-12-31"));
        assertEquals(31, WidgetMath.diffCalendarDays("2026-11-30", "2026-12-31"));
        assertEquals(-8, WidgetMath.diffCalendarDays("2026-12-31", "2026-12-23"));
    }
}
