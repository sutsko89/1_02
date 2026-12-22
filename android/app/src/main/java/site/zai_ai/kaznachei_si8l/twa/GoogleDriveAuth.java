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
import java.util.concurrent.atomic.AtomicReference;

import okhttp3.OkHttpClient;

import org.json.JSONObject;

/**
 * v1.7.0: одноразовая OAuth-сессия Google (первое подключение Google Диска).
 *
 * Поток: Chrome Custom Tab + PKCE S256 + loopback redirect (http://127.0.0.1:PORT,
 * тип клиента Desktop) → пользователь входит → Google редиректит на
 * 127.0.0.1:PORT/?code=… → локальный ServerSocket принимает код и отвечает
 * страницей «вернитесь в приложение» → обмен code на токены
 * (access_type=offline&prompt=consent → долгосрочный refresh_token).
 *
 * Потокобезопасность: @JavascriptInterface-вызовы приходят на фоновом потоке
 * JavaBridge; долгое ожидание входа НЕ блокирует мост — start() запускает
 * фоновый поток, JS опрашивает результат через gdriveAuthPoll().
 *
 * Безопасность:
 *  - loopback-сервер слушает ТОЛЬКО 127.0.0.1 (не 0.0.0.0), один accept,
 *    таймаут 5 минут;
 *  - state не нужен (PKCE verifier — секрет, известный только приложению);
 *  - refresh_token возвращается JS ОДИН раз (для сохранения в
 *    EncryptedSharedPreferences и для QR второго устройства), не кешируется.
 */
final class GoogleDriveAuth {

    private static final int WAIT_TIMEOUT_MS = 5 * 60_000;
    /** 1 МБ — верхний предел «ответа» браузера по loopback (защита от зависания). */
    private static final int MAX_REQUEST_LINE = 1024 * 1024;

    private ServerSocket server;
    private Thread worker;
    private volatile boolean cancelled;
    private final AtomicReference<String> result = new AtomicReference<>(null);

    /**
     * Запускает loopback-сервер, открывает Chrome Custom Tab и возвращает "ok".
     * Итог появляется в poll(): {"state":"ok","refreshToken":…} или
     * {"state":"error","error":…}.
     */
    synchronized String start(Activity activity, String clientId, String clientSecret) {
        stopWorker();
        cancelled = false;
        result.set(null);
        String[] pkce = GdriveOAuth.generatePkce();
        try {
            server = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"));
            server.setSoTimeout(WAIT_TIMEOUT_MS);
        } catch (Exception e) {
            server = null;
            return "Не удалось открыть локальный порт для входа Google: " + safe(e.getMessage());
        }
        final String redirectUri = "http://127.0.0.1:" + server.getLocalPort();
        final String authUrl = GdriveOAuth.authUrl(clientId, redirectUri, pkce[1]);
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
        try (Socket socket = local.accept()) {
            socket.setSoTimeout(10_000);
            String requestLine = readRequestLine(socket.getInputStream());
            // Отвечаем пользователю СРАЗУ (до обмена токенов): окно браузера закроется.
            respondHtml(socket, "Вход в Google завершён — вернитесь в приложение «Казначей».");
            if (requestLine == null) {
                return "{\"state\":\"error\",\"error\":\"Пустой ответ от браузера\"}";
            }
            // "GET /?code=4/0A…&scope=… HTTP/1.1"
            int space = requestLine.indexOf(' ');
            String target = space >= 0 ? requestLine.substring(space + 1, requestLine.lastIndexOf(' ')) : requestLine;
            Uri parsed = Uri.parse("http://127.0.0.1" + target);
            String code = parsed.getQueryParameter("code");
            String errorParam = parsed.getQueryParameter("error");
            if (code == null || code.isEmpty()) {
                return "{\"state\":\"error\",\"error\":" + JSONObject.quote(
                        errorParam != null && !errorParam.isEmpty()
                                ? "Google отклонил вход: " + errorParam
                                : "Google не вернул код авторизации") + "}";
            }
            String tokens = GdriveOAuth.exchangeCode(GdriveOAuth.DEFAULT_TOKEN_BASE, clientId, clientSecret,
                    code, codeVerifier, redirectUri, new OkHttpClient());
            if (tokens == null) {
                return "{\"state\":\"error\",\"error\":\"Сеть недоступна при обмене кода на токены\"}";
            }
            JSONObject json = new JSONObject(tokens);
            String refreshToken = json.optString("refresh_token", null);
            if (refreshToken == null || refreshToken.isEmpty()) {
                return "{\"state\":\"error\",\"error\":\"Google не вернул refresh_token — повторите вход\"}";
            }
            JSONObject ok = new JSONObject().put("state", "ok").put("refreshToken", refreshToken);
            return ok.toString();
        } catch (SocketTimeoutException e) {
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
