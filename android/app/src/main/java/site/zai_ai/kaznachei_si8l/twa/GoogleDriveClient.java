package site.zai_ai.kaznachei_si8l.twa;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.function.Function;
import java.util.function.UnaryOperator;

import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.MultipartBody;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * v1.7.0: нативный клиент Google Диска (Drive REST API v3) — чистый Java+OkHttp,
 * БЕЗ android.*-зависимостей, покрывается JVM-тестами (GoogleDriveClientTest).
 *
 * Транспорт — тот же протокол синхронизации, что у WebDAV (immutable-батчи,
 * E2E AES-256-GCM, LWW): JS-сервис (service.ts) по-прежнему вызывает
 * PROPFIND/GET/PUT/DELETE/MKCOL, а клиент ПЕРЕВОДИТ их в REST v3:
 *   PROPFIND → files.list (список детей каталога; ответ — синтезированный
 *              multistatus XML, parsePropfindHrefs работает без изменений)
 *   GET      → files.get?alt=media
 *   PUT      → upload/drive/v3/files?uploadType=multipart (create, 201) или
 *              upload/drive/v3/files/{id}?uploadType=media (update, 200)
 *   MKCOL    → files.create с mimeType=application/vnd.google-apps.folder
 *              (201 создан; 405 = уже существует — как в WebDAV)
 *   DELETE   → files.delete (204; 404 — не найден)
 *
 * Система координат: paths от JS — «Kaznachei/<familyId>/...» (как на Диске
 * WebDAV). Виртуальный корень клиента — ПАПКА СЕМЬИ Kaznachei/<familyId>
 * (rootFolderId из EncryptedSharedPreferences): префикс «Kaznachei/<familyId>»
 * отрезается, остаток разыменовывается в fileId через files.list по
 * (parentId, name) — кеш path→fileId в памяти, сбрасывается при 404.
 * До привязки (rootFolderId == null, только первое подключение) пути идут
 * целиком от корня Диска «root» и разрешаются строго внутри Kaznachei/.
 *
 * Дедуп: перед созданием папки/файла ищем существующий элемент по
 * name + 'parentId' in parents and trashed = false — повторные MKCOL/PUT
 * НЕ создают дублей.
 *
 * Безопасность:
 *  - allowlist строго https://www.googleapis.com/ (API) и
 *    https://oauth2.googleapis.com/ (токены) — РАЗДЕЛЬНЫЕ, редиректы только
 *    внутри своего allowlist (макс. 3), метод и тело сохраняются;
 *  - scope drive.file: приложение видит только созданные им файлы;
 *  - Authorization (Bearer) нативная сторона получает сама по refresh_token
 *    из EncryptedSharedPreferences — токен не попадает в JS;
 *  - тела ответов ограничены 10 МБ; таймауты 15/30/30 с;
 *  - поле date — RAW HTTP-заголовок Date ответа Google API: driftMs
 *    считается честно по серверному времени (v1.6.1, T2.7).
 *
 * Возвращает JSON для JS: {"status":200,"bodyBase64":"...","date":"..."}
 * или {"status":0,"error":"...","revoked":true} при отозванном доступе
 * (401 invalid_grant).
 */
public class GoogleDriveClient {

    /** Отдельный allowlist Google API (НЕ смешивать с WebDAV и ALLOWED_UPDATE_PREFIX). */
    public static final String API_BASE = "https://www.googleapis.com/";
    /** Отдельный allowlist OAuth-эндпоинта. */
    public static final String TOKEN_BASE = "https://oauth2.googleapis.com/";

    public static final Set<String> METHODS =
            new HashSet<>(Arrays.asList("PROPFIND", "GET", "PUT", "DELETE", "MKCOL"));

