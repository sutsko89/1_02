package site.zai_ai.kaznachei_si8l.twa;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import okhttp3.mockwebserver.Dispatcher;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

/**
 * v1.7.0: GoogleDriveClient — перевод виртуальных WebDAV-методов в Google
 * Drive REST v3 на реальном HTTP (MockWebServer, JVM).
 *
 * Критичные проверки (ТЗ v1.7.0):
 *  - OAuth refresh (grant_type=refresh_token + client_id/secret/refresh_token),
 *    access-токен уходит как Bearer и КЕШИРУЕТСЯ (один refresh на несколько запросов);
 *  - дедуп папок/файлов: files.list перед созданием, повторные MKCOL → 405,
 *    повторный PUT → update (не дубль);
 *  - GET/PUT/DELETE с телами без искажений; 404;
 *  - HTTP Date сервера в ответе (честный driftMs);
 *  - 401 invalid_grant → "revoked": true + понятное сообщение;
 *  - allowlist редиректов: внутри — тем же методом, наружу — отказ;
 *  - лимит ответа 10 МБ;
 *  - валидация путей/методов; префикс Kaznachei/<familyId> отрезается,
 *    до привязки разрешены только пути внутри Kaznachei/.
 */
public class GoogleDriveClientTest {

    // ---------------------------------------------------------------
    // In-memory «Google Диск»: files.list/create/upload/get/delete + token
    // ---------------------------------------------------------------

    private static final Map<String, String> FILES = new HashMap<>();   // id → name
    private static final Map<String, String> PARENT = new HashMap<>();  // id → parentId
    private static final Map<String, String> MIME = new HashMap<>();    // id → mimeType
    private static final Map<String, byte[]> CONTENT = new HashMap<>(); // id → media bytes
    private static final String ROOT_ID = "root";
    private static final String KAZ_FOLDER = "folder-kaz";
    private static final String FAMILY_FOLDER_ID = "folder-family";

    private static void resetFs() {
        FILES.clear();
        PARENT.clear();
        MIME.clear();
        CONTENT.clear();
        FILES.put(KAZ_FOLDER, "Kaznachei");
        PARENT.put(KAZ_FOLDER, ROOT_ID);
        MIME.put(KAZ_FOLDER, GoogleDriveClient.FOLDER_MIME);
        FILES.put(FAMILY_FOLDER_ID, "fam-x");
        PARENT.put(FAMILY_FOLDER_ID, KAZ_FOLDER);
        MIME.put(FAMILY_FOLDER_ID, GoogleDriveClient.FOLDER_MIME);
    }

    private MockWebServer api;
    private MockWebServer tokenServer;
    private String apiBase;
    private String tokenBase;
    private int tokenCalls = 0;
    private volatile String accessTokenValue = "ya29.test-access-1";

    @Before
    public void setUp() throws Exception {
        resetFs();
        api = new MockWebServer();
        api.setDispatcher(new Dispatcher() {
            @Override
            public MockResponse dispatch(RecordedRequest request) throws InterruptedException {
                try {
                    return handleApi(request);
                } catch (Exception e) {
                    return new MockResponse().setResponseCode(500)
                            .setBody("{\"error\":\"fake drive: \" + " + JSONObject.quote(String.valueOf(e.getMessage())) + "}");
                }
            }
        });
        api.start();
        apiBase = api.url("/").toString();

        tokenServer = new MockWebServer();
        tokenServer.setDispatcher(new Dispatcher() {
            @Override
            public MockResponse dispatch(RecordedRequest request) {
                tokenCalls++;
                String body = request.getBody().readUtf8();
                if (!body.contains("grant_type=refresh_token")) {
                    return new MockResponse().setResponseCode(400).setBody("{\"error\":\"unsupported_grant_type\"}");
                }
                if (!body.contains("refresh_token=1%2F%2Ftest-refresh") && !body.contains("refresh_token=1//test-refresh")) {
                    return new MockResponse().setResponseCode(400).setBody("{\"error\":\"invalid_grant\"}");
                }
                if (!body.contains("client_id=test-client") || !body.contains("client_secret=test-secret")) {
                    return new MockResponse().setResponseCode(400).setBody("{\"error\":\"unauthorized_client\"}");
                }
                return new MockResponse().setResponseCode(200)
                        .setHeader("Date", "Mon, 21 Dec 2026 12:00:00 GMT")
                        .setBody("{\"access_token\":\"" + accessTokenValue + "\",\"expires_in\":3600,\"token_type\":\"Bearer\"}");
            }
        });
        tokenServer.start();
        tokenBase = tokenServer.url("/").toString();
    }

