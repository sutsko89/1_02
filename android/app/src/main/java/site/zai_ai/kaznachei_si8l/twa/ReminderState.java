package site.zai_ai.kaznachei_si8l.twa;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * T4.2 (v2.0.0): снимок ReminderState — LocalDeviceSettings → мост
 * (bridge.syncReminderState(json)) → SharedPreferences → WorkManager.
 *
 * Web (domain/notifications.ts) сам фильтрует tombstones и паузированные
 * правила — здесь разбор JSON и выборка платежей на дату (JVM-тесты:
 * ReminderStateTest — фильтрация upcomingRecurring).
 */
public final class ReminderState {

    public final String lastTransactionDate;
    public final boolean eveningEnabled;
    public final String eveningTime;
    public final boolean recurringEnabled;
    public final String recurringTime;
    public final boolean hideAmounts;
    public final List<UpcomingItem> upcomingRecurring;

    public static final class UpcomingItem {
        public final String ruleId;
        public final String title;
        public final String amountFormatted;
        public final String dueDate;

        UpcomingItem(String ruleId, String title, String amountFormatted, String dueDate) {
            this.ruleId = ruleId;
            this.title = title;
            this.amountFormatted = amountFormatted;
            this.dueDate = dueDate;
        }
    }

    private ReminderState(String lastTransactionDate, boolean eveningEnabled, String eveningTime,
                          boolean recurringEnabled, String recurringTime, boolean hideAmounts,
                          List<UpcomingItem> upcomingRecurring) {
        this.lastTransactionDate = lastTransactionDate;
        this.eveningEnabled = eveningEnabled;
        this.eveningTime = eveningTime;
        this.recurringEnabled = recurringEnabled;
        this.recurringTime = recurringTime;
        this.hideAmounts = hideAmounts;
        this.upcomingRecurring = upcomingRecurring;
    }

    public static ReminderState parse(String json) {
        // Битый/пустой JSON → пустое состояние (нативная сторона отменит задачи
        // и не уведомит — напоминания не критичны для данных).
        try {
            JSONObject o = new JSONObject(json);
            List<UpcomingItem> upcoming = new ArrayList<>();
            JSONArray arr = o.optJSONArray("upcomingRecurring");
            if (arr != null) {
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject item = arr.optJSONObject(i);
                    if (item == null) continue;
                    upcoming.add(new UpcomingItem(
                            item.optString("ruleId", ""),
                            item.optString("title", ""),
                            item.optString("amountFormatted", ""),
                            item.optString("dueDate", "")));
                }
            }
            return new ReminderState(
                    // v2.0.1: JSON null нельзя читать optString — org.json вернул бы
                    // строку "null" вместо null-значения (вечернее напоминание
                    // сравнивало today.equals("null") и никогда не совпадало).
                    o.isNull("lastTransactionDate") ? null : o.optString("lastTransactionDate"),
                    o.optBoolean("eveningEnabled", false),
                    o.optString("eveningTime", "21:00"),
                    o.optBoolean("recurringEnabled", false),
                    o.optString("recurringTime", "10:00"),
                    o.optBoolean("hideAmounts", false),
                    upcoming);
        } catch (Exception e) {
            return new ReminderState(null, false, "21:00", false, "10:00", false, new ArrayList<UpcomingItem>());
        }
    }

    /** Платежи с датой РОВНО today (для напоминания в recurringTime). */
    public List<UpcomingItem> dueOn(String todayIso) {
        List<UpcomingItem> out = new ArrayList<>();
        if (todayIso == null) return out;
        for (UpcomingItem item : upcomingRecurring) {
            if (todayIso.equals(item.dueDate)) out.add(item);
        }
        return out;
    }
}
