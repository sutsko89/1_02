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

/** semver-сравнение: 1.10.0 > 1.9.0 (T0.3.4). */
export function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/i, "").split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = b.replace(/^v/i, "").split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va !== vb) return va - vb;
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
 */
export async function startUpdate(info: UpdateInfo): Promise<string | null> {
  if (info.status !== "update-available") return null;
  const url = info.downloadUrl || info.url;
  if (!url) return null;
  const bridge = getBridge();
  if (bridge && info.downloadUrl) {
    let sha256 = info.sha256 ?? "";
    if (!sha256) {
      try {
        const checksumUrl = info.downloadUrl.replace(/\/[^/]+$/, "/checksums.txt");
        const res = await fetch(checksumUrl, { cache: "no-store" });
        if (res.ok) {
          const apkName = info.downloadUrl.split("/").pop()?.toLowerCase() ?? "";
          sha256 = parseChecksums(await res.text()).get(apkName) ?? "";
        }
      } catch {
        // checksums.txt недоступен — ниже будет отказ с понятной ошибкой.
      }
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
