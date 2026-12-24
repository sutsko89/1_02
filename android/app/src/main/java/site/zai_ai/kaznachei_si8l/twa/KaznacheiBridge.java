package site.zai_ai.kaznachei_si8l.twa;

import android.Manifest;
import android.app.Activity;
import android.app.DownloadManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.util.Base64;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.widget.Toast;

import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;

import java.io.ByteArrayOutputStream;
import java.util.concurrent.Executor;
import java.util.concurrent.atomic.AtomicInteger;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Мост JS → нативный код (addJavascriptInterface("KaznacheiBridge")).
 *
 * T0.3/T0.4:
 *  - installUpdate(url, version, expectedSha256): allowlist домена
 *    https://github.com/sutsko89/1_02/releases/download/ только; SHA-256
 *    сверяется повторно в нативном коде после скачивания (UpdateCompleteReceiver);
 *  - fetchText(url) (v1.5.1): нативный GET текстового файла (checksums.txt
 *    релиза) — window.fetch из WebView блокируется CORS, т.к. github.com
 *    редиректит на release-assets.githubusercontent.com без
 *    Access-Control-Allow-Origin; тот же allowlist домена;
 *  - saveFile(filename, contentBase64, mimeType): basename + белый список
 *    символов, запрет «..» и «/», лимит 50 МБ, MediaStore.Downloads (API 29+)
 *    или legacy-ветка Downloads с runtime-разрешением (API 24–28);
 *  - версия сравнивается по semver на стороне JS (T0.3.4).
 *
 * v1.6.0 (T2.1/T2.2):
 *  - webdavRequest(method, path, bodyB64): нативный WebDAV-транспорт
 *    Яндекс.Диска — WebView origin (appassets.androidplatform.net) не может
 *    делать fetch на webdav.yandex.ru (CORS). Allowlist строго
 *    https://webdav.yandex.ru/ — ОТДЕЛЬНЫЙ от ALLOWED_UPDATE_PREFIX обновлений;
 *    методы только PROPFIND/GET/PUT/DELETE/MKCOL; Authorization нативная
 *    сторона берёт сама из EncryptedSharedPreferences (пароль не попадает в JS);
 *  - secureGet/securePut/secureDelete: ключ семьи и пароль приложения Яндекса
 *    в EncryptedSharedPreferences (Keystore AES-256-GCM), не в открытом виде.
 */
public class KaznacheiBridge {

    /** T0.3.2: единственный разрешённый префикс URL обновления. */
    public static final String ALLOWED_UPDATE_PREFIX =
            "https://github.com/sutsko89/1_02/releases/download/";
    private static final long MAX_SAVE_BYTES = 50L * 1024 * 1024; // T0.4.5: ≤ 50 МБ
    /** v1.5.1: лимит размера текста для fetchText (checksums.txt) — 1 МБ. */
    private static final long MAX_FETCH_BYTES = 1024L * 1024;

    /**
     * v1.8.0 (T3.6.1): ОТДЕЛЬНЫЙ allowlist авто-курсов ЦБ РФ для fetchText —
     * НЕ смешивается с ALLOWED_UPDATE_PREFIX обновлений, WebDAV и Google Диском.
     * cbr-xml-daily.ru отдаёт CORS-заголовки, поэтому используется как fallback,
     * когда window.fetch из WebView блокируется.
     */
    public static final String CBR_RATES_PREFIX = "https://www.cbr-xml-daily.ru/";

    // ------------------------------------------------------------------
    // v1.6.0: WebDAV Транспорт (T2.1) и защищённое хранилище (T2.2)
    // ------------------------------------------------------------------

    /** Отдельный allowlist WebDAV (НЕ смешивать с ALLOWED_UPDATE_PREFIX). */
    public static final String WEBDAV_BASE = "https://webdav.yandex.ru/";
    private static final Set<String> WEBDAV_METHODS =
            new HashSet<>(Arrays.asList("PROPFIND", "GET", "PUT", "DELETE", "MKCOL"));
    private static final long MAX_WEBDAV_RESPONSE_BYTES = 10L * 1024 * 1024;
    private static final long MAX_WEBDAV_BODY_BYTES = 8L * 1024 * 1024;
    // v1.6.1: таймауты/лимит редиректов WebDAV переехали в WebDavClient (OkHttp).
    /** Ключ EncryptedSharedPreferences: base64("login:password приложения"). */
    public static final String KEY_WEBDAV_CREDS = "sync:webdav_creds";
    // v1.7.0: секреты Google Диска (EncryptedSharedPreferences, тот же формат ключей).
    /** Долгосрочный refresh_token Google OAuth (scope drive.file). */
    public static final String KEY_GDRIVE_REFRESH = "sync:gdrive_refresh_token";
    /** fileId корневой папки семьи Kaznachei/<familyId> на Google Диске. */
    public static final String KEY_GDRIVE_ROOT = "sync:gdrive_root_folder_id";
    private static final String SECURE_PREFS_FILE = "kaznachei_secure";
    private static final Pattern SECURE_KEY = Pattern.compile("^[A-Za-z0-9:_-]{1,64}$");
    private SharedPreferences securePrefs;
    private boolean secureBroken;
    /** Верхняя граница длины base64-строки для 50 МБ: (размер/3 + 1) * 4 + запас на padding. */
    private static final long MAX_SAVE_BASE64_CHARS = (MAX_SAVE_BYTES / 3 + 1) * 4 + 4;
    private static final Pattern SAFE_FILENAME = Pattern.compile("[^A-Za-z0-9._\\- ]");
    private static final Pattern HEX_64 = Pattern.compile("^[0-9a-fA-F]{64}$");
    private static final Pattern SEMVER = Pattern.compile("^\\d+(\\.\\d+){0,3}$");

    public static final String PREFS = "kaznachei_updates";
    public static final String KEY_PENDING_ID = "pendingUpdateId";
    public static final String KEY_PENDING_SHA = "pendingUpdateSha";
    public static final String KEY_PENDING_VERSION = "pendingUpdateVersion";
    public static final String KEY_PENDING_NAME = "pendingUpdateName";
    public static final String UPDATES_DIR = "updates";
    public static final String UPDATE_APK_NAME = "kaznachei-update.apk";
    public static final String CHANNEL_UPDATES = "updates";

    static final int REQUEST_WRITE_STORAGE = 2001;

