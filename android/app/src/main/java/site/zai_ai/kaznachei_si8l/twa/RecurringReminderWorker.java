package site.zai_ai.kaznachei_si8l.twa;

import android.content.Context;

import androidx.annotation.NonNull;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

import java.util.List;

/**
 * T4.2 (v2.0.0): напоминание о регулярных платежах на сегодня (recurringTime).
 * Платежи берутся из снимка ReminderState.upcomingRecurring (горизонт 30 дней,
 * tombstones/паузированные уже отфильтрованы web) — dueDate == today.
 */
public class RecurringReminderWorker extends Worker {

    public RecurringReminderWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    @NonNull
    @Override
    public Result doWork() {
        Context context = getApplicationContext();
        ReminderState state = ReminderScheduler.loadState(context);
        if (state == null || !state.recurringEnabled) return Result.success();
        List<ReminderState.UpcomingItem> due = state.dueOn(WidgetUpdater.todayIso());
        int id = 220;
        for (ReminderState.UpcomingItem item : due) {
            LocalNotifications.show(
                    context,
                    LocalNotifications.CHANNEL_RECURRING,
                    id++,
                    "Регулярный платёж сегодня",
                    item.title + (item.amountFormatted.isEmpty() ? "" : " — " + item.amountFormatted),
                    "");
        }
        return Result.success();
    }
}
