package site.zai_ai.kaznachei_si8l.twa;

import android.app.Activity;
import android.net.Uri;

import androidx.browser.customtabs.CustomTabsIntent;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import okhttp3.OkHttpClient;

import org.json.JSONObject;

/**
 * v1.7.0: одноразовая OAuth-сессия Google (первое подключение Google Диска).
 *
 * Поток: Chrome Custom Tab + PKCE S256 + loopback redirect (http://127.0.0.1:PORT,
 * тип клиента Desktop) → пользователь входит → Google редиректит на
 * 127.0.0.1:PORT/?code=…&state=… → локальный ServerSocket принимает код и
 * отвечает страницей «вернитесь в приложение» → обмен code на токены
 * (access_type=offline&prompt=consent → долгосрочный refresh_token).
 *
 * Потокобезопасность: @JavascriptInterface-вызовы приходят на фоновом потоке
 * JavaBridge; долгое ожидание входа НЕ блокирует мост — start() запускает
 * фоновый поток, JS опрашивает результат через gdriveAuthPoll().
 *
 * Безопасность:
 *  - loopback-сервер слушает ТОЛЬКО 127.0.0.1 (не 0.0.0.0), таймаут 5 минут;
 *  - v1.7.1: соединения принимаются ЦИКЛОМ до успеха/таймаута — пустые
 *    preconnect-сокеты Chrome (соединение без HTTP-запроса) и служебные
 *    запросы (/favicon.ico → 204) не съедают единственный accept и не
 *    ломают вход;
 *  - v1.7.1: CSRF-параметр state — случайное значение уходит в Google вместе
 *    с запросом и сверяется с state редиректа (защита от подделки redirect);
 *  - v1.7.1: разбор requestLine безопасен при любом числе пробелов (строки
 *    без HTTP-версии или мусор не роняют поток);
 *  - PKCE verifier — секрет, известный только приложению;
 *  - refresh_token возвращается JS ОДИН раз (для сохранения в
 *    EncryptedSharedPreferences и для QR второго устройства), не кешируется.
 */
final class GoogleDriveAuth {

    private static final int WAIT_TIMEOUT_MS = 5 * 60_000;
    /** Максимальный тик ожидания accept() — чтобы вовремя замечать cancel(). */
    private static final int ACCEPT_TICK_MS = 60_000;
    /** 1 МБ — верхний предел «ответа» браузера по loopback (защита от зависания). */
    private static final int MAX_REQUEST_LINE = 1024 * 1024;

    /** v2.1.0 (C22): ОДИН переиспользуемый OkHttp-клиент с таймаутами для обмена
     * кода на токены — раньше создавался new OkHttpClient() на каждый вход
     * (без таймаутов: зависший обмен висел вечно). */
    private static final OkHttpClient HTTP = new OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .build();

    private ServerSocket server;
    private Thread worker;
    private volatile boolean cancelled;
    private final AtomicReference<String> result = new AtomicReference<>(null);
    /** CSRF-параметр state: генерируется В start() на сессию (v2.1.0 C22),
     * сверяется с state редиректа через MessageDigest.isEqual (constant-time). */
    private volatile String state;

    /**
     * Запускает loopback-сервер, открывает Chrome Custom Tab и возвращает "ok".
     * Итог появляется в poll(): {"state":"ok","refreshToken":…} или
     * {"state":"error","error":…}.
     */
    synchronized String start(Activity activity, String clientId, String clientSecret) {
        stopWorker();
        cancelled = false;
        result.set(null);
        // v2.1.0 (C22): state генерируется в start() — раньше генерировался при
        // создании объекта (до старта сессии), что позволяло сессии стартовать
        // со state, уже побывавшим в памяти дольше необходимого.
        this.state = GdriveOAuth.generateState();
        String[] pkce = GdriveOAuth.generatePkce();
        try {
            server = new ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"));
            server.setSoTimeout(ACCEPT_TICK_MS);
        } catch (Exception e) {
            server = null;
            return "Не удалось открыть локальный порт для входа Google: " + safe(e.getMessage());
        }
        final String redirectUri = "http://127.0.0.1:" + server.getLocalPort();
        final String authUrl = GdriveOAuth.authUrl(clientId, redirectUri, pkce[1], state);
        // Custom Tab обязан запускаться на UI-потоке.
        final boolean[] launched = {false};
        final Exception[] launchError = {null};
        activity.runOnUiThread(() -> {
            try {
                CustomTabsIntent tabs = new CustomTabsIntent.Builder().setShowTitle(true).build();
                tabs.intent.setData(Uri.parse(authUrl));
                activity.startActivity(tabs.intent);
                launched[0] = true;
            } catch (Exception e) {
                // нет браузера/Custom Tabs — пробуем обычный ACTION_VIEW (тоже ок для loopback)
                try {
                    activity.startActivity(new IntentWithView(authUrl));
                    launched[0] = true;
                } catch (Exception e2) {
                    launchError[0] = e2;
                }
            }
        });
        // runOnUiThread асинхронный — ждём короткое время, чтобы успеть поймать ошибку запуска.
        for (int i = 0; i < 50 && !launched[0] && launchError[0] == null; i++) {
            try {
                Thread.sleep(20);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                break;
            }
        }
        if (launchError[0] != null) {
            closeServer();
            return "Браузер недоступен — установите Chrome или любой браузер: " + safe(launchError[0].getMessage());
        }
        final String verifier = pkce[0];
        worker = new Thread(() -> result.set(waitAndExchange(verifier, redirectUri, clientId, clientSecret)));
        worker.setDaemon(true);
        worker.setName("kaznachei-gdrive-oauth");
        worker.start();
        return "ok";
    }

