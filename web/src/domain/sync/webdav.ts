/**
 * Транспорт Яндекс.Диска WebDAV (T2.1). Два варианта:
 *  - Android (WebView): нативный мост KaznacheiBridge.webdavRequest — CORS не
 *    применяется; домен ЖЁСТКО ограничен https://webdav.yandex.ru/ (отдельный
 *    allowlist, НЕ смешанный с ALLOWED_UPDATE_PREFIX обновлений, T0.3.2);
 *    Authorization (Basic с паролем приложения) нативная сторона берёт сама
 *    из EncryptedSharedPreferences — пароль не попадает в JS.
 *  - Браузер: window.fetch с Basic-авторизацией. webdav.yandex.ru не отдаёт
 *    CORS-заголовки — ожидаемая ошибка с понятным текстом «используйте
 *    приложение Android» (в v1.6.0 синхронизация рассчитана на APK).
 *
 * Методы: только PROPFIND / GET / PUT / DELETE / MKCOL.
 * Тела ответов ограничены (10 МБ), таймауты в нативной стороне.
 */
import { bytesToBase64, base64ToBytes, utf8Bytes, utf8FromBytes } from "./crypto";
import { getBridge } from "@/domain/bridge";

export const WEBDAV_BASE = "https://webdav.yandex.ru";

const WEBDAV_METHODS = new Set(["PROPFIND", "GET", "PUT", "DELETE", "MKCOL"]);
/** v1.6.0: единственный разрешённый префикс WebDAV (отдельно от обновлений). */
export const ALLOWED_WEBDAV_PREFIX = `${WEBDAV_BASE}/`;

export interface TransportResponse {
  status: number;
  body?: Uint8Array;
  /** Короткая причина сетевого сбоя (не HTTP-код). */
  error?: string;
  /**
   * v1.6.1: HTTP-заголовок Date сервера (мс epoch). Нужен для честного
   * подсчёта дрейфа часов (T2.7): серверное время, а не createdAt батчей.
   */
  dateMs?: number;
  /**
   * v1.7.0: доступ к Google Диску отозван (401 invalid_grant при refresh).
   * runSync переводит это в статус "revoked": планировщик останавливается,
   * пользователю предлагается подключить Google Диск заново.
   */
  revoked?: boolean;
}

export interface SyncTransport {
  request(method: string, path: string, body?: Uint8Array): Promise<TransportResponse>;
}

/** Проверка URL: https и только webdav.yandex.ru (T2.1, отдельный allowlist). */
export function isAllowedWebDavUrl(url: string): boolean {
  return url === WEBDAV_BASE || url.startsWith(ALLOWED_WEBDAV_PREFIX);
}

export function assertAllowedPath(path: string): void {
  if (path.startsWith("/")) throw new Error("Путь WebDAV должен быть относительным");
  if (path.includes("..")) throw new Error("Путь WebDAV не должен содержать «..»");
}

// ---------------------------------------------------------------------------
// Android: нативный мост
// ---------------------------------------------------------------------------

interface BridgeWebDavResult {
  status: number;
  bodyBase64?: string | null;
  /** v1.6.1: RAW HTTP-заголовок Date сервера — для честного дрейфа часов. */
  date?: string;
  error?: string;
}

/**
 * Мост-транспорт. Авторизация: нативная сторона сама читает
 * secureGet("sync:webdav_creds") (base64 "login:password") — JS пароль не видит.
 * Метод webdavRequest есть в KaznacheiBridge с v1.6.0; на старой обёртке
 * typeof-проверка вернёт null → UI покажет «обновите приложение».
 */
