/**
 * v1.7.2 (P0 живого теста v1.7.1): «Скачивание …: Некорректное тело запроса».
 *
 * Причина: @JavascriptInterface в Android WebView превращает JS undefined в
 * СТРОКУ "undefined" — нативный Base64.decode("undefined") бросал
 * IllegalArgumentException, и каждый GET (скачивание батча) отвечал
 * status 0 «Некорректное тело запроса».
 *
 * Регрессия: транспорт моста обязан передавать bodyB64 = "" (пустая строка —
 * честное «тела нет»), НИКОГДА не undefined — для webdavRequest и gdriveRequest;
 * при PUT — base64 тела.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  createBridgeTransport,
  createGdriveBridgeTransport,
} from "@/domain/sync/webdav";
import { bytesToBase64, utf8Bytes } from "@/domain/sync/crypto";

interface RecordedCall {
  method: string;
  path: string;
  bodyB64: string | undefined;
}

function installBridge(opts: {
  webdav: RecordedCall[];
  gdrive: RecordedCall[];
}): void {
  (globalThis as { window?: unknown }).window = {
    KaznacheiBridge: {
      installUpdate: () => "ok",
      webdavRequest(method: string, path: string, bodyB64?: string): string {
        opts.webdav.push({ method, path, bodyB64 });
        return JSON.stringify({ status: 207, bodyBase64: null, date: null });
      },
      gdriveRequest(method: string, path: string, bodyB64?: string): string {
        opts.gdrive.push({ method, path, bodyB64 });
        return JSON.stringify({ status: 200, bodyBase64: null, date: null });
      },
    },
  };
}

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

describe("v1.7.2 мост: GET без тела → bodyB64 = \"\" (никогда не undefined)", () => {
  it("createBridgeTransport (Яндекс): GET и DELETE уводят \"\", PUT — base64 тела", async () => {
    const calls: RecordedCall[] = [];
    installBridge({ webdav: calls, gdrive: [] });
    const t = createBridgeTransport();
    expect(t).not.toBeNull();

    const get = await t!.request("GET", "Kaznachei/fam-a/batches/dev/1.json");
    expect(get.status).toBe(207);

    const del = await t!.request("DELETE", "Kaznachei/fam-a/batches/dev/1.json");
    expect(del.status).toBe(207);

    const put = await t!.request(
      "PUT",
      "Kaznachei/fam-a/batches/dev/1.json",
      utf8Bytes("hello-body"),
    );
    expect(put.status).toBe(207);

    expect(calls).toHaveLength(3);
    for (const call of calls) {
      if (call.method === "PUT") continue;
      // Именно "" — не undefined: "undefined" как строка ронял Base64.decode.
      expect(call.bodyB64).toBe("");
      expect(typeof call.bodyB64).toBe("string");
    }
    const putCall = calls[2];
    expect(putCall.bodyB64).toBe(bytesToBase64(utf8Bytes("hello-body")));
  });

  it("createGdriveBridgeTransport (Google): GET уводит \"\", PUT — base64 тела", async () => {
    const calls: RecordedCall[] = [];
    installBridge({ webdav: [], gdrive: calls });
    const t = createGdriveBridgeTransport();
    expect(t).not.toBeNull();

    const get = await t!.request("GET", "Kaznachei/fam-a/pointers/dev.json");
    expect(get.status).toBe(200);

    const put = await t!.request(
      "PUT",
      "Kaznachei/fam-a/pointers/dev.json",
      utf8Bytes("pointer-payload"),
    );
    expect(put.status).toBe(200);

    expect(calls).toHaveLength(2);
    expect(calls[0].method).toBe("GET");
    expect(calls[0].bodyB64).toBe("");
    expect(typeof calls[0].bodyB64).toBe("string");
    expect(calls[1].method).toBe("PUT");
    expect(calls[1].bodyB64).toBe(bytesToBase64(utf8Bytes("pointer-payload")));
  });
});