    @After
    public void tearDown() throws Exception {
        api.shutdown();
        tokenServer.shutdown();
    }

    private static MockResponse json(int code, String body) {
        return new MockResponse().setResponseCode(code)
                .setHeader("Date", "Mon, 21 Dec 2026 12:00:00 GMT")
                .setBody(body);
    }

    private MockResponse handleApi(RecordedRequest request) throws Exception {
        String path = request.getPath() == null ? "" : request.getPath();
        String method = request.getMethod() == null ? "" : request.getMethod();
        String auth = request.getHeader("Authorization");
        if (auth == null || !auth.equals("Bearer " + accessTokenValue)) {
            return new MockResponse().setResponseCode(401).setBody("{\"error\":\"unauthorized\"}");
        }
        // files.list (поиск ребёнка + PROPFIND) — только GET с "?"; POST /drive/v3/files
        // без query — это files.create (метаданные каталога), НЕ список.
        if (path.startsWith("/drive/v3/files?") && "GET".equals(method)) {
            String q = java.net.URLDecoder.decode(queryParam(path, "q"), StandardCharsets.UTF_8);
            String parent = between(q, "'", "' in parents");
            String name = q.contains("name = '") ? after(q, "name = '", "'") : null;
            String mime = q.contains("mimeType = '") ? after(q, "mimeType = '", "'") : null;
            JSONArray files = new JSONArray();
            for (Map.Entry<String, String> e : FILES.entrySet()) {
                String id = e.getKey();
                if (!parent.equals(PARENT.get(id))) continue;
                if (name != null && !name.equals(e.getValue())) continue;
                String m = MIME.get(id);
                if (mime != null && !mime.equals(m)) continue;
                files.put(new JSONObject().put("id", id).put("name", e.getValue()).put("mimeType", m));
            }
            return json(200, new JSONObject().put("files", files).toString());
        }
        // files.create (каталог; JSON-метаданные)
        if (path.startsWith("/drive/v3/files") && "POST".equals(method) && !path.startsWith("/upload")) {
            JSONObject meta = new JSONObject(request.getBody().readUtf8());
            String id = "id-" + (FILES.size() + 1);
            FILES.put(id, meta.getString("name"));
            JSONArray parents = meta.optJSONArray("parents");
            PARENT.put(id, parents == null ? ROOT_ID : parents.getString(0));
            MIME.put(id, meta.optString("mimeType", "application/octet-stream"));
            return json(200, new JSONObject().put("id", id).put("name", meta.getString("name")).toString());
        }
        // upload: multipart create / media update
        if (path.startsWith("/upload/drive/v3/files")) {
            byte[] raw = request.getBody().readByteArray();
            if (path.contains("uploadType=multipart")) {
                // v1.7.1: фейк СТРОГИЙ по методам, как реальный Drive API —
                // files.create (multipart) только POST.
                if (!"POST".equals(method)) {
                    return new MockResponse().setResponseCode(405).setHeader("Allow", "POST")
                            .setBody("{\"error\":\"files.create requires POST\"}");
                }
                // boundary OkHttp генерирует сам — читаем из ПЕРВОЙ строки тела ("--<uuid>").
                int firstLineEnd = indexOf(raw, new byte[]{'\r', '\n'});
                String firstBoundary = new String(raw, 0, firstLineEnd, StandardCharsets.UTF_8);
                byte[] closeMarker = (firstBoundary + "--").getBytes(StandardCharsets.UTF_8);
                int mediaEnd = lastIndexOf(raw, closeMarker);
                // OkHttp завершает media-часть "\r\n--boundary--" — CRLF относится к delimiter.
                if (mediaEnd >= 2 && raw[mediaEnd - 1] == '\n' && raw[mediaEnd - 2] == '\r') mediaEnd -= 2;
                if (mediaEnd < 0) mediaEnd = raw.length;
                int metaStart = indexOf(raw, "{".getBytes(StandardCharsets.UTF_8));
                int metaEnd = indexOf(raw, "}".getBytes(StandardCharsets.UTF_8), metaStart) + 1;
                JSONObject meta = new JSONObject(new String(raw, metaStart, metaEnd - metaStart, StandardCharsets.UTF_8));
                byte[] crlfcrlf = {'\r', '\n', '\r', '\n'};
                int mediaStart = lastIndexOf(raw, crlfcrlf) + 4;
                byte[] media = java.util.Arrays.copyOfRange(raw, mediaStart, mediaEnd);
                String id = "id-" + (FILES.size() + 1);
                FILES.put(id, meta.getString("name"));
                PARENT.put(id, meta.getJSONArray("parents").getString(0));
                MIME.put(id, "application/octet-stream");
                CONTENT.put(id, media);
                return json(200, new JSONObject().put("id", id).put("name", meta.getString("name")).toString());
            }
            // update: /upload/drive/v3/files/<id>?uploadType=media — в Drive REST v3
            // files.update только PATCH: POST даёт 404/405 (P0 ревью v1.7.0).
            if (!"PATCH".equals(method)) {
                return new MockResponse().setResponseCode(405).setHeader("Allow", "PATCH")
                        .setBody("{\"error\":\"files.update requires PATCH\"}");
            }
            String rest = path.substring("/upload/drive/v3/files/".length());
            String id = rest.contains("?") ? rest.substring(0, rest.indexOf('?')) : rest;
            if (!FILES.containsKey(id)) return json(404, "{\"error\":\"notFound\"}");
            CONTENT.put(id, raw);
            return json(200, new JSONObject().put("id", id).toString());
        }
        // files.get?alt=media / files.delete / metadata get
        if (path.startsWith("/drive/v3/files/")) {
            String rest = path.substring("/drive/v3/files/".length());
            String id = rest.contains("?") ? rest.substring(0, rest.indexOf('?')) : rest;
            if (!FILES.containsKey(id)) return json(404, "{\"error\":\"notFound\"}");
            if ("DELETE".equals(method)) {
                FILES.remove(id);
                PARENT.remove(id);
                MIME.remove(id);
                CONTENT.remove(id);
                return new MockResponse().setResponseCode(204).setHeader("Date", "Mon, 21 Dec 2026 12:00:00 GMT");
            }
            if (rest.contains("alt=media")) {
                byte[] c = CONTENT.get(id);
                if (c == null) return json(403, "{\"error\":\"folder has no media\"}");
                return new MockResponse().setResponseCode(200)
                        .setHeader("Date", "Mon, 21 Dec 2026 12:00:00 GMT")
                        .setBody(new okio.Buffer().write(c));
            }
            return json(200, new JSONObject().put("id", id).put("name", FILES.get(id)).put("mimeType", MIME.get(id)).toString());
        }
        return json(404, "{\"error\":\"unknown path: " + path + "\"}");
    }

