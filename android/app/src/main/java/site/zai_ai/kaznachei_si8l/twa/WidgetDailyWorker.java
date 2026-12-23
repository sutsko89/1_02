package site.zai_ai.kaznachei_si8l.twa;

import android.content.Context;

import androidx.annotation.NonNull;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

/**
 * T4.3.3 (v2.0.0): суточный пересчёт виджета (~00:05 WorkManager): вычитает
 * запланированные платежи за (snapshotDate..today], пересчитывает
 * daysLeft/safePerDay, «Откройте для нового периода», «данные от DD MMM»,
 «•••» при hideAmounts (см. WidgetUpdater/WidgetMath — JVM-тесты).
 */
public class WidgetDailyWorker extends Worker {

    public WidgetDailyWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    @NonNull
    @Override
    public Result doWork() {
        WidgetUpdater.recalcAndUpdate(getApplicationContext());
        return Result.success();
    }
}