    /** {"state":"pending"} | {"state":"ok","refreshToken":…} | {"state":"error","error":…}. */
    synchronized String poll() {
        String r = result.get();
        return r != null ? r : "{\"state\":\"pending\"}";
    }

    /** Отмена ожидания: сервер закрывается, следующий poll() вернёт ошибку «отменено». */
    synchronized void cancel() {
        cancelled = true;
        closeServer();
        result.compareAndSet(null, "{\"state\":\"error\",\"error\":\"Вход в Google отменён\"}");
    }

    // ------------------------------------------------------------------
    // Внутреннее
    // ------------------------------------------------------------------

    private String waitAndExchange(String codeVerifier, String redirectUri, String clientId, String clientSecret) {
        ServerSocket local = server;
        if (local == null) return "{\"state\":\"error\",\"error\":\"Вход не был запущен\"}";
        final long deadline = System.currentTimeMillis() + WAIT_TIMEOUT_MS;
        try {
            // v1.7.1: ЦИКЛ accept до успеха/отмены/таймаута. Chrome и другие браузеры
            // открывают «пустые» preconnect-сокеты и запрашивают /favicon.ico — они
            // НЕ должны съедать единственный accept (баг ревью v1.7.0: «пустой ответ
            // от браузера» и падение входа до того, как пользователь увидел страницу).
            while (!cancelled) {
                long remainingMs = deadline - System.currentTimeMillis();
                if (remainingMs <= 0) break;
                local.setSoTimeout((int) Math.min(remainingMs, ACCEPT_TICK_MS));
                final Socket socket;
                try {
                    socket = local.accept();
                } catch (SocketTimeoutException tick) {
                    continue; // тик: пересматриваем deadline и cancelled
                }
                try (Socket s = socket) {
                    s.setSoTimeout(10_000);
                    final String requestLine;
                    try {
                        requestLine = readRequestLine(s.getInputStream());
                    } catch (SocketTimeoutException read) {
                        // соединение открыто, но запрос не пришёл (preconnect) — ждём редирект дальше
                        continue;
                    }
                    if (requestLine == null || requestLine.isEmpty()) {
                        // preconnect: соединение закрыто ДО запроса — ждём редирект дальше
                        continue;
                    }
                    String target = extractTarget(requestLine);
                    if (target == null) {
                        // не смогли разобрать строку запроса (мусор/неполная строка)
                        respondHtml(s, "Некорректный запрос — вернитесь в приложение и повторите вход.");
                        continue;
                    }
                    Uri parsed = Uri.parse("http://127.0.0.1" + target);
                    String path = parsed.getPath();
                    if ("/favicon.ico".equals(path) || "/robots.txt".equals(path)) {
                        respond204(s); // служебный запрос браузера — не наш редирект
                        continue;
                    }
                    String returnedState = parsed.getQueryParameter("state");
                    // v1.7.1: CSRF-проверка state — редирект с чужим/пустым state игнорируем.
                    // v2.1.0 (C22): сравнение через MessageDigest.isEqual (constant-time).
                    if (returnedState == null || state == null
                            || !MessageDigest.isEqual(
                                    state.getBytes(StandardCharsets.US_ASCII),
                                    returnedState.getBytes(StandardCharsets.US_ASCII))) {
                        respondHtml(s, "Проверка безопасности не пройдена — вернитесь в приложение и повторите вход.");
                        continue;
                    }
                    String code = parsed.getQueryParameter("code");
                    String errorParam = parsed.getQueryParameter("error");
                    // Отвечаем пользователю СРАЗУ (до обмена токенов): окно браузера закроется.
                    respondHtml(s, "Вход в Google завершён — вернитесь в приложение «Казначей».");
                    if (code == null || code.isEmpty()) {
                        return "{\"state\":\"error\",\"error\":" + JSONObject.quote(
                                errorParam != null && !errorParam.isEmpty()
                                        ? "Google отклонил вход: " + errorParam
                                        : "Google не вернул код авторизации") + "}";
                    }
                    String tokens = GdriveOAuth.exchangeCode(GdriveOAuth.DEFAULT_TOKEN_BASE, clientId, clientSecret,
                            code, codeVerifier, redirectUri, HTTP);
                    if (tokens == null) {
                        return "{\"state\":\"error\",\"error\":\"Сеть недоступна при обмене кода на токены\"}";
                    }
                    JSONObject json = new JSONObject(tokens);
                    // v2.1.0 (A3): isNull вместо optString(key, null) — на Android
                    // org.json при ЯВНОМ JSON-null возвращает строку "null".
                    String refreshToken = json.isNull("refresh_token") ? null : json.optString("refresh_token", null);
                    if (refreshToken == null || refreshToken.isEmpty()) {
                        return "{\"state\":\"error\",\"error\":\"Google не вернул refresh_token — повторите вход\"}";
                    }
                    return new JSONObject().put("state", "ok").put("refreshToken", refreshToken).toString();
                }
            }
            return cancelled
                    ? "{\"state\":\"error\",\"error\":\"Вход в Google отменён\"}"
                    : "{\"state\":\"error\",\"error\":\"Время ожидания входа в Google истекло (5 минут)\"}";
        } catch (Exception e) {
            if (cancelled) return "{\"state\":\"error\",\"error\":\"Вход в Google отменён\"}";
            return "{\"state\":\"error\",\"error\":" + JSONObject.quote("Ошибка ожидания входа: " + safe(e.getMessage())) + "}";
        } finally {
            closeServer();
        }
    }