    private static String queryParam(String path, String name) {
        String query = path.contains("?") ? path.substring(path.indexOf('?') + 1) : "";
        for (String pair : query.split("&")) {
            if (pair.startsWith(name + "=")) return pair.substring(name.length() + 1);
        }
        return "";
    }

    private static String between(String s, String from, String to) {
        int a = s.indexOf(from);
        if (a < 0) return "";
        a += from.length();
        int b = s.indexOf(to, a);
        return b < 0 ? s.substring(a) : s.substring(a, b);
    }

    private static String after(String s, String from, String to) {
        return between(s, from, to);
    }

    private static int indexOf(byte[] data, byte[] needle) {
        return indexOf(data, needle, 0);
    }

    private static int indexOf(byte[] data, byte[] needle, int from) {
        outer:
        for (int i = from; i <= data.length - needle.length; i++) {
            for (int j = 0; j < needle.length; j++) {
                if (data[i + j] != needle[j]) continue outer;
            }
            return i;
        }
        return -1;
    }

    private static int lastIndexOf(byte[] data, byte[] needle) {
        outer:
        for (int i = data.length - needle.length; i >= 0; i--) {
            for (int j = 0; j < needle.length; j++) {
                if (data[i + j] != needle[j]) continue outer;
            }
            return i;
        }
        return -1;
    }

