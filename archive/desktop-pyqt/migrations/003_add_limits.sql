-- Миграция 003: Дополнительная поддержка лимитов
-- В текущей схеме столбец monthly_limit уже существует, поэтому
-- данная миграция добавляет индексы для ускорения отчётов по бюджетам.

-- Индекс по месячному лимиту категорий
CREATE INDEX IF NOT EXISTS idx_categories_monthly_limit
    ON categories (monthly_limit);

-- Комплексный индекс для активных категорий расходов
CREATE INDEX IF NOT EXISTS idx_categories_active_expense
    ON categories (type, is_active);

-- Обновление версии схемы до 3
INSERT OR REPLACE INTO schema_version (version, applied_at)
VALUES (3, datetime('now'));
