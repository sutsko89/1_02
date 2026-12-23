package site.zai_ai.kaznachei_si8l.twa;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

import java.util.List;

/**
 * v2.0.0 (T4.2): разбор ReminderState и фильтрация upcomingRecurring —
 * tombstones/паузированные правила web не присылает, нативная сторона
 * выбирает платежи РОВНО на дату.
 */
public class ReminderStateTest {

    private static String stateJson() {
        try {
            JSONObject upcoming = new JSONObject()
                    .put("ruleId", "r1")
                    .put("title", "Аренда")
                    .put("amountFormatted", "50 000 ₽")
                    .put("dueDate", "2026-12-25");
            JSONObject upcoming2 = new JSONObject()
                    .put("ruleId", "r2")
                    .put("title", "Интернет")
                    .put("amountFormatted", "700 ₽")
                    .put("dueDate", "2026-12-26");
            return new JSONObject()
                    .put("v", 1)
                    .put("lastTransactionDate", "2026-12-23")
                    .put("eveningEnabled", true)
                    .put("eveningTime", "21:00")
                    .put("recurringEnabled", false)
                    .put("recurringTime", "10:00")
                    .put("hideAmounts", true)
                    .put("upcomingRecurring", new org.json.JSONArray().put(upcoming).put(upcoming2))
                    .toString();
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    @Test
    public void parse_mapsAllFields() {
        ReminderState state = ReminderState.parse(stateJson());
        assertEquals("2026-12-23", state.lastTransactionDate);
        assertTrue(state.eveningEnabled);
        assertEquals("21:00", state.eveningTime);
        assertFalse(state.recurringEnabled);
        assertEquals("10:00", state.recurringTime);
        assertTrue(state.hideAmounts);
        assertEquals(2, state.upcomingRecurring.size());
        assertEquals("Аренда", state.upcomingRecurring.get(0).title);
    }

    @Test
    public void parse_defaultsForMissingFields() {
        ReminderState state = ReminderState.parse("{}");
        assertNull(state.lastTransactionDate);
        assertFalse(state.eveningEnabled);
        assertEquals("21:00", state.eveningTime);
        assertTrue(state.upcomingRecurring.isEmpty());
    }

    @Test
    public void parse_jsonNullLastTransactionDate_isNullNotString() {
        // v2.0.1: web присылает lastTransactionDate: null (операций ещё нет).
        // Раньше optString возвращал литеральную строку "null" — вечернее
        // напоминание сравнивало today.equals("null") и не совпадало никогда.
        ReminderState state = ReminderState.parse(
                "{\"v\":1,\"lastTransactionDate\":null,\"eveningEnabled\":true}");
        assertNull(state.lastTransactionDate);
        assertTrue(state.eveningEnabled);
    }

    @Test
    public void dueOn_returnsOnlyTodayPayments() {
        ReminderState state = ReminderState.parse(stateJson());
        List<ReminderState.UpcomingItem> due = state.dueOn("2026-12-25");
        assertEquals(1, due.size());
        assertEquals("r1", due.get(0).ruleId);
        assertTrue(state.dueOn("2026-12-24").isEmpty());
        assertTrue(state.dueOn(null).isEmpty());
    }
}
