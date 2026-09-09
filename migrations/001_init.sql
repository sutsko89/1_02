-- Migration 001: Initial schema

CREATE TABLE IF NOT EXISTS categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    is_active INTEGER DEFAULT 1,
    monthly_limit REAL DEFAULT 0,
    created_at TEXT NOT NULL,
    UNIQUE(name, type)
);

CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    amount REAL NOT NULL,
    category_id INTEGER NOT NULL,
    date TEXT NOT NULL,
    description TEXT,
    currency TEXT DEFAULT 'RUB',
    is_template INTEGER DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT,
    FOREIGN KEY (category_id) REFERENCES categories(id)
);

CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schema_version (
    version INTEGER NOT NULL PRIMARY KEY,
    applied_at TEXT NOT NULL
);

-- Insert default categories
INSERT OR IGNORE INTO categories (name, type, is_active, monthly_limit, created_at) VALUES
    ('Продукты', 'expense', 1, 0, datetime('now')),
    ('Рестораны', 'expense', 1, 0, datetime('now')),
    ('Транспорт', 'expense', 1, 0, datetime('now')),
    ('Такси', 'expense', 1, 0, datetime('now')),
    ('Бензин', 'expense', 1, 0, datetime('now')),
    ('ЖКХ', 'expense', 1, 0, datetime('now')),
    ('Интернет', 'expense', 1, 0, datetime('now')),
    ('Телефон', 'expense', 1, 0, datetime('now')),
    ('Подписки', 'expense', 1, 0, datetime('now')),
    ('Развлечения', 'expense', 1, 0, datetime('now')),
    ('Одежда', 'expense', 1, 0, datetime('now')),
    ('Электроника', 'expense', 1, 0, datetime('now')),
    ('Здоровье', 'expense', 1, 0, datetime('now')),
    ('Лекарства', 'expense', 1, 0, datetime('now')),
    ('Спорт', 'expense', 1, 0, datetime('now')),
    ('Образование', 'expense', 1, 0, datetime('now')),
    ('Путешествия', 'expense', 1, 0, datetime('now')),
    ('Подарки', 'expense', 1, 0, datetime('now')),
    ('Прочее', 'expense', 1, 0, datetime('now')),
    ('Зарплата', 'income', 1, 0, datetime('now')),
    ('Премия', 'income', 1, 0, datetime('now')),
    ('Дивиденды', 'income', 1, 0, datetime('now')),
    ('Кэшбэк', 'income', 1, 0, datetime('now')),
    ('Продажи', 'income', 1, 0, datetime('now')),
    ('Прочее доход', 'income', 1, 0, datetime('now'));

-- Insert initial settings
INSERT OR REPLACE INTO app_settings (key, value) VALUES ('db_version', '1');
INSERT OR REPLACE INTO app_settings (key, value) VALUES ('base_currency', 'RUB');
