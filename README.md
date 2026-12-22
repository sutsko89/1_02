# Казначей (monorepo)

Семейное offline-first приложение учёта личных финансов: **Android APK (WebView-обёртка)** + **PWA (Next.js static export)**. Одна кодовая база, без рекламы и подписок.

## Структура монорепо

```
├── web/                        # Next.js (static export) + React + TypeScript + IndexedDB (схема v2)
│   └── src/
│       ├── app/                # layout, page, globals.css
│       ├── db/                 # schema.ts (v2), db.ts, migrate.ts (v1→v2), repo.ts
│       ├── domain/             # money.ts (amountMinor), recurrence.ts, csv.ts, updates.ts
│       └── components/         # 5 вкладок + диалоги
├── android/                    # обёртка site.zai_ai.kaznachei_si8l.twa (Java, minSdk 24 / targetSdk 35)
│   └── app/src/main/           # MainActivity, KaznacheiBridge, UpdateCompleteReceiver, UpdateFileProvider
├── archive/desktop-pyqt/       # замороженная Python/PyQt6-версия (не развивается)
├── .github/workflows/          # ci.yml + release.yml (T0.6)
└── web/tests/                  # Vitest + fake-indexeddb: миграция v1→v2, деньги, повторы
```

## Сборка web/

```bash
cd web
npm ci
npm run lint       # eslint
npm run typecheck  # tsc --noEmit
npm test           # vitest run
npm run build      # next build → web/out (static export)
```

## Сборка APK

APK публикуется в GitHub Release (тег `v*.*.*` → `release.yml`). Локально:

```bash
# 1. Собрать web и скопировать в assets (тот же пайплайн, что в CI)
cd web && npm ci && npm run build && cd ..
rm -rf android/app/src/main/assets/*
cp -a web/out/. android/app/src/main/assets/

# 2. Gradle (JDK 17)
cd android
./gradlew :app:assembleDebug          # debug
KEYSTORE_PATH=/путь/keystore.jks \
KEYSTORE_PASSWORD=... KEY_ALIAS=... KEY_PASSWORD=... \
./gradlew :app:assembleRelease        # подписанный release
```

Подпись (T0.2) читается **только** из переменных окружения: `KEYSTORE_PATH`, `KEYSTORE_PASSWORD`, `KEY_ALIAS`, `KEY_PASSWORD`. В CI keystore разворачивается из секрета `KEYSTORE_BASE64`. Ключ подписи в Git не хранится.

## Обновление версии

Единая версия в `web/package.json` (`"version"`) и `android/app/build.gradle` (`versionName`), `versionCode` строго +1. Тег `vX.Y.Z` ставится строго на коммит, из которого собран APK. Пуш тега → `release.yml` соберёт подписанный APK + `checksums.txt` и опубликует GitHub Release.

## Ключевые решения Этапа 0 (v1.4.1)

- Схема IndexedDB **v2** (`web/src/db/schema.ts`, раздел 2 ТЗ): UUIDv4/ULID, целые `amountMinor`, метаданные `SyncableEntity`, `Member`/`Device`/`FamilySettings`/`LocalDeviceSettings`.
- Идемпотентная миграция v1→v2 с обязательным снимком старых данных в `_migration_backup_v1` (JSON доступен для скачивания в приложении). Фикстура тестов: `web/tests/fixtures/v1_dump_sample.json`.
- Безопасность APK: `allowBackup=false`, `minSdk 24`/`targetSdk 35`, защита `UpdateCompleteReceiver` (pendingId из SharedPreferences), самообновление с allowlist домена и SHA-256 (`checksums.txt`), санитизация `saveFile`, закрытый файловый доступ WebView, отладка WebView только в debug-сборках.
- Реконструкция исходников: PWA-код v1.4.0 восстановлен из задеплоенного бандла (согласовано с владельцем, вариант «Из деплоя PWA»).

## Ключевые решения Этапа 2 (v1.6.0) — семейная синхронизация

- **Транспорт: Яндекс.Диск WebDAV (Вариант B, 0 ₽ без VPS)** — immutable-батчи per-device (`batches/<deviceId>/<seq:12>.json`), указатели-acks, компактация при ≥ 40 батчах только после кворума всех активных устройств (`isRevoked` исключён). Нативный мост `KaznacheiBridge.webdavRequest`: allowlist строго `https://webdav.yandex.ru/` (отдельный от обновлений), методы PROPFIND/GET/PUT/DELETE/MKCOL, Authorization нативно из EncryptedSharedPreferences.
- **E2E AES-256-GCM** (`web/src/domain/sync/crypto.ts`): уникальный iv на вызов, AAD = `kaznachei-sync-v1|familyId|fileName`; ключ семьи 32 байта (base64url); секреты: Android — EncryptedSharedPreferences (secureGet/securePut/secureDelete), браузер — IndexedDB.
- **SyncEngine** (`web/src/domain/sync/`): сущность+outbox в одной транзакции (putWithOutbox), LWW с tombstone-временем `max(updatedAt, deletedAt)`, триггеры (старт/online/visibilitychange/data-changed debounce 3 c), backoff 5s→15s→60s→5m, дрейф часов (медиана, порог 2 мин), автобэкап перед первым синком.
- **ScopeFilter** (`web/src/domain/sync/scope.ts`): единый в Операциях/Аналитике/Бюджетах, дефолт `shared_and_mine`; `visibility: "personal"` скрыт у других; фильтр автора + бейджи в ленте.
- **QR-подключение** (T2.5): код `KAZ1.<base64url payload>` — камера (getUserMedia+jsQR) или вставка; лимит 10 активных устройств; QR скрывается при сворачивании.
- Синк работает в APK (нативный мост); в браузере — понятная ошибка CORS (ограничение v1.6.0).

Документация схемы данных: `docs/DATA_SCHEMA.md`. История релизов: `RELEASE_NOTES.md`.
