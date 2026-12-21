-- Миграция 002: Добавление поддержки шаблонов
-- В текущей схеме столбец is_template уже существует, поэтому
-- данная миграция добавляет индексы для ускорения работы с шаблонами.

-- Индекс по флагу шаблона
CREATE INDEX IF NOT EXISTS idx_transactions_is_template
    ON transactions (is_template);

-- Индекс по типу и флагу шаблона для выборки шаблонов по типу операции
CREATE INDEX IF NOT EXISTS idx_transactions_type_template
    ON transactions (type, is_template);

-- Обновление версии схемы до 2
INSERT OR REPLACE INTO schema_version (version, applied_at)
VALUES (2, datetime('now'));
