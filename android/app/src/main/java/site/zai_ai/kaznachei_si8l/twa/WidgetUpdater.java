package site.zai_ai.kaznachei_si8l.twa;

import android.app.PendingIntent;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.widget.RemoteViews;

import android.appwidget.AppWidgetManager;

import org.json.JSONObject;

/**
 * T4.3 (v2.0.0): рендер Android-виджета «Свободно сегодня» (4×1 / 2×2).
 * Web присылает снимок WidgetState (bridge.updateWidgetData) после старта,
 * мутаций, смены hideAmounts и синка; здесь — хранение в SharedPreferences,
 * суточный пересчёт через WidgetMath и отрисовка RemoteViews:
 *  - «Свободно сегодня» (freeToSpendMinor из снимка как есть: remainingPlanned
 *    до конца периода уже вычтен в overview.freeToSpend — B2 v2.0.1,
 *    без повторного вычитания наступивших scheduled);
 *  - «Остаток бюджета» (≈ safePerDay/день + метка источника);
 *  - кнопка «+» → kaznachei://add?type=expense;
 *  - метка актуальности («обновлено сегодня» / «данные от DD MMM» при > 48 ч);
 *  - today > periodEndDate → «Откройте для нового периода»;
 *  - hideAmounts → «•••» вместо всех сумм.
 */
public final class WidgetUpdater {

    private WidgetUpdater() {
    }

    public static final String WIDGET_PREFS = "kaznachei_widget";
    public static final String KEY_STATE = "widget_state";

    private static final String[] RU_MONTHS_SHORT = {
            "янв", "фев", "мар", "апр", "май", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"};

    /** Сохранение снимка и немедленная перерисовка (вызывается из моста). */
    public static void storeAndRender(Context context, String json) {
        widgetPrefs(context).edit().putString(KEY_STATE, json).apply();
        render(context, todayIso());
    }

    /**
     * v2.1.0 (A9): сброс виджета при «Удалить все данные» — снимок стирается,
     * суточная задача WORK_WIDGET отменяется, виджет перерисовывается пустым.
     */
    public static void clearAndRender(Context context) {
        widgetPrefs(context).edit().remove(KEY_STATE).apply();
        try {
            androidx.work.WorkManager.getInstance(context)
                    .cancelUniqueWork(ReminderScheduler.WORK_WIDGET);
        } catch (Exception ignored) {
            // WorkManager недоступен (тесты) — сброс снимка уже выполнен
        }
        render(context, todayIso());
    }

    /** Суточный пересчёт (WidgetDailyWorker ~00:05 / onUpdate виджета). */
    public static void recalcAndUpdate(Context context) {
        render(context, todayIso());
    }

    private static SharedPreferences widgetPrefs(Context context) {
        return context.getSharedPreferences(WIDGET_PREFS, Context.MODE_PRIVATE);
    }

    private static void render(Context context, String today) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_4x1);
        String json = widgetPrefs(context).getString(KEY_STATE, null);
        String meta;
        String amount;
        if (json == null) {
            amount = context.getString(R.string.widget_no_data);
            meta = "Свободно сегодня";
            views.setTextViewText(R.id.widget_title, "Казначей");
        } else {
            try {
                JSONObject o = new JSONObject(json);
                boolean hideAmounts = o.optBoolean("hideAmounts", false);
                String snapshotDate = o.optString("snapshotDate", "");
                String periodEndDate = o.optString("periodEndDate", "");
                String symbol = o.optString("currencySymbol", "");
                String sourceLabel = o.optString("sourceLabel", "");
                long free = o.optLong("freeToSpendMinor", 0);
                views.setTextViewText(R.id.widget_title, "Свободно сегодня");
                if (WidgetMath.periodExpired(periodEndDate, today)) {
                    // T4.3.3: период истёк — приглашение открыть приложение.
                    amount = context.getString(R.string.widget_period_expired);
                    meta = "Расчётный период закончился";
                } else {
                    // B2 (v2.0.1): остаток берём из снимка КАК ЕСТЬ. freeToSpendMinor
                    // уже вычел remainingPlanned за (snapshotDate..periodEnd] на момент
                    // снимка (overview.freeToSpend); прежнее вычитание
                    // scheduledBetween(snapshotDate..today] считало те же платежи
                    // ВТОРОЙ раз и занижало «свободно». Наступившие платежи уже
                    // учтены в следующем снимке web (после автоплатежа и мутаций).
                    // Пересчитываем только daysLeft/safePerDay на остаток периода.
                    long remaining = free;
                    int daysLeft = WidgetMath.daysLeft(periodEndDate, today);
                    long perDay = WidgetMath.safePerDay(remaining, daysLeft);
                    amount = hideAmounts
                            ? "•••"
                            : WidgetUpdater.formatMinor(remaining) + " " + symbol;
                    meta = hideAmounts
                            ? "лимит скрыт"
                            : (sourceLabel.isEmpty() ? "" : sourceLabel + " · ")
                                    + "≈" + WidgetUpdater.formatMinor(perDay) + " " + symbol + "/день";
                }
                // Метка актуальности (T4.3.3): свежий снимок vs старше 48 ч.
                meta = meta + freshnessSuffix(snapshotDate, today);
            } catch (Exception e) {
                amount = context.getString(R.string.widget_no_data);
                meta = "Свободно сегодня";
            }
        }
        views.setTextViewText(R.id.widget_amount, amount);
        views.setTextViewText(R.id.widget_meta, meta);

