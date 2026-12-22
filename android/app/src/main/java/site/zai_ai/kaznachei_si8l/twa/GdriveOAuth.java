package site.zai_ai.kaznachei_si8l.twa;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;

import okhttp3.FormBody;
import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;

/**
 * v1.7.0: OAuth 2.0 для Google Диска — чистый Java+OkHttp (без android.*),
 * покрывается JVM-тестами (GdriveOAuthTest).
 *
 * Архитектура (v1.7.0, ТЗ раздел «Google Диск как основной транспорт»):
 *  - scope ТОЛЬКО https://www.googleapis.com/auth/drive.file — non-sensitive:
 *    без CASA-аудита; приложение видит ТОЛЬКО файлы, созданные самим приложением;
 *  - access_type=offline + prompt=consent → долгосрочный refresh_token
 *    (живёт, пока пользователь не отозвал доступ; важно: OAuth consent screen
 *    должен быть в статусе In Production — иначе refresh-токены протухают
 *    через 7 дней, см. docs/gdrive-setup.md);
 *  - PKCE S256 (RFC 7636) + loopback redirect http://127.0.0.1:PORT —
 *    тип клиента Desktop; Google на практике требует client_secret для
 *    Desktop-клиентов даже с PKCE — он передаётся из BuildConfig
 *    (GDRIVE_CLIENT_ID / GDRIVE_CLIENT_SECRET через GitHub Secrets, в git не коммитится);
 *  - endpoint авторизации открывается в браузере (Chrome Custom Tab), поэтому
 *    НЕ входит в allowlist HTTP-клиента; allowlist охватывает только
 *    https://oauth2.googleapis.com/ (обмен токенов) и https://www.googleapis.com/ (API).
 */
public final class GdriveOAuth {

    public static final String DEFAULT_TOKEN_BASE = "https://oauth2.googleapis.com/";
    public static final String DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";

    private GdriveOAuth() {
    }

    /**
     * PKCE-пара {code_verifier, code_challenge}. verifier — 64 base64url-символа
     * (48 случайных байт, без padding; RFC 7636 допускает 43–128 символов).
     */
    public static String[] generatePkce() {
        SecureRandom random = new SecureRandom();
        byte[] bytes = new byte[48];
        random.nextBytes(bytes);
        String verifier = base64Url(bytes);
        return new String[]{verifier, base64Url(sha256(verifier.getBytes(StandardCharsets.US_ASCII)))};
    }

    /** URL страницы входа Google (открывается в Chrome Custom Tab) — без state. */
    public static String authUrl(String clientId, String redirectUri, String codeChallenge) {
        return authUrl(clientId, redirectUri, codeChallenge, null);
    }

    /**
     * v1.7.1: URL страницы входа с CSRF-параметром state (случайное значение
     * генерирует вызывающий код и сверяет его в loopback-редиректе).
     */
    public static String authUrl(String clientId, String redirectUri, String codeChallenge, String state) {
        HttpUrl.Builder builder = HttpUrl.parse("https://accounts.google.com/o/oauth2/v2/auth").newBuilder()
                .addQueryParameter("response_type", "code")
                .addQueryParameter("client_id", clientId)
                .addQueryParameter("redirect_uri", redirectUri)
                .addQueryParameter("scope", DRIVE_SCOPE)
                .addQueryParameter("access_type", "offline")
                .addQueryParameter("prompt", "consent")
                .addQueryParameter("include_granted_scopes", "false")
                .addQueryParameter("code_challenge", codeChallenge)
                .addQueryParameter("code_challenge_method", "S256");
        if (state != null && !state.isEmpty()) {
            builder.addQueryParameter("state", state);
        }
        return builder.build().toString();
    }

    /** v1.7.1: CSRF-параметр state — 16 случайных байт в base64url (128 бит энтропии). */
    public static String generateState() {
        SecureRandom random = new SecureRandom();
        byte[] bytes = new byte[16];
        random.nextBytes(bytes);
        return base64Url(bytes);
    }

    /**
     * Обмен code на токены (grant_type=authorization_code). Возвращает тело
     * ответа Google (JSON) или null (сеть/некорректный ответ). При
     * access_type=offline в ответе присутствует refresh_token.
     */
    public static String exchangeCode(String tokenBase, String clientId, String clientSecret,
                                      String code, String codeVerifier, String redirectUri, OkHttpClient client) {
        return postToken(tokenBase, client,
                new FormBody.Builder()
                        .add("code", code)
                        .add("client_id", clientId)
                        .add("client_secret", clientSecret)
                        .add("redirect_uri", redirectUri)
                        .add("grant_type", "authorization_code")
                        .add("code_verifier", codeVerifier)
                        .build());
    }

    /** Обновление access-токена по refresh_token (grant_type=refresh_token). JSON или null. */
    public static String refresh(String tokenBase, String clientId, String clientSecret,
                                 String refreshToken, OkHttpClient client) {
        return postToken(tokenBase, client,
                new FormBody.Builder()
                        .add("client_id", clientId)
                        .add("client_secret", clientSecret)
                        .add("refresh_token", refreshToken)
                        .add("grant_type", "refresh_token")
                        .build());
    }

    private static String postToken(String tokenBase, OkHttpClient client, FormBody body) {
        Request request = new Request.Builder()
                .url(tokenBase + "token")
                .header("User-Agent", "Kaznachei")
                .post(body)
                .build();
        try (Response response = client.newCall(request).execute()) {
            if (response.body() == null) return null;
            return response.body().string();
        } catch (Exception e) {
            return null;
        }
    }

    private static byte[] sha256(byte[] data) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(data);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 недоступен", e);
        }
    }

    private static final String BASE64URL_ALPHABET =
            "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

    /** base64url без padding (java.util.Base64 недоступен на minSdk 24–25). */
    static String base64Url(byte[] data) {
        StringBuilder out = new StringBuilder((data.length + 2) / 3 * 4);
        for (int i = 0; i < data.length; i += 3) {
            int b = ((data[i] & 0xFF) << 16)
                    | (i + 1 < data.length ? (data[i + 1] & 0xFF) << 8 : 0)
                    | (i + 2 < data.length ? (data[i + 2] & 0xFF) : 0);
            out.append(BASE64URL_ALPHABET.charAt((b >> 18) & 0x3F));
            out.append(BASE64URL_ALPHABET.charAt((b >> 12) & 0x3F));
            if (i + 1 < data.length) out.append(BASE64URL_ALPHABET.charAt((b >> 6) & 0x3F));
            if (i + 2 < data.length) out.append(BASE64URL_ALPHABET.charAt(b & 0x3F));
        }
        return out.toString();
    }
}
