"""
Управление резервными копиями базы данных.
"""

import shutil
from pathlib import Path
from datetime import datetime
from typing import Optional

from app.config import BACKUP_DIR
from app.db.database import Database


class BackupManager:
    """Менеджер резервных копий базы данных."""

    def __init__(self, db: Optional[Database] = None):
        """
        Инициализация менеджера бэкапов.

        Args:
            db: Экземпляр Database. Если не передан, создаётся новый.
        """
        self.db = db or Database()

    def create_backup(self, suffix: str = "") -> Path:
        """
        Создание резервной копии базы данных.

        Args:
            suffix: Дополнительный суффикс для имени файла (например, "pre_migration").

        Returns:
            Path: Путь к созданному файлу бэкапа.
        """
        # Создание директории бэкапов, если не существует
        BACKUP_DIR.mkdir(parents=True, exist_ok=True)

        # Формирование имени файла
        timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        db_name = self.db.db_path.stem
        version = self._get_db_version()

        if suffix:
            filename = f"{db_name}_backup_{timestamp}_{suffix}_v{version}.db"
        else:
            filename = f"{db_name}_backup_{timestamp}_v{version}.db"

        backup_path = BACKUP_DIR / filename

        # Копирование файла БД
        if self.db.db_path.exists():
            shutil.copy2(self.db.db_path, backup_path)
        else:
            # Если БД ещё не существует, создаём пустой файл бэкапа
            backup_path.touch()

        return backup_path

    def list_backups(self) -> list[dict]:
        """
        Получение списка доступных бэкапов.

        Returns:
            list[dict]: Список информации о бэкапах (путь, дата, версия).
        """
        backups = []

        if not BACKUP_DIR.exists():
            return backups

        for backup_file in sorted(BACKUP_DIR.glob("*.db"), reverse=True):
            backups.append({
                "path": backup_file,
                "name": backup_file.name,
                "created_at": datetime.fromtimestamp(backup_file.stat().st_mtime),
                "size": backup_file.stat().st_size,
            })

        return backups

    def restore_from_backup(self, backup_path: Path) -> None:
        """
        Восстановление базы данных из бэкапа.

        Args:
            backup_path: Путь к файлу бэкапа.

        Raises:
            FileNotFoundError: Если файл бэкапа не найден.
        """
        if not backup_path.exists():
            raise FileNotFoundError(f"Backup file not found: {backup_path}")

        # Создание бэкапа текущей БД перед восстановлением
        if self.db.db_path.exists():
            self.create_backup("pre_restore")

        # Восстановление из бэкапа
        shutil.copy2(backup_path, self.db.db_path)

    def delete_backup(self, backup_path: Path) -> None:
        """
        Удаление резервной копии.

        Args:
            backup_path: Путь к файлу бэкапа.
        """
        if backup_path.exists():
            backup_path.unlink()

    def _get_db_version(self) -> int:
        """Получение текущей версии схемы БД."""
        try:
            with self.db.get_connection() as conn:
                cursor = conn.execute(
                    "SELECT version FROM schema_version ORDER BY version DESC LIMIT 1"
                )
                row = cursor.fetchone()
                return row["version"] if row else 0
        except Exception:
            return 0
