"""
Database migrations manager.
"""
import sqlite3
from pathlib import Path
from datetime import datetime
from typing import Optional, List

from app.db.backup import BackupManager


class MigrationManager:
    def __init__(self, db_path: str):
        self.db_path = Path(db_path)
        # Migrations are in the repo root, not next to DB
        repo_root = Path(__file__).parent.parent.parent
        self.migrations_dir = repo_root / "migrations"
        self.backup_manager = BackupManager(db_path)
        self.db = sqlite3.connect(db_path)
    
    def get_current_version(self) -> int:
        try:
            cursor = self.db.execute("SELECT value FROM app_settings WHERE key = 'db_version'")
            row = cursor.fetchone()
            return int(row[0]) if row else 0
        except sqlite3.OperationalError:
            return 0
    
    def get_available_migrations(self) -> List[Path]:
        if not self.migrations_dir.exists():
            print(f"Migrations directory not found: {self.migrations_dir}")
            return []
        migrations = sorted(self.migrations_dir.glob("*.sql"))
        print(f"Found migrations: {[m.name for m in migrations]}")
        return migrations
    
    def apply_all_migrations(self):
        current_version = self.get_current_version()
        print(f"Current DB version: {current_version}")
        available = self.get_available_migrations()
        
        for migration_file in available:
            try:
                version = int(migration_file.stem.split('_')[0])
                if version <= current_version:
                    print(f"Skipping {migration_file.name} (version {version} <= {current_version})")
                    continue
                
                if self.db_path.exists():
                    self.backup_manager.create_backup(label=f"before_v{version}")
                
                sql = migration_file.read_text(encoding='utf-8')
                print(f"Applying {migration_file.name}...")
                self.db.executescript(sql)
                self.db.commit()
                
                self.db.execute(
                    "INSERT OR REPLACE INTO app_settings (key, value) VALUES ('db_version', ?)",
                    (str(version),)
                )
                self.db.commit()
                
                print(f"Applied migration {migration_file.name}")
                
            except Exception as e:
                print(f"Error applying migration {migration_file.name}: {e}")
                self.db.rollback()
                raise
        
        self.db.close()
        print("Migrations complete.")


if __name__ == "__main__":
    import sys
    if len(sys.argv) < 2:
        print("Usage: python migrations.py <db_path>")
        sys.exit(1)
    
    db_path = sys.argv[1]
    manager = MigrationManager(db_path)
    manager.apply_all_migrations()
    print("Migrations applied successfully.")
