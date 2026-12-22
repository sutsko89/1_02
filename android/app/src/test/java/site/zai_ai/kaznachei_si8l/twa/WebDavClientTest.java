package site.zai_ai.kaznachei_si8l.twa;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Base64;

import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;

import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

/**
 * v1.6.1 (T2.1): WebDavClient — РЕАЛЬНЫЕ HTTP-методы на локальном сервере
 * (MockWebServer, JVM): PROPFIND / GET / PUT / DELETE / MKCOL.
 *
 * Проверяет то, что сломано было в v1.6.0: HttpURLConnection без
 * setRequestMethod отправлял GET на ВСЕ методы. MockWebServer РЕГИСТРИРУЕТ
 * фактический метод строки запроса каждого вызова.
 */
public class WebDavClientTest {

    private MockWebServer server;
    private String baseUrl;

    @Before
    public void setUp() throws Exception {
        server = new MockWebServer();
        server.start();
        baseUrl = server.url("/").toString();
    }

    @After
    public void tearDown() throws Exception {
        server.shutdown();
    }

    private WebDavClient client() {
        return new WebDavClient(baseUrl,
                Base64.getEncoder().encodeToString("ivanov:app-pass".getBytes(StandardCharsets.UTF_8)),
                "Kaznachei/test",
                (data) -> Base64.getEncoder().encodeToString(data));
    }

    private static MockResponse ok() {
        return new MockResponse()
                .setResponseCode(200)
                .setHeader("Date", "Mon, 21 Dec 2026 10:00:00 GMT")
                .setBody("<multistatus>ok</multistatus>");
    }

    @Test
    public void все_5_методов_уходят_как_реальные_HTTP_методы() throws Exception {
        for (int i = 0; i < 5; i++) server.enqueue(ok());
        WebDavClient c = client();
        for (String method : new String[]{"PROPFIND", "GET", "PUT", "DELETE", "MKCOL"}) {
            String raw = c.request(method, "Kaznachei/fam/probe-" + method, null);
            JSONObject json = new JSONObject(raw);
            assertEquals(method + " должен пройти без сетевой ошибки", "", json.optString("error", ""));
            assertEquals(method + " статус ответа сервера", 200, json.getInt("status"));
            assertNotNull(method + " HTTP Date в ответе", json.optString("date", null));
        }
        // Сервер видит РЕАЛЬНЫЕ методы строки запроса — главный регресс-тест v1.6.0.
        assertEquals("PROPFIND", server.takeRequest().getMethod());
        assertEquals("GET", server.takeRequest().getMethod());
        assertEquals("PUT", server.takeRequest().getMethod());
        assertEquals("DELETE", server.takeRequest().getMethod());
        assertEquals("MKCOL", server.takeRequest().getMethod());
        RecordedRequest propfind = null; // Depth проверяем ниже повторным прогоном
        // Depth: 1 ставится только на PROPFIND — читаем первый запрос заново нельзя,
        // поэтому отдельный тест ниже (depth_только_у_propfind).
    }

    @Test
    public void заголовки_авторизации_UA_Depth_корректны() throws Exception {
        server.enqueue(ok());
        client().request("PROPFIND", "Kaznachei/fam/", null);
        RecordedRequest req = server.takeRequest();
        assertEquals("Basic " + Base64.getEncoder().encodeToString("ivanov:app-pass".getBytes(StandardCharsets.UTF_8)),
                req.getHeader("Authorization"));
        assertEquals("Kaznachei/test", req.getHeader("User-Agent"));
        assertEquals("Depth: 1 у PROPFIND", "1", req.getHeader("Depth"));
    }

    @Test
    public void depth_отсутствует_у_не_propfind() throws Exception {
        server.enqueue(ok());
        client().request("MKCOL", "Kaznachei/fam/batches/dev", null);
        RecordedRequest req = server.takeRequest();
        assertEquals("MKCOL", req.getMethod());
        assertNull("Depth не нужен MKCOL/PUT/DELETE/GET", req.getHeader("Depth"));
    }

    @Test
    public void PUT_передаёт_тело_без_искажений() throws Exception {
        server.enqueue(ok());
        byte[] payload = "бинарное тело".getBytes(StandardCharsets.UTF_8);
        String raw = client().request("PUT", "Kaznachei/fam/batches/x/000000000001.json", payload);
        JSONObject json = new JSONObject(raw);
        assertEquals("", json.optString("error", ""));
        assertEquals(200, json.getInt("status"));
        RecordedRequest req = server.takeRequest();
        assertEquals("PUT", req.getMethod());
        assertTrue(Arrays.equals(payload, req.getBody().readByteArray()));
    }

    @Test
    public void GET_возвращает_тело_в_base64() throws Exception {
        server.enqueue(ok());
        String raw = client().request("GET", "Kaznachei/fam/file.json", null);
        JSONObject json = new JSONObject(raw);
        assertEquals("", json.optString("error", ""));
        byte[] decoded = Base64.getDecoder().decode(json.getString("bodyBase64"));
        assertEquals("<multistatus>ok</multistatus>", new String(decoded, StandardCharsets.UTF_8));
    }

