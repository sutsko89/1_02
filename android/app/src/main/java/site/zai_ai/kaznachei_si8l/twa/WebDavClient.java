package site.zai_ai.kaznachei_si8l.twa;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.function.Function;

import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;

/**
 * v1.6.1: нативный WebDAV-клиент на OkHttp (T2.1) — БЕЗ android.*-зависимостей,
 * поэтому покрывается JVM-тестами (WebDavClientTest).
 *
 * Почему OkHttp: java.net.HttpURLConnection в принципе не поддерживает
 * WebDAV-методы (PROPFIND/MKCOL нельзя выставить через setRequestMethod —
 * выбрасывается ProtocolException), а в v1.6.0 setRequestMethod вообще
 * не вызывался — все пять методов уходили как GET и Яндекс отвечал 405.
 *
 * Безопасность:
 *  - baseUrl фиксирован https://webdav.yandex.ru/ (мост передаёт константу);
 *    ручные редиректы следуют ТОЛЬКО внутри этого префикса (макс. 3);
 *  - Authorization нативная сторона берёт сама (EncryptedSharedPreferences) —
 *    пароль приложения не попадает в JS;
 *  - тела ответов читаются только для GET/PROPFIND, лимит 10 МБ;
 *  - таймауты 15/30/30 с.
 *
 * Возвращает JSON для JS: {"status":200,"bodyBase64":"...","date":"..."}
 * или {"status":0,"error":"..."}. Поле date — RAW HTTP-заголовок Date
 * сервера (v1.6.1): по нему JS считает дрейф часов честно, по серверному
 * времени, а не по createdAt офлайн-батчей.
 */
public class WebDavClient {

    /** Отдельный allowlist WebDAV (НЕ смешивать с ALLOWED_UPDATE_PREFIX обновлений). */
    public static final String WEBDAV_BASE = "https://webdav.yandex.ru/";

    public static final Set<String> WEBDAV_METHODS =
            new HashSet<>(Arrays.asList("PROPFIND", "GET", "PUT", "DELETE", "MKCOL"));

    private static final long MAX_RESPONSE_BYTES = 10L * 1024 * 1024;
    private static final int MAX_REDIRECTS = 3;

    private final String baseUrl;
    private final String credsBase64;
    private final String userAgent;
    private final OkHttpClient client;
    /** Кодировщик base64 (мост передаёт android.util.Base64 NO_WRAP; тесты — java.util.Base64). */
    private final Function<byte[], String> base64Encode;

    /** Продакшн: allowlist строго webdav.yandex.ru, base64 — android.util.Base64. */
    public WebDavClient(String credsBase64, String userAgent) {
        this(WEBDAV_BASE, credsBase64, userAgent, WebDavClient::androidBase64);
    }

    /** Тесты: переопределение baseUrl (http://127.0.0.1:port/) и кодировщика. */
    public WebDavClient(String baseUrl, String credsBase64, String userAgent, Function<byte[], String> base64Encode) {
        this.baseUrl = baseUrl;
        this.credsBase64 = credsBase64;
        this.userAgent = userAgent;
        this.base64Encode = base64Encode;
        this.client = new OkHttpClient.Builder()
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(30, TimeUnit.SECONDS)
                .writeTimeout(30, TimeUnit.SECONDS)
                .followRedirects(false) // ручные редиректы — только внутри allowlist
                .retryOnConnectionFailure(true)
                .build();
    }

    /** Ссылка из продакшн-конструктора; на JVM не вызывается (там свой кодировщик). */
    private static String androidBase64(byte[] data) {
        return android.util.Base64.encodeToString(data, android.util.Base64.NO_WRAP);
    }

