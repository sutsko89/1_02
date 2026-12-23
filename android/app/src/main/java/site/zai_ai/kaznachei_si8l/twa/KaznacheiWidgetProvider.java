package site.zai_ai.kaznachei_si8l.twa;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;

/**
 * T4.3 (v2.0.0): AppWidgetProvider «Свободно сегодня» (4×1, ресайз до 2×2).
 * Лёгкий: только пересчёт/перерисовка из сохранённого WidgetState — без БД и
 * без сети (WorkManager не видит IndexedDB — данные приходят через мост).
 */
public class KaznacheiWidgetProvider extends AppWidgetProvider {

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] appWidgetIds) {
        WidgetUpdater.recalcAndUpdate(context);
    }

    @Override
    public void onEnabled(Context context) {
        WidgetUpdater.recalcAndUpdate(context);
    }
}