    /**
     * Target из строки запроса безопасно при ЛЮБОМ числе пробелов:
     *   «GET /?code=… HTTP/1.1» → «/?code=…»; «GET /?code=…» (без версии) → «/?code=…»;
     *   «GET», пустая или мусор (пробел внутри target) → null.
     * Прежний substring(first+1, lastIndexOf(' ')) при < 2 пробелов бросал
     * IndexOutOfBoundsException и ронял поток входа (ревью v1.7.0).
     */
    private static String extractTarget(String requestLine) {
        int first = requestLine.indexOf(' ');
        if (first < 0) return null;
        int last = requestLine.lastIndexOf(' ');
        String target = last > first
                ? requestLine.substring(first + 1, last)
                : requestLine.substring(first + 1);
        target = target.trim();
        if (target.isEmpty() || target.contains(" ") || target.contains("\t")) return null;
        return target;
    }

    /** Первая строка HTTP-запроса от браузера (ограничена 1 МБ). */
    private static String readRequestLine(InputStream in) throws Exception {
        BufferedReader reader = new BufferedReader(new InputStreamReader(in, StandardCharsets.US_ASCII));
        StringBuilder sb = new StringBuilder();
        int c;
        while ((c = reader.read()) != -1) {
            if (c == '\n') break;
            if (c == '\r') continue;
            sb.append((char) c);
            if (sb.length() > MAX_REQUEST_LINE) return null;
        }
        return sb.length() == 0 ? null : sb.toString();
    }

    private static void respondHtml(Socket socket, String message) {
        try {
            String html = "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>Казначей</title></head>"
                    + "<body style=\"font-family:sans-serif;text-align:center;padding-top:48px\">"
                    + "<h2>" + message + "</h2>"
                    + "<p>Это окно можно закрыть.</p></body></html>";
            byte[] body = html.getBytes(StandardCharsets.UTF_8);
            OutputStream out = socket.getOutputStream();
            out.write(("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: "
                    + body.length + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
            out.write(body);
            out.flush();
        } catch (Exception ignored) {
            // браузер уже закрыл соединение — не критично
        }
    }

    /** Служебные запросы браузера (favicon/robots) — пустой 204 без тела. */
    private static void respond204(Socket socket) {
        try {
            OutputStream out = socket.getOutputStream();
            out.write("HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
            out.flush();
        } catch (Exception ignored) {
            // соединение уже закрыто — не критично
        }
    }

    private synchronized void closeServer() {
        if (server != null) {
            try {
                server.close();
            } catch (Exception ignored) {
                // уже закрыт
            }
            server = null;
        }
    }

    private void stopWorker() {
        closeServer();
        if (worker != null) {
            worker.interrupt();
            worker = null;
        }
    }

    private static String safe(String s) {
        return s == null ? "ошибка" : s.replace("\n", " ").replace("\r", " ");
    }

    /** Вспомогательный intent (fallback без Custom Tabs). */
    private static final class IntentWithView extends android.content.Intent {
        IntentWithView(String url) {
            super(android.content.Intent.ACTION_VIEW, Uri.parse(url));
            addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
        }
    }
}