    // ---------------------------------------------------------------
    // Клиенты
    // ---------------------------------------------------------------

    /** Продакшн-режим: виртуальный корень = папка семьи (rootFolderId). */
    private GoogleDriveClient client() {
        return new GoogleDriveClient(apiBase, tokenBase, "test-client", "test-secret",
                "1//test-refresh", FAMILY_FOLDER_ID, "Kaznachei/test",
                (data) -> Base64.getEncoder().encodeToString(data));
    }

    /** Первое подключение: rootFolderId == null — пути от корня Диска, только внутри Kaznachei/. */
    private GoogleDriveClient clientNoRoot() {
        return new GoogleDriveClient(apiBase, tokenBase, "test-client", "test-secret",
                "1//test-refresh", null, "Kaznachei/test",
                (data) -> Base64.getEncoder().encodeToString(data));
    }

    // ---------------------------------------------------------------
    // Тесты
    // ---------------------------------------------------------------

    @Test
    public void oauth_refresh_проходит_и_токен_кешируется() throws Exception {
        GoogleDriveClient c = client();
        for (int i = 0; i < 3; i++) {
            c.request("PUT", "Kaznachei/fam-x/b.json", ("x" + i).getBytes(StandardCharsets.UTF_8));
        }
        assertEquals("один refresh на несколько запросов (токен в памяти)", 1, tokenCalls);
        // 1-й PUT: files.list + multipart create = 2 запроса; 2-й и 3-й: update по кешу = 1+1.
        assertEquals(4, api.getRequestCount());
    }

    @Test
    public void refresh_при_invalid_grant_даёт_revoked() throws Exception {
        GoogleDriveClient c = new GoogleDriveClient(apiBase, tokenBase, "test-client", "test-secret",
                "1//bad-token", FAMILY_FOLDER_ID, "Kaznachei/test",
                (data) -> Base64.getEncoder().encodeToString(data));
        JSONObject j = new JSONObject(c.request("GET", "Kaznachei/fam-x/x.json", null));
        assertEquals(0, j.getInt("status"));
        assertEquals(true, j.optBoolean("revoked", false));
        assertTrue(j.getString("error").contains("отозван"));
        assertEquals("в API без токена не ходим", 0, api.getRequestCount());
    }

    @Test
    public void MKCOL_создаёт_папку_а_повтор_даёт_405() throws Exception {
        GoogleDriveClient c = client();
        // ensureDirs: MKCOL самой папки семьи (префикс) → 405, потом подкаталоги.
        assertStatus("MKCOL корня семьи", new JSONObject(c.request("MKCOL", "Kaznachei/fam-x", null)), 405);
        assertStatus("MKCOL batches", new JSONObject(c.request("MKCOL", "Kaznachei/fam-x/batches", null)), 201);
        assertStatus("повторный MKCOL batches = 405 (уже существует)",
                new JSONObject(c.request("MKCOL", "Kaznachei/fam-x/batches", null)), 405);
        // Ровно ОДНА новая папка — дедуп работает (без дублей).
        int batchesFolders = 0;
        for (Map.Entry<String, String> e : FILES.entrySet()) {
            if ("batches".equals(e.getValue())) batchesFolders++;
        }
        assertEquals(1, batchesFolders);
    }

