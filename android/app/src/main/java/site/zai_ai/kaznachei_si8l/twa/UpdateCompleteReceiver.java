package site.zai_ai.kaznachei_si8l.twa;

import android.app.DownloadManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;

/**
 * Приёмник DOWNLOAD_COMPLETE (T0.2.4 / T0.3).
 *
 * Защита от поддельных broadcast (DoD T0.2: «am broadcast ... --el extra_download_id
 * 99999 НЕ открывает установщик»):
 *  1. EXTRA_DOWNLOAD_ID должен совпасть с pendingId из SharedPreferences — он
 *     генерируется DownloadManager только при нашем скачивании;
 *  2. pendingId сбрасывается СРАЗУ после первой проверки;
 *  3. запрашивается STATUS_SUCCESSFUL из DownloadManager;
 *  4. SHA-256 скачанного файла сверяется с expectedSha256 (T0.3.2) через
 *     MessageDigest.isEqual; при несовпадении файл удаляется и установщик
 *     НЕ запускается.
 */
public class UpdateCompleteReceiver extends BroadcastReceiver {

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !DownloadManager.ACTION_DOWNLOAD_COMPLETE.equals(intent.getAction())) {
            return;
        }
        long downloadId = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1L);
        SharedPreferences prefs = context.getSharedPreferences(KaznacheiBridge.PREFS, Context.MODE_PRIVATE);
        long pendingId = prefs.getLong(KaznacheiBridge.KEY_PENDING_ID, -1L);

        if (downloadId == -1L || pendingId == -1L || downloadId != pendingId) {
            return; // чужой или поддельный broadcast — игнорируем
        }
        String expectedSha = prefs.getString(KaznacheiBridge.KEY_PENDING_SHA, "");
        String version = prefs.getString(KaznacheiBridge.KEY_PENDING_VERSION, "");
        // T0.2.4: сброс СРАЗУ после первой проверки — все pending-ключи разом,
        // чтобы после завершения/сбоя обновления в SharedPreferences не оставалось
        // хвостов (раньше чистился только KEY_PENDING_ID).
        prefs.edit()
                .remove(KaznacheiBridge.KEY_PENDING_ID)
                .remove(KaznacheiBridge.KEY_PENDING_SHA)
                .remove(KaznacheiBridge.KEY_PENDING_VERSION)
                .remove(KaznacheiBridge.KEY_PENDING_NAME)
                .apply();

        DownloadManager dm = (DownloadManager) context.getSystemService(Context.DOWNLOAD_SERVICE);
        if (dm == null) return;

        Cursor cursor = dm.query(new DownloadManager.Query().setFilterById(downloadId));
        if (cursor == null) return;
        int status = DownloadManager.STATUS_FAILED;
        Uri fileUri = null;
        try {
            if (cursor.moveToFirst()) {
                int statusIdx = cursor.getColumnIndex(DownloadManager.COLUMN_STATUS);
                int uriIdx = cursor.getColumnIndex(DownloadManager.COLUMN_LOCAL_URI);
                if (statusIdx >= 0) status = cursor.getInt(statusIdx);
                if (uriIdx >= 0) {
                    String local = cursor.getString(uriIdx);
                    if (local != null) fileUri = Uri.parse(local);
                }
            }
        } finally {
            cursor.close();
        }

        if (status != DownloadManager.STATUS_SUCCESSFUL) {
            notify(context, false, version, "Статус загрузки: " + status);
            return;
        }

        // Скачанный APK: приватный внешний каталог (external files dir /updates/).
        File externalApk = findDownloadedFile(context, downloadId, fileUri);
        if (externalApk == null || !externalApk.exists()) {
            notify(context, false, version, "Файл обновления не найден");
            return;
        }

        // v2.1.0 (B11): СНАЧАЛА копируем APK в приватный files/updates/
        // (единственная подпапка, обслуживаемая UpdateFileProvider), ЗАТЕМ
        // проверяем SHA-256 по СКОПИРОВАННОМУ файлу. Раньше проверялся файл
        // в staging-каталоге DownloadManager, а затем тот же файл копировался —
        // между проверкой и копированием содержимое могло подмениться
        // (TOCTOU), а ошибка копирования оставляла не проверенный APK.
        File internalApk = new File(KaznacheiBridge.updatesDir(context), KaznacheiBridge.UPDATE_APK_NAME);
        try (InputStream in = new java.io.FileInputStream(externalApk);
             OutputStream out = new FileOutputStream(internalApk)) {
            byte[] buffer = new byte[8192];
            int read;
            while ((read = in.read(buffer)) != -1) {
                out.write(buffer, 0, read);
            }
        } catch (Exception e) {
            //noinspection ResultOfMethodCallIgnored
            internalApk.delete();
            notify(context, false, version, "Не удалось подготовить установку");
            return;
        }
        //noinspection ResultOfMethodCallIgnored
        externalApk.delete();
        dm.remove(downloadId);

        // T0.3.2 (v2.1.0 B11): SHA-256 по файлу В files/updates/ — ровно то,
        // что будет установлено. При ошибке/несовпадении копия удаляется.
        String actualSha;
        try (InputStream in = new java.io.FileInputStream(internalApk)) {
            actualSha = KaznacheiBridge.sha256Hex(in);
        } catch (Exception e) {
            //noinspection ResultOfMethodCallIgnored
            internalApk.delete();
            notify(context, false, version, "Не удалось вычислить SHA-256");
            return;
        }

        if (!KaznacheiBridge.checksumEquals(expectedSha, actualSha)) {
            // T0.3.2: несовпадение — удалить копию, установщик НЕ запускать.
            //noinspection ResultOfMethodCallIgnored
            internalApk.delete();
            notify(context, false, version, "Контрольная сумма не совпала");
            return;
        }

        // v2.1.0 (B11): уведомление «Обновление готово» с PendingIntent на
        // установщик (FLAG_UPDATE_CURRENT | FLAG_IMMUTABLE) — тап по
        // уведомлению запускает установку, даже если автозапуск не удался.
        Uri apkUri = UpdateFileProvider.uriFor(context, internalApk);
        Intent install = new Intent(Intent.ACTION_VIEW);
        install.setDataAndType(apkUri, "application/vnd.android.package-archive");
        install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        android.app.PendingIntent contentIntent = android.app.PendingIntent.getActivity(
                context, 1003, install,
                android.app.PendingIntent.FLAG_UPDATE_CURRENT | android.app.PendingIntent.FLAG_IMMUTABLE);
        notify(context, true, version, "Контрольная сумма совпала", contentIntent);

        // Автозапуск установщика (как в v1.4.0).
        try {
            context.startActivity(install);
        } catch (Exception ignored) {
            // установщик недоступен — уведомление уже показано, тап повторит попытку
        }
    }

    /** Поиск скачанного файла: сначала COLUMN_LOCAL_URI, затем каталог updates/. */
    private File findDownloadedFile(Context context, long downloadId, Uri fileUri) {
        // Путь совпадает с setDestinationInExternalFilesDir(...) в
        // KaznacheiBridge.installUpdate: <external-files>/Download/updates/.
        File updates = KaznacheiBridge.stagingUpdatesDir(context);
        File expected = new File(updates, KaznacheiBridge.UPDATE_APK_NAME);
        if (expected.exists()) return expected;
        if (fileUri != null && "file".equals(fileUri.getScheme())) {
            File f = new File(fileUri.getPath());
            if (f.exists()) return f;
        }
        return null;
    }

    private void notify(Context context, boolean success, String version, String detail) {
        notify(context, success, version, detail, null);
    }

    private void notify(Context context, boolean success, String version, String detail,
                        android.app.PendingIntent contentIntent) {
        String title = success
                ? context.getString(R.string.notification_update_ready)
                : context.getString(R.string.notification_update_corrupt);
        String text = success
                ? "Казначей v" + version + " — запуск установки"
                : "Казначей v" + version + ": " + detail;
        KaznacheiBridge.showNotification(context, title, text, contentIntent);
    }
}
