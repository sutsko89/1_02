# Release Notes — Казначей

## v1.4.1 (Этап 0)

**Монорепо, CI/CD, безопасность APK и схема данных v2.**

### ВАЖНО: смена ключа подписи — только после удаления v1.4.0

Исходный ключ подписи (релизы v1.0–v1.4) утерян: он существовал только в рабочей среде сборки и не сохранился. v1.4.1 подписан новым ключом, поэтому Android отклонит установку поверх v1.4.0 (несовпадение подписи).

Порядок перехода на v1.4.1:

1. В v1.4.0: Настройки → «Экспорт бэкапа» — сохраните JSON на устройство (при удалении приложения данные IndexedDB стираются).
2. Удалите v1.4.0.
3. Установите v1.4.1.
4. В v1.4.1: Настройки → «Импорт бэкапа v1» — данные перенесутся через миграцию v1→v2 (со снимком и проверкой сумм).

Отпечаток сертификата v1.4.1 (SHA-256):
`44:B1:6E:11:96:F4:DE:3B:AF:61:73:25:E1:13:5D:21:25:D5:A6:88:AB:26:D3:8C:7E:82:43:BF:F3:91:53:59`

Origin WebView сохранён (`https://appassets.androidplatform.net/assets/`) — при обновлении внутри одной подписи данные не теряются.

### Безопасность

- `allowBackup=false`; backup_rules/data_extraction_rules исключают ВСЕ домены (root/file/database/sharedpref/external) и из облачного бэкапа, и из device-transfer: прошлые `<include domain="sharedpref">` ошибочно разрешали перенос настроек даже при allowBackup=false (T0.2).
- `UpdateCompleteReceiver`: каждая доставка DOWNLOAD_COMPLETE проверяется по pendingId из SharedPreferences (генерируется только при нашем скачивании); после проверки сбрасываются ВСЕ pending-ключи (id, sha, version, name) — поддельные broadcast не открывают установщик (T0.2).
- Самообновление (T0.3): URL только `https://github.com/sutsko89/1_02/releases/download/` (allowlist), SHA-256 скачанного APK сверяется с `checksums.txt` релиза и на стороне JS, и повторно в нативном коде (`MessageDigest.isEqual`); при несовпадении файл удаляется, установщик не запускается. Путь загрузки и поиска файла единый: `<external-files>/Download/updates/`. Старые APK удаляются при запуске и после установки. Сравнение версий — semver с поддержкой пререлизов (`1.5.0-beta.1 < 1.5.0`).
- WebView (T0.4): allowFileAccess/allowContentAccess/FileAccessFromFileURLs/UniversalAccessFromFileURLs = false, MIXED_CONTENT_NEVER_ALLOW, отладка только в debug; внешние https-ссылки — в системный браузер, схемы javascript/file/content/intent блокируются; Access-Control-Allow-Origin ограничен собственным origin.
- Android 15 edge-to-edge: insets (статус-бар, жестовая полоса, cutout, клавиатура) применяются нативно как padding WebView — контент не заезжает под системные панели при targetSdk 35.
- `requestPermissions` вызывается строго на UI-потоке через `runOnUiThread` (из фонового потока `@JavascriptInterface` на части устройств происходили падения/зависания).
- `saveFile`: basename + белый список символов, запрет `..` и `/`, лимит 50 МБ проверяется ДО декодирования base64 (гигантская строка больше не способна вызвать OutOfMemoryError), MediaStore.Downloads (API 29+) / legacy-ветка с runtime-разрешением (API 24-28).
- `assetlinks.json` обновлён отпечатком нового сертификата.
- SDK: minSdk 24, compileSdk/targetSdk 35; ветвления по API для MediaStore, NotificationChannel (26+), POST_NOTIFICATIONS (33+).

### Монорепо и исходники

- Python/PyQt6-версия перенесена в `archive/desktop-pyqt/` и заморожена (тег `desktop-v1.0.0`, T0.7 не выполняется по решению владельца).
- Исходники PWA восстановлены в `web/` (Next.js static export, TypeScript) — по согласованию с владельцем, реконструкцией из задеплоенного бандла v1.4.0.
- Исходники Android-обёртки — `android/` (`site.zai_ai.kaznachei_si8l.twa`) со всеми исправлениями T0.2-T0.4.
- История Git очищена от `kaznachei.db` и `backup/` (git filter-repo, согласовано с владельцем); PR #1 закрыт без слияния, устаревшие ветки удалены.

### Схема данных v2 + миграция (T0.5)

- `web/src/db/schema.ts`: UUID/ULID-идентификаторы, целые `amountMinor`, `SyncableEntity` (updatedAt/deletedAt/deviceId/authorId), Member/Device/FamilySettings/LocalDeviceSettings, Budget, Debt/DebtPayment, ExchangeRate, SyncOutboxItem (раздел 2 ТЗ).
- Идемпотентная миграция v1→v2: снимок старых данных в `_migration_backup_v1` (+ скачивание JSON из приложения), дефолтный Member «Я» (#2E7D32), Device, FamilySettings (baseCurrency из v1 или RUB, budgetPeriodStartDay 1, defaultScopeFilter shared_and_mine), маппинг числовых ID → UUID, `amount → Math.round(amount*100)`.
- Надёжность миграции: ошибка чтения снимка в onupgradeneeded прерывает транзакцию (`tx.abort()`) — legacy-данные не удаляются; запись результатов — одна общая транзакция; чистая установка на втором запуске больше не сообщает «снимок доступен»; операции без счетов получают восстановительный счёт (пустой `accountId` недопустим).
- Шаблоны быстрых операций v1 (is_template) перенесены в локальный store `templates` (не входит в sync Этапа 2 — решение зафиксировано в отчёте).
- Месячные лимиты категорий v1 (monthly_limit) → Budget v2 (текущий месяц).
- Повторы: weekly с interval > 1 и днями недели — шаг в НЕДЕЛЯХ («раз в 2 недели» больше не превращается в «каждую неделю»); суммы округляются, а не обрезаются (`100.999` → 10100).
- Vitest + fake-indexeddb: 33 теста, включая миграцию на фикстуре `v1_dump_sample.json` (0.1 + 0.2 = 30 копеек).

### CI/CD (T0.6)

- `ci.yml`: lint → tsc → vitest → next build → копирование в assets → assembleDebug.
- `release.yml` (тег `v*.*.*`): проверка соответствия тега версий, подписанный APK из GitHub Secrets (KEYSTORE_BASE64, KEYSTORE_PASSWORD, KEY_ALIAS, KEY_PASSWORD — пароли передаются через `env:` шага Gradle), проверка подписи `apksigner verify --print-certs` (схемы v2/v3) со сверкой отпечатка APK с сертификатом из секрета, checksums.txt, публикация GitHub Release.

### Известные ограничения Этапа 0

- Мультивалютная аналитика пока суммирует операции в исходных валютах (как в v1.4.0); пересчёт по курсам — Этап 3 (T3.6).
- Лимиты бюджетов хранятся по месяцам (Budget v2); редактирование лимита применяется к выбранному месяцу.
- «Без счёта» в операциях убрано: в v2 accountId обязателен (инвариант ТЗ).
- CSV-экспорт пока без экранирования CSV-инъекций, баланс без учёта комиссий переводов — задачи Этапа 1 (T1.1, T1.7).
