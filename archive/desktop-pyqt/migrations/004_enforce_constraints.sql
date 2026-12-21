-- Миграция 004: Восстановление CHECK-ограничений целостности данных
--
-- В начальной реализации ограничения type IN ('income','expense') и
-- amount > 0 отсутствовали в таблицах. SQLite не поддерживает
-- ALTER TABLE ADD CONSTRAINT, поэтому пересоздаём таблицы через
-- временные, копируем данные и переименовываем.

-- 1. Безопасная очистка строк, нарушающих будущие ограничения
DELETE FROM transactions WHERE amount <= 0;
DELETE FROM transactions WHERE type NOT IN ('income', 'expense');
DELETE FROM categories WHERE type NOT IN ('income', 'expense');

-- 2. categories: добавляем CHECK(type IN ('income', 'expense'))
CREATE TABLE categories_new (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK(type IN ('income', 'expense')),
    is_active INTEGER DEFAULT 1,
    monthly_limit REAL DEFAULT 0,
    created_at TEXT NOT NULL,
    UNIQUE(name, type)
);

INSERT INTO categories_new (id, name, type, is_active, monthly_limit, created_at)
SELECT id, name, type, is_active, monthly_limit, created_at FROM categories;

DROP TABLE categories;
ALTER TABLE categories_new RENAME TO categories;

CREATE INDEX IF NOT EXISTS idx_categories_type ON categories(type);
CREATE INDEX IF NOT EXISTS idx_categories_monthly_limit ON categories(monthly_limit);
CREATE INDEX IF NOT EXISTS idx_categories_active_expense ON categories(type, is_active);

-- 3. transactions: CHECK(type) + CHECK(amount > 0) + ON DELETE RESTRICT
CREATE TABLE transactions_new (
    id INTEGER PRIMARY KEY,
    type TEXT NOT NULL CHECK(type IN ('income', 'expense')),
    amount REAL NOT NULL CHECK(amount > 0),
    category_id INTEGER NOT NULL,
    date TEXT NOT NULL,
    description TEXT,
    currency TEXT DEFAULT 'RUB',
    is_template INTEGER DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT,
    FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE RESTRICT
);

INSERT INTO transactions_new (id, type, amount, category_id, date, description, currency, is_template, created_at, updated_at)
SELECT id, type, amount, category_id, date, description, currency, is_template, created_at, updated_at FROM transactions;

DROP TABLE transactions;
ALTER TABLE transactions_new RENAME TO transactions;

CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions(date);
CREATE INDEX IF NOT EXISTS idx_transactions_type ON transactions(type);
CREATE INDEX IF NOT EXISTS idx_transactions_category ON transactions(category_id);
CREATE INDEX IF NOT EXISTS idx_transactions_is_template ON transactions(is_template);
CREATE INDEX IF NOT EXISTS idx_transactions_type_template ON transactions(type, is_template);

-- 4. Версия схемы
INSERT OR REPLACE INTO schema_version (version, applied_at)
VALUES (4, datetime('now'));