    private static final long MAX_RESPONSE_BYTES = 10L * 1024 * 1024;
    private static final int MAX_REDIRECTS = 3;
    private static final long TOKEN_REFRESH_MARGIN_MS = 60_000L;
    static final MediaType OCTET_STREAM = MediaType.parse("application/octet-stream");
    static final MediaType JSON_TYPE = MediaType.parse("application/json; charset=utf-8");
    static final String FOLDER_MIME = "application/vnd.google-apps.folder";
    /** Сообщение при отозванном/истёкшем refresh-токене (401 invalid_grant). */
    public static final String REVOKED_MESSAGE = "Доступ к Google Диску отозван — подключите заново";
    /** Имя корневого каталога приложения на Диске (виртуальный путь всегда с него). */
    public static final String DISK_ROOT_NAME = "Kaznachei";

    /** invalid_grant при обновлении access-токена — сигнал «доступ отозван» для мостов/UI. */
    static final class RevokedException extends RuntimeException {
        RevokedException(String message) {
            super(message);
        }
    }

    private final String apiBase;
    private final String tokenBase;
    private final String clientId;
    private final String clientSecret;
    private final String refreshToken;
    /** fileId папки семьи Kaznachei/<familyId>; null → виртуальный корень = корень Диска (первый запуск). */
    private final String rootFolderId;
    private final String userAgent;
    private final OkHttpClient client;
    /** Кодировщик base64 (мост передаёт android.util.Base64 NO_WRAP; тесты — java.util.Base64). */
    private final Function<byte[], String> base64Encode;
    /** Кеш относительного пути (после отрезания префикса) → fileId; сбрасывается при 404.
     * v2.1.0 (A3): ConcurrentHashMap — кеш читается/пишется из разных потоков
     * JavaBridge (синк + запросы UI), HashMap не был потокобезопасным. */
    private final Map<String, String> pathToFileId = new ConcurrentHashMap<>();
    /** v2.1.0 (A3): volatile — токен обновляется в одном потоке, читается в других. */
    private volatile String accessToken;
    private volatile long accessTokenExpiresAtMs = 0;

    /** Продакшн: фиксированные allowlist-базы, base64 — android.util.Base64. */
    public GoogleDriveClient(String clientId, String clientSecret, String refreshToken,
                             String rootFolderId, String userAgent) {
        this(API_BASE, TOKEN_BASE, clientId, clientSecret, refreshToken, rootFolderId, userAgent,
                GoogleDriveClient::androidBase64);
    }

