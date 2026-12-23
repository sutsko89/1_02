package site.zai_ai.kaznachei_si8l.twa;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.util.Pair;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.view.WindowManager;

import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Arrays;
import java.util.Locale;

/**
 * MainActivity «Казначея»: WebView-обёртка над локальным статическим экспортом
 * Next.js (web/ → android/app/src/main/assets/).
 *
 * Безопасность (T0.4):
 *  - setAllowFileAccess(false), setAllowContentAccess(false);
 *  - setAllowFileAccessFromFileURLs(false), setAllowUniversalAccessFromFileURLs(false);
 *  - setMixedContentMode(MIXED_CONTENT_NEVER_ALLOW);
 *  - setWebContentsDebuggingEnabled строго только в debug-сборке;
 *  - внешние https-ссылки открываются в системном браузере, схемы
 *    javascript:/file:/content:/intent: блокируются;
 *  - Origin WebView (https://appassets.androidplatform.net) совпадает с v1.4.0 —
 *    данные IndexedDB пользователей сохраняются при обновлении поверх.
 */
/**
 * v2.0.0 (T4.1): базовый класс сменён Activity → FragmentActivity —
 * androidx.biometric.BiometricPrompt принимает только FragmentActivity.
 * Поведение WebView-обёртки не меняется (без AppCompat-темы, без фрагментов).
 */
public class MainActivity extends androidx.fragment.app.FragmentActivity {

    /** Хост локального контента (совпадает с v1.4.0 — критично для IndexedDB). */
    public static final String LOCAL_HOST = "appassets.androidplatform.net";
    public static final String START_URL = "https://" + LOCAL_HOST + "/assets/index.html";

    private static final String MIME_TEXT_PREFIX = "text/";
    private static final String PATH_PREFIX = "/assets/";

    static final int REQUEST_FILE_CHOOSER = 1001;
    static final int REQUEST_CAMERA = 2002;

    /** T4.3: type deep link kaznachei://add?type=... (из уведомления/виджета/шортката). */
    public static final String EXTRA_DEEP_LINK_TYPE = "kaznacheiDeepLinkType";

    private WebView webView;
    private KaznacheiBridge bridge;
    private android.webkit.ValueCallback<Uri[]> pendingFileChooser;
    private android.webkit.PermissionRequest pendingWebCamera;
    private FrameLayout rootContainer;

    /** Фон контейнера, совпадающий с фоном web-темы (--bg в globals.css). */
    private static final int BG_LIGHT = 0xFFF8FAFC;
    private static final int BG_DARK = 0xFF0B1220;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        bridge = new KaznacheiBridge(this);

