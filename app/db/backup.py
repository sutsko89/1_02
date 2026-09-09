"""
Backup manager for Kaznachei database.
Creates timestamped backups and supports restore.
"""
import shutil
from pathlib import Path
from datetime import datetime
from typing import Optional


class BackupManager:
    """Manages database backups."""
    
    def __init__(self, db_path: str):
        self.db_path = Path(db_path)
        self.backup_dir = self.db_path.parent / "backup"
        self.backup_dir.mkdir(parents=True, exist_ok=True)
    
    def create_backup(self, label: str = None) -> str:
        """
        Create a backup of the current database.
        
        Args:
            label: Optional label for the backup (e.g., 'before_migration')
        
        Returns:
            Path to the created backup file
        """
        if not self.db_path.exists():
            raise FileNotFoundError(f"База данных не найдена: {self.db_path}")
        
        timestamp = datetime.now()
        
        # Get current schema version if possible
        version_str = "unknown"
        try:
            import sqlite3
            conn = sqlite3.connect(str(self.db_path))
            cursor = conn.execute(
                "SELECT value FROM app_settings WHERE key = 'db_version'"
            )
            row = cursor.fetchone()
            if row:
                version_str = row[0]
            conn.close()
        except:
            pass
        
        # Build filename
        if label:
            filename = f"kaznachei_backup_{label}_{timestamp.strftime('%Y%m%d_%H%M%S')}_v{version_str}.db"
        else:
            filename = f"kaznachei_backup_{timestamp.strftime('%Y%m%d_%H%M%S')}_v{version_str}.db"
        
        backup_path = self.backup_dir / filename
        
        # Copy database file
        shutil.copy2(self.db_path, backup_path)
        
        return str(backup_path)
    
    def restore_from_backup(self, backup_path: str) -> bool:
        """
        Restore database from a backup file.
        
        Args:
            backup_path: Path to the backup file to restore from
        
        Returns:
            True if restore was successful
        
        Raises:
            FileNotFoundError: If backup file doesn't exist
            Exception: If restore fails
        """
        backup_file = Path(backup_path)
        
        if not backup_file.exists():
            raise FileNotFoundError(f"Резервная копия не найдена: {backup_path}")
        
        if not self.db_path.exists():
            raise FileNotFoundError(f"База данных не найдена: {self.db_path}")
        
        # Create a safety backup of current database before restore
        safety_backup_name = f"kaznachei_pre_restore_{datetime.now().strftime('%Y%m%d_%H%M%S')}.db"
        safety_backup_path = self.backup_dir / safety_backup_name
        
        try:
            shutil.copy2(self.db_path, safety_backup_path)
        except Exception as e:
            # Continue even if safety backup fails
            print(f"Warning: Could not create safety backup: {e}")
        
        # Restore by copying backup over current database
        shutil.copy2(backup_file, self.db_path)
        
        return True
    
    def list_backups(self) -> list:
        """
        List available backup files.
        
        Returns:
            List of backup file paths, sorted by name (newest first)
        """
        if not self.backup_dir.exists():
            return []
        
        backups = sorted(
            self.backup_dir.glob("kaznachei_backup_*.db"),
            key=lambda x: x.name,
            reverse=True
        )
        
        return [str(b) for b in backups]
    
    def delete_backup(self, backup_path: str) -> bool:
        """
        Delete a backup file.
        
        Args:
            backup_path: Path to the backup file to delete
        
        Returns:
            True if deletion was successful
        """
        backup_file = Path(backup_path)
        
        if not backup_file.exists():
            return False
        
        backup_file.unlink()
        return True
    
    def get_backup_info(self, backup_path: str) -> dict:
        """
        Get information about a backup file.
        
        Args:
            backup_path: Path to the backup file
        
        Returns:
            Dictionary with backup information
        """
        backup_file = Path(backup_path)
        
        if not backup_file.exists():
            return None
        
        # Parse filename
        name = backup_file.name
        parts = name.replace('.db', '').split('_')
        
        info = {
            'path': str(backup_file),
            'filename': name,
            'size_bytes': backup_file.stat().st_size,
            'created_at': backup_file.stat().st_ctime,
            'modified_at': backup_file.stat().st_mtime,
        }
        
        # Try to extract timestamp and version
        if len(parts) >= 5:
            try:
                info['date'] = parts[2]  # YYYYMMDD
                info['time'] = parts[3]  # HHMMSS
                info['version'] = parts[4]  # version
            except:
                pass
        
        return info
