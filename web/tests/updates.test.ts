/** Тесты апдейтера (v1.5.1): checksums.txt, URL контрольной суммы, semver. */
import { describe, expect, it } from "vitest";
import { checksumUrlFor, compareVersions, parseChecksums } from "@/domain/updates";

describe("parseChecksums", () => {
  it("разбирает '<sha256>  <file>' и '<sha256> *<file>', мусор отбрасывает", () => {
    const text = [
      `${"a".repeat(64)}  kaznachei-v1.5.1.apk`,
      `${"b".repeat(64)} *other.apk`,
      "мусорная строка без хэша",
      "",
    ].join("\n");
    const map = parseChecksums(text);
    expect(map.get("kaznachei-v1.5.1.apk")).toBe("a".repeat(64));
    expect(map.get("other.apk")).toBe("b".repeat(64));
    expect(map.size).toBe(2);
  });

  it("имена файлов регистронезависимы (lookup в lowercase)", () => {
    const map = parseChecksums(`${"c".repeat(64)}  Kaznachei-V1.5.1.APK`);
    expect(map.get("kaznachei-v1.5.1.apk")).toBe("c".repeat(64));
  });
});

describe("checksumUrlFor", () => {
  it("подставляет checksums.txt рядом с APK того же релиза", () => {
    expect(
      checksumUrlFor("https://github.com/sutsko89/1_02/releases/download/v1.5.1/kaznachei-v1.5.1.apk"),
    ).toBe("https://github.com/sutsko89/1_02/releases/download/v1.5.1/checksums.txt");
  });
});

describe("compareVersions (санити)", () => {
  it("1.5.1 > 1.5.0; 1.10.0 > 1.9.0; prerelease младше релиза", () => {
    expect(compareVersions("1.5.1", "1.5.0")).toBeGreaterThan(0);
    expect(compareVersions("1.10.0", "1.9.0")).toBeGreaterThan(0);
    expect(compareVersions("1.5.0-beta.1", "1.5.0")).toBeLessThan(0);
    expect(compareVersions("1.5.0", "1.5.0")).toBe(0);
  });
});
