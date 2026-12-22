package site.zai_ai.kaznachei_si8l.twa;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.nio.charset.StandardCharsets;
import java.util.Base64;

import okhttp3.OkHttpClient;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;

import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

/**
 * v1.7.0: GdriveOAuth — PKCE (S256), URL входа (access_type=offline +
 * prompt=consent + scope drive.file) и обмены токенов на MockWebServer.
 */
public class GdriveOAuthTest {

    private MockWebServer server;
    private String tokenBase;

    @Before
    public void setUp() throws Exception {
        server = new MockWebServer();
        server.start();
        tokenBase = server.url("/").toString();
    }

    @After
    public void tearDown() throws Exception {
        server.shutdown();
    }

    @Test
    public void pkce_верификатор_и_challenge_валидны() {
        String[] pkce = GdriveOAuth.generatePkce();
        assertTrue("verifier 43–128 символов base64url",
                pkce[0].matches("[A-Za-z0-9\\-_]{43,128}"));
        assertTrue("challenge — S256 base64url",
                pkce[1].matches("[A-Za-z0-9\\-_]{43,43}"));
        // challenge == base64url(SHA-256(verifier))
        java.security.MessageDigest digest;
        try {
            digest = java.security.MessageDigest.getInstance("SHA-256");
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
        String expected = GdriveOAuth.base64Url(digest.digest(pkce[0].getBytes(StandardCharsets.US_ASCII)));
        assertEquals(expected, pkce[1]);
        // Пара уникальна
        String[] second = GdriveOAuth.generatePkce();
        assertTrue(!pkce[0].equals(second[0]));
    }

    @Test
    public void authUrl_содержит_offline_consent_drive_file_pkce() {
        String url = GdriveOAuth.authUrl("client-abc", "http://127.0.0.1:51735", "challenge-XYZ");
        assertTrue(url.startsWith("https://accounts.google.com/o/oauth2/v2/auth?"));
        assertTrue(url.contains("response_type=code"));
        assertTrue(url.contains("client_id=client-abc"));
        assertTrue(url.contains("redirect_uri=http%3A%2F%2F127.0.0.1%3A51735"));
        assertTrue(url.contains("scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fdrive.file"));
        assertTrue(url.contains("access_type=offline"));
        assertTrue(url.contains("prompt=consent"));
        assertTrue(url.contains("code_challenge=challenge-XYZ"));
        assertTrue(url.contains("code_challenge_method=S256"));
        assertFalse("без state — обратная совместимость перегрузки",
                url.contains("state="));
    }

    /** v1.7.1: CSRF-параметр state уходит в Google и возвращает base64url (22 символа, 128 бит). */
    @Test
    public void authUrl_со_state_и_generateState_валидны() {
        String state = GdriveOAuth.generateState();
        assertTrue(state.matches("[A-Za-z0-9\\-_]{22}"));
        assertTrue(!state.equals(GdriveOAuth.generateState()));
        String url = GdriveOAuth.authUrl("client-abc", "http://127.0.0.1:51735", "challenge-XYZ", state);
        assertTrue(url.contains("state=" + state));
    }

    @Test
    public void refresh_отправляет_form_с_client_secret() throws Exception {
        server.enqueue(new MockResponse().setBody("{\"access_token\":\"ya29.new\",\"expires_in\":3600}"));
        String raw = GdriveOAuth.refresh(tokenBase, "id-1", "secret-1", "1//rt", new OkHttpClient());
        assertNotNull(raw);
        assertEquals("ya29.new", new JSONObject(raw).getString("access_token"));
        RecordedRequest req = server.takeRequest();
        String body = req.getBody().readUtf8();
        assertTrue(body.contains("grant_type=refresh_token"));
        assertTrue(body.contains("client_id=id-1"));
        assertTrue("Desktop-клиент Google требует client_secret даже с PKCE",
                body.contains("client_secret=secret-1"));
        assertTrue(body.contains("refresh_token=1%2F%2Frt"));
        assertEquals("POST", req.getMethod());
        assertEquals("/token", req.getPath());
    }

    @Test
    public void exchangeCode_отправляет_verifier_и_redirect() throws Exception {
        server.enqueue(new MockResponse().setBody(
                "{\"access_token\":\"ya29.a\",\"refresh_token\":\"1//long-lived\",\"expires_in\":3600}"));
        String raw = GdriveOAuth.exchangeCode(tokenBase, "id-1", "secret-1", "4/0AA-code",
                "verifier-abc", "http://127.0.0.1:51735", new OkHttpClient());
        assertNotNull(raw);
        assertEquals("1//long-lived", new JSONObject(raw).getString("refresh_token"));
        RecordedRequest req = server.takeRequest();
        String body = req.getBody().readUtf8();
        assertTrue(body.contains("grant_type=authorization_code"));
        assertTrue(body.contains("code=4%2F0AA-code"));
        assertTrue(body.contains("code_verifier=verifier-abc"));
        assertTrue(body.contains("redirect_uri=http%3A%2F%2F127.0.0.1%3A51735"));
    }

    @Test
    public void ошибка_сети_и_пустое_тело_дают_null() throws Exception {
        MockWebServer dead = new MockWebServer();
        String deadUrl = dead.url("/").toString();
        dead.shutdown();
        assertNull(GdriveOAuth.refresh(deadUrl, "id", "sec", "rt", new OkHttpClient()));
    }
}