    @Test
    public void PUT_нового_файла_201_повторного_200_без_дубля() throws Exception {
        GoogleDriveClient c = client();
        byte[] payload = "{\"v\":1,\"kind\":\"batch\"}".getBytes(StandardCharsets.UTF_8);
        assertStatus("PUT create",
                new JSONObject(c.request("PUT", "Kaznachei/fam-x/batches/dev/000000000001.json", payload)), 201);
        assertStatus("повторный PUT = update (200)",
                new JSONObject(c.request("PUT", "Kaznachei/fam-x/batches/dev/000000000001.json", payload)), 200);
        int same = 0;
        for (Map.Entry<String, String> e : FILES.entrySet()) {
            if ("000000000001.json".equals(e.getValue())) same++;
        }
        assertEquals("дедуп: файл ОДИН", 1, same);
    }

    /**
     * v1.7.1 (P0 ревью v1.7.0): обновление существующего файла должно уходить
     * методом PATCH (files.update в Drive REST v3), создание — POST (multipart).
     * Фейк-диск строг: POST на update даёт 405, не-PATCH тоже 405 — регрессия
     * «pointers/<deviceId>.json не обновляется» ловится и другими тестами.
     */
    @Test
    public void update_через_PATCH_create_через_POST() throws Exception {
        GoogleDriveClient c = client();
        byte[] payload = "pointer".getBytes(StandardCharsets.UTF_8);
        assertStatus("первый PUT = multipart create",
                new JSONObject(c.request("PUT", "Kaznachei/fam-x/pointers/dev.json", payload)), 201);
        assertStatus("повторный PUT = update по кешу",
                new JSONObject(c.request("PUT", "Kaznachei/fam-x/pointers/dev.json", payload)), 200);
        // Перед multipart-POST клиент разыменовывает путь через files.list (GET):
        // среди записанных запросов есть и служебные. Фильтруем ТОЛЬКО upload-запросы
        // (создание и обновление) и проверяем их методы и порядок.
        List<RecordedRequest> uploads = new ArrayList<>();
        RecordedRequest rr;
        while ((rr = api.takeRequest(500, TimeUnit.MILLISECONDS)) != null) {
            String p = rr.getPath();
            if (p != null && p.contains("/upload/drive/v3/files")) {
                uploads.add(rr);
            }
        }
        assertEquals("upload-запросов ровно два: create + update", 2, uploads.size());
        RecordedRequest create = uploads.get(0);
        assertEquals("создание файла — POST (multipart)", "POST", create.getMethod());
        assertTrue(create.getPath().contains("/upload/drive/v3/files?uploadType=multipart"));
        RecordedRequest update = uploads.get(1);
        assertEquals("обновление файла — PATCH (files.update)", "PATCH", update.getMethod());
        assertTrue(update.getPath().startsWith("/upload/drive/v3/files/"));
        assertTrue(update.getPath().contains("uploadType=media"));
    }

    @Test
    public void PUT_передаёт_тело_без_искажений_GET_возвращает_его() throws Exception {
        GoogleDriveClient c = client();
        byte[] payload = "бинарное тело \u0001\u0002".getBytes(StandardCharsets.UTF_8);
        c.request("PUT", "Kaznachei/fam-x/b.json", payload);
        // GET возвращает то же тело через alt=media (байт-в-байт).
        JSONObject gj = new JSONObject(c.request("GET", "Kaznachei/fam-x/b.json", null));
        assertEquals(200, gj.getInt("status"));
        byte[] back = Base64.getDecoder().decode(gj.getString("bodyBase64"));
        assertArrayEquals(payload, back);
    }

    @Test
    public void GET_отсутствующего_файла_404() throws Exception {
        JSONObject missing = new JSONObject(client().request("GET", "Kaznachei/fam-x/nope.json", null));
        assertEquals(404, missing.getInt("status"));
    }

