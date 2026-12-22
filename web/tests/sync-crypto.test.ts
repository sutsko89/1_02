/** T2.3 DoD: AES-256-GCM — раундтрип, уникальный iv, защита от подмены/AAD/ключа. */
import { describe, expect, it } from "vitest";
import {
  decryptFromFamily,
  encryptForFamily,
  generateFamilyKey,
  isFamilyKeyFormat,
  isEncryptedEnvelope,
  syncAad,
} from "@/domain/sync/crypto";

const KEY = generateFamilyKey();

describe("sync/crypto: ключ семьи", () => {
  it("generateFamilyKey: 43 символа base64url = 32 байта", () => {
    expect(isFamilyKeyFormat(KEY)).toBe(true);
    expect(KEY).not.toMatch(/[+/=]/);
  });

  it("ключи разные и валидные", () => {
    const a = generateFamilyKey();
    const b = generateFamilyKey();
    expect(a).not.toBe(b);
    expect(isFamilyKeyFormat(a)).toBe(true);
    expect(isFamilyKeyFormat("short")).toBe(false);
  });
});

describe("sync/crypto: encrypt/decrypt", () => {
  it("раундтрип сохраняет текст", async () => {
    const aad = syncAad("fam-1", "batches/devA/000000000001.json");
    const env = await encryptForFamily(KEY, "Привет, семья! {\"amountMinor\":150000}", aad);
    expect(isEncryptedEnvelope(env)).toBe(true);
    expect(env.alg).toBe("A256GCM");
    expect(await decryptFromFamily(KEY, env, aad)).toBe("Привет, семья! {\"amountMinor\":150000}");
  });

  it("iv уникален на каждый вызов (даже для одного текста)", async () => {
    const aad = syncAad("fam-1", "x.json");
    const e1 = await encryptForFamily(KEY, "одинаковый текст", aad);
    const e2 = await encryptForFamily(KEY, "одинаковый текст", aad);
    expect(e1.iv).not.toBe(e2.iv);
    expect(e1.ct).not.toBe(e2.ct);
  });

  it("подмена шифротекста не расшифровывается (тег GCM)", async () => {
    const aad = syncAad("fam-1", "x.json");
    const env = await encryptForFamily(KEY, "сумма 100", aad);
    const bytes = atob(env.ct);
    const tampered = bytes.slice(0, 4) + (bytes.charCodeAt(4) ^ 0x01) + bytes.slice(5);
    env.ct = btoa(tampered);
    await expect(decryptFromFamily(KEY, env, aad)).rejects.toThrow("Подлинность данных нарушена");
  });

  it("чужой AAD (файл из другой семьи/другого пути) не расшифровывается", async () => {
    const env = await encryptForFamily(KEY, "секрет", syncAad("fam-1", "batches/a/000000000001.json"));
    await expect(decryptFromFamily(KEY, env, syncAad("fam-2", "batches/a/000000000001.json"))).rejects.toThrow();
    await expect(decryptFromFamily(KEY, env, syncAad("fam-1", "batches/a/000000000002.json"))).rejects.toThrow();
  });

  it("чужой ключ не расшифровывает", async () => {
    const env = await encryptForFamily(KEY, "секрет", syncAad("fam-1", "x.json"));
    await expect(decryptFromFamily(generateFamilyKey(), env, syncAad("fam-1", "x.json"))).rejects.toThrow(
      "Подлинность данных нарушена",
    );
  });

  it("некорректный формат конверта/ключа отклоняется", async () => {
    const aad = syncAad("fam-1", "x.json");
    await expect(decryptFromFamily(KEY, { v: 1, alg: "A256GCM", iv: "AAAA", ct: "" }, aad)).rejects.toThrow();
    await expect(decryptFromFamily(KEY, "not-an-envelope", aad)).rejects.toThrow("Некорректный формат шифроконверта");
    await expect(encryptForFamily("bad-key", "x", aad)).rejects.toThrow("Некорректный формат familyKey");
  });
});