    /**
     * v2.0.1: непересекающиеся id локальных уведомлений (канал бюджета).
     * Раньше id = unix-секунды — два порога (80% и 100%), вспыхнувшие в одну
     * секунду, получали одинаковый id и второй пуш перезаписывал первый.
     * Диапазон 10 000+ не пересекается с фиксированными id (1001 обновления,
     * 201 вечернее, 220+ регулярные).
     */
    private static final AtomicInteger LOCAL_NOTIF_SEQ = new AtomicInteger(10000);

    private final MainActivity activity;
    private PendingSave pendingSave;

    // ------------------------------------------------------------------
    // v2.0.0 (T4.1): блокировка приложения — ПИН/биометрия/FLAG_SECURE
    // ------------------------------------------------------------------

    /** v2.0.0: отдельные native-настройки (FLAG_SECURE и т.п.) — plain prefs. */
    public static final String NATIVE_PREFS = "kaznachei_native";
    public static final String KEY_SECURE_FLAG = "secure_flag_enabled";

    /** Пока true — системный «Назад» уводит приложение в фон (экран ПИНа нельзя обойти). */
    private volatile boolean lockGuardEnabled;
    /** T4.3: невыданный deep link type ("expense"|"income"|"transfer" или ""). */
    private volatile String pendingDeepLink = "";

    /** Вызывается нативно из MainActivity при kaznachei://add?type=... (белый список уже проверен). */
    void offerPendingDeepLink(String type) {
        pendingDeepLink = type == null ? "" : type;
    }
    /** Состояние BiometricPrompt: pending | ok | failed | error (для biometricPoll). */
    private volatile String biometricState = "pending";
    private volatile String biometricError;

    /** Для MainActivity.onBackPressed (package-private). */
    boolean isLockGuardEnabled() {
        return lockGuardEnabled;
    }
    /** v1.6.1: кеш OkHttp-клиента WebDAV (пересоздаётся при смене кред). */
    private WebDavClient webDavClient;
    private String webDavCreds;

    KaznacheiBridge(MainActivity activity) {
        this.activity = activity;
    }

    // ------------------------------------------------------------------
    // Обновление APK (T0.3)
    // ------------------------------------------------------------------

