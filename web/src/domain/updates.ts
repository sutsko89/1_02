/**
 * Проверка обновлений через GitHub Releases (v1.4.0 поведение) + SHA-256 из
 * checksums.txt для самообновления (T0.3).
 */
import pkg from "../../package.json";
import { getBridge } from "./bridge";

export const APP_VERSION: string = pkg.version;
const OWNER = "sutsko89";
const REPO = "1_02";
export const RELEASES_URL = `https://github.com/${OWNER}/${REPO}/releases`;
const LATEST_API = `https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`;

/**
 * semver-сравнение: 1.10.0 > 1.9.0 (T0.3.4). Пререлизы следуют semver:
 * 1.5.0-beta.1 < 1.5.0 (раньше пререлиз считался «новее» релиза).
 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string): { core: number[]; pre: Array<string | number> | null } => {
    const s = v.replace(/^v/i, "");
    const m = /^(\d+(?:\.\d+){0,3})(?:-([0-9A-Za-z.-]+))?$/.exec(s);
    const core = (m ? m[1] : s).split(".").map((x) => parseInt(x, 10) || 0);
    const pre =
      m && m[2] ? m[2].split(".").map((p) => (/^\d+$/.test(p) ? parseInt(p, 10) : p)) : null;
    return { core, pre };
  };
  const A = parse(a);
  const B = parse(b);
  const len = Math.max(A.core.length, B.core.length);
  for (let i = 0; i < len; i++) {
    const va = A.core[i] ?? 0;
    const vb = B.core[i] ?? 0;
    if (va !== vb) return va - vb;
  }
  // Одинаковые ядра: релиз (без пререлиза) старше любого своего пререлиза.
  if (A.pre === null && B.pre === null) return 0;
  if (A.pre === null) return 1;
  if (B.pre === null) return -1;
  const plen = Math.max(A.pre.length, B.pre.length);
  for (let i = 0; i < plen; i++) {
    const xa = A.pre[i];
    const xb = B.pre[i];
    if (xa === undefined && xb === undefined) return 0;
    if (xa === undefined) return -1; // меньше идентификаторов — младше
    if (xb === undefined) return 1;
    if (typeof xa === "number" && typeof xb === "number") {
      if (xa !== xb) return xa - xb;
    } else if (typeof xa === "number") {
      return -1; // числовой идентификатор младше текстового
    } else if (typeof xb === "number") {
      return 1;
    } else if (xa !== xb) {
      return xa < xb ? -1 : 1;
    }
  }
  return 0;
}

export type UpdateStatus = "update-available" | "up-to-date" | "error";

export interface UpdateInfo {
  status: UpdateStatus;
  message?: string;
  latest?: string;
  tag?: string;
  url?: string;
  downloadUrl?: string;
  sha256?: string;
  notes?: string;
  publishedAt?: string;
}

interface GithubRelease {
  draft?: boolean;
  tag_name?: string;
  html_url?: string;
  body?: string;
  published_at?: string;
  assets?: Array<{ name?: string; content_type?: string; browser_download_url?: string }>;
}

/** Разбор checksums.txt: строка "<sha256>  <filename>" или "<sha256> *<filename>". */
export function parseChecksums(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line.trim());
    if (m) map.set(m[2].trim().toLowerCase(), m[1].toLowerCase());
  }
  return map;
}

/** URL файла checksums.txt рядом с APK в том же релизе (v1.5.1). */
export function checksumUrlFor(downloadUrl: string): string {
  return downloadUrl.replace(/\/[^/]+$/, "/checksums.txt");
}

export async function checkForUpdates(): Promise<UpdateInfo> {
  try {
    const res = await fetch(LATEST_API, {
      headers: { Accept: "application/vnd.github+json" },
      cache: "no-store",
    });
    if (!res.ok) {
      if (res.status === 404) return { status: "up-to-date", message: "Релизы пока не опубликованы" };
      if (res.status === 403) return { status: "error", message: "Лимит запросов GitHub исчерпан, попробуйте позже" };
      throw new Error(`HTTP ${res.status}`);
    }
    const release = (await res.json()) as GithubRelease;
    if (release.draft) return { status: "up-to-date", message: "Новый релиз ещё готовится" };
    const tag = release.tag_name || "";
    const latest = tag.replace(/^v/i, "");
    if (!latest) return { status: "error", message: "Некорректный ответ сервера" };
    const apkAsset = (release.assets || []).find(
      (a) => (a.content_type || "").includes("android") || (a.name || "").toLowerCase().endsWith(".apk"),
    );
    const downloadUrl = apkAsset?.browser_download_url;
    if (compareVersions(latest, APP_VERSION) > 0) {
      return {
        status: "update-available",
        latest,
        tag,
        url: release.html_url || RELEASES_URL,
        downloadUrl,
        notes: (release.body || "").slice(0, 500) || undefined,
        publishedAt: release.published_at,
      };
    }
    return { status: "up-to-date", latest, tag, url: release.html_url, downloadUrl };
  } catch (e) {
    return {
      status: "error",
      message: e instanceof Error ? `Нет связи с GitHub: ${e.message}` : "Не удалось проверить обновления",
    };
  }
}

/**
 * Запуск обновления (T0.3): скачивает checksums.txt из релиза, извлекает SHA-256
 * для APK и передаёт в нативный KaznacheiBridge.installUpdate(url, version, sha256).
 * Нативная сторона повторно проверяет allowlist домена и контрольную сумму.
 *
 * ФИКС v1.5.1: fetch checksums.txt из WebView падал по CORS — github.com
 * редиректит на release-assets.githubusercontent.com БЕЗ Access-Control-Allow-Origin
 * (api.github.com работает, поэтому «обновление доступно» было видно, а сумма — нет).
 * Теперь после неудачного window.fetch текст запрашивается нативно через
 * KaznacheiBridge.fetchText (HTTP без CORS, домен ограничен allowlist).
 */
export async function startUpdate(info: UpdateInfo): Promise<string | null> {
  if (info.status !== "update-available") return null;
  const url = info.downloadUrl || info.url;
  if (!url) return null;
  const bridge = getBridge();
  if (bridge && info.downloadUrl) {
    let sha256 = info.sha256 ?? "";
    if (!sha256) {
      const checksumUrl = checksumUrlFor(info.downloadUrl);
      const apkName = info.downloadUrl.split("/").pop()?.toLowerCase() ?? "";
      let text: string | null = null;
      try {
        // Обычный fetch: работает в браузере; в WebView часто блокируется CORS.
        const res = await fetch(checksumUrl, { cache: "no-store" });
        if (res.ok) text = await res.text();
      } catch {
        // CORS/сеть — пробуем нативный мост ниже.
      }
      if (text === null && typeof bridge.fetchText === "function") {
        // Нативный GET: CORS не применяется; allowlist домена проверен в Java.
        try {
          text = bridge.fetchText(checksumUrl) || null;
        } catch {
          // allowlist/сеть — ниже отказ с понятной ошибкой.
        }
      }
      if (text) sha256 = parseChecksums(text).get(apkName) ?? "";
    }
    if (!sha256) return "Не удалось получить контрольную сумму обновления (checksums.txt)";
    try {
      return bridge.installUpdate(info.downloadUrl, info.latest || "", sha256);
    } catch {
      return "Ошибка запуска скачивания";
    }
  }
  if (info.downloadUrl) {
    window.location.href = info.downloadUrl;
    return null;
  }
  window.open(url, "_blank", "noopener");
  return null;
}
