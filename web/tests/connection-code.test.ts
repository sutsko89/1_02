/**
 * v1.7.0: код подключения (KAZ1) с провайдером Google Диска и совместимость
 * с кодами v1.6.x (WebDAV). Плюс проверка понятного текста ошибки HTTP 402
 * Яндекс.Диска и облачного лимита устройств (хвосты ревью v1.6.1).
 */
import { describe, expect, it } from "vitest";
import {
  buildConnectionCode,
  parseConnectionCode,
  MAX_ACTIVE_DEVICES,
} from "@/domain/sync/service";
import { transportErrorText, TransportResponse } from "@/domain/sync/webdav";

const FAMILY_KEY = "A".repeat(43);

describe("connection code (KAZ1) — v1.7.0 провайдеры", () => {
  it("gdrive-код: roundtrip build/parse с rootFolderId и refreshToken", () => {
    const code = buildConnectionCode({
      v: 1,
      familyId: "fam-test-01",
      familyKey: FAMILY_KEY,
      label: "Наша семья",
      provider: "gdrive",
      rootFolderId: "1AbCdEfGhIjKlMnOpQrStUv",
      refreshToken: "1//0AbCdEfGhIjKlMnOpQrStUvWxYz-long-refresh-token",
    });
    expect(code.startsWith("KAZ1.")).toBe(true);
    const parsed = parseConnectionCode(code);
    expect(parsed.provider).toBe("gdrive");
    expect(parsed.familyId).toBe("fam-test-01");
    expect(parsed.familyKey).toBe(FAMILY_KEY);
    expect(parsed.rootFolderId).toBe("1AbCdEfGhIjKlMnOpQrStUv");
    expect(parsed.refreshToken).toBe("1//0AbCdEfGhIjKlMnOpQrStUvWxYz-long-refresh-token");
    expect(parsed.webdavLogin).toBeUndefined();
  });

  it("легаси-код v1.6.x без provider = WebDAV (обратная совместимость)", () => {
    const code = buildConnectionCode({
      v: 1,
      familyId: "fam-legacy",
      familyKey: FAMILY_KEY,
      webdavLogin: "ivanov",
      webdavPassword: "app-pass-24",
      label: "Семья",
    });
    const parsed = parseConnectionCode(code);
    expect(parsed.provider).toBeUndefined();
    expect(parsed.webdavLogin).toBe("ivanov");
    expect(parsed.webdavPassword).toBe("app-pass-24");
  });

  it("gdrive-код без rootFolderId отклоняется", () => {
    const code = buildConnectionCode({
      v: 1,
      familyId: "fam-test-01",
      familyKey: FAMILY_KEY,
      label: "Наша семья",
      provider: "gdrive",
      refreshToken: "1//0AbCdEfGh-long-refresh-token-XY",
    });
    expect(() => parseConnectionCode(code)).toThrow(/rootFolderId/);
  });

  it("gdrive-код без refreshToken отклоняется", () => {
    const code = buildConnectionCode({
      v: 1,
      familyId: "fam-test-01",
      familyKey: FAMILY_KEY,
      label: "Наша семья",
      provider: "gdrive",
      rootFolderId: "1AbCdEfGhIjKlMnOpQrStUv",
    });
    expect(() => parseConnectionCode(code)).toThrow(/refreshToken/);
  });

  it("неизвестный провайдер отклоняется с понятной ошибкой", () => {
    const code = buildConnectionCode({
      v: 1,
      familyId: "fam-test-01",
      familyKey: FAMILY_KEY,
      label: "Наша семья",
      // имитация «кода из будущего»: кастомное поле провайдера
      ...( { provider: "onedrive" } as object),
    });
    expect(() => parseConnectionCode(code)).toThrow(/провайдер|обновите приложение/i);
  });

  it("webdav-код без webdavLogin/Password отклоняется", () => {
    const code = buildConnectionCode({
      v: 1,
      familyId: "fam-test-01",
      familyKey: FAMILY_KEY,
      label: "Наша семья",
    });
    expect(() => parseConnectionCode(code)).toThrow(/неполный/);
  });

  it("HTTP 402 Яндекс.Диска — понятный текст с подсказкой про Google Диск", () => {
    const res: TransportResponse = { status: 402 };
    const text = transportErrorText(res, "Диск недоступен");
    expect(text).toContain("Яндекс 360");
    expect(text).toContain("Google Диск");
    expect(text).toContain("402");
  });
});

describe("MAX_ACTIVE_DEVICES", () => {
  it("лимит по-прежнему 10 (ТЗ раздел 2)", () => {
    expect(MAX_ACTIVE_DEVICES).toBe(10);
  });
});

describe("v2.1.2 (P2/P3): битый payload и не-ASCII label", () => {
  it("P2-09: валидный base64 с битым JSON → «Код подключения повреждён» (не сырой SyntaxError)", () => {
    // base64url("{not json") — декодируется, но JSON.parse падает.
    const b64 = Buffer.from("{not json", "utf8")
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect(() => parseConnectionCode(`KAZ1.${b64}`)).toThrow("Код подключения повреждён");
  });

  it("P2-09: битый base64 (недекодируемый) → та же понятная ошибка", () => {
    // «!!!» вне алфавита base64 — CONNECTION_RE его даже не пропустит; а
    // «9 9» внутри алфавита (99...), но с некорректной длиной/символом:
    expect(() => parseConnectionCode("KAZ1.@@@@")).toThrow(/не распознан/);
  });

  it("P3-04: round-trip build/parse с кириллицей и emoji в label (без escape/unescape)", () => {
    const payload = {
      v: 1 as const,
      familyId: "fam-test-01",
      familyKey: FAMILY_KEY,
      label: "Семья Ивановых 😊👨‍👩‍👧",
      webdavLogin: "иванов@yandex.ru",
      webdavPassword: "пароль-🔔-24",
    };
    const code = buildConnectionCode(payload);
    expect(code.startsWith("KAZ1.")).toBe(true);
    const parsed = parseConnectionCode(code);
    expect(parsed.familyId).toBe("fam-test-01");
    expect(parsed.familyKey).toBe(FAMILY_KEY);
    expect(parsed.label).toBe("Семья Ивановых 😊👨‍👩‍👧");
    expect(parsed.webdavLogin).toBe("иванов@yandex.ru");
    expect(parsed.webdavPassword).toBe("пароль-🔔-24");
  });

  it("P3-04: legacy-код v1.6.x (старый escape/unescape) по-прежнему читается новым парсером", () => {
    // Код, собранный СТАРЫМ buildConnectionCode (btoa(unescape(encodeURIComponent(json)))).
    const legacyJson = JSON.stringify({
      v: 1,
      familyId: "fam-legacy-ru",
      familyKey: FAMILY_KEY,
      webdavLogin: "иванов",
      webdavPassword: "пароль24",
      label: "Семья 😊",
    });
    const legacyB64 = btoa(unescape(encodeURIComponent(legacyJson))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const parsed = parseConnectionCode(`KAZ1.${legacyB64}`);
    expect(parsed.familyId).toBe("fam-legacy-ru");
    expect(parsed.label).toBe("Семья 😊");
    expect(parsed.webdavLogin).toBe("иванов");
  });
});