    @Test
    public void DELETE_удаляет_204_повтор_404() throws Exception {
        GoogleDriveClient c = client();
        c.request("PUT", "Kaznachei/fam-x/b.json", "x".getBytes(StandardCharsets.UTF_8));
        assertEquals(204, new JSONObject(c.request("DELETE", "Kaznachei/fam-x/b.json", null)).getInt("status"));
        assertEquals("файл уже удалён", 404,
                new JSONObject(c.request("DELETE", "Kaznachei/fam-x/b.json", null)).getInt("status"));
    }

    @Test
    public void PROPFIND_207_и_href_разбираются_как_у_WebDAV() throws Exception {
        GoogleDriveClient c = client();
        c.request("PUT", "Kaznachei/fam-x/batches/dev/000000000001.json", "{}".getBytes(StandardCharsets.UTF_8));
        c.request("MKCOL", "Kaznachei/fam-x/batches/dev2", null);
        JSONObject j = new JSONObject(c.request("PROPFIND", "Kaznachei/fam-x/batches/", null));
        assertEquals(207, j.getInt("status"));
        String xml = new String(Base64.getDecoder().decode(j.getString("bodyBase64")), StandardCharsets.UTF_8);
        assertTrue(xml.contains("<d:multistatus"));
        assertTrue(xml.contains("/Kaznachei/fam-x/batches/dev"));
        assertTrue(xml.contains("/Kaznachei/fam-x/batches/dev2"));
        // parsePropfindHrefs (webdav.ts) работает с синтезированным XML без правок.
        java.util.regex.Matcher m = java.util.regex.Pattern
                .compile("<(?:[A-Za-z0-9]+:)?href>([^<]+)</(?:[A-Za-z0-9]+:)?href>").matcher(xml);
        int count = 0;
        while (m.find()) count++;
        assertEquals(2, count);
    }

    @Test
    public void PROPFIND_probe_корня() throws Exception {
        // С привязкой: пустой путь = дети папки семьи (207).
        assertEquals(207, new JSONObject(client().request("PROPFIND", "", null)).getInt("status"));
        // Без привязки (первое подключение): дети корня Диска — видна Kaznachei.
        JSONObject j = new JSONObject(clientNoRoot().request("PROPFIND", "", null));
        assertEquals(207, j.getInt("status"));
        String xml = new String(Base64.getDecoder().decode(j.getString("bodyBase64")), StandardCharsets.UTF_8);
        assertTrue("probe корня видит Kaznachei", xml.contains("/Kaznachei"));
    }

    @Test
    public void HTTP_Date_сервера_попадает_в_ответ() throws Exception {
        GoogleDriveClient c = client();
        c.request("PUT", "Kaznachei/fam-x/b.json", "x".getBytes(StandardCharsets.UTF_8));
        JSONObject j = new JSONObject(c.request("GET", "Kaznachei/fam-x/b.json", null));
        assertEquals("Mon, 21 Dec 2026 12:00:00 GMT", j.getString("date"));
    }

    @Test
    public void редирект_внутри_allowlist_тем_же_методом() throws Exception {
        GoogleDriveClient c = client();
        c.request("PUT", "Kaznachei/fam-x/alt-media", "hi".getBytes(StandardCharsets.UTF_8));
        final String realId = idByName("alt-media");
        api.setDispatcher(new Dispatcher() {
            int redirects = 0;

            @Override
            public MockResponse dispatch(RecordedRequest request) throws InterruptedException {
                try {
                    if (redirects++ == 0 && "GET".equals(request.getMethod())
                            && request.getPath().startsWith("/drive/v3/files/")) {
                        return new MockResponse().setResponseCode(302)
                                .setHeader("Location", api.url("drive/v3/files/" + realId + "?alt=media").toString());
                    }
                    return handleApi(request);
                } catch (Exception e) {
                    return new MockResponse().setResponseCode(500).setBody("{\"error\":\"fake\"}");
                }
            }
        });
        JSONObject j = new JSONObject(c.request("GET", "Kaznachei/fam-x/alt-media", null));
        assertEquals("", j.optString("error", ""));
        assertEquals(200, j.getInt("status"));
        assertEquals("после редиректа тем же GET пришло тело", "hi",
                new String(Base64.getDecoder().decode(j.getString("bodyBase64")), StandardCharsets.UTF_8));
    }

