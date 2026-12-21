"""
Тесты для модуля работы с базой данных.
"""

import pytest
import sqlite3

from app.db.database import Database, get_db_connection


class TestDatabase:
    """Тесты для класса Database."""

    def test_create_database(self, temp_db_path):
        """Тест создания файла базы данных."""
        db = Database(temp_db_path)
        conn = db.get_connection()
        assert conn is not None
        assert temp_db_path.exists()
        conn.close()

    def test_connection_has_foreign_keys_enabled(self, temp_db_path):
        """Тест включения поддержки внешних ключей."""
        db = Database(temp_db_path)
        conn = db.get_connection()
        cursor = conn.execute("PRAGMA foreign_keys")
        result = cursor.fetchone()
        assert result[0] == 1
        conn.close()

    def test_connection_row_factory(self, temp_db_path):
        """Тест установки row_factory для доступа к столбцам по имени."""
        db = Database(temp_db_path)
        conn = db.get_connection()
        assert conn.row_factory == sqlite3.Row
        conn.close()

    def test_transaction_commit(self, temp_db_path):
        """Тест commit транзакции."""
        db = Database(temp_db_path)
        conn_init = db.get_connection()
        conn_init.execute("CREATE TABLE test (id INTEGER PRIMARY KEY)")
        conn_init.commit()
        conn_init.close()

        with db.transaction() as conn:
            conn.execute("INSERT INTO test (id) VALUES (1)")

        # Проверка что данные записаны
        conn_check = db.get_connection()
        cursor = conn_check.execute("SELECT COUNT(*) FROM test")
        count = cursor.fetchone()[0]
        assert count == 1
        conn_check.close()

    def test_transaction_rollback(self, temp_db_path):
        """Тест rollback транзакции при ошибке."""
        db = Database(temp_db_path)
        conn_init = db.get_connection()
        conn_init.execute("CREATE TABLE test2 (id INTEGER PRIMARY KEY)")
        conn_init.commit()
        conn_init.close()

        try:
            with db.transaction() as conn:
                conn.execute("INSERT INTO test2 (id) VALUES (1)")
                raise ValueError("Test error")
        except ValueError:
            pass

        # Проверка что данные откатились
        conn_check = db.get_connection()
        cursor = conn_check.execute("SELECT COUNT(*) FROM test2")
        count = cursor.fetchone()[0]
        assert count == 0
        conn_check.close()

    def test_execute_query(self, migrated_db):
        """Тест выполнения SELECT-запроса."""
        db = migrated_db
        # В миграции 001 создаются категории по умолчанию
        rows = db.execute_query("SELECT * FROM categories LIMIT 5")
        assert len(rows) > 0
        assert "name" in rows[0].keys()

    def test_execute_update(self, migrated_db):
        """Тест выполнения INSERT-запроса."""
        db = migrated_db
        rowcount = db.execute_update(
            "INSERT INTO categories (name, type, created_at) VALUES (?, ?, datetime('now'))",
            ("Тестовая категория", "expense")
        )
        assert rowcount >= 0


class TestGetDbConnection:
    """Тесты для функции get_db_connection."""

    def test_get_connection(self, temp_db_path):
        """Тест получения подключения."""
        conn = get_db_connection(temp_db_path)
        assert conn is not None
        cursor = conn.execute("SELECT 1")
        result = cursor.fetchone()
        assert result[0] == 1
        conn.close()
