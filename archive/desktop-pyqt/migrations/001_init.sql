-- Миграция 001: Инициализация базы данных
-- Создание основных таблиц: schema_version, app_settings, categories, transactions

-- Таблица версий схемы БД
CREATE TABLE IF NOT EXISTS schema_version (
    version INTEGER NOT NULL PRIMARY KEY,
    applied_at TEXT NOT NULL
);

-- Таблица настроек приложения
CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

-- Таблица категорий
CREATE TABLE IF NOT EXISTS categories (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK(type IN ('income', 'expense')),
    is_active INTEGER DEFAULT 1,
    monthly_limit REAL DEFAULT 0,
    created_at TEXT NOT NULL,
    UNIQUE(name, type)
);

-- Таблица операций
CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY,
    type TEXT NOT NULL CHECK(type IN ('income', 'expense')),
    amount REAL NOT NULL CHECK(amount > 0),
    category_id INTEGER NOT NULL,
    date TEXT NOT NULL,
    description TEXT,
    currency TEXT DEFAULT 'RUB',
    is_template INTEGER DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NULL,
    FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE RESTRICT
);

-- Индексы для ускорения поиска
CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions(date);
CREATE INDEX IF NOT EXISTS idx_transactions_type ON transactions(type);
CREATE INDEX IF NOT EXISTS idx_transactions_category ON transactions(category_id);
CREATE INDEX IF NOT EXISTS idx_categories_type ON categories(type);

-- Начальные данные: категории по умолчанию
INSERT OR IGNORE INTO categories (name, type, created_at) VALUES
    ('Зарплата', 'income', datetime('now')),
    ('Премия', 'income', datetime('now')),
    ('Подработка', 'income', datetime('now')),
    ('Инвестиции', 'income', datetime('now')),
    ('Прочие доходы', 'income', datetime('now')),
    ('Продукты', 'expense', datetime('now')),
    ('Транспорт', 'expense', datetime('now')),
    ('Жильё', 'expense', datetime('now')),
    ('Коммунальные услуги', 'expense', datetime('now')),
    ('Связь', 'expense', datetime('now')),
    ('Развлечения', 'expense', datetime('now')),
    ('Одежда', 'expense', datetime('now')),
    ('Здоровье', 'expense', datetime('now')),
    ('Образование', 'expense', datetime('now')),
    ('Прочие расходы', 'expense', datetime('now'));

-- Настройка версии схемы
INSERT OR REPLACE INTO schema_version (version, applied_at) VALUES (1, datetime('now'));
