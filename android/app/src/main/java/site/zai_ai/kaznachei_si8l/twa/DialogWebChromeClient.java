package site.zai_ai.kaznachei_si8l.twa;

import android.content.Intent;
import android.net.Uri;
import android.os.Environment;
import android.webkit.WebChromeClient;
import android.webkit.WebView;

/**
 * WebChromeClient для <input type="file"> (импорт JSON/CSV в «Настройках»).
 * Реплика DialogWebChromeClient из v1.4.0 (dex: onShowFileChooser).
 * v2.1.0 (B13): удалён неиспользуемый импорт android.app.Activity.
 */
public class DialogWebChromeClient extends WebChromeClient {

    private final MainActivity activity;

    public DialogWebChromeClient(MainActivity activity) {
        this.activity = activity;
    }

    @Override
    public boolean onShowFileChooser(WebView webView, android.webkit.ValueCallback<Uri[]> filePathCallback,
                                     FileChooserParams fileChooserParams) {
        try {
            Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("*/*");
            intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{
                    "application/json", "text/csv", "application/octet-stream"});
            activity.launchChooser(intent, filePathCallback);
            return true;
        } catch (android.content.ActivityNotFoundException e) {
            return false;
        }
    }

    /**
     * v1.6.0 (T2.5): камера для сканирования QR-кода подключения устройства
     * (getUserMedia из WebView). Разрешение CAMERA запрашивается у пользователя
     * только при первом сканировании; MainActivity завершает выдачу в
     * onRequestPermissionsResult. Остальные ресурсы — deny.
     */
    @Override
    public void onPermissionRequest(final android.webkit.PermissionRequest request) {
        activity.runOnUiThread(() -> {
            for (String resource : request.getResources()) {
                if (android.webkit.PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resource)) {
                    if (androidx.core.content.ContextCompat.checkSelfPermission(activity,
                            android.Manifest.permission.CAMERA)
                            == android.content.pm.PackageManager.PERMISSION_GRANTED) {
                        // v2.1.0 (B13): выдаём ТОЛЬКО RESOURCE_VIDEO_CAPTURE,
                        // не весь запрошенный набор ресурсов.
                        request.grant(new String[]{android.webkit.PermissionRequest.RESOURCE_VIDEO_CAPTURE});
                    } else {
                        activity.requestWebCamera(request);
                    }
                    return;
                }
            }
            request.deny();
        });
    }
}