        webView = new WebView(this);
        rootContainer = new FrameLayout(this);
        rootContainer.addView(webView, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(rootContainer);
        applyThemeBackground(isNightMode());

        // Android 15 edge-to-edge (targetSdk 35): система принудительно рисует окно
        // под статус-баром и жестовой полосой.
        // ФИКС (ревизия v1.5.0): padding применяется к КОНТЕЙНЕРУ (FrameLayout), а не
        // к WebView. Chromium рисует свою поверхность на всю площадь WebView и
        // игнорирует собственный setPadding, поэтому прошлый вариант
        // (webView.setPadding(...)) не сдвигал контент, а WindowInsetsCompat.CONSUMED
        // обнулял CSS env(safe-area-inset-*) — на Android 15+ статус-бар, вырез
        // камеры и клавиатура перекрывали интерфейс. Padding контейнера физически
        // сдвигает/сжимает WebView внутри FrameLayout. CONSUMED сохраняем намеренно:
        // env(safe-area-inset-*) не должен добавлять ВТОРОЙ отступ поверх нативного
        // (классы .safe-top/.safe-bottom в web/ становятся no-op — иначе двойной отступ).
        ViewCompat.setOnApplyWindowInsetsListener(rootContainer, (v, windowInsets) -> {
            Insets bars = windowInsets.getInsets(
                    WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            Insets ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime());
            int bottom = Math.max(bars.bottom, ime.bottom);
            v.setPadding(bars.left, bars.top, bars.right, bottom);
            return WindowInsetsCompat.CONSUMED;
        });

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true); // IndexedDB/localStorage
        settings.setDatabaseEnabled(true);
        // T0.4.1: файловый и content-доступ закрыт.
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        // T0.4.2: смешанный контент запрещён.
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        // T0.4.6: отладка WebView строго только в debug.
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG);

        webView.setWebViewClient(new LocalContentWebViewClient());
        webView.setWebChromeClient(new DialogWebChromeClient(this));
        webView.addJavascriptInterface(bridge, "KaznacheiBridge");

        // T0.3.3: удаляем старые скачанные APK при запуске.
        KaznacheiBridge.cleanupUpdatesDir(this);

        // Канал уведомлений об обновлениях (API 26+; T0.2).
        KaznacheiBridge.ensureNotificationChannel(this);

        // v2.0.0 (T4.1): FLAG_SECURE восстанавливается ДО показа контента —
        // превью приложения в списке задач не показывает данные даже в момент
        // холодного старта (web выставляет/снимает флаг через мост).
        SharedPreferences nativePrefs = getSharedPreferences(KaznacheiBridge.NATIVE_PREFS, MODE_PRIVATE);
        if (nativePrefs.getBoolean(KaznacheiBridge.KEY_SECURE_FLAG, false)) {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        }

        webView.loadUrl(START_URL);

        // T4.3: deep link kaznachei://add?type=... (холодный старт из шортката/виджета).
        handleDeepLink(getIntent());
    }

    /** T4.3: тёплый старт — deep link из виджета/шортката/уведомления. */
    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleDeepLink(intent);
    }

    /**
     * Deep links: только kaznachei://add с type ИЗ БЕЛОГО СПИСКА
     * (expense|income|transfer) — DeepLinkUtil. Разбитый type молча
     * игнорируется. Ссылка кладётся в pending моста (web потребляет после
     * разблокировки ПИНа) и сразу доставляется событием в WebView.
     */
    private void handleDeepLink(Intent intent) {
        if (intent == null || bridge == null) return;
        String type = null;
        Uri data = intent.getData();
        if (data != null) {
            if (!"kaznachei".equals(data.getScheme())) return;
            if (!"add".equals(data.getHost())) return;
            type = DeepLinkUtil.normalize(data.getQueryParameter("type"));
        } else {
            String extra = intent.getStringExtra(EXTRA_DEEP_LINK_TYPE);
            type = DeepLinkUtil.normalize(extra);
        }
        if (type == null) return; // белый список type (T4.3.5)
        bridge.offerPendingDeepLink(type);
        deliverDeepLinkToWeb(type);
    }

    /** Доставка deep link в web-приложение событием kaznachei-deeplink. */
    private void deliverDeepLinkToWeb(String type) {
        // type уже нормализован белым списком — инъекция в JS невозможна.
        runOnUiThread(() -> {
            if (webView != null) {
                webView.evaluateJavascript(
                        "window.dispatchEvent(new CustomEvent('kaznachei-deeplink',{detail:{type:'" + type + "'}}));",
                        null);
            }
        });
    }

    private boolean isNightMode() {
        int mask = getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        return mask == Configuration.UI_MODE_NIGHT_YES;
    }

    /** Фон root-контейнера и WebView: без белых полос на вырезах/панелях до загрузки web-темы.
     *  v1.5.1: иконки статус-бара контрастируют с фоном — на светлом фоне
     *  тёмные иконки (setAppearanceLightStatusBars), на тёмном — светлые. */
    void applyThemeBackground(boolean dark) {
        int color = dark ? BG_DARK : BG_LIGHT;
        if (rootContainer != null) rootContainer.setBackgroundColor(color);
        if (webView != null) webView.setBackgroundColor(color);
        updateStatusBarAppearance(!dark);
    }

    /** Вызов из KaznacheiBridge.setContainerBackground: фон контейнера синхронизируется с web-темой. */
    void setContainerBackgroundColor(int color) {
        if (rootContainer != null) rootContainer.setBackgroundColor(color);
        // v1.5.1: web-тема может отличаться от системной — контраст иконок
        // статус-бара считаем по яркости фона контейнера.
        updateStatusBarAppearance(android.graphics.Color.luminance(color) > 0.5f);
    }

    /** v1.5.1: светлый фон → тёмные иконки статус-бара (и наоборот). */
    private void updateStatusBarAppearance(boolean lightBackground) {
        if (getWindow() == null) return;
        try {
            WindowInsetsControllerCompat controller =
                    WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
            controller.setAppearanceLightStatusBars(lightBackground);
        } catch (IllegalStateException ignored) {
            // окно ещё не прикреплено — пропускаем
        }
    }

    @Override
    protected void onDestroy() {
        // v2.1.0 (B13): незавершённая OAuth-сессия Google (loopback-сервер +
        // поток ожидания) отменяется при разрушении активности.
        if (bridge != null) {
            bridge.cancelPendingAuth();
        }
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        // v2.0.0 (T4.1): пока показан экран ПИНа, системный «Назад» уводит
        // приложение в фон — экран блокировки нельзя обойти и активность
        // не завершается.
        if (bridge != null && bridge.isLockGuardEnabled()) {
            moveTaskToBack(true);
            return;
        }
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQUEST_FILE_CHOOSER && pendingFileChooser != null) {
            android.webkit.ValueCallback<Uri[]> callback = pendingFileChooser;
            pendingFileChooser = null;
            callback.onReceiveValue(android.webkit.WebChromeClient.FileChooserParams.parseResult(resultCode, data));
            return;
        }
        if (bridge != null) {
            bridge.onActivityResult(requestCode, resultCode, data);
        }
    }

    /** Запуск системного выбора файла (для DialogWebChromeClient). */
    void launchChooser(Intent intent, android.webkit.ValueCallback<Uri[]> callback) {
        // v2.1.0 (B13): прежний ожидающий callback закрывается onReceiveValue(null)
        // — раньше он терялся (утечка WebView-callback, второй выбор файла в
        // той же сессии не отвечал первому input[type=file]).
        android.webkit.ValueCallback<Uri[]> previous = pendingFileChooser;
        if (previous != null) {
            previous.onReceiveValue(null);
        }
        pendingFileChooser = callback;
        startActivityForResult(Intent.createChooser(intent, null), REQUEST_FILE_CHOOSER);
    }

    /**
     * v1.6.0 (T2.5): запрос CAMERA для getUserMedia (сканирование QR).
     * Решение доносится в onWebCameraPermissionResult.
     */
    void requestWebCamera(android.webkit.PermissionRequest request) {
        pendingWebCamera = request;
        requestPermissions(new String[]{android.Manifest.permission.CAMERA}, REQUEST_CAMERA);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQUEST_CAMERA) {
            android.webkit.PermissionRequest web = pendingWebCamera;
            pendingWebCamera = null;
            if (web != null) {
                if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                    // v2.1.0 (B13): выдаём ТОЛЬКО RESOURCE_VIDEO_CAPTURE — раньше
                    // отдавались все запрошенные ресурсы (например AUDIO_CAPTURE).
                    web.grant(new String[]{android.webkit.PermissionRequest.RESOURCE_VIDEO_CAPTURE});
                } else {
                    web.deny();
                }
            }
            return;
        }
        if (bridge != null) {
            bridge.onRequestPermissionsResult(requestCode, grantResults);
        }
    }

    /** Внешние https-ссылки открываем в браузере; локальный контент обслуживаем сами. */
    void openExternal(Uri uri) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            startActivity(intent);
        } catch (Exception ignored) {
            // нет браузера — тихо игнорируем
        }
    }

    private class LocalContentWebViewClient extends WebViewClient {

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
            if (LOCAL_HOST.equals(uri.getHost())) {
                return false; // локальный контент
            }
            if ("http".equals(scheme) || "https".equals(scheme)) {
                openExternal(uri); // T0.4.4: внешние ссылки — в системный браузер
                return true;
            }
            // T0.4.4: javascript:, file:, content:, intent: и прочие — блокируем.
            return true;
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (!LOCAL_HOST.equals(uri.getHost())) {
                return null; // сетевые запросы (GitHub API, скачивание релиза) — как обычно
            }
            String path = uri.getPath() == null ? "/" : uri.getPath();
            if (path.startsWith(PATH_PREFIX)) {
                path = path.substring(PATH_PREFIX.length());
            } else if (path.startsWith("/")) {
                path = path.substring(1);
            }
            if (path.isEmpty()) {
                path = "index.html";
            }
            return openAsset(path);
        }

        /**
         * Отдача файла из assets с корректным MIME и ограниченным CORS
         * (T0.4.3: Access-Control-Allow-Origin = собственный origin, не «*»).
         */
        private WebResourceResponse openAsset(String assetPath) {
            try {
                InputStream stream = getAssets().open(assetPath);
                String mime = guessMime(assetPath);
                WebResourceResponse response =
                        new WebResourceResponse(mime, mimeIsText(mime) ? "utf-8" : null, stream);
                java.util.Map<String, String> headers = new java.util.HashMap<>();
                // T0.4.3: CORS ограничен собственным origin (не «*»).
                headers.put("Access-Control-Allow-Origin", "https://" + LOCAL_HOST);
                response.setResponseHeaders(headers);
                return response;
            } catch (IOException e) {
                return notFound();
            }
        }

        private boolean mimeIsText(String mime) {
            return mime.startsWith(MIME_TEXT_PREFIX)
                    || mime.equals("application/javascript")
                    || mime.equals("application/json")
                    || mime.equals("image/svg+xml");
        }

        private WebResourceResponse notFound() {
            java.util.Map<String, String> headers = new java.util.HashMap<>();
            headers.put("Content-Type", "text/plain");
            return new WebResourceResponse(
                    "text/plain",
                    "utf-8",
                    404,
                    "Not Found",
                    headers,
                    new ByteArrayInputStream("Not found".getBytes()));
        }
    }

    static String guessMime(String path) {
        String lower = path.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
        if (lower.endsWith(".txt")) return "text/plain"; // RSC-файлы и текст — не HTML
        if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "application/javascript";
        if (lower.endsWith(".css")) return "text/css";
        if (lower.endsWith(".json") || lower.endsWith(".webmanifest")) return "application/json";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
        if (lower.endsWith(".gif")) return "image/gif";
        if (lower.endsWith(".webp")) return "image/webp";
        if (lower.endsWith(".svg")) return "image/svg+xml";
        if (lower.endsWith(".ico")) return "image/x-icon";
        if (lower.endsWith(".csv")) return "text/csv";
        if (lower.endsWith(".apk")) return "application/vnd.android.package-archive";
        return "application/octet-stream";
    }
}
