"""
Фикстуры для pytest.
"""

import pytest
from pathlib import Path
import tempfile
import shutil

from app.db.database import Database, get_db_connection
from app.db.migrations import MigrationManager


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