    private static String idByName(String name) {
        for (Map.Entry<String, String> e : FILES.entrySet()) {
            if (name.equals(e.getValue())) return e.getKey();
        }
        throw new IllegalStateException("нет файла " + name);
    }

    /** assertEquals с текстом ответа в сообщении — упрощает диагностику фейка. */
    private static void assertStatus(String what, JSONObject j, int expected) {
        try {
            assertEquals(what + " → " + j, expected, j.getInt("status"));
        } catch (org.json.JSONException e) {
            throw new AssertionError("нет status в ответе: " + j, e);
        }
    }

    @Test
    public void редирект_наружу_allowlist_отклоняется() throws Exception {
        api.setDispatcher(new Dispatcher() {
            @Override
            public MockResponse dispatch(RecordedRequest request) {
                return new MockResponse().setResponseCode(302)
                        .setHeader("Location", "http://evil.example.com/steal");
            }
        });
        JSONObject j = new JSONObject(client().request("GET", "Kaznachei/fam-x/x.json", null));
        assertEquals(0, j.getInt("status"));
        assertTrue(j.getString("error").contains("allowlist"));
    }

    @Test
    public void лимит_ответа_10МБ() throws Exception {
        api.setDispatcher(new Dispatcher() {
            @Override
            public MockResponse dispatch(RecordedRequest request) {
                char[] big = new char[10 * 1024 * 1024 + 2];
                java.util.Arrays.fill(big, 'a');
                return new MockResponse().setResponseCode(200).setBody(new String(big));
            }
        });
        JSONObject j = new JSONObject(client().request("GET", "Kaznachei/fam-x/big.json", null));
        assertEquals(0, j.getInt("status"));
        assertTrue(j.getString("error").contains("10 МБ"));
    }

    @Test
    public void от_API_401_обновляет_токен_и_повторяет_запрос() throws Exception {
        final boolean[] rotated = {false};
        api.setDispatcher(new Dispatcher() {
            @Override
            public MockResponse dispatch(RecordedRequest request) throws InterruptedException {
                try {
                    if (!rotated[0]) {
                        rotated[0] = true; // первый запрос с «протухшим» токеном → 401
                        return new MockResponse().setResponseCode(401).setBody("{\"error\":\"unauthorized\"}");
                    }
                    return handleApi(request);
                } catch (Exception e) {
                    return new MockResponse().setResponseCode(500).setBody("{\"error\":\"fake\"}");
                }
            }
        });
        GoogleDriveClient c = client();
        c.request("PUT", "Kaznachei/fam-x/b.json", "x".getBytes(StandardCharsets.UTF_8));
        assertEquals("после 401 токен обновился и запрос повторился", 200,
                new JSONObject(c.request("GET", "Kaznachei/fam-x/b.json", null)).getInt("status"));
        assertEquals("2 refresh: первичный + после 401", 2, tokenCalls);
    }

    @Test
    public void валидация_методов_и_путей() throws Exception {
        GoogleDriveClient c = client();
        assertEquals(0, new JSONObject(c.request("POST", "Kaznachei/fam-x/x", null)).getInt("status"));
        assertEquals(0, new JSONObject(c.request("GET", "/abs", null)).getInt("status"));
        assertEquals(0, new JSONObject(c.request("GET", "a/../b", null)).getInt("status"));
        assertEquals("q-инъекция апострофом исключена сегментами", 0,
                new JSONObject(c.request("GET", "Kaznachei/fam-x/y'z", null)).getInt("status"));
        assertEquals("пустой путь не-PROPFIND запрещён", 0,
                new JSONObject(c.request("PUT", "", "x".getBytes(StandardCharsets.UTF_8))).getInt("status"));
    }

