# Release Notes — Казначей

## v1.4.1 (Этап 0)

**Монорепо, CI/CD, безопасность APK и схема данных v2.** Устанавливается поверх v1.4.0 с сохранением данных (тот же ключ подписи, тот же Origin WebView).

### Безопасность

- `allowBackup=false`: данные IndexedDB исключены из облачных бэкапов Android/ADB (T0.2).
- `UpdateCompleteReceiver`: каждая доставка DOWNLOAD_COMPLETE проверяется по pendingId из SharedPreferences (генерируется только при нашем скачивании, сбрасывается сразу после проверки) — поддельные broadcast не открывают установщик (T0.2).
- Самообновление (T0.3): URL только `https://github.com/sutsko89/1_02/releases/download/` (allowlist), SHA-256 скачанного APK сверяется с `checksums.txt` релиза и на стороне JS, и повторно в нативном коде (`MessageDigest.isEqual`); при несовпадении файл удаляется, установщик не запускается. Старые APK удаляются при запуске и после установки. Сравнение версий — по semver.
- WebView (T0.4): allowFileAccess/allowContentAccess/FileAccessFromFileURLs/UniversalAccessFromFileURLs = false, MIXED_CONTENT_NEVER_ALLOW, отладка только в debug; внешние https-ссылки — в системный браузер, схемы javascript/file/content/intent блокируются; Access-Control-Allow-Origin ограничен собственным origin.
- `saveFile`: basename + белый список символов, запрет `..` и `/`, лимит 50 МБ, MediaStore.Downloads (API 29+) / legacy-ветка с runtime-разрешением (API 24-28).
- `assetlinks.json` обновлён реальным отпечатком сертификата подписи.
- SDK: minSdk 24, compileSdk/targetSdk 35; ветвления по API для MediaStore, NotificationChannel (26+), POST_NOTIFICATIONS (33+), backup_rules/data_extraction_rules.

### Монорепо и исходники

- Python/PyQt6-версия перенесена в `archive/desktop-pyqt/` и заморожена (тег `desktop-v1.0.0`, T0.7 не выполняется по решению владельца).
- Исходники PWA восстановлены в `web/` (Next.js static export, TypeScript) — по согласованию с владельцем, реконструкцией из задеплоенного бандла v1.4.0.
- Исходники Android-обёртки — `android/` (`site.zai_ai.kaznachei_si8l.twa`) со всеми исправлениями T0.2-T0.4.
- История Git очищена от `kaznachei.db` и `backup/` (git filter-repo, согласовано с владельцем); PR #1 закрыт без слияния, устаревшие ветки удалены.

### Схема данных v2 + миграция (T0.5)

- `web/src/db/schema.ts`: UUID/ULID-идентификаторы, целые `amountMinor`, `SyncableEntity` (updatedAt/deletedAt/deviceId/authorId), Member/Device/FamilySettings/LocalDeviceSettings, Budget, Debt/DebtPayment, ExchangeRate, SyncOutboxItem (раздел 2 ТЗ).
- Идемпотентная миграция v1→v2: снимок старых данных в `_migration_backup_v1` (+ скачивание JSON из приложения), дефолтный Member «Я» (#2E7D32), Device, FamilySettings (baseCurrency из v1 или RUB, budgetPeriodStartDay 1, defaultScopeFilter shared_and_mine), маппинг числовых ID → UUID, `amount → Math.round(amount*100)`.
- Шаблоны быстрых операций v1 (is_template) перенесены в локальный store `templates` (не входит в sync Этапа 2 — решение зафиксировано в отчёте).
- Месячные лимиты категорий v1 (monthly_limit) → Budget v2 (текущий месяц).
- Vitest + fake-indexeddb: 27 тестов, включая миграцию на фикстуре `v1_dump_sample.json` (0.1 + 0.2 = 30 копеек).

### CI/CD (T0.6)

- `ci.yml`: lint → tsc → vitest → next build → копирование в assets → assembleDebug.
- `release.yml` (тег `v*.*.*`): проверка соответствия тега версий, подписанный APK из GitHub Secrets (KEYSTORE_BASE64, KEYSTORE_PASSWORD, KEY_ALIAS, KEY_PASSWORD), checksums.txt, публикация GitHub Release.

### Известные ограничения Этапа 0

- Мультивалютная аналитика пока суммирует операции в исходных валютах (как в v1.4.0); пересчёт по курсам — Этап 3 (T3.6).
- Лимиты бюджетов хранятся по месяцам (Budget v2); редактирование лимита применяется к выбранному месяцу.
- «Без счёта» в операциях убрано: в v2 accountId обязателен (инвариант ТЗ).