    @Test
    public void PUT_MKCOL_DELETE_ответы_без_тела_не_падают() throws Exception {
        MockResponse noBody = new MockResponse().setResponseCode(201)
                .setHeader("Date", "Mon, 21 Dec 2026 10:00:00 GMT");
        for (int i = 0; i < 3; i++) server.enqueue(noBody);
        for (String method : new String[]{"PUT", "MKCOL", "DELETE"}) {
            String raw = client().request(method, "Kaznachei/fam/x", null);
            JSONObject json = new JSONObject(raw);
            assertEquals("", json.optString("error", ""));
            assertEquals(201, json.getInt("status"));
            assertNull(json.optString("bodyBase64", null));
        }
    }

    /**
     * v1.7.0 (хвост ревью v1.6.1): пустое тело — ровные Content-Length: 0,
     * а не Transfer-Encoding: chunked (анонимный RequestBody с contentLength()
     * = -1 ломал некоторые прокси WebDAV).
     */
    @Test
    public void пустое_тело_уходит_Content_Length_0_без_chunked() throws Exception {
        for (int i = 0; i < 2; i++) server.enqueue(ok());
        WebDavClient c = client();
        c.request("MKCOL", "Kaznachei/fam/x", null);
        c.request("PROPFIND", "Kaznachei/fam/", null);
        RecordedRequest mkcol = server.takeRequest();
        assertEquals("0", mkcol.getHeader("Content-Length"));
        assertNull("chunked не допустим для пустого тела", mkcol.getHeader("Transfer-Encoding"));
        RecordedRequest propfind = server.takeRequest();
        assertEquals("0", propfind.getHeader("Content-Length"));
        assertNull(propfind.getHeader("Transfer-Encoding"));
    }

    @Test
    public void запрещённый_метод_не_выполняет_сеть() throws Exception {
        String raw = client().request("POST", "Kaznachei/fam/x", null);
        JSONObject json = new JSONObject(raw);
        assertEquals(0, json.getInt("status"));
        assertTrue(json.getString("error").contains("allowlist"));
        assertEquals(0, server.getRequestCount());
    }

    @Test
    public void путь_с_двумя_точками_и_ведущим_слэшем_отклоняется() throws Exception {
        assertTrue(WebDavClient.isValidPath("Kaznachei/fam/x.json"));
        assertTrue(WebDavClient.isValidPath("batches%2Fdev%2F000000000001.json"));
        assertTrue(WebDavClient.isValidPath(""));
        assertEquals(false, WebDavClient.isValidPath(null));
        assertEquals(false, WebDavClient.isValidPath("/abs"));
        assertEquals(false, WebDavClient.isValidPath("a/../b"));
    }

    @Test
    public void редирект_внутри_allowlist_следуется_с_тем_же_методом() throws Exception {
        server.enqueue(new MockResponse().setResponseCode(302)
                .setHeader("Location", server.url("Kaznachei/fam/new").toString()));
        server.enqueue(ok());
        String raw = client().request("PROPFIND", "Kaznachei/fam/old", null);
        JSONObject json = new JSONObject(raw);
        assertEquals("", json.optString("error", ""));
        RecordedRequest first = server.takeRequest();
        RecordedRequest second = server.takeRequest();
        assertEquals("Оба захода — реальный PROPFIND (строка запроса)", "PROPFIND", first.getMethod());
        assertEquals("PROPFIND", second.getMethod());
        assertEquals("/Kaznachei/fam/new", second.getPath());
    }

    @Test
    public void редирект_вне_allowlist_отклоняется() throws Exception {
        server.enqueue(new MockResponse().setResponseCode(302)
                .setHeader("Location", "http://evil.example.com/steal"));
        String raw = client().request("GET", "Kaznachei/fam/x", null);
        JSONObject json = new JSONObject(raw);
        assertEquals(0, json.getInt("status"));
        assertTrue(json.getString("error").contains("allowlist"));
        assertEquals(1, server.getRequestCount()); // повторного захода не было
    }

    @Test
    public void недоступный_сервер_даёт_status_0_и_текст_ошибки() throws Exception {
        MockWebServer dead = new MockWebServer();
        String deadUrl = dead.url("/").toString();
        dead.shutdown();
        WebDavClient c = new WebDavClient(deadUrl, "aXZhbm92OmFwcC1wYXNz", "Kaznachei/test",
                (data) -> Base64.getEncoder().encodeToString(data));
        String raw = c.request("GET", "Kaznachei/fam/x", null);
        JSONObject json = new JSONObject(raw);
        assertEquals(0, json.getInt("status"));
        assertTrue(json.getString("error").contains("Сеть недоступна"));
    }
}