    @Test
    public void до_привязки_корня_только_пути_внутри_Kaznachei() throws Exception {
        JSONObject j = new JSONObject(clientNoRoot().request("PUT", "NotKaznachei/x.json", "x".getBytes(StandardCharsets.UTF_8)));
        assertEquals(0, j.getInt("status"));
        assertTrue(j.getString("error").contains("Kaznachei/"));
    }

    @Test
    public void resolveOrCreateRoot_создаёт_папку_семьи_без_дубля() throws Exception {
        GoogleDriveClient c = clientNoRoot();
        JSONObject j = new JSONObject(c.resolveOrCreateRoot("Kaznachei/fam-new"));
        assertStatus("resolveOrCreateRoot", j, 200);
        String id = j.getString("rootFolderId");
        assertEquals("fam-new", FILES.get(id));
        assertEquals("Kaznachei", FILES.get(PARENT.get(id)));
        // Повтор — та же папка, без дубля.
        JSONObject again = new JSONObject(clientNoRoot().resolveOrCreateRoot("Kaznachei/fam-new"));
        assertEquals(id, again.getString("rootFolderId"));
        int same = 0;
        for (Map.Entry<String, String> e : FILES.entrySet()) {
            if ("fam-new".equals(e.getValue())) same++;
        }
        assertEquals(1, same);
    }

    /**
     * v2.1.1 (A3 регресс): ответ files.list с ЯВНЫМ «nextPageToken»: null
     * обязан завершать пагинацию — на Android org.json optString(key, null)
     * возвращает для JSON-null СТРОКУ "null", и старый код уходил в бесконечные
     * запросы с pageToken="null". Исправленный код проверяет isNull(). На JVM
     * org.json ведёт себя иначе (возвращает fallback), поэтому тест фиксирует
     * контракт: ни одного запроса с pageToken=null, пагинация завершается.
     */
    @Test
    public void nextPageToken_null_завершает_пагинацию_без_pageToken_null() throws Exception {
        api.setDispatcher(new Dispatcher() {
            @Override
            public MockResponse dispatch(RecordedRequest request) throws InterruptedException {
                try {
                    MockResponse r = handleApi(request);
                    String p = request.getPath() == null ? "" : request.getPath();
                    if (p.startsWith("/drive/v3/files?") && "GET".equals(request.getMethod())) {
                        // Явный JSON-null nextPageToken в КАЖДОМ ответе списка.
                        String body = r.getBody() == null ? "{}" : r.getBody().readUtf8();
                        JSONObject j = new JSONObject(body).put("nextPageToken", JSONObject.NULL);
                        r.setBody(j.toString());
                    }
                    return r;
                } catch (Exception e) {
                    return new MockResponse().setResponseCode(500).setBody("{\"error\":\"fake\"}");
                }
            }
        });
        GoogleDriveClient c = client();
        // findChild: GET отсутствующего файла разыменовывает путь через files.list.
        assertEquals(404, new JSONObject(c.request("GET", "Kaznachei/fam-x/nope.json", null)).getInt("status"));
        // listChildren: PROPFIND каталога идёт через files.list с пагинацией.
        c.request("PUT", "Kaznachei/fam-x/b1.json", "x".getBytes(StandardCharsets.UTF_8));
        assertEquals(207, new JSONObject(c.request("PROPFIND", "Kaznachei/fam-x/", null)).getInt("status"));
        // Ни ОДНОГО запроса с pageToken=null (сигнатура старого бага).
        RecordedRequest rr;
        int listRequests = 0;
        while ((rr = api.takeRequest(200, TimeUnit.MILLISECONDS)) != null) {
            String p = rr.getPath() == null ? "" : rr.getPath();
            if (p.startsWith("/drive/v3/files?")) {
                listRequests++;
                assertFalse("пагинация не должна продолжаться по pageToken=null: " + p,
                        p.contains("pageToken=null"));
            }
        }
        assertTrue("files.list вызывались (пагинация прошла)", listRequests > 0);
    }
}
