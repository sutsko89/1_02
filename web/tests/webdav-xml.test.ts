/**
 * v2.1.2 (P3): xmlUnescape в parsePropfindHrefs — hex-сущности &#x…; и
 * проверка диапазона code point (0..0x10FFFF). Раньше String.fromCodePoint
 * на cp > 0x10FFFF бросал RangeError — битая XML-сущность в href Диска
 * роняла разбор всего PROPFIND (включая компактацию и pull).
 */
import { describe, expect, it } from "vitest";
import { parsePropfindHrefs } from "@/domain/sync/webdav";

const multistatus = (href: string): string =>
  `<d:multistatus xmlns:d="DAV:"><d:response><d:href>${href}</d:href></d:response></d:multistatus>`;

describe("v2.1.2 (P3): xmlUnescape — hex-сущности и диапазон code point", () => {
  it("hex-сущности &#x…; раскрываются (раньше не поддерживались)", () => {
    // &#x41;=A, &#x42;=B, &#x2e;=. (хвостовой «/» сознательно не используем —
    // parsePropfindHrefs отбрасывает завершающие слэши пути).
    const hrefs = parsePropfindHrefs(multistatus("/Kaznachei/fam/batches/&#x41;&#x42;&#x2e;"));
    expect(hrefs).toContain("Kaznachei/fam/batches/AB.");
  });

  it("десятичные сущности и кириллица в имени файла", () => {
    // &#1050; = «К», &#1088; = «р» — кириллица через XML-сущности.
    const hrefs = parsePropfindHrefs(multistatus("/Kaznachei/fam/&#1050;&#1088;.json"));
    expect(hrefs).toContain("Kaznachei/fam/Кр.json");
  });

  it("code point за 0x10FFFF (&#1114112; и &#x110000;) не бросает RangeError", () => {
    const xml = multistatus("/Kaznachei/fam/x&#1114112;&#x110000;&#1114111;");
    expect(() => parsePropfindHrefs(xml)).not.toThrow();
    // Битые сущности отбрасываются, остальной путь цел; &#1114111; (валидный,
    // последний допустимый) раскрывается.
    expect(parsePropfindHrefs(xml)).toContain(`Kaznachei/fam/x\u{10FFFF}`);
  });

  it("батч PROPFIND с битой сущностью не роняет список href целиком", () => {
    const xml =
      `<d:multistatus xmlns:d="DAV:">` +
      `<d:response><d:href>/Kaznachei/fam/batches/000000000001.json</d:href></d:response>` +
      `<d:response><d:href>/Kaznachei/fam/batches/broken&#1114112;.json</d:href></d:response>` +
      `<d:response><d:href>/Kaznachei/fam/batches/000000000002.json</d:href></d:response>` +
      `</d:multistatus>`;
    const hrefs = parsePropfindHrefs(xml);
    expect(hrefs).toContain("Kaznachei/fam/batches/000000000001.json");
    expect(hrefs).toContain("Kaznachei/fam/batches/000000000002.json");
    expect(hrefs).toContain("Kaznachei/fam/batches/broken.json");
  });
});