    /**
     * path — относительный путь от корня Диска (без ведущего "/").
     * body может быть null (тело не нужно) — для PROPFIND/MKCOL/DELETE уходит
     * пустое тело (OkHttp требует тело для не-GET/HEAD методов).
     */
    public String request(String method, String path, byte[] body) {
        if (method == null || !WEBDAV_METHODS.contains(method)) {
            return "{\"status\":0,\"error\":\"Метод не входит в allowlist WebDAV\"}";
        }
        if (!isValidPath(path)) {
            return "{\"status\":0,\"error\":\"Некорректный путь WebDAV\"}";
        }
        String currentPath = path;
        try {
            for (int redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
                Request.Builder rb = new Request.Builder()
                        .url(baseUrl + currentPath)
                        .header("Authorization", "Basic " + credsBase64)
                        .header("User-Agent", userAgent);
                if ("PROPFIND".equals(method)) {
                    rb.header("Depth", "1"); // список файлов каталога
                }
                // OkHttp: GET обязан быть без тела, остальные методы — с телом
                // (пустым, если содержимого нет). PUT несёт полезную нагрузку.
                RequestBody rbBody = null;
                if ("PUT".equals(method)) {
                    rbBody = body != null && body.length > 0
                            ? RequestBody.create(body, MediaType.parse("application/octet-stream"))
                            : emptyBody();
                } else if (!"GET".equals(method)) {
                    rbBody = emptyBody(); // PROPFIND, MKCOL, DELETE — пустое тело (Content-Length: 0)
                }
                rb.method(method, rbBody);
                Response response = client.newCall(rb.build()).execute();
                int code = response.code();
                try {
                    if (code >= 300 && code < 400) {
                        String location = response.header("Location");
                        if (redirects < MAX_REDIRECTS && location != null && location.startsWith(baseUrl)) {
                            currentPath = location.substring(baseUrl.length());
                            continue;
                        }
                        return "{\"status\":0,\"error\":\"Перенаправление вне allowlist WebDAV\"}";
                    }
                    String date = response.header("Date");
                    if (code >= 200 && code < 300 && ("GET".equals(method) || "PROPFIND".equals(method))) {
                        InputStream in = response.body() != null ? response.body().byteStream() : null;
                        if (in == null) {
                            return statusJson(code, date, null, base64Encode);
                        }
                        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
                        byte[] chunk = new byte[8192];
                        long total = 0;
                        int read;
                        while ((read = in.read(chunk)) != -1) {
                            total += read;
                            if (total > MAX_RESPONSE_BYTES) {
                                return "{\"status\":0,\"error\":\"Ответ больше 10 МБ\"}";
                            }
                            buffer.write(chunk, 0, read);
                        }
                        return statusJson(code, date, buffer.toByteArray(), base64Encode);
                    }
                    return statusJson(code, date, null, base64Encode);
                } finally {
                    response.close();
                }
            }
            return "{\"status\":0,\"error\":\"Превышено число перенаправлений\"}";
        } catch (Exception e) {
            return "{\"status\":0,\"error\":\"Сеть недоступна: " + jsonEscape(String.valueOf(e.getMessage())) + "\"}";
        }
    }

    /**
     * v1.7.0: RequestBody.create(new byte[0], null) вместо анонимного RequestBody —
     * у анонимного contentLength() был -1, и OkHttp уходил в
     * Transfer-Encoding: chunked; некоторые WebDAV-серверы (прокси) такое
     * ломало. Теперь уходят ровные Content-Length: 0.
     */
    private static RequestBody emptyBody() {
        return RequestBody.create(new byte[0], null);
    }

    private static String statusJson(int status, String date, byte[] bodyBytes, Function<byte[], String> base64Encode) {
        StringBuilder sb = new StringBuilder("{\"status\":").append(status);
        if (date != null) {
            sb.append(",\"date\":\"").append(jsonEscape(date)).append('"');
        }
        if (bodyBytes != null) {
            sb.append(",\"bodyBase64\":\"")
                    .append(base64Encode.apply(bodyBytes))
                    .append('"');
        }
        return sb.append('}').toString();
    }

    /** Путь: непустой (кроме PROPFIND корня — проверяет мост), без "/", "..", не-ASCII, ≤ 600. */
    public static boolean isValidPath(String path) {
        if (path == null) return false;
        if (path.isEmpty()) return true; // корень Диска допустим только для PROPFIND — проверяет мост
        if (path.startsWith("/") || path.contains("..") || path.length() > 600) return false;
        for (int i = 0; i < path.length(); i++) {
            char c = path.charAt(i);
            if (c < 0x21 || c > 0x7E) return false;
        }
        return true;
    }

    private static String jsonEscape(String s) {
        if (s == null) return "";
        return s.replace("\\", "\\\\").replace("\"", "\\\"")
                .replace("\n", " ").replace("\r", " ");
    }
}
