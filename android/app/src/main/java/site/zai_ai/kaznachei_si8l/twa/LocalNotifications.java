package site.zai_ai.kaznachei_si8l.twa;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;

/**
 * T4.2 (v2.0.0): локальные уведомления — каналы СТРОГО под
 * {@code if (Build.VERSION.SDK_INT >= 26)} (API 24–25 создаются системные
 * каналы по умолчанию). Разрешение POST_NOTIFICATIONS (API 33+) запрашивается
 * только при включении ПЕРВОГО тумблера уведомлений (мост
 * ensureNotificationsPermission), а не при старте.
 */
public final class LocalNotifications {

    private LocalNotifications() {
    }

    public static final String CHANNEL_BUDGET = "budget_alerts";
    public static final String CHANNEL_RECURRING = "recurring_reminders";
    public static final String CHANNEL_EVENING = "evening_reminder";

    public static void ensureChannels(Context context) {
        if (Build.VERSION.SDK_INT < 26) return; // T0.2: каналы только с API 26
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm == null) return;
        nm.createNotificationChannel(new NotificationChannel(
                CHANNEL_BUDGET, "Пороги бюджета", NotificationManager.IMPORTANCE_HIGH));
        nm.createNotificationChannel(new NotificationChannel(
                CHANNEL_RECURRING, "Регулярные платежи", NotificationManager.IMPORTANCE_DEFAULT));
        nm.createNotificationChannel(new NotificationChannel(
                CHANNEL_EVENING, "Вечернее напоминание", NotificationManager.IMPORTANCE_DEFAULT));
    }

    /** Разрешение POST_NOTIFICATIONS (API 33+); ниже — всегда разрешено. */
    public static boolean canPost(Context context) {
        if (Build.VERSION.SDK_INT < 33) return true;
        return ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED;
    }

    /** Публикация уведомления; при hideAmounts web передаёт текст уже без сумм. */
    public static void show(Context context, String channelId, int id, String title, String body, String deepLinkType) {
        if (!canPost(context)) return;
        ensureChannels(context);
        Intent launch = new Intent(context, MainActivity.class);
        launch.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (deepLinkType != null && !deepLinkType.isEmpty()) {
            launch.putExtra(MainActivity.EXTRA_DEEP_LINK_TYPE, deepLinkType);
        }
        PendingIntent pi = PendingIntent.getActivity(
                context,
                id,
                launch,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new NotificationCompat.Builder(context, channelId)
                .setSmallIcon(android.R.drawable.ic_menu_myplaces)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setAutoCancel(true)
                .setContentIntent(pi)
                .build();
        NotificationManagerCompat.from(context).notify(id, notification);
    }
}