        // Кнопка «+» → deep link kaznachei://add?type=expense (T4.3.1).
        Intent add = new Intent(Intent.ACTION_VIEW, Uri.parse("kaznachei://add?type=expense"),
                context, MainActivity.class);
        add.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        views.setOnClickPendingIntent(R.id.widget_add,
                PendingIntent.getActivity(context, 1001, add,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE));
        // Тап по карточке — открыть приложение.
        Intent open = new Intent(context, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        views.setOnClickPendingIntent(R.id.widget_root,
                PendingIntent.getActivity(context, 1002, open,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE));

        AppWidgetManager.getInstance(context).updateAppWidget(
                new ComponentName(context, KaznacheiWidgetProvider.class), views);
    }

    /** Метка актуальности: « · обновлено сегодня» или « · данные от DD MMM» (старше 48 ч). */
    static String freshnessSuffix(String snapshotDate, String today) {
        if (snapshotDate == null || snapshotDate.isEmpty()) return "";
        if (snapshotDate.equals(today)) return " · обновлено сегодня";
        if (WidgetMath.stale(snapshotDate, today)) {
            String[] parts = snapshotDate.split("-");
            if (parts.length == 3) {
                try {
                    int day = Integer.parseInt(parts[2]);
                    int month = Integer.parseInt(parts[1]);
                    if (month >= 1 && month <= 12) {
                        return " · данные от " + day + " " + RU_MONTHS_SHORT[month - 1];
                    }
                } catch (NumberFormatException ignored) {
                    // некорректная дата — без метки
                }
            }
            return " · данные устарели";
        }
        return " · данные от " + snapshotDate;
    }

    /** 12340 → "123" (виджет показывает целые — минорные / 100).
     *  v2.1.1: усечение К НУЛЮ (minor / 100), а не floorDiv: −50 копеек — это
     *  «0», а не «−1» (floorDiv(-50, 100) = −1 показывал ложный долг). */
    static String formatMinor(long minor) {
        long major = minor / 100;
        String digits = Long.toString(Math.abs(major));
        StringBuilder grouped = new StringBuilder();
        for (int i = 0; i < digits.length(); i++) {
            if (i > 0 && (digits.length() - i) % 3 == 0) grouped.append('\u00A0');
            grouped.append(digits.charAt(i));
        }
        return (major < 0 ? "−" : "") + grouped;
    }

    /** Локальный день "YYYY-MM-DD" (без java.time, minSdk 24). */
    public static String todayIso() {
        java.util.Calendar cal = java.util.Calendar.getInstance();
        int y = cal.get(java.util.Calendar.YEAR);
        int m = cal.get(java.util.Calendar.MONTH) + 1;
        int d = cal.get(java.util.Calendar.DAY_OF_MONTH);
        return y + "-" + (m < 10 ? "0" : "") + m + "-" + (d < 10 ? "0" : "") + d;
    }
}
