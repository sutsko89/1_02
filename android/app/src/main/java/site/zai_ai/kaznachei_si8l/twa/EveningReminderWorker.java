package site.zai_ai.kaznachei_si8l.twa;

import android.content.Context;

import androidx.annotation.NonNull;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

/**
 * T4.2 (v2.0.0): вечернее напоминание «запишите траты за день» — только если
 * тумблер включён и СЕГОДНЯ не было операций (lastTransactionDate != today).
 * При hideAmounts текст без сумм (web присылает ReminderState уже без сумм).
 */
public class EveningReminderWorker extends Worker {

    public EveningReminderWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    @NonNull
    @Override
    public Result doWork() {
        Context context = getApplicationContext();
        ReminderState state = ReminderScheduler.loadState(context);
        if (state == null || !state.eveningEnabled) return Result.success();
        String today = WidgetUpdater.todayIso();
        // Операции уже были сегодня — напоминание не нужно.
        if (today.equals(state.lastTransactionDate)) return Result.success();
        LocalNotifications.show(
                context,
                LocalNotifications.CHANNEL_EVENING,
                201,
                "Вечерняя проверка",
                "Запишите траты за день — не забудьте про наличные",
                "");
        return Result.success();
    }
}