export function createBridgeTransport(): SyncTransport | null {
  const bridge = getBridge();
  if (!bridge || typeof (bridge as { webdavRequest?: unknown }).webdavRequest !== "function") {
    return null;
  }
  return {
    async request(method, path, body): Promise<TransportResponse> {
      assertAllowedPath(path);
      if (!WEBDAV_METHODS.has(method)) return { status: 0, error: `Метод ${method} запрещён` };
      const b = bridge as unknown as {
        webdavRequest(method: string, path: string, bodyB64?: string): string;
      };
      // v1.7.2 (P0 живого теста): при GET без тела в мост уходит "", а НЕ undefined —
      // @JavascriptInterface в Android WebView превращает JS undefined в СТРОКУ
      // "undefined", и Base64.decode("undefined") бросал IllegalArgumentException
      // («Скачивание …: Некорректное тело запроса»). Пустая строка — честный
      // «тела нет» для моста.
      const raw = b.webdavRequest(method, path, body ? bytesToBase64(body) : "");
      let result: BridgeWebDavResult;
      try {
        result = JSON.parse(raw) as BridgeWebDavResult;
      } catch {
        return { status: 0, error: "Некорректный ответ нативного моста" };
      }
      if (result.error) return { status: result.status ?? 0, error: result.error };
      const dateMs = result.date ? Date.parse(result.date) : NaN;
      return {
        status: result.status,
        body: result.bodyBase64 ? base64ToBytes(result.bodyBase64) : undefined,
        dateMs: Number.isFinite(dateMs) ? dateMs : undefined,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// v1.7.0: Google Диск через нативный мост (Drive REST v3 — виртуальные WebDAV-методы)
// ---------------------------------------------------------------------------

interface BridgeGdriveResult extends BridgeWebDavResult {
  /** Отозванный/истёкший refresh-токен (401 invalid_grant). */
  revoked?: boolean;
}

/**
 * Транспорт Google Диска. Авторизация целиком в нативной стороне:
 * refresh_token (EncryptedSharedPreferences) → access-токен в памяти OkHttp-клиента;
 * JS токен не видит. Пути — те же «Kaznachei/<familyId>/…» (мост отрезает
 * префикс и разыменовывает папку семьи по rootFolderId).
 * Метод gdriveRequest есть в KaznacheiBridge с v1.7.0; на старой обёртке — null.
 */
export function createGdriveBridgeTransport(): SyncTransport | null {
  const bridge = getBridge();
  if (!bridge || typeof (bridge as { gdriveRequest?: unknown }).gdriveRequest !== "function") {
    return null;
  }
  return {
    async request(method, path, body): Promise<TransportResponse> {
      assertAllowedPath(path);
      if (!WEBDAV_METHODS.has(method)) return { status: 0, error: `Метод ${method} запрещён` };
      const b = bridge as unknown as {
        gdriveRequest(method: string, path: string, bodyB64?: string): string;
      };
      // v1.7.2 (P0 живого теста): "" вместо undefined — см. комментарий выше
      // ("undefined" как строка ронял Base64.decode на нативной стороне).
      const raw = b.gdriveRequest(method, path, body ? bytesToBase64(body) : "");
      let result: BridgeGdriveResult;
      try {
        result = JSON.parse(raw) as BridgeGdriveResult;
      } catch {
        return { status: 0, error: "Некорректный ответ нативного моста" };
      }
      if (result.error) {
        return { status: result.status ?? 0, error: result.error, revoked: result.revoked === true };
      }
      const dateMs = result.date ? Date.parse(result.date) : NaN;
      return {
        status: result.status,
        body: result.bodyBase64 ? base64ToBytes(result.bodyBase64) : undefined,
        dateMs: Number.isFinite(dateMs) ? dateMs : undefined,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Браузер: fetch (фолбэк; CORS Яндекс.Диска почти наверняка заблокирует)
// ---------------------------------------------------------------------------

export function createFetchTransport(credsBase64: string): SyncTransport {
  return {
    async request(method, path, body): Promise<TransportResponse> {
      assertAllowedPath(path);
      if (!WEBDAV_METHODS.has(method)) return { status: 0, error: `Метод ${method} запрещён` };
      try {
        const res = await fetch(`${WEBDAV_BASE}/${path}`, {
          method,
          headers: {
            Authorization: `Basic ${credsBase64}`,
            ...(body ? { "Content-Type": "application/octet-stream" } : {}),
          },
          body: body ? (body as unknown as ArrayBuffer) : undefined,
        });
        const buf = res.status >= 200 && res.status < 300 && method !== "PUT" && method !== "MKCOL" && method !== "DELETE"
          ? new Uint8Array(await res.arrayBuffer())
          : undefined;
        const dateHeader = res.headers.get("Date");
        const dateMs = dateHeader ? Date.parse(dateHeader) : NaN;
        return { status: res.status, body: buf, dateMs: Number.isFinite(dateMs) ? dateMs : undefined };
      } catch (e) {
        return {
          status: 0,
          error:
            "Сеть недоступна или браузер заблокировал запрос (CORS Яндекс.Диска). Синхронизация рассчитана на приложение Android.",
        };
      }
    },
  };
}

// ---------------------------------------------------------------------------
// PROPFIND: разбор списка файлов каталога
// ---------------------------------------------------------------------------

/** Code point XML-сущности; вне 0..0x10FFFF — пустая строка (без RangeError). */
function xmlCodePoint(cp: number): string {
  // v2.1.2 (P3): String.fromCodePoint на cp > 0x10FFFF бросал RangeError —
  // битая XML-сущность в href роняла разбор всего PROPFIND.
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff) return "";
  return String.fromCodePoint(cp);
}

/** Раскрывает XML-сущности, встречающиеся в href Диска. */
function xmlUnescape(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    // v2.1.2 (P3): диапазон code point проверяется + поддержка hex-сущностей
    // &#x…; (регистронезависимо) — раньше обе давали RangeError или пропускались.
    .replace(/&#x([0-9A-Fa-f]+);/g, (_, h: string) => xmlCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => xmlCodePoint(Number(d)))
    .replace(/&amp;/g, "&");
}

/**
 * Минимальный разбор multistatus: список путей Depth:1 от корня Диска
 * (без хоста): /Kaznachei/<family>/batches/… → Kaznachei/<family>/batches/…
 * Сортировка и фильтрация — на вызывающей стороне (сравнение с familyPath).
 * Протокол синка использует только ASCII-имена, но href может прийти
 * percent-encoded — декодируем.
 */
export function parsePropfindHrefs(xml: string): string[] {
  const hrefs: string[] = [];
  const re = /<(?:[A-Za-z0-9]+:)?href>([^<]+)<\/(?:[A-Za-z0-9]+:)?href>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    hrefs.push(xmlUnescape(m[1]));
  }
  return hrefs
    .map((h) => {
      try {
        return decodeURIComponent(h);
      } catch {
        return h;
      }
    })
    .map((h) => h.replace(/^https?:\/\/[^/]+/, "").replace(/\/+$/, ""))
    .filter((p) => p.length > 0)
    .map((p) => (p.startsWith("/") ? p.slice(1) : p)); // путь от корня Диска
}

/** Стандартный текст ошибки по HTTP-коду WebDAV. */
export function transportErrorText(res: TransportResponse, action: string): string {
  if (res.error) return `${action}: ${res.error}`;
  switch (res.status) {
    case 401:
    case 403:
      // v2.1.0 (C20): нейтральный текст — транспорт общий для WebDAV и Google
      // Диска, «логин/пароль Яндекса» вводил в заблуждение при 401 invalid_grant
      // Google; причина показывается без названий провайдеров.
      return `${action}: доступ запрещён (${res.status}) — переподключите синхронизацию или проверьте ключи доступа`;
    case 402:
      // v1.7.0: Яндекс закрыл бесплатный WebDAV — без подписки Яндекс 360 Disk отвечает 402.
      return "Яндекс.Диск требует платную подписку Яндекс 360 для WebDAV. Выберите Google Диск — он бесплатный (HTTP 402)";
    case 404:
      return `${action}: файл не найден (${res.status})`;
    case 429:
      return `${action}: слишком много запросов к Диску, повторите позже (${res.status})`;
    case 503:
    case 507:
      return `${action}: Диск недоступен или переполнен (${res.status})`;
    default:
      return `${action}: HTTP ${res.status}`;
  }
}

/** Чтение текстового тела ответа (лимит задаётся нативной стороной). */
export function bodyText(res: TransportResponse): string {
  return res.body ? utf8FromBytes(res.body) : "";
}

/** Тело запроса из строки UTF-8. */
export function bodyBytes(text: string): Uint8Array {
  return utf8Bytes(text);
}
