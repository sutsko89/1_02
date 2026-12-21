# Казначей — Учёт личных финансов

Локальное desktop-приложение для учёта личных финансов на Python + PyQt6 + SQLite.
Работает полностью оффлайн, хранит данные в локальном файле и защищает их
ПИН-кодом/паролем (хэш bcrypt).

![Python](https://img.shields.io/badge/python-3.11+-green)
![PyQt6](https://img.shields.io/badge/PyQt6-6.5+-blue)
![Лицензия](https://img.shields.io/badge/license-MIT-yellow)

## ✨ Возможности

- **Учёт доходов и расходов** — быстрый ввод операций с категориями
- **Категории с лимитами** — месячные лимиты по категориям расходов, прогресс-бары
- **Шаблоны операций** — создавайте шаблоны для регулярных трат (ЖКХ, подписки)
- **Поиск и фильтры** — по дате, типу, категории, тексту в описании
- **Экспорт в CSV** — выгрузка отфильтрованных операций (UTF-8, разделитель `;`)
- **Резервное копирование** — ручные и автоматические бэкапы перед миграциями, восстановление
- **Смена ПИН/пароля** — через настройки с проверкой текущего
- **Безопасность** — bcrypt (work-factor 12), блокировка при 10 неудачных попытках

## 📋 Требования

- Windows 10/11 / Linux / macOS
- Python 3.11+
- PyQt6

## 🚀 Установка и запуск

```bash
git clone https://github.com/sutsko89/1_02.git
cd 1_02
python -m venv venv
source venv/bin/activate   # Linux/macOS
venv\Scripts\activate      # Windows
pip install -r requirements.txt
python main.py
```

При первом запуске будет предложено создать ПИН-код (4-6 цифр) или пароль (8+ символов).

## 📁 Структура проекта

```
1_02/
├── main.py                       # Точка входа
├── requirements.txt
├── pytest.ini
├── app/
│   ├── __init__.py
│   ├── config.py                 # Константы
│   ├── db/
│   │   ├── database.py           # Обёртка SQLite, транзакции
│   │   ├── migrations.py         # Применение SQL-миграций
│   │   └── backup.py             # Бэкапы и восстановление
│   ├── domain/
│   │   ├── models.py             # Category, Transaction, AppSettings
│   │   ├── services.py           # CRUD + баланс + бюджеты + CSV-экспорт
│   │   ├── validators.py         # Валидация входных данных
│   │   └── exceptions.py
│   ├── security/auth.py          # bcrypt-хэширование ПИН/пароля
│   └── ui/
│       ├── login_dialog.py
│       ├── main_window.py
│       ├── tabs/
│       │   ├── operations_tab.py
│       │   ├── budgets_tab.py
│       │   ├── templates_tab.py
│       │   └── settings_tab.py
│       └── dialogs/
│           ├── transaction_dialog.py
│           └── category_dialog.py
├── migrations/
│   ├── 001_init.sql
│   ├── 002_add_templates.sql
│   ├── 003_add_limits.sql
│   └── 004_enforce_constraints.sql   # CHECK-ограничения целостности
├── tests/                        # pytest-тесты DAL, домена, безопасности
└── backup/                       # Авто-бэкапы (gitignored)
```

## 🔒 Безопасность

- ПИН-код/пароль хэшируется **bcrypt** с автоматической солью и work-factor 12
- Формат хэша в БД: `$2b$12$...` (в `app_settings` по ключу `pin_hash`)
- Ограничение попыток входа: 10 неудачных → блокировка на 60 секунд
- Блокировка хранится в памяти процесса — после перезапуска счётчик обнуляется.
  Для личного компьютера с защитой сеанса это приемлемо; для серверного
  сценария потребуется персистентное хранение счётчика в БД
- Все изменения БД — только через параметризованные SQL-запросы и транзакции
- Автоматический бэкап перед применением каждой миграции
- Внешние ключи включены (`PRAGMA foreign_keys = ON`),
  `ON DELETE RESTRICT` на `transactions.category_id`

## 📊 Модель данных

### categories
- `id` PRIMARY KEY
- `name` — название (UNIQUE с type)
- `type` — `income` | `expense` (CHECK)
- `is_active` — 1/0
- `monthly_limit` — лимит месяца (0 = без лимита)
- `created_at`

### transactions
- `id` PRIMARY KEY
- `type` — `income` | `expense` (CHECK)
- `amount` — > 0 (CHECK)
- `category_id` — FK → `categories.id` (ON DELETE RESTRICT)
- `date` — `YYYY-MM-DD`
- `description`, `currency`, `is_template`
- `created_at`, `updated_at`

### app_settings
- `key` PRIMARY KEY (`pin_hash`, `db_version`, `base_currency`)
- `value` TEXT

### schema_version
- `version` PRIMARY KEY
- `applied_at`

## 🧪 Тестирование

```bash
pytest tests/ -v
```

Покрытие: DAL (Database), миграции (001–004), доменные модели, сервисы
(CategoryService, TransactionService, BalanceService, BudgetService),
валидаторы, безопасность (SecurityModule).

UI-слой на PyQt6 unit-тестами не покрывается.

## ⌨️ Горячие клавиши

| Клавиши | Действие |
|---|---|
| `Ctrl+N` | Добавить операцию |
| `Ctrl+F` | Фокус на поле поиска |
| `Ctrl+E` | Экспорт в CSV |
| `Ctrl+B` | Создать бэкап |
| `Ctrl+1`..`Ctrl+4` | Переключение вкладок |

## 🔧 Миграции БД

SQL-файлы в `migrations/`, именование `NNN_description.sql`. Применяются
автоматически при запуске `main.py`. Перед каждой миграцией создаётся
бэкап в `backup/`.

| Версия | Что делает |
|---|---|
| 1 | Начальная схема + 15 категорий по умолчанию |
| 2 | Индексы для выборки шаблонов |
| 3 | Индексы для отчётов по бюджетам |
| 4 | CHECK-ограничения `type IN (...)` и `amount > 0`, очистка некорректных строк |

## 📤 Экспорт данных

Кнопка «Экспорт CSV» во вкладке «Операции» (или `Ctrl+E`).

Формат: CSV (UTF-8, разделитель `;`). Колонки:
Дата, Тип (Доход/Расход), Категория, Сумма, Валюта, Комментарий.

## 🛠️ Сборка исполняемого файла

```bash
pip install pyinstaller
pyinstaller --onefile --windowed --name Kaznachei main.py
```

Исполняемый файл появится в `dist/`.

## 📝 Лицензия

MIT. См. [LICENSE](LICENSE).

## 👨‍💻 Автор

sutsko89
