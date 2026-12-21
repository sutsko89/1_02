"""
Фикстуры для pytest.
"""

import pytest
from pathlib import Path
import tempfile
import shutil
from datetime import date

from app.db.database import Database, get_db_connection
from app.db.migrations import MigrationManager
from app.domain.services import CategoryService, TransactionService, BalanceService, BudgetService
from app.domain.exceptions import CategoryHasTransactionsError, ValidationError


@pytest.fixture
def temp_db_path():
    """Создание временной базы данных для тестов."""
    temp_dir = tempfile.mkdtemp()
    db_path = Path(temp_dir) / "test_kaznachei.db"
    yield db_path
    # Очистка после теста
    shutil.rmtree(temp_dir, ignore_errors=True)


@pytest.fixture
def temp_db(temp_db_path):
    """Экземпляр Database с временной БД."""
    return Database(temp_db_path)


@pytest.fixture
def temp_db_connection(temp_db_path):
    """Подключение к временной БД."""
    conn = get_db_connection(temp_db_path)
    yield conn
    conn.close()


@pytest.fixture
def migrated_db(temp_db_path):
    """База данных с применёнными миграциями."""
    db = Database(temp_db_path)
    db.ensure_dirs()
    migration_manager = MigrationManager(db)
    migration_manager.apply_all_migrations()
    yield db


@pytest.fixture
def memory_db():
    """Фикстура для создания чистой БД в памяти для каждого теста."""
    database = Database(":memory:")
    database.ensure_dirs()
    
    # Применяем миграцию 001 вручную для чистоты эксперимента в тестах
    conn = database.get_connection()
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS categories (
            id INTEGER PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, 
            is_active INTEGER DEFAULT 1, monthly_limit REAL DEFAULT 0, created_at TEXT NOT NULL,
            UNIQUE(name, type)
        );
        CREATE TABLE IF NOT EXISTS transactions (
            id INTEGER PRIMARY KEY, type TEXT NOT NULL, amount REAL NOT NULL, 
            category_id INTEGER NOT NULL, date TEXT NOT NULL, description TEXT, 
            currency TEXT DEFAULT 'RUB', is_template INTEGER DEFAULT 0, 
            created_at TEXT NOT NULL, updated_at TEXT
        );
        INSERT INTO schema_version VALUES (1, datetime('now'));
    """)
    conn.commit()
    return database


@pytest.fixture
def category_service(memory_db):
    return CategoryService(memory_db)


@pytest.fixture
def transaction_service(memory_db):
    return TransactionService(memory_db)


@pytest.fixture
def balance_service(memory_db):
    return BalanceService(memory_db)


@pytest.fixture
def budget_service(memory_db):
    return BudgetService(memory_db)


@pytest.fixture
def sample_category(category_service):
    """Создает стандартную категорию расходов для тестов."""
    return category_service.create_category("Продукты", "expense", 10000.0)


@pytest.fixture
def sample_income_category(category_service):
    """Создает стандартную категорию доходов."""
    return category_service.create_category("Зарплата", "income")
