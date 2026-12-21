"""
Data Access Layer — работа с базой данных.
"""

from app.db.database import Database, get_db_connection
from app.db.migrations import MigrationManager
from app.db.backup import BackupManager

__all__ = [
    "Database",
    "get_db_connection",
    "MigrationManager",
    "BackupManager",
]
