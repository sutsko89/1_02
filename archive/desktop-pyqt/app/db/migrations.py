"""
Управление миграциями базы данных.
"""

import sqlite3
from pathlib import Path
from datetime import datetime
from typing import Optional

from app.config import MIGRATIONS_DIR, CURRENT_SCHEMA_VERSION
from app.db.database import Database
from app.db.backup import BackupManager


class MigrationManager:
    """Менеджер миграций базы данных."""

    def __init__(self, db: Optional[Database] = None):
        """
        Инициализация менеджера миграций.

        Args:
            db: Экземпляр Database. Если не передан, создаётся новый.
        """
        self.db = db or Database()
        self.backup_manager = BackupManager(self.db)

    def get_current_version(self) -> int:
        """
        Получение текущей версии схемы БД.

        Returns:
            int: Номер текущей версии или 0, если таблица schema_version не существует.
        """
        try:
            with self.db.get_connection() as conn:
                cursor = conn.execute(
                    "SELECT version FROM schema_version ORDER BY version DESC LIMIT 1"
                )
                row = cursor.fetchone()
                return row["version"] if row else 0
        except sqlite3.OperationalError:
            # Таблица schema_version ещё не существует
            return 0

    def get_pending_migrations(self) -> list[tuple[int, str]]:
        """
        Получение списка ожидающих применения миграций.

        Returns:
            list[tuple[int, str]]: Список кортежей (версия, путь к файлу).
        """
        current_version = self.get_current_version()
        pending = []

        if not MIGRATIONS_DIR.exists():
            return pending

        for migration_file in sorted(MIGRATIONS_DIR.glob("*.sql")):
            # Извлечение номера версии из имени файла (например, 001_init.sql -> 1)
            try:
                version_str = migration_file.stem.split("_")[0]
                version = int(version_str)
                if version > current_version:
                    pending.append((version, str(migration_file)))
            except (ValueError, IndexError):
                continue

        return pending

    def apply_migration(
        self, version: int, migration_path: str
    ) -> None:
        """
        Применение одной миграции.

        Args:
            version: Номер версии миграции.
            migration_path: Путь к SQL-файлу миграции.

        Raises:
            Exception: При ошибке выполнения миграции.
        """
        # Создание бэкапа перед миграцией
        self.backup_manager.create_backup(f"pre_migration_v{version}")

        # Чтение SQL-скрипта
        with open(migration_path, "r", encoding="utf-8") as f:
            sql_script = f.read()

        # Выполнение миграции в транзакции
        with self.db.transaction() as conn:
            # Выполнение всех команд из скрипта
            conn.executescript(sql_script)

            # Обновление версии схемы
            now = datetime.now().isoformat()
            conn.execute(
                """
                INSERT OR REPLACE INTO schema_version (version, applied_at)
                VALUES (?, ?)
                """,
                (version, now),
            )

            # Обновление db_version в app_settings
            conn.execute(
                """
                INSERT OR REPLACE INTO app_settings (key, value)
                VALUES (?, ?)
                """,
                ("db_version", str(version)),
            )

    def apply_all_migrations(self) -> int:
        """
        Применение всех ожидающих миграций.

        Returns:
            int: Количество применённых миграций.
        """
        pending = self.get_pending_migrations()
        applied_count = 0

        for version, migration_path in pending:
            self.apply_migration(version, migration_path)
            applied_count += 1

        return applied_count

    def initialize_database(self) -> None:
        """
        Инициализация базы данных: создание директорий и применение миграций.
        """
        self.db.ensure_dirs()
        self.apply_all_migrations()
    