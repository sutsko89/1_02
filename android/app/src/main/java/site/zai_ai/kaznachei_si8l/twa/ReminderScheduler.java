package site.zai_ai.kaznachei_si8l.twa;

import android.content.Context;

import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;

import java.util.Calendar;
import java.util.concurrent.TimeUnit;

/**
 * T4.2 (v2.0.0): расписание WorkManager по снимку ReminderState.
 *  - eveningEnabled → периодическая задача 24 ч с initialDelay до eveningTime;
 *  - recurringEnabled → периодическая задача 24 ч с initialDelay до recurringTime;
 *  - выключенный тумблер → cancelUniqueWork (отмена задач при выключении);
 *  - суточный пересчёт виджета (~00:05) планируется всегда — дешёвая задача.
 * POST_NOTIFICATIONS/каналы — в LocalNotifications (T0.2 ветвления API).
 */
public final class ReminderScheduler {

    private ReminderScheduler() {
    }

    public static final String PREFS = "kaznachei_reminders";
    public static final String KEY_STATE = "reminder_state";
    public static final String WORK_EVENING = "kaznachei-evening";
    public static final String WORK_RECURRING = "kaznachei-recurring";
    public static final String WORK_WIDGET = "kaznachei-widget-daily";

    /** Сохранение снимка и переустановка задач (или отмена при выключенных тумблерах). */
    public static void apply(Context context, String stateJson) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .edit().putString(KEY_STATE, stateJson).apply();
        LocalNotifications.ensureChannels(context);
        ReminderState state = ReminderState.parse(stateJson);
        WorkManager wm = WorkManager.getInstance(context);
        if (state.eveningEnabled) {
            wm.enqueueUniquePeriodicWork(WORK_EVENING, ExistingPeriodicWorkPolicy.UPDATE,
                    new PeriodicWorkRequest.Builder(EveningReminderWorker.class, 24, TimeUnit.HOURS)
                            .setInitialDelay(initialDelayMs(state.eveningTime), TimeUnit.MILLISECONDS)
                            .build());
        } else {
            wm.cancelUniqueWork(WORK_EVENING);
        }
        if (state.recurringEnabled) {
            wm.enqueueUniquePeriodicWork(WORK_RECURRING, ExistingPeriodicWorkPolicy.UPDATE,
                    new PeriodicWorkRequest.Builder(RecurringReminderWorker.class, 24, TimeUnit.HOURS)
                            .setInitialDelay(initialDelayMs(state.recurringTime), TimeUnit.MILLISECONDS)
                            .build());
        } else {
            wm.cancelUniqueWork(WORK_RECURRING);
        }
        // Суточный пересчёт виджета ~00:05 (T4.3.3) — всегда, задача лёгкая.
        wm.enqueueUniquePeriodicWork(WORK_WIDGET, ExistingPeriodicWorkPolicy.UPDATE,
                new PeriodicWorkRequest.Builder(WidgetDailyWorker.class, 24, TimeUnit.HOURS)
                        .setInitialDelay(initialDelayMs("00:05"), TimeUnit.MILLISECONDS)
                        .build());
    }

    /** Отмена всех задач (сброс состояния синхронизации уведомлений). */
    public static void cancelAll(Context context) {
        WorkManager wm = WorkManager.getInstance(context);
        wm.cancelUniqueWork(WORK_EVENING);
        wm.cancelUniqueWork(WORK_RECURRING);
        wm.cancelUniqueWork(WORK_WIDGET);
    }

    public static ReminderState loadState(Context context) {
        String json = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .getString(KEY_STATE, null);
        return json == null ? null : ReminderState.parse(json);
    }

    /** Мс до ближайшего наступления HH:MM (для initialDelay). */
    static long initialDelayMs(String hhmm) {
        return initialDelayMs(hhmm, Calendar.getInstance());
    }

    static long initialDelayMs(String hhmm, Calendar now) {
        int hour = 0;
        int minute = 0;
        String[] parts = hhmm == null ? new String[0] : hhmm.split(":");
        try {
            if (parts.length == 2) {
                hour = Integer.parseInt(parts[0].trim());
                minute = Integer.parseInt(parts[1].trim());
            }
        } catch (NumberFormatException ignored) {
            // некорректное время — 00:00
        }
        Calendar target = (Calendar) now.clone();
        target.set(Calendar.HOUR_OF_DAY, hour);
        target.set(Calendar.MINUTE, minute);
        target.set(Calendar.SECOND, 0);
        target.set(Calendar.MILLISECOND, 0);
        if (!target.after(now)) {
            target.add(Calendar.DAY_OF_YEAR, 1);
        }
        return target.getTimeInMillis() - now.getTimeInMillis();
    }
}