    /**
     * JS вызывает: KaznacheiBridge.installUpdate(url, version, expectedSha256).
     * Возвращает "ok" или текст ошибки (тост показывает JS).
     */
    @JavascriptInterface
    public String installUpdate(String url, String version, String expectedSha256) {
        if (url == null || version == null || expectedSha256 == null) {
            return "Некорректные параметры обновления";
        }
        if (!url.startsWith(ALLOWED_UPDATE_PREFIX)) {
            return "Домен обновления не входит в allowlist";
        }
        if (!url.startsWith("https://")) {
            return "Разрешены только https-ссылки";
        }
        if (!SEMVER.matcher(version.trim()).matches()) {
            return "Некорректная версия обновления";
        }
        if (!HEX_64.matcher(expectedSha256.trim()).matches()) {
            return "Некорректная контрольная сумма обновления";
        }
        // Разрешение уведомлений (API 33+) — запрос в момент запуска обновления (T0.2).
        // @JavascriptInterface вызывается в фоновом потоке (JavaBridge):
        // requestPermissions обязан выполняться на UI-потоке.
        if (Build.VERSION.SDK_INT >= 33
                && ContextCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            activity.runOnUiThread(() ->
                    activity.requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS},
                            REQUEST_WRITE_STORAGE + 1));
        }

        try {
            cleanupUpdatesDir(activity);
            DownloadManager dm = (DownloadManager) activity.getSystemService(Context.DOWNLOAD_SERVICE);
            if (dm == null) return "DownloadManager недоступен";
            DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
            request.setTitle("Казначей v" + version.trim());
            request.setDescription("Скачивание обновления приложения");
            request.setMimeType("application/vnd.android.package-archive");
            request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            // Приватный внешний каталог приложения: без разрешений на API 29+.
            request.setDestinationInExternalFilesDir(activity, Environment.DIRECTORY_DOWNLOADS,
                    UPDATES_DIR + "/" + UPDATE_APK_NAME);

            long id = dm.enqueue(request);
            activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                    .edit()
                    .putLong(KEY_PENDING_ID, id)
                    .putString(KEY_PENDING_SHA, expectedSha256.trim().toLowerCase(java.util.Locale.ROOT))
                    .putString(KEY_PENDING_VERSION, version.trim())
                    .putString(KEY_PENDING_NAME, UPDATE_APK_NAME)
                    .apply();
            return "ok";
        } catch (Exception e) {
            return "Ошибка запуска скачивания: " + e.getMessage();
        }
    }

    /**
     * v1.5.1: JS вызывает KaznacheiBridge.fetchText(url) для чтения
     * checksums.txt релиза, когда window.fetch блокируется CORS: github.com
     * редиректит на release-assets.githubusercontent.com без
     * Access-Control-Allow-Origin (origin WebView — appassets.androidplatform.net).
     * Нативный HttpURLConnection не подчиняется CORS; домен ограничен тем же
     * allowlist, что и installUpdate (T0.3.2). Вызов идёт из фонового потока
     * JavaBridge — блокирующий HTTP допустим, таймауты ограничивают ожидание.
     * Возвращает текст файла или null (не https / не allowlist / сеть / > 1 МБ).
     */
    /**
     * v2.0.0: allowlist fetchText вынесен в статический метод — JVM-тест
     * KaznacheiBridgeAllowlistTest проверяет РАЗДЕЛЬНЫЕ списки (checksums.txt
     * релизов github.com и авто-курсы ЦБ РФ cbr-xml-daily.ru) без сети.
     */
    static boolean isFetchUrlAllowed(String url) {
        if (url == null) return false;
        return url.startsWith(ALLOWED_UPDATE_PREFIX) || url.startsWith(CBR_RATES_PREFIX);
    }

    /**
     * v2.1.2 (P2): hosts-цели редиректов ветки GitHub releases. Сам fetchText
     * стартует только с github.com (ALLOWED_UPDATE_PREFIX); github.com отдаёт
     * 302 на release-assets.githubusercontent.com / objects.githubusercontent.com —
     * только эти хосты разрешены как цели переходов.
     */
    private static final Set<String> GITHUB_RELEASE_REDIRECT_HOSTS = new HashSet<>(
            Arrays.asList("github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"));

    /**
     * v2.1.2 (P2): редиректы fetchText проверяются по ВЕТКЕ исходного URL
     * (package-private — JVM-тест KaznacheiBridgeAllowlistTest):
     *  - исходный URL из ALLOWED_UPDATE_PREFIX (GitHub releases) → цели только
     *    на хостах github.com / release-assets.githubusercontent.com /
     *    objects.githubusercontent.com;
     *  - исходный URL из CBR_RATES_PREFIX (ЦБ РФ) → цель только
     *    www.cbr-xml-daily.ru;
     *  - всё остальное (включая webdav.yandex.ru и googleapis.com), а также
     *    любые http://-цели — запрет. Кросс-ветковые переходы (ЦБ → GitHub и
     *    наоборот) запрещены.
     */
    static boolean isFetchRedirectAllowed(String initialUrl, String targetUrl) {
        if (initialUrl == null || targetUrl == null) return false;
        // Схема обеих сторон строго https.
        if (!initialUrl.startsWith("https://") || !targetUrl.startsWith("https://")) return false;
        final boolean githubBranch = initialUrl.startsWith(ALLOWED_UPDATE_PREFIX);
        final boolean cbrBranch = initialUrl.startsWith(CBR_RATES_PREFIX);
        if (githubBranch == cbrBranch) return false; // исходный URL вне allowlist-веток
        final String host;
        try {
            host = new URL(targetUrl).getHost();
        } catch (Exception e) {
            return false;
        }
        if (host == null) return false;
        return githubBranch
                ? GITHUB_RELEASE_REDIRECT_HOSTS.contains(host)
                : "www.cbr-xml-daily.ru".equals(host);
    }

    @JavascriptInterface
    public String fetchText(String url) {
        if (url == null || !url.startsWith("https://")) return null;
        // v1.8.0 (T3.6.1): два РАЗДЕЛЬНЫХ allowlist — checksums.txt релизов
        // (github.com) и авто-курсы ЦБ РФ (cbr-xml-daily.ru). Прочие домены
        // по-прежнему запрещены.
        if (!isFetchUrlAllowed(url)) {
            return null;
        }
        HttpURLConnection connection = null;
        try {
            // v2.1.2 (P2): setInstanceFollowRedirects(false) — редиректы
            // (301/302/303/307/308) обрабатываются вручную, каждый переход
            // проверяется isFetchRedirectAllowed по ветке ИСХОДНОГО URL
            // (макс. 5 переходов). Раньше экземплярный follow разрешал
            // переход на ЛЮБОЙ хост, куда редиректнул github.com/ЦБ.
            String currentUrl = url;
            for (int hop = 0; hop < 5; hop++) {
                if (connection != null) connection.disconnect();
                connection = (HttpURLConnection) new URL(currentUrl).openConnection();
                connection.setInstanceFollowRedirects(false);
                connection.setConnectTimeout(10_000);
                connection.setReadTimeout(10_000);
                connection.setRequestProperty("Accept", "text/plain, */*");
                connection.setRequestProperty("User-Agent", "Kaznachei/" + BuildConfig.VERSION_NAME);
                final int code = connection.getResponseCode();
                if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                    final String location = connection.getHeaderField("Location");
                    if (location == null || location.isEmpty()) return null;
                    // Корректный резолв относительного Location (RFC 7231) от текущего URL.
                    final URL target = new URL(new URL(currentUrl), location);
                    final String targetUrl = target.toString();
                    if (!targetUrl.startsWith("https://")) return null;
                    if (!isFetchRedirectAllowed(url, targetUrl)) return null;
                    currentUrl = targetUrl;
                    continue;
                }
                if (code < 200 || code >= 300) return null;
                try (InputStream in = connection.getInputStream()) {
                    ByteArrayOutputStream buffer = new ByteArrayOutputStream();
                    byte[] chunk = new byte[8192];
                    long total = 0;
                    int read;
                    while ((read = in.read(chunk)) != -1) {
                        total += read;
                        if (total > MAX_FETCH_BYTES) return null; // checksums.txt не бывает таким большим
                        buffer.write(chunk, 0, read);
                    }
                    return buffer.toString("UTF-8");
                }
            }
            return null; // слишком много редиректов (более 5)
        } catch (Exception e) {
            return null;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    // ------------------------------------------------------------------
    // v1.6.0: WebDAV-транспорт (T2.1) — нативный, allowlist webdav.yandex.ru
    // ------------------------------------------------------------------

    /**
     * JS вызывает: KaznacheiBridge.webdavRequest(method, path, bodyB64).
     * path — ОТНОСИТЕЛЬНЫЙ путь от корня Диска (напр. "Kaznachei/fam-x/batches/dev/000000000001.json").
     * Authorization нативная сторона берёт сама из EncryptedSharedPreferences
     * (KEY_WEBDAV_CREDS = base64("login:password")) — пароль не попадает в JS.
     * Возвращает JSON: {"status":200,"bodyBase64":"..."} или {"status":0,"error":"..."}.
     * Тело ответа читается только для GET/PROPFIND; лимит 10 МБ; ручные редиректы
     * (макс. 3) только внутри allowlist; таймауты 15/30 с; методы только
     * PROPFIND/GET/PUT/DELETE/MKCOL.
     */
    @JavascriptInterface
    public String webdavRequest(String method, String path, String bodyB64) {
        if (method == null || !WEBDAV_METHODS.contains(method)) {
            return "{\"status\":0,\"error\":\"Метод не входит в allowlist WebDAV\"}";
        }
        // Пустой путь допустим только для PROPFIND корня Диска (probe доступности).
        if (path == null
                || (path.isEmpty() && !"PROPFIND".equals(method))
                || (!path.isEmpty() && !WebDavClient.isValidPath(path))) {
            return "{\"status\":0,\"error\":\"Некорректный путь WebDAV\"}";
        }
        String creds = secureGet(KEY_WEBDAV_CREDS);
        if (creds == null || creds.isEmpty()) {
            return "{\"status\":0,\"error\":\"Нет сохранённых учётных данных — переподключите синхронизацию\"}";
        }
        // v1.7.2: общее декодирование тела (см. decodeBody) — «undefined»/«null»
        // как строки больше не роняют GET («Некорректное тело запроса»).
        byte[] body;
        try {
            body = decodeBody(bodyB64);
        } catch (BodyDecodeException e) {
            return "{\"status\":0,\"error\":\"" + e.error + "\"}";
        }
        // v1.6.1: HTTP выполняет WebDavClient на OkHttp — HttpURLConnection
        // не умеет PROPFIND/MKCOL (и в v1.6.0 setRequestMethod вообще не
        // вызывался: все 5 методов уходили как GET, Яндекс отвечал 405).
        // Клиент кешируется (пул соединений OkHttp), пересоздаётся при смене кред.
        // v2.1.0 (C22): synchronized — два потока JavaBridge одновременно могли
        // создать два клиента (гонка пересоздания при смене кред).
        WebDavClient client = webDavClient(creds);
        return client.request(method, path, body);
    }

    private synchronized WebDavClient webDavClient(String creds) {
        if (webDavClient == null || !creds.equals(webDavCreds)) {
            webDavCreds = creds;
            webDavClient = new WebDavClient(creds, "Kaznachei/" + BuildConfig.VERSION_NAME);
        }
        return webDavClient;
    }

    // ------------------------------------------------------------------
    // v1.7.0: Google Диск (Drive REST v3 + OAuth) — основной транспорт синка
    // ------------------------------------------------------------------

    private GoogleDriveClient gdriveClient;
    private String gdriveClientKey;
    private GoogleDriveAuth gdriveAuth;

    /**
     * JS вызывает: KaznacheiBridge.gdriveRequest(method, path, bodyB64).
     * Виртуальные WebDAV-методы (PROPFIND/GET/PUT/DELETE/MKCOL) переводятся в
     * Drive REST v3 (GoogleDriveClient). Авторизация нативная: refresh_token из
     * EncryptedSharedPreferences (KEY_GDRIVE_REFRESH) → access-токен в памяти.
     * rootFolderId (KEY_GDRIVE_ROOT) — виртуальный корень; null допускается
     * только на этапе первого подключения и только внутри Kaznachei/.
     * Возвращает JSON: {"status":N,"bodyBase64"?,"date"?} или
     * {"status":0,"error":…,"revoked":true} при отозванном доступе.
     */
    @JavascriptInterface
    public String gdriveRequest(String method, String path, String bodyB64) {
        String refresh = secureGet(KEY_GDRIVE_REFRESH);
        if (refresh == null || refresh.isEmpty()) {
            return "{\"status\":0,\"error\":\"Google Диск не подключён — подключите синхронизацию\"}";
        }
        String root = secureGet(KEY_GDRIVE_ROOT); // может быть null — только первый запуск
        GoogleDriveClient client = gdriveClientFor(refresh, root);
        // v1.7.2: общее декодирование тела (см. decodeBody).
        byte[] body;
        try {
            body = decodeBody(bodyB64);
        } catch (BodyDecodeException e) {
            return "{\"status\":0,\"error\":\"" + e.error + "\"}";
        }
        return client.request(method, path, body);
    }

    /** Ошибка декодирования тела моста — текст маппится в {"status":0,"error":…}. */
    private static final class BodyDecodeException extends Exception {
        final String error;
        BodyDecodeException(String error) {
            super(error);
            this.error = error;
        }
    }

    /**
     * v1.7.2 (P0 живого теста v1.7.1): общее декодирование тела запроса
     * для webdavRequest/gdriveRequest. Тело отсутствует → null. Защита
     * «подстраховки» от моста WebView: @JavascriptInterface превращает
     * JS undefined/null в СТРОКИ "undefined"/"null" — раньше они падали в
     * Base64.decode с IllegalArgumentException и каждый GET скачивания
     * отвечал «Некорректное тело запроса». JS-сторона (webdav.ts) с v1.7.2
     * присылает "" вместо undefined; здесь страхуемся от старых сборок JS.
     */
    private static byte[] decodeBody(String bodyB64) throws BodyDecodeException {
        if (bodyB64 == null || bodyB64.isEmpty()
                || "undefined".equals(bodyB64) || "null".equals(bodyB64)) {
            return null;
        }
        if (bodyB64.length() > (MAX_WEBDAV_BODY_BYTES / 3 + 1) * 4 + 4) {
            throw new BodyDecodeException("Тело запроса слишком большое");
        }
        try {
            return Base64.decode(bodyB64, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            throw new BodyDecodeException("Некорректное тело запроса");
        }
    }

    /**
     * v1.7.1 (ревью v1.7.0): ленивая инициализация gdriveClient — под synchronized:
     * два потока JavaBridge могут одновременно вызвать gdriveRequest и гоняться
     * за пересозданием клиента (access-токен и кеш путей терялись бы).
     */
    private synchronized GoogleDriveClient gdriveClientFor(String refresh, String root) {
        String key = refresh + "|" + (root == null ? "" : root);
        if (gdriveClient == null || !key.equals(gdriveClientKey)) {
            gdriveClientKey = key;
            gdriveClient = new GoogleDriveClient(
                    BuildConfig.GDRIVE_CLIENT_ID, BuildConfig.GDRIVE_CLIENT_SECRET,
                    refresh, root, "Kaznachei/" + BuildConfig.VERSION_NAME);
        }
        return gdriveClient;
    }

    /**
     * JS вызывает: KaznacheiBridge.gdriveResolve("Kaznachei/<familyId>") —
     * ПЕРВОЕ подключение: гарантирует папку и возвращает её fileId
     * ({"status":200,"rootFolderId":"…"}), JS сохраняет его в KEY_GDRIVE_ROOT.
     */
    @JavascriptInterface
    public String gdriveResolve(String path) {
        String refresh = secureGet(KEY_GDRIVE_REFRESH);
        if (refresh == null || refresh.isEmpty()) {
            return "{\"status\":0,\"error\":\"Google Диск не подключён — нет refresh-токена\"}";
        }
        String root = secureGet(KEY_GDRIVE_ROOT);
        if (root != null && !root.isEmpty()) {
            // Уже привязаны — повторное разрешение не меняет папку.
            return "{\"status\":200,\"rootFolderId\":" + org.json.JSONObject.quote(root) + "}";
        }
        GoogleDriveClient client = new GoogleDriveClient(
                BuildConfig.GDRIVE_CLIENT_ID, BuildConfig.GDRIVE_CLIENT_SECRET,
                refresh, null, "Kaznachei/" + BuildConfig.VERSION_NAME);
        return client.resolveOrCreateRoot(path);
    }

    /**
     * JS вызывает: KaznacheiBridge.gdriveAuthStart() — открывает Chrome Custom
     * Tab с OAuth-страницей Google (PKCE S256 + loopback redirect 127.0.0.1),
     * НЕ блокирует мост. Возвращает "ok" или текст ошибки.
     */
    @JavascriptInterface
    public synchronized String gdriveAuthStart() {
        if (BuildConfig.GDRIVE_CLIENT_ID == null || BuildConfig.GDRIVE_CLIENT_ID.isEmpty()
                || BuildConfig.GDRIVE_CLIENT_SECRET == null || BuildConfig.GDRIVE_CLIENT_SECRET.isEmpty()) {
            return "OAuth-клиент Google не настроен в этой сборке (GDRIVE_CLIENT_ID / GDRIVE_CLIENT_SECRET) — см. docs/gdrive-setup.md";
        }
        // v1.7.1 (ревью v1.7.0): старая сессия входа отменяется ДО новой —
        // иначе её loopback-сервер и поток ожидания остаются жить (утечка
        // порта/потока), а poll() мог бы вернуть результат старой сессии.
        if (gdriveAuth != null) {
            gdriveAuth.cancel();
        }
        gdriveAuth = new GoogleDriveAuth();
        return gdriveAuth.start(activity, BuildConfig.GDRIVE_CLIENT_ID, BuildConfig.GDRIVE_CLIENT_SECRET);
    }

    /**
     * JS опрашивает результат входа (раз в ~1.5 c): {"state":"pending"} |
     * {"state":"ok","refreshToken":…} | {"state":"error","error":…}.
     */
    @JavascriptInterface
    public String gdriveAuthPoll() {
        return gdriveAuth != null ? gdriveAuth.poll() : "{\"state\":\"error\",\"error\":\"Вход в Google не запускался\"}";
    }

    /** JS вызывает при отмене/закрытии формы: останавливает ожидание входа. */
    @JavascriptInterface
    public String gdriveAuthCancel() {
        if (gdriveAuth != null) gdriveAuth.cancel();
        return "ok";
    }

    // ------------------------------------------------------------------
    // v1.6.0: защищённое хранилище секретов (T2.2) — EncryptedSharedPreferences
    // ------------------------------------------------------------------

    /** Инициализация; при повреждённом Keystore — сброс файла и повтор. */
    private synchronized SharedPreferences securePrefs() {
        if (secureBroken) return null;
        if (securePrefs != null) return securePrefs;
        for (int attempt = 0; attempt < 2; attempt++) {
            try {
                String alias = androidx.security.crypto.MasterKeys
                        .getOrCreate(androidx.security.crypto.MasterKeys.AES256_GCM_SPEC);
                securePrefs = androidx.security.crypto.EncryptedSharedPreferences.create(
                        SECURE_PREFS_FILE,
                        alias,
                        activity,
                        androidx.security.crypto.EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                        androidx.security.crypto.EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM);
                return securePrefs;
            } catch (Exception e) {
                if (attempt == 0) {
                    // Повреждённый keyset Keystore (AEADBadTagException и т.п.):
                    // сбрасываем файл — секреты вводятся заново при переподключении.
                    try {
                        activity.deleteSharedPreferences(SECURE_PREFS_FILE);
                    } catch (Exception ignored) {
                        // нет такого файла — ок
                    }
                } else {
                    secureBroken = true;
                }
            }
        }
        return null;
    }

    /** Возвращает секрет или null (нет хранилища / нет ключа / некорректный ключ). */
    @JavascriptInterface
    public String secureGet(String key) {
        SharedPreferences p = securePrefs();
        if (p == null || key == null || !SECURE_KEY.matcher(key).matches()) return null;
        return p.getString(key, null);
    }

    /** Возвращает "ok" или текст ошибки. Значение ограничено 4 КБ. */
    @JavascriptInterface
    public String securePut(String key, String value) {
        SharedPreferences p = securePrefs();
        if (p == null) return "Защищённое хранилище недоступно";
        if (key == null || !SECURE_KEY.matcher(key).matches()) return "Некорректный ключ секрета";
        if (value == null || value.length() > 4096) return "Некорректное значение секрета";
        p.edit().putString(key, value).apply();
        return "ok";
    }

    /** Удаление секрета; "ok" или текст ошибки. */
    @JavascriptInterface
    public String secureDelete(String key) {
        SharedPreferences p = securePrefs();
        if (p == null) return "Защищённое хранилище недоступно";
        if (key == null || !SECURE_KEY.matcher(key).matches()) return "Некорректный ключ секрета";
        p.edit().remove(key).apply();
        return "ok";
    }

    // ------------------------------------------------------------------
    // Сохранение файлов (T0.4.5)
    // ------------------------------------------------------------------

    /**
     * JS вызывает: KaznacheiBridge.setContainerBackground("#RRGGBB").
     * Синхронизирует фон root-контейнера с текущей web-темой (светлая/тёмная),
     * чтобы на вырезах/системных панелях не было полос чужого цвета
     * (например, тёмная тема приложения при светлой системной).
     */
    @JavascriptInterface
    public void setContainerBackground(final String colorHex) {
        if (colorHex == null || colorHex.isEmpty()) return;
        activity.runOnUiThread(() -> {
            try {
                activity.setContainerBackgroundColor(android.graphics.Color.parseColor(colorHex.trim()));
            } catch (IllegalArgumentException ignored) {
                // некорректный цвет — игнорируем
            }
        });
    }

    /**
     * JS вызывает: KaznacheiBridge.saveFile(filename, contentBase64, mimeType).
     * Результат тостом из нативного кода (как в v1.4.0).
     */
    @JavascriptInterface
    public void saveFile(String filename, String contentBase64, String mimeType) {
        final String safeName = sanitizeFilename(filename);
        final String mime = (mimeType == null || mimeType.isEmpty()) ? "application/octet-stream" : mimeType;
        // T0.4.5: проверка размера ДО декодирования — гигантская base64-строка
        // способна вызвать OutOfMemoryError внутри Base64.decode раньше проверки
        // байтового размера.
        if (contentBase64 == null || contentBase64.length() > MAX_SAVE_BASE64_CHARS) {
            toast("Не удалось сохранить: файл больше 50 МБ");
            return;
        }
        final byte[] bytes;
        try {
            bytes = Base64.decode(contentBase64, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            toast("Не удалось сохранить: некорректные данные");
            return;
        }
        if (bytes.length == 0) {
            toast("Не удалось сохранить: пустой файл");
            return;
        }
        if (bytes.length > MAX_SAVE_BYTES) {
            toast("Не удалось сохранить: файл больше 50 МБ");
            return;
        }
        if (Build.VERSION.SDK_INT >= 29) {
            // API 29+: MediaStore.Downloads без разрешений (T0.2).
            saveViaMediaStore(safeName, mime, bytes);
        } else if (ContextCompat.checkSelfPermission(activity, Manifest.permission.WRITE_EXTERNAL_STORAGE)
                == PackageManager.PERMISSION_GRANTED) {
            saveLegacy(safeName, bytes);
        } else {
            // API 24–28: запрашиваем разрешение и завершаем запись после ответа.
            // Фоновый поток JavaBridge — requestPermissions только через UI-поток.
            pendingSave = new PendingSave(safeName, bytes);
            activity.runOnUiThread(() ->
                    activity.requestPermissions(new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE},
                            REQUEST_WRITE_STORAGE));
        }
    }

    void onRequestPermissionsResult(int requestCode, int[] grantResults) {
        if (requestCode == REQUEST_WRITE_STORAGE && pendingSave != null) {
            PendingSave save = pendingSave;
            pendingSave = null;
            if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                saveLegacy(save.filename, save.bytes);
            } else {
                toast("Нет разрешения на запись в Downloads");
            }
        }
    }

    void onActivityResult(int requestCode, int resultCode, Intent data) {
        // Зарезервировано: файловый выбор обрабатывается в MainActivity.
    }

    private static final class PendingSave {
        final String filename;
        final byte[] bytes;

        PendingSave(String filename, byte[] bytes) {
            this.filename = filename;
            this.bytes = bytes;
        }
    }

    /** T0.4.5: basename + белый список символов, запрет «..» и «/». */
    static String sanitizeFilename(String filename) {
        String name = filename == null ? "file" : filename;
        int slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        if (slash >= 0) name = name.substring(slash + 1);
        name = name.replace("..", "_").trim();
        if (name.isEmpty() || name.equals(".")) name = "file";
        String cleaned = SAFE_FILENAME.matcher(name).replaceAll("_");
        return cleaned.isEmpty() ? "file" : cleaned;
    }

    private void saveViaMediaStore(String filename, String mime, byte[] bytes) {
        try {
            android.content.ContentValues values = new android.content.ContentValues();
            values.put(android.provider.MediaStore.Downloads.DISPLAY_NAME, filename);
            values.put(android.provider.MediaStore.Downloads.MIME_TYPE, mime);
            android.net.Uri uri;
            if (Build.VERSION.SDK_INT >= 29) {
                uri = activity.getContentResolver().insert(
                        android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            } else {
                uri = null;
            }
            if (uri == null) {
                toast("Не удалось сохранить файл");
                return;
            }
            try (OutputStream os = activity.getContentResolver().openOutputStream(uri)) {
                if (os == null) throw new IOException("null stream");
                os.write(bytes);
            }
            toast("Сохранено в Downloads: " + filename);
        } catch (Exception e) {
            toast("Не удалось сохранить: " + e.getMessage());
        }
    }

    private void saveLegacy(String filename, byte[] bytes) {
        try {
            File downloads = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
            if (!downloads.exists() && !downloads.mkdirs()) {
                throw new IOException("не удалось создать каталог Downloads");
            }
            File target = new File(downloads, filename);
            try (java.io.FileOutputStream fos = new java.io.FileOutputStream(target)) {
                fos.write(bytes);
            }
            toast("Сохранено в Downloads: " + filename);
        } catch (Exception e) {
            toast("Не удалось сохранить: " + e.getMessage());
        }
    }

    // ------------------------------------------------------------------
    // Вспомогательное
    // ------------------------------------------------------------------

    /** Текущая версия нативной обёртки (versionName). */
    @JavascriptInterface
    public String getAppVersion() {
        return BuildConfig.VERSION_NAME;
    }

    /** T0.3.3: удаление старых скачанных APK: staging external/Download/updates и files/updates. */
    static void cleanupUpdatesDir(Context context) {
        for (File dir : new File[]{updatesDir(context), stagingUpdatesDir(context)}) {
            File[] files = dir.listFiles();
            if (files == null) continue;
            for (File f : files) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        }
    }

    static File updatesDir(Context context) {
        File dir = new File(context.getFilesDir(), UPDATES_DIR);
        if (!dir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
        }
        return dir;
    }

    /**
     * Каталог загрузки DownloadManager: {@code <external-files>/Download/updates/} —
     * путь обязан совпадать с setDestinationInExternalFilesDir(...) в installUpdate
     * (раньше receiver искал файл в <external-files>/updates/ и спасал только
     * fallback на COLUMN_LOCAL_URI).
     */
    static File stagingUpdatesDir(Context context) {
        File externalFiles = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        File dir = externalFiles == null
                ? new File(new File(context.getFilesDir(), Environment.DIRECTORY_DOWNLOADS), UPDATES_DIR)
                : new File(externalFiles, UPDATES_DIR);
        if (!dir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
        }
        return dir;
    }

    static void ensureNotificationChannel(Context context) {
        if (Build.VERSION.SDK_INT >= 26) { // T0.2: ветвление API 24–25
            android.app.NotificationManager nm =
                    (android.app.NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null && nm.getNotificationChannel(CHANNEL_UPDATES) == null) {
                android.app.NotificationChannel channel = new android.app.NotificationChannel(
                        CHANNEL_UPDATES,
                        context.getString(R.string.channel_updates),
                        android.app.NotificationManager.IMPORTANCE_DEFAULT);
                nm.createNotificationChannel(channel);
            }
        }
    }

    static void showNotification(Context context, String title, String text) {
        showNotification(context, title, text, null);
    }

    /**
     * v2.1.0 (B11): уведомление с опциональным PendingIntent (тап — установка
     * APK). PendingIntent создаётся вызывающим (receiver) с
     * FLAG_UPDATE_CURRENT | FLAG_IMMUTABLE. Тап по уведомлению больше не «мертв».
     */
    static void showNotification(Context context, String title, String text, android.app.PendingIntent contentIntent) {
        ensureNotificationChannel(context);
        android.app.Notification.Builder builder =
                Build.VERSION.SDK_INT >= 26
                        ? new android.app.Notification.Builder(context, CHANNEL_UPDATES)
                        : new android.app.Notification.Builder(context);
        builder.setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setContentTitle(title)
                .setContentText(text)
                .setAutoCancel(true);
        if (contentIntent != null) {
            builder.setContentIntent(contentIntent);
        }
        android.app.NotificationManager nm =
                (android.app.NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) {
            nm.notify(1001, builder.build());
        }
    }

    private void toast(String message) {
        Activity a = activity;
        a.runOnUiThread(() -> Toast.makeText(a, message, Toast.LENGTH_LONG).show());
    }

    /** SHA-256 файла потоком (T0.3.2). */
    static String sha256Hex(java.io.InputStream in) throws IOException, NoSuchAlgorithmException {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        byte[] buffer = new byte[8192];
        int read;
        while ((read = in.read(buffer)) != -1) {
            digest.update(buffer, 0, read);
        }
        StringBuilder sb = new StringBuilder();
        for (byte b : digest.digest()) {
            sb.append(Character.forDigit((b >> 4) & 0xF, 16));
            sb.append(Character.forDigit(b & 0xF, 16));
        }
        return sb.toString();
    }

    /** Постоянное сравнение контрольных сумм (timing-safe, T0.3.2). */
    static boolean checksumEquals(String expected, String actual) {
        byte[] a = (expected == null ? "" : expected).getBytes(StandardCharsets.US_ASCII);
        byte[] b = (actual == null ? "" : actual).getBytes(StandardCharsets.US_ASCII);
        return MessageDigest.isEqual(a, b);
    }

    // ------------------------------------------------------------------
    // v2.0.0 (T4.1): JS-мост — биометрия, FLAG_SECURE, lockGuard
    // ------------------------------------------------------------------

    /**
     * Доступность биометрии (androidx.biometric, API 24+): "available" |
     * "none_enrolled" | "no_hardware" | "hw_unavailable" | "unsupported" | "error".
     * Аккуратная обработка API < 30: BiometricManager библиотеки работает через
     * FingerprintManagerCompat на старых версиях.
     */
    @JavascriptInterface
    public String isBiometricAvailable() {
        try {
            if (Build.VERSION.SDK_INT < 24) return "unsupported";
            BiometricManager manager = BiometricManager.from(activity);
            // v2.0.1: явный класс аутентификаторов (no-arg версия deprecated);
            // BIOMETRIC_WEAK — отпечаток/лицо, на API < 30 androidx сам
            // переходит на FingerprintManagerCompat.
            int can = manager.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_WEAK);
            switch (can) {
                case BiometricManager.BIOMETRIC_SUCCESS:
                    return "available";
                case BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED:
                    return "none_enrolled";
                case BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE:
                    return "no_hardware";
                case BiometricManager.BIOMETRIC_ERROR_HW_UNAVAILABLE:
                    return "hw_unavailable";
                default:
                    return "error";
            }
        } catch (Exception e) {
            return "error";
        }
    }

    /**
     * Запуск BiometricPrompt для разблокировки приложения. Результат — через
     * biometricPoll(): {"state":"pending"|"ok"|"failed"|"error","error"?}.
     * API 30+: BIOMETRIC_WEAK | DEVICE_CREDENTIAL (fallback на системный ПИН).
     * API 24–29: BIOMETRIC_WEAK + negative button «Отмена» (комбинация с
     * DEVICE_CREDENTIAL на этих уровнях не поддерживается).
     */
    @JavascriptInterface
    public String promptBiometric() {
        if (Build.VERSION.SDK_INT < 24) return "Биометрия недоступна (нужен Android 7.0+)";
        String availability = isBiometricAvailable();
        boolean canFallbackToDeviceCredential = Build.VERSION.SDK_INT >= 30;
        if (!"available".equals(availability) && !canFallbackToDeviceCredential) {
            return "Биометрия не настроена на этом устройстве — введите ПИН";
        }
        biometricState = "pending";
        biometricError = null;
        try {
            activity.runOnUiThread(() -> {
                try {
                    Executor executor = ContextCompat.getMainExecutor(activity);
                    BiometricPrompt prompt = new BiometricPrompt(activity, executor, biometricCallback);
                    BiometricPrompt.PromptInfo.Builder builder = new BiometricPrompt.PromptInfo.Builder()
                            .setTitle("Разблокировка «Казначея»")
                            .setSubtitle("Подтвердите вход в приложение");
                    if (Build.VERSION.SDK_INT >= 30) {
                        builder.setAllowedAuthenticators(
                                BiometricManager.Authenticators.BIOMETRIC_WEAK
                                        | BiometricManager.Authenticators.DEVICE_CREDENTIAL);
                    } else {
                        builder.setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_WEAK)
                                .setNegativeButtonText("Отмена");
                    }
                    prompt.authenticate(builder.build());
                } catch (Exception e) {
                    biometricState = "error";
                    biometricError = e.getMessage() == null ? "Не удалось запустить биометрию" : e.getMessage();
                }
            });
            return "ok";
        } catch (Exception e) {
            biometricState = "error";
            biometricError = e.getMessage() == null ? "Не удалось запустить биометрию" : e.getMessage();
            return "error";
        }
    }

    private final BiometricPrompt.AuthenticationCallback biometricCallback =
            new BiometricPrompt.AuthenticationCallback() {
                @Override
                public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                    biometricState = "ok";
                    biometricError = null;
                }

                @Override
                public void onAuthenticationError(int errorCode, CharSequence errString) {
                    // Отмена пользователем / negative button — «failed» (можно повторить),
                    // прочие (нет биометрии, ошибка датчика, блокировка) — «error».
                    if (errorCode == BiometricPrompt.ERROR_NEGATIVE_BUTTON
                            || errorCode == BiometricPrompt.ERROR_USER_CANCELED) {
                        biometricState = "failed";
                    } else {
                        biometricState = "error";
                    }
                    biometricError = errString == null ? null : errString.toString();
                }
            };

    /** Опрос результата биометрии: {"state":"pending"|"ok"|"failed"|"error","error"?}. */
    @JavascriptInterface
    public String biometricPoll() {
        try {
            org.json.JSONObject json = new org.json.JSONObject();
            json.put("state", biometricState);
            if (biometricError != null) json.put("error", biometricError);
            return json.toString();
        } catch (Exception e) {
            return "{\"state\":\"pending\"}";
        }
    }

    /**
     * FLAG_SECURE (T4.1): запрет скриншотов и превью в списке задач при
     * включённой блокировке. Значение дублируется в NATIVE_PREFS и
     * восстанавливается MainActivity.onCreate ДО показа контента.
     */
    @JavascriptInterface
    public String setSecureFlag(final boolean enabled) {
        activity.getSharedPreferences(NATIVE_PREFS, Context.MODE_PRIVATE)
                .edit().putBoolean(KEY_SECURE_FLAG, enabled).apply();
        activity.runOnUiThread(() -> {
            if (enabled) {
                activity.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
            } else {
                activity.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
            }
        });
        return "ok";
    }

    /**
     * Экран блокировки активен (T4.1): системный «Назад» уводит приложение
     * в фон (moveTaskToBack), экран ПИНа нельзя обойти.
     */
    @JavascriptInterface
    public String setLockGuard(final boolean enabled) {
        lockGuardEnabled = enabled;
        return "ok";
    }

    // ------------------------------------------------------------------
    // v2.0.0 (T4.2): локальные уведомления (двухканальная архитектура)
    // ------------------------------------------------------------------

    /**
     * Мгновенное локальное уведомление (пороги бюджета 80%/100% после мутаций
     * и синк-пула). deepLink — type kaznachei://add (пустая строка — просто
     * открыть приложение). При hideAmounts web присылает текст БЕЗ сумм.
     * Возвращает "ok" или текст ошибки (нет разрешения POST_NOTIFICATIONS).
     */
    @JavascriptInterface
    public String showLocalNotification(String title, String body, String deepLink) {
        if (title == null || body == null) return "Некорректные параметры уведомления";
        try {
            if (!LocalNotifications.canPost(activity)) {
                return "Нет разрешения на уведомления (Android 13+)";
            }
            String type = DeepLinkUtil.normalize(deepLink);
            // v2.0.1: уникальный id на каждый пуш (было — unix-секунды).
            int id = LOCAL_NOTIF_SEQ.getAndIncrement();
            LocalNotifications.show(activity, LocalNotifications.CHANNEL_BUDGET, id,
                    title, body, type == null ? "" : type);
            return "ok";
        } catch (Exception e) {
            return "Ошибка уведомления: " + e.getMessage();
        }
    }

    /**
     * Разрешение POST_NOTIFICATIONS (API 33+) — вызывается web при включении
     * ПЕРВОГО тумблера уведомлений. Возвращает "granted" | "requested" | "unavailable".
     */
    @JavascriptInterface
    public String ensureNotificationsPermission() {
        try {
            if (Build.VERSION.SDK_INT < 33) return "granted";
            if (ContextCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS)
                    == android.content.pm.PackageManager.PERMISSION_GRANTED) {
                return "granted";
            }
            activity.runOnUiThread(() ->
                    activity.requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 2003));
            return "requested";
        } catch (Exception e) {
            return "unavailable";
        }
    }

    /**
     * Снимок ReminderState (T4.2 канал 2) → SharedPreferences + расписание
     * WorkManager (вечернее напоминание, регулярные платежи). Выключенные
     * тумблеры отменяют соответствующие задачи. Строго локально.
     */
    @JavascriptInterface
    public String syncReminderState(String json) {
        try {
            if (json == null || json.isEmpty()) {
                androidx.work.WorkManager.getInstance(activity).cancelUniqueWork(ReminderScheduler.WORK_EVENING);
                androidx.work.WorkManager.getInstance(activity).cancelUniqueWork(ReminderScheduler.WORK_RECURRING);
                return "ok";
            }
            ReminderScheduler.apply(activity, json);
            return "ok";
        } catch (Exception e) {
            return "Ошибка ReminderState: " + e.getMessage();
        }
    }

    // ------------------------------------------------------------------
    // v2.0.0 (T4.3): виджет и deep links
    // ------------------------------------------------------------------

    /**
     * Снимок WidgetState → SharedPreferences + перерисовка виджета.
     * WorkManager не видит IndexedDB — данные приходят только через мост.
     */
    @JavascriptInterface
    public String updateWidgetData(String json) {
        // v2.1.0 (A9): пустой снимок — сброс виджета (стирается WidgetState,
        // отменяется WORK_WIDGET) — используется при «Удалить все данные».
        if (json != null && json.isEmpty()) {
            try {
                WidgetUpdater.clearAndRender(activity);
                return "ok";
            } catch (Exception e) {
                return "Ошибка WidgetState: " + e.getMessage();
            }
        }
        if (json == null) return "Некорректный WidgetState";
        try {
            WidgetUpdater.storeAndRender(activity, json);
            return "ok";
        } catch (Exception e) {
            return "Ошибка WidgetState: " + e.getMessage();
        }
    }

    /** Принудительная перерисовка виджета из сохранённого снимка (для отладки). */
    @JavascriptInterface
    public String refreshWidget() {
        try {
            WidgetUpdater.recalcAndUpdate(activity);
            return "ok";
        } catch (Exception e) {
            return "Ошибка WidgetState: " + e.getMessage();
        }
    }

    /**
     * v2.1.0 (B13): отмена незавершённой OAuth-сессии Google при разрушении
     * активности (onDestroy) — loopback-сервер и поток ожидания не переживают
     * активность и не держат порт/поток зря.
     */
    void cancelPendingAuth() {
        if (gdriveAuth != null) {
            gdriveAuth.cancel();
        }
    }

    /**
     * Невыданный deep link kaznachei://add?type=... — читающий ПОТРЕБЛЯЕТ
     * ссылку. Пустая строка — нет ссылки. Пока экран ПИНа активен, web не
     * читает pending (ссылка откроет форму только после разблокировки).
     */
    @JavascriptInterface
    public String consumePendingDeepLink() {
        String type = pendingDeepLink;
        pendingDeepLink = "";
        return type;
    }
}