    /** Тесты: переопределение баз (MockWebServer) и кодировщика base64. */
    public GoogleDriveClient(String apiBase, String tokenBase, String clientId, String clientSecret,
                             String refreshToken, String rootFolderId, String userAgent,
                             Function<byte[], String> base64Encode) {
        this.apiBase = apiBase;
        this.tokenBase = tokenBase;
        this.clientId = clientId;
        this.clientSecret = clientSecret;
        this.refreshToken = refreshToken;
        this.rootFolderId = rootFolderId;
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

    // ------------------------------------------------------------------
    // Публичный API для моста
    // ------------------------------------------------------------------

    /**
     * Виртуальная WebDAV-операция. path — относительный путь от корня Диска в
     * терминах протокола синка: «Kaznachei/<familyId>/...»; пустой путь
     * допустим только для PROPFIND (probe доступности).
     *
     * v2.1.0 (A3): synchronized — клиент использовался из нескольких потоков
     * JavaBridge одновременно (авто-синк по расписанию + ручной цикл + UI):
     * гонка за accessToken/pathToFileId приводила к двойному refresh-токену
     * и порче кеша путей.
     */
    public synchronized String request(String method, String path, byte[] body) {
        if (method == null || !METHODS.contains(method)) {
            return error("Метод не входит в allowlist Google Диска");
        }
        if (!isValidPath(path, "PROPFIND".equals(method))) {
            return error("Некорректный путь Google Диска");
        }
        String full = stripTrailingSlash(path);
        // До привязки к папке семьи (rootFolderId == null, только первый запуск)
        // разрешаем работу строго внутри Kaznachei/ — клиент с drive.file не должен
        // иметь возможность трогать другие файлы Диска.
        if ((rootFolderId == null || rootFolderId.isEmpty())
                && !full.isEmpty() && !full.startsWith(DISK_ROOT_NAME + "/")) {
            return error("До привязки папки семьи разрешены только пути внутри " + DISK_ROOT_NAME + "/");
        }
        try {
            String tokenError = ensureAccessToken(false);
            if (tokenError != null) return error(tokenError);
            DateCapture cap = new DateCapture();
            switch (method) {
                case "PROPFIND":
                    return propfind(full, cap);
                case "GET":
                    return get(full, cap);
                case "PUT":
                    return put(full, body, cap);
                case "MKCOL":
                    return mkcol(full, cap);
                case "DELETE":
                    return delete(full, cap);
                default:
                    return error("Недостижимый метод");
            }
        } catch (RevokedException e) {
            // v1.7.0: 401 invalid_grant → понятное сообщение + флаг revoked:
            // runSync переводит это в статус "revoked" (планировщик останавливается).
            return "{\"status\":0,\"error\":" + org.json.JSONObject.quote(e.getMessage() == null ? "" : e.getMessage()) + ",\"revoked\":true}";
        } catch (Exception e) {
            return error("Сеть недоступна: " + safe(e.getMessage()));
        }
    }

    /**
     * Первый запуск: гарантирует существование Kaznachei/<familyId> от корня
     * Диска и возвращает fileId этой папки (сохраняется в
     * sync:gdrive_root_folder_id). Только для ПЕРВОГО подключения — у клиента
     * rootFolderId == null (виртуальный корень = корень Диска «root»).
     */
    public synchronized String resolveOrCreateRoot(String path) {
        if (path == null || !path.startsWith(DISK_ROOT_NAME + "/") || !isValidPath(path, false)) {
            return error("Разрешены только пути вида " + DISK_ROOT_NAME + "/<familyId>");
        }
        try {
            String tokenError = ensureAccessToken(false);
            if (tokenError != null) return error(tokenError);
            DateCapture cap = new DateCapture();
            String id = ensureFolders(stripTrailingSlash(path), cap);
            JSONObject out = new JSONObject().put("status", 200).put("rootFolderId", id);
            if (cap.date != null) out.put("date", cap.date);
            return out.toString();
        } catch (RevokedException e) {
            return "{\"status\":0,\"error\":" + org.json.JSONObject.quote(e.getMessage() == null ? "" : e.getMessage()) + ",\"revoked\":true}";
        } catch (Exception e) {
            return error("Сеть недоступна: " + safe(e.getMessage()));
        }
    }

    // ------------------------------------------------------------------
    // Система координат
    // ------------------------------------------------------------------

    /** id виртуального корня: папка семьи или литерал «root» (только первый запуск). */
    private String baseId() {
        return rootFolderId != null && !rootFolderId.isEmpty() ? rootFolderId : "root";
    }

    /**
     * Отрезает префикс «Kaznachei/<familyId>» (первые 2 сегмента) — остаток
     * относителен папке семьи. Для path = "Kaznachei/<familyId>" (MKCOL самой
     * папки при ensureDirs) и пустого пути остаток пуст — это корень.
     */
    private String toRelative(String fullPath) {
        String[] segments = fullPath.split("/");
        if (segments.length < 2 || !DISK_ROOT_NAME.equals(segments[0])) return "";
        StringBuilder sb = new StringBuilder();
        for (int i = 2; i < segments.length; i++) {
            if (sb.length() > 0) sb.append('/');
            sb.append(segments[i]);
        }
        return sb.toString();
    }

    // ------------------------------------------------------------------
    // Операции (виртуальный WebDAV → REST v3)
    // ------------------------------------------------------------------

    /** PROPFIND: список детей каталога → синтезированный multistatus XML (статус 207). */
    private String propfind(String fullPath, DateCapture cap) throws Exception {
        String rel = toRelative(fullPath);
        String folderId;
        if (rel.isEmpty()) {
            folderId = baseId();
        } else {
            folderId = resolveFileId(rel, cap, true);
            if (folderId == null) return statusJson(404, cap.date, null);
        }
        JSONArray children = listChildren(folderId, cap);
        StringBuilder xml = new StringBuilder();
        xml.append("<?xml version=\"1.0\" encoding=\"utf-8\"?>\n")
                .append("<d:multistatus xmlns:d=\"DAV:\">\n");
        String hrefPrefix = fullPath.isEmpty() ? "" : "/" + fullPath;
        for (int i = 0; i < children.length(); i++) {
            JSONObject child = children.getJSONObject(i);
            String name = child.getString("name");
            xml.append("<d:response><d:href>")
                    .append(xmlEscape(hrefPrefix + "/" + name))
                    .append("</d:href></d:response>\n");
        }
        xml.append("</d:multistatus>");
        return statusJson(207, cap.date, xml.toString().getBytes("UTF-8"));
    }

    /** GET: files.get?alt=media. Каталог/отсутствующий файл → 404. */
    private String get(String fullPath, DateCapture cap) throws Exception {
        String rel = toRelative(fullPath);
        for (int attempt = 0; attempt < 2; attempt++) {
            if (attempt == 1) pathToFileId.clear(); // кеш протух — разрешаем заново
            if (rel.isEmpty()) return statusJson(404, cap.date, null); // корень — каталог
            String id = resolveFileId(rel, cap, false);
            if (id == null) return statusJson(404, cap.date, null);
            HttpResult r = httpAuth(b -> b.url(apiBase + "drive/v3/files/" + id + "?alt=media").get(), cap);
            if (r.status == 404) continue; // fileId протух — повтор после сброса кеша
            if (r.status != 200) return statusJson(r.status, cap.date, null);
            return statusJson(200, cap.date, r.body);
        }
        return statusJson(404, cap.date, null);
    }

    /** PUT: дедуп по (parent, name) → update media (200) или multipart create (201). */
    private String put(String fullPath, byte[] body, DateCapture cap) throws Exception {
        String rel = toRelative(fullPath);
        if (rel.isEmpty()) return error("Путь файла внутри папки семьи обязателен");
        String parentPath = parentOf(rel);
        String name = lastOf(rel);
        String parentId = ensureFolders(parentPath, cap);
        byte[] payload = body == null ? new byte[0] : body;
        // Кеш экономит files.list при повторных PUT (pointers/<dev>.json пишется
        // каждый цикл синка); при 404 обновления кеш сбрасывается и файл создаётся.
        String cached = pathToFileId.get(rel);
        String existing = cached != null ? cached : findChild(parentId, name, false, cap);
        if (existing != null) {
            pathToFileId.put(rel, existing);
            // v1.7.1 (P0 ревью v1.7.0): files.update в Drive REST v3 — ТОЛЬКО PATCH.
            // POST на /upload/.../files/{id} Google отвечает 404/405: указатели
            // pointers/<deviceId>.json не обновлялись бы на каждом цикле синка.
            HttpResult r = httpAuth(b -> b
                    .url(apiBase + "upload/drive/v3/files/" + existing + "?uploadType=media")
                    .patch(RequestBody.create(payload, OCTET_STREAM)), cap);
            if (r.status == 200 || r.status == 201 || r.status == 204) return statusJson(200, cap.date, null);
            if (r.status == 404) {
                // файл удалён между поиском и записью — создадим заново
                pathToFileId.remove(rel);
            } else {
                return statusJson(r.status, cap.date, null);
            }
        }
        JSONObject meta = new JSONObject()
                .put("name", name)
                .put("parents", new JSONArray().put(parentId))
                .put("mimeType", "application/octet-stream");
        // v2.1.0 (C22): случайный boundary — OkHttp генерирует его сам, если не
        // задан (фиксированный "kaznachei" позволял подобрать/подстроить тело).
        MultipartBody multipart = new MultipartBody.Builder()
                .setType(MediaType.parse("multipart/related"))
                .addPart(RequestBody.create(meta.toString(), JSON_TYPE))
                .addPart(RequestBody.create(payload, OCTET_STREAM))
                .build();
        HttpResult created = httpAuth(b -> b
                .url(apiBase + "upload/drive/v3/files?uploadType=multipart")
                .post(multipart), cap);
        if (created.status != 200 && created.status != 201) {
            return statusJson(created.status, cap.date, null);
        }
        String newId = null;
        try {
            newId = new JSONObject(new String(created.body == null ? new byte[0] : created.body, "UTF-8")).optString("id", null);
        } catch (Exception ignored) {
            // метаданные не распарсились — кеш просто не заполнится
        }
        if (newId != null) pathToFileId.put(rel, newId);
        return statusJson(201, cap.date, null);
    }

    /** MKCOL: создать каталог; если уже существует — 405 (как в WebDAV, норма для ensureDirs). */
    private String mkcol(String fullPath, DateCapture cap) throws Exception {
        String rel = toRelative(fullPath);
        if (rel.isEmpty()) return statusJson(405, cap.date, null); // сама папка семьи уже существует
        String parentPath = parentOf(rel);
        String name = lastOf(rel);
        String parentId = ensureFolders(parentPath, cap);
        String existing = findChild(parentId, name, true, cap);
        if (existing != null) {
            pathToFileId.put(rel, existing);
            return statusJson(405, cap.date, null);
        }
        String id = createFolder(parentId, name, cap);
        if (id == null) return error("Не удалось создать каталог Google Диска");
        pathToFileId.put(rel, id);
        return statusJson(201, cap.date, null);
    }

    /** DELETE: files.delete; отсутствующий файл → 404. */
    private String delete(String fullPath, DateCapture cap) throws Exception {
        String rel = toRelative(fullPath);
        if (rel.isEmpty()) return error("Нельзя удалить корневую папку семьи");
        for (int attempt = 0; attempt < 2; attempt++) {
            if (attempt == 1) pathToFileId.clear();
            String id = resolveFileId(rel, cap, false);
            if (id == null) return statusJson(404, cap.date, null);
            HttpResult r = httpAuth(b -> b.url(apiBase + "drive/v3/files/" + id).delete(), cap);
            if (r.status == 404) continue;
            if (r.status == 200 || r.status == 204) {
                pathToFileId.remove(rel);
                return statusJson(204, cap.date, null);
            }
            return statusJson(r.status, cap.date, null);
        }
        return statusJson(404, cap.date, null);
    }

    // ------------------------------------------------------------------
    // Разыменование путей (кеш + files.list, дедуп папок/файлов)
    // ------------------------------------------------------------------

    /** Гарантирует существование всех каталогов пути; возвращает fileId последнего сегмента. */
    private String ensureFolders(String relPath, DateCapture cap) throws Exception {
        if (relPath.isEmpty()) return baseId();
        String[] segments = relPath.split("/");
        String parentId = baseId();
        String walked = "";
        for (String segment : segments) {
            walked = walked.isEmpty() ? segment : walked + "/" + segment;
            String cached = pathToFileId.get(walked);
            if (cached != null) {
                parentId = cached;
                continue;
            }
            String existing = findChild(parentId, segment, true, cap);
            if (existing != null) {
                parentId = existing;
            } else {
                parentId = createFolder(parentId, segment, cap);
            }
            pathToFileId.put(walked, parentId);
        }
        return parentId;
    }

    /** fileId конечного элемента пути (БЕЗ создания); null — путь не существует. */
    private String resolveFileId(String relPath, DateCapture cap, boolean folderOnly) throws Exception {
        if (relPath.isEmpty()) return baseId();
        String cached = pathToFileId.get(relPath);
        if (cached != null) return cached;
        String parentId = resolveFoldersNoCreate(parentOf(relPath), cap);
        if (parentId == null) return null;
        return findChild(parentId, lastOf(relPath), folderOnly, cap);
    }

    private String resolveFoldersNoCreate(String relPath, DateCapture cap) throws Exception {
        if (relPath.isEmpty()) return baseId();
        String[] segments = relPath.split("/");
        String parentId = baseId();
        String walked = "";
        for (String segment : segments) {
            walked = walked.isEmpty() ? segment : walked + "/" + segment;
            String cached = pathToFileId.get(walked);
            if (cached != null) {
                parentId = cached;
                continue;
            }
            String existing = findChild(parentId, segment, true, cap);
            if (existing == null) return null;
            parentId = existing;
            pathToFileId.put(walked, parentId);
        }
        return parentId;
    }

    /**
     * Поиск ребёнка по (parentId, name, mimeType) — files.list с q.
     * ГЛАВНЫЙ механизм дедупа: перед созданием папки/файла ищем существующий,
     * чтобы не плодить дубли (drive.file не показывает чужие файлы, но наши
     * собственные дубли ломали бы протокол).
     */
    private String findChild(String parentId, String name, boolean folderOnly, DateCapture cap) throws Exception {
        StringBuilder q = new StringBuilder();
        q.append("'").append(parentId).append("' in parents and trashed = false and name = '").append(name).append("'");
        if (folderOnly) q.append(" and mimeType = '").append(FOLDER_MIME).append("'");
        String pageToken = null;
        for (int page = 0; page < 5; page++) {
            HttpUrl.Builder builder = HttpUrl.parse(apiBase + "drive/v3/files").newBuilder()
                    .addQueryParameter("q", q.toString())
                    .addQueryParameter("fields", "nextPageToken,files(id,name,mimeType)")
                    .addQueryParameter("pageSize", "100");
            if (pageToken != null) builder.addQueryParameter("pageToken", pageToken);
            HttpUrl url = builder.build();
            HttpResult r = httpAuth(b -> b.url(url).get(), cap);
            if (r.status != 200) throw new IllegalStateException("files.list вернул HTTP " + r.status);
            JSONObject list = new JSONObject(new String(r.body == null ? new byte[0] : r.body, "UTF-8"));
            JSONArray files = list.optJSONArray("files");
            if (files != null && files.length() > 0) return files.getJSONObject(0).getString("id");
            // v2.1.0 (A3): isNull вместо optString(key, null) — на Android org.json
            // optString при ЯВНОМ JSON-null возвращает строку "null" (не Java-null),
            // и пагинация уходила в бесконечный запрос с pageToken="null".
            pageToken = list.isNull("nextPageToken") ? null : list.optString("nextPageToken", null);
            if (pageToken == null || pageToken.isEmpty()) return null;
        }
        return null;
    }

    /** Список детей каталога (id/name/mimeType) для PROPFIND. */
    private JSONArray listChildren(String folderId, DateCapture cap) throws Exception {
        JSONArray all = new JSONArray();
        String pageToken = null;
        for (int page = 0; page < 10 && all.length() < 5000; page++) {
            HttpUrl.Builder builder = HttpUrl.parse(apiBase + "drive/v3/files").newBuilder()
                    .addQueryParameter("q", "'" + folderId + "' in parents and trashed = false")
                    .addQueryParameter("fields", "nextPageToken,files(id,name,mimeType)")
                    .addQueryParameter("pageSize", "1000");
            if (pageToken != null) builder.addQueryParameter("pageToken", pageToken);
            HttpUrl url = builder.build();
            HttpResult r = httpAuth(b -> b.url(url).get(), cap);
            if (r.status != 200) throw new IllegalStateException("files.list вернул HTTP " + r.status);
            JSONObject list = new JSONObject(new String(r.body == null ? new byte[0] : r.body, "UTF-8"));
            JSONArray files = list.optJSONArray("files");
            if (files != null) {
                for (int i = 0; i < files.length(); i++) all.put(files.getJSONObject(i));
            }
            // v2.1.0 (A3): isNull вместо optString(key, null) — см. findChild.
            pageToken = list.isNull("nextPageToken") ? null : list.optString("nextPageToken", null);
            if (pageToken == null || pageToken.isEmpty()) break;
        }
        return all;
    }

    private String createFolder(String parentId, String name, DateCapture cap) throws Exception {
        JSONObject meta = new JSONObject()
                .put("name", name)
                .put("mimeType", FOLDER_MIME)
                .put("parents", new JSONArray().put(parentId));
        HttpResult r = httpAuth(b -> b
                .url(apiBase + "drive/v3/files")
                .post(RequestBody.create(meta.toString(), JSON_TYPE)), cap);
        if (r.status != 200 && r.status != 201) {
            throw new IllegalStateException("files.create вернул HTTP " + r.status);
        }
        return new JSONObject(new String(r.body == null ? new byte[0] : r.body, "UTF-8")).getString("id");
    }

    // ------------------------------------------------------------------
    // HTTP: токен, allowlist-редиректы, лимит 10 МБ, Date
    // ------------------------------------------------------------------

    private static final class DateCapture {
        String date;
    }

    private static final class HttpResult {
        final int status;
        final byte[] body;

        HttpResult(int status, byte[] body) {
            this.status = status;
            this.body = body;
        }
    }

    /**
     * Запрос с Bearer-токеном; при 401 — принудительный refresh и один повтор
     * (race: токен отозван сервером раньше срока). Редиректы — только внутри
     * allowlist apiBase, максимум 3, метод и тело сохраняются.
     */
    private HttpResult httpAuth(UnaryOperator<Request.Builder> build, DateCapture cap) throws Exception {
        HttpResult r = http(build.apply(new Request.Builder())
                .header("Authorization", "Bearer " + accessToken).build(), cap);
        if (r.status == 401) {
            String tokenError = ensureAccessToken(true);
            if (tokenError != null) throw new IllegalStateException(tokenError);
            r = http(build.apply(new Request.Builder())
                    .header("Authorization", "Bearer " + accessToken).build(), cap);
        }
        return r;
    }
    private HttpResult http(Request initial, DateCapture cap) throws Exception {
        Request request = initial;
        for (int redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
            Response response = client.newCall(request).execute();
            int code = response.code();
            try {
                if (code >= 300 && code < 400) {
                    String location = response.header("Location");
                    if (redirects < MAX_REDIRECTS && location != null && location.startsWith(apiBase)) {
                        // тот же метод и тело — редирект только внутри allowlist
                        Request redirected = new Request.Builder()
                                .url(location)
                                .headers(request.headers())
                                .method(request.method(), request.body())
                                .build();
                        request = redirected;
                        continue;
                    }
                    throw new IllegalStateException("Перенаправление вне allowlist Google API");
                }
                cap.date = response.header("Date");
                InputStream in = response.body() != null ? response.body().byteStream() : null;
                if (in == null || code < 200 || code >= 300) {
                    return new HttpResult(code, null);
                }
                ByteArrayOutputStream buffer = new ByteArrayOutputStream();
                byte[] chunk = new byte[8192];
                long total = 0;
                int read;
                while ((read = in.read(chunk)) != -1) {
                    total += read;
                    if (total > MAX_RESPONSE_BYTES) {
                        throw new IllegalStateException("Ответ больше 10 МБ");
                    }
                    buffer.write(chunk, 0, read);
                }
                return new HttpResult(code, buffer.toByteArray());
            } finally {
                response.close();
            }
        }
        throw new IllegalStateException("Превышено число перенаправлений");
    }

    /**
     * Обновление access-токена по refresh_token (если истёк или force).
     * Возвращает null при успехе; при invalid_grant — REVOKED_MESSAGE
     * (caller отвечает JSON с "revoked": true).
     */
    private String ensureAccessToken(boolean force) {
        long now = System.currentTimeMillis();
        if (!force && accessToken != null && now < accessTokenExpiresAtMs - TOKEN_REFRESH_MARGIN_MS) return null;
        if (refreshToken == null || refreshToken.isEmpty()) {
            return "Google Диск не подключён — нет refresh-токена";
        }
        String raw = GdriveOAuth.refresh(tokenBase, clientId, clientSecret, refreshToken, client);
        if (raw == null) return "Сеть недоступна: не удалось обновить токен Google";
        try {
            JSONObject json = new JSONObject(raw);
            String token = json.optString("access_token", null);
            if (token != null && !token.isEmpty()) {
                accessToken = token;
                accessTokenExpiresAtMs = now + Math.max(60, json.optLong("expires_in", 3600)) * 1000L;
                return null;
            }
            if ("invalid_grant".equals(json.optString("error", null))) {
                throw new RevokedException(REVOKED_MESSAGE);
            }
            return "Ошибка авторизации Google: " + json.optString("error_description",
                    json.optString("error", "неизвестная ошибка"));
        } catch (RevokedException e) {
            throw e;
        } catch (Exception e) {
            return "Некорректный ответ Google при обновлении токена";
        }
    }

    /**
     * Сегменты пути — только [A-Za-z0-9._~-] (все имена протокола синка — ASCII:
     * Kaznachei, fam-*, batches/, encodeURIComponent(deviceId) для UUID,
     * 000000000001.json, pointers/<dev>.json, snapshot-000000000001.json);
     * это исключает и q-инъекцию через апострофы. Ведущий "/", "..", не-ASCII —
     * запрет; хвостовой "/" — только у PROPFIND (каталоги).
     */
    private static final java.util.regex.Pattern SEGMENT =
            java.util.regex.Pattern.compile("[A-Za-z0-9._~-]{1,128}");

    public static boolean isValidPath(String path, boolean allowTrailingSlash) {
        if (path == null) return false;
        if (path.isEmpty()) return allowTrailingSlash; // PROPFIND корня (probe)
        if (path.startsWith("/") || path.contains("..") || path.length() > 600) return false;
        String p = path;
        if (allowTrailingSlash && p.endsWith("/")) p = p.substring(0, p.length() - 1);
        if (p.isEmpty()) return true; // путь состоял только из "/"
        for (String segment : p.split("/")) {
            if (segment.isEmpty() || !SEGMENT.matcher(segment).matches()) return false;
        }
        return true;
    }

    private static String stripTrailingSlash(String path) {
        if (path.endsWith("/") && path.length() > 1) return path.substring(0, path.length() - 1);
        return path;
    }

    private static String parentOf(String path) {
        int slash = path.lastIndexOf('/');
        return slash < 0 ? "" : path.substring(0, slash);
    }

    private static String lastOf(String path) {
        int slash = path.lastIndexOf('/');
        return slash < 0 ? path : path.substring(slash + 1);
    }

    private String statusJson(int status, String date, byte[] body) {
        StringBuilder sb = new StringBuilder("{\"status\":").append(status);
        // v2.1.0 (C22): JSONObject.quote — полное экранирование управляющих
        // символов (\t, \u0001…), сам расставляет кавычки.
        if (date != null) sb.append(",\"date\":").append(org.json.JSONObject.quote(date));
        if (body != null) {
            sb.append(",\"bodyBase64\":\"")
                    .append(base64Encode.apply(body))
                    .append('"');
        }
        return sb.append('}').toString();
    }

    private static String error(String message) {
        return "{\"status\":0,\"error\":" + org.json.JSONObject.quote(message == null ? "" : message) + "}";
    }

    private static String xmlEscape(String s) {
        return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;");
    }

    private static String safe(String s) {
        return s == null ? "ошибка сети" : s.replace("\n", " ").replace("\r", " ");
    }
}
