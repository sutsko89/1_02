/**
 * E2E-шифрование синхронизации (T2.3): AES-256-GCM, уникальный iv на каждый
 * вызов, AAD привязывает файл к семье и пути (подмена файла между семьями/
 * путями ломает расшифровку через тег GCM).
 *
 * familyKey — 32 случайных байта (base64url), создаётся на первом устройстве
 * при подключении семьи (T2.2) и передаётся на другие устройства только через
 * QR-код/код подключения при личной передаче. В код и логи не пишется.
 *
 * Реализация — WebCrypto (subtle), доступна и в WebView, и в Node >= 20
 * (globalThis.crypto.subtle) — поэтому юнит-тесты идут без полифилов.
 */

export const SYNC_FORMAT_VERSION = 1;
export const SYNC_ALG = "A256GCM";

/** Префикс всех AAD: фиксирует формат и назначение данных. */
const AAD_PREFIX = "kaznachei-sync-v1";

export interface EncryptedEnvelope {
  v: number;
  alg: "A256GCM";
  /** base64 (стандартный), 12 байт — уникальный на каждый вызов encrypt. */
  iv: string;
  /** base64: ciphertext || GCM-tag (16 байт в конце), как отдаёт WebCrypto. */
  ct: string;
}

// ---------------------------------------------------------------------------
// base64 / base64url (свои хелперы: btoa/atob есть и в браузере, и в Node 16+)
// ---------------------------------------------------------------------------

export function bytesToBase64(bytes: Uint8Array): string {
  // v2.1.0 (C24): чанковая конвертация — снапшоты/батчи компактации
  // достигают мегабайт, посимвольная конкатенация растёт по памяти/времени.
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

export function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlToBytes(text: string): Uint8Array {
  let b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4 !== 0) b64 += "=";
  return base64ToBytes(b64);
}

export function utf8Bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function utf8FromBytes(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out);
  return out;
}

// ---------------------------------------------------------------------------
// Ключ семьи
// ---------------------------------------------------------------------------

/** Новый familyKey: 32 байта (AES-256), base64url. */
export function generateFamilyKey(): string {
  return bytesToBase64Url(randomBytes(32));
}

/** Проверка формата familyKey (43 символа base64url = 32 байта). */
export function isFamilyKeyFormat(key: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(key);
}

async function importKey(familyKey: string): Promise<CryptoKey> {
  if (!isFamilyKeyFormat(familyKey)) {
    throw new Error("Некорректный формат familyKey");
  }
  const raw = base64UrlToBytes(familyKey);
  if (raw.length !== 32) throw new Error("familyKey должен быть 32 байта (AES-256)");
  return crypto.subtle.importKey("raw", raw as unknown as ArrayBuffer, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

/**
 * AAD файла: привязывает шифротекст к семье и точному имени файла на Диске.
 * Перемещение файла в другую семью/другое имя не расшифровывается
 * (тег GCM не сойдётся) — защита от подмены/реимпорта между семьями.
 */
export function syncAad(familyId: string, fileName: string): string {
  return `${AAD_PREFIX}|${familyId}|${fileName}`;
}

// ---------------------------------------------------------------------------
// Encrypt / decrypt
// ---------------------------------------------------------------------------

/**
 * Шифрование UTF-8-текста. iv — 12 случайных байт на КАЖДЫЙ вызов
 * (переиспользование iv с тем же ключом разрушает GCM).
 * Возвращает конверт { v, alg, iv, ct } (JSON-сериализуемый).
 */
export async function encryptForFamily(
  familyKey: string,
  plaintext: string,
  aad: string,
): Promise<EncryptedEnvelope> {
  const key = await importKey(familyKey);
  const iv = randomBytes(12);
  const ct = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: iv as unknown as ArrayBuffer,
      additionalData: utf8Bytes(aad) as unknown as ArrayBuffer,
      tagLength: 128,
    },
    key,
    utf8Bytes(plaintext) as unknown as ArrayBuffer,
  );
  return {
    v: SYNC_FORMAT_VERSION,
    alg: SYNC_ALG,
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(ct)),
  };
}

/**
 * Расшифровка конверта. Бросает ошибку при:
 *  - подмене/повреждении данных (тег GCM не сходится),
 *  - несовпадении AAD (файл из другой семьи/другого пути),
 *  - чужом формате (v/alg).
 */
export async function decryptFromFamily(
  familyKey: string,
  envelope: unknown,
  aad: string,
): Promise<string> {
  if (!isEncryptedEnvelope(envelope)) {
    throw new Error("Некорректный формат шифроконверта");
  }
  if (envelope.v !== SYNC_FORMAT_VERSION || envelope.alg !== SYNC_ALG) {
    throw new Error("Неподдерживаемая версия шифроконверта");
  }
  const key = await importKey(familyKey);
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: base64ToBytes(envelope.iv) as unknown as ArrayBuffer,
        additionalData: utf8Bytes(aad) as unknown as ArrayBuffer,
        tagLength: 128,
      },
      key,
      base64ToBytes(envelope.ct) as unknown as ArrayBuffer,
    );
  } catch {
    throw new Error("Подлинность данных нарушена (расшифровка не удалась)");
  }
  return utf8FromBytes(new Uint8Array(plain));
}

export function isEncryptedEnvelope(value: unknown): value is EncryptedEnvelope {
  if (value === null || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.v === "number" &&
    v.alg === SYNC_ALG &&
    typeof v.iv === "string" &&
    v.iv.length > 0 &&
    typeof v.ct === "string" &&
    v.ct.length > 0
  );
}
