# Схема данных v2 — справочник

Источник истины: ТЗ «Казначей» v1.1, раздел 2. Код схемы: `web/src/db/schema.ts`.

## IndexedDB

- БД: `kaznachei`, версия **3** (v1.4.0 использовала версию 2 со snake_case-схемой).
- Ключевые правила: ID — UUIDv4/ULID (детерминированные для автоплатежей и курсов); деньги — только целые минорные единицы (`amountMinor`); даты операций — `YYYY-MM-DD`; удаление — soft-delete (`deletedAt`); каждая синхронизируемая сущность несёт `SyncableEntity` (`updatedAt`, `deletedAt`, `deviceId`, `authorId`).

## Синхронизируемые store (Этап 2)

| Store | Назначение |
|---|---|
| `members` | Участники семьи (`Member`) |
| `devices` | Устройства (`Device`, `MAX_ACTIVE_DEVICES = 10`) |
| `family_settings` | Singleton `id="family_settings"`: baseCurrency, budgetPeriodStartDay, defaultScopeFilter |
| `accounts` | Счета (`Account`, `ownerMemberId`, `visibility`) |
| `categories` | Категории (`Category`) |
| `tags` | Теги (`Tag`) |
| `transactions` | Операции (`Transaction`, `accountId` обязателен, `feeMinor` для переводов) |
| `recurring_rules` | Повторы (`RecurringRule`, `daysOfWeek` 1..7 ISO, `dayOfMonth`, `-1` = последний день) |
| `budgets` | Лимиты по месяцам (`Budget`, `monthKey`, `categoryId` или `__total__`) |
| `goals` | Цели (`Goal`) |
| `debts` / `debt_payments` | Долги и движения по ним |
| `exchange_rates` | Курсы (`ExchangeRate`, ID `rate:<FROM>_<TO>`; в sync — только `source="manual"`) |

## Локальные store (не синхронизируются)

| Store | Назначение |
|---|---|
| `local_device_settings` | `LocalDeviceSettings` (theme, currentMemberId, lastUsedAccountByType, …) |
| `sync_outbox` | Очередь синка (`SyncOutboxItem`, seq autoincrement) — Этап 2 |
| `import_batches` | Журнал CSV-импорта (`ImportBatch`) — Этап 4 |
| `templates` | Шаблоны быстрых операций v1 (решение Этапа 0) |
| `_migration_backup_v1` | Снимок v1 перед миграцией (T0.5) |

## Миграция v1 → v2 (T0.5)

1. `onupgradeneeded` (2→3): снимок legacy-store (`accounts`, `categories`, `transactions`, `recurring`, `settings`) в `_migration_backup_v1`, пересоздание store под строковый keyPath `id`, удаление legacy `recurring`/`settings`.
2. `ensureMigrated()` (идемпотентно): трансформация снимка → v2 (Member «Я», Device, FamilySettings, LocalDeviceSettings; UUID-маппинг; `amount → Math.round(amount*100)`; `exchangeRateToBase = 1.0` — курсов в v1 не было).
3. Месячные лимиты категорий v1 → `Budget` текущего месяца; `is_template`-операции → `templates`; повторяющиеся → `RecurringRule` (`startDate = next_date`, weekly → `daysOfWeek` из дня повтора).
4. Чистая установка: дефолтные 15 категорий и счёт «Основной счёт» (как `ensureDefaultData` v1.4.0).

Проверка миграции на реальном дампе владельца — перед релизом (дамп в Git не коммитится).
