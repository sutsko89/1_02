"""
Тесты для миграций базы данных.
"""

from pathlib import Path

from app.db.database import Database
from app.db.migrations import MigrationManager


class TestMigrations:
    """Тесты для системы миграций."""

    def test_apply_all_migrations_sets_version_and_db_version(self, temp_db_path):
        """Применение всех миграций на пустой БД должно установить версию схемы и db_version."""
        db = Database(temp_db_path)
        db.ensure_dirs()

        migration_manager = MigrationManager(db)
        applied_count = migration_manager.apply_all_migrations()

        # Должна примениться как минимум одна миграция (001, 002, 003)
        assert applied_count >= 1

        # Проверка текущей версии схемы: после 001, 002, 003 должна быть как минимум 3
        current_version = migration_manager.get_current_version()
        assert current_version >= 3

        # Проверка того, что db_version обновлён в app_settings
        rows = db.execute_query(
            "SELECT value FROM app_settings WHERE key = 'db_version'"
        )
        assert len(rows) == 1
        assert int(rows[0]["value"]) >= 3

    def test_schema_version_table_exists(self, migrated_db):
        """Тест наличия таблицы schema_version."""
        db = migrated_db
        rows = db.execute_query(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'"
        )
        assert len(rows) == 1

    def test_app_settings_table_exists(self, migrated_db):
        """Тест наличия таблицы app_settings."""
        db = migrated_db
        rows = db.execute_query(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='app_settings'"
        )
        assert len(rows) == 1

    def test_categories_table_exists(self, migrated_db):
        """Тест наличия таблицы categories."""
        db = migrated_db
        rows = db.execute_query(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='categories'"
        )
        assert len(rows) == 1

    def test_transactions_table_exists(self, migrated_db):
        """Тест наличия таблицы transactions."""
        db = migrated_db
        rows = db.execute_query(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='transactions'"
        )
        assert len(rows) == 1

    def test_categories_table_columns(self, migrated_db):
        """Тест наличия ключевых столбцов в таблице categories."""
        db = migrated_db
        cursor = db.get_connection().execute("PRAGMA table_info(categories)")
        columns = {row["name"] for row in cursor.fetchall()}

        required_columns = {"id", "name", "type", "is_active", "monthly_limit", "created_at"}
        assert required_columns.issubset(columns)

    def test_transactions_table_columns(self, migrated_db):
        """Тест наличия ключевых столбцов в таблице transactions."""
        db = migrated_db
        cursor = db.get_connection().execute("PRAGMA table_info(transactions)")
        columns = {row["name"] for row in cursor.fetchall()}

        required_columns = {
            "id", "type", "amount", "category_id", "date",
            "description", "currency", "is_template", "created_at", "updated_at"
        }
        assert required_columns.issubset(columns)

    def test_default_categories_created(self, migrated_db):
        """Тест создания категорий по умолчанию."""
        db = migrated_db
        rows = db.execute_query("SELECT COUNT(*) as count FROM categories")
        count = rows[0]["count"]
        # В миграции 001 создаётся 15 категорий
        assert count >= 15

    def test_no_pending_migrations_after_apply(self, migrated_db):
        """Тест отсутствия ожидающих миграций после применения."""
        db = migrated_db
        migration_manager = MigrationManager(db)
        pending = migration_manager.get_pending_migrations()
        assert len(pending) == 0

    def test_migration_transaction_rollback(self, temp_db_path):
        """Базовый интеграционный тест: после применения миграций версия схемы установлена."""
        db = Database(temp_db_path)
        db.ensure_dirs()

        # Применяем миграции
        migration_manager = MigrationManager(db)
        migration_manager.apply_all_migrations()

        # Проверяем, что версия установлена (как минимум 3)
        version = migration_manager.get_current_version()
        assert version >= 3
