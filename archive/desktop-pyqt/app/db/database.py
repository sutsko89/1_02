"""
Подключение к базе данных и управление транзакциями.
"""

import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Optional, Generator

from app.config import DB_PATH, BACKUP_DIR


class Database:
    """Класс для работы с подключением к базе данных SQLite."""

    def __init__(self, db_path: Optional[Path] = None):
        """
        Инициализация подключения к БД.

        Args:
            db_path: Путь к файлу базы данных. По умолчанию используется config.DB_PATH.
                     Для in-memory БД используйте ":memory:".
        """
        self.db_path = db_path or DB_PATH
        self._row_factory = sqlite3.Row  # Для использования в сервисах

    def get_connection(self) -> sqlite3.Connection:
        """
        Создание нового подключения к базе данных.

        Returns:
            sqlite3.Connection: Подключение к БД с включённой поддержкой внешних ключей.
        """
        # Для :memory: используем общий кэш через URI, чтобы соединения видели одни и те же данные
        if str(self.db_path) == ":memory:":
            conn = sqlite3.connect("file::memory:?cache=shared", uri=True, isolation_level=None)
        else:
            conn = sqlite3.connect(str(self.db_path), isolation_level=None)
        conn.execute("PRAGMA foreign_keys = ON")
        conn.row_factory = sqlite3.Row
        return conn

    @contextmanager
    def transaction(self) -> Generator[sqlite3.Connection, None, None]:
        """
        Контекстный менеджер для транзакций.

        Автоматически делает commit при успешном завершении
        или rollback при возникновении исключения.
        """
        conn = self.get_connection()
        # Отключаем autocommit для возможности отката
        conn.isolation_level = "DEFERRED"
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def execute_query(
        self, query: str, params: tuple = ()
    ) -> list[sqlite3.Row]:
        """
        Выполнение SELECT-запроса.

        Args:
            query: SQL-запрос.
            params: Параметры запроса.

        Returns:
            list[sqlite3.Row]: Список строк результата.
        """
        with self.get_connection() as conn:
            cursor = conn.execute(query, params)
            return cursor.fetchall()

    def execute_update(
        self, query: str, params: tuple = ()
    ) -> int:
        """
        Выполнение INSERT/UPDATE/DELETE запроса.

        Args:
            query: SQL-запрос.
            params: Параметры запроса.

        Returns:
            int: Количество затронутых строк.
        """
        with self.transaction() as conn:
            cursor = conn.execute(query, params)
            return cursor.rowcount

    def ensure_dirs(self) -> None:
        """Создание необходимых директорий (БД, бэкапы)."""
        # Для :memory: БД не создаём директорию
        if str(self.db_path) != ":memory:":
            self.db_path.parent.mkdir(parents=True, exist_ok=True)
            BACKUP_DIR.mkdir(parents=True, exist_ok=True)


def get_db_connection(db_path: Optional[Path] = None) -> sqlite3.Connection:
    """
    Функция для получения подключения к БД (удобно для тестов).

    Args:
        db_path: Путь к файлу базы данных.

    Returns:
        sqlite3.Connection: Подключение к БД.
    """
    db = Database(db_path)
    return db.get_connection()
