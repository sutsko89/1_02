"""
Kaznachei - Personal Finance Tracker
Main entry point
"""
import sys
import os
from pathlib import Path

# Add app to path
app_path = Path(__file__).parent
sys.path.insert(0, str(app_path))

from app.ui.login_dialog import LoginDialog
from app.ui.main_window import MainWindow
from app.db.database import Database
from app.db.migrations import MigrationManager
from app.security.auth import SecurityModule
from PyQt6.QtWidgets import QApplication


def main():
    app = QApplication(sys.argv)
    app.setApplicationName("Казначей")
    app.setOrganizationName("Kaznachei")
    
    # Get database path
    db_path = Path(app.applicationDirPath()) / "kaznachei.db"
    db_path_str = str(db_path)
    
    # Ensure database directory exists
    db_path.parent.mkdir(parents=True, exist_ok=True)
    
    # Apply migrations
    try:
        migration_manager = MigrationManager(db_path_str)
        migration_manager.apply_all_migrations()
    except Exception as e:
        print(f"Migration error: {e}")
    
    # Create database connection
    db = Database(db_path_str)
    conn = db.get_connection()
    
    # Show login dialog
    login = LoginDialog(conn)
    if login.exec() != LoginDialog.DialogCode.Accepted:
        return 1
    
    # Show main window
    window = MainWindow(conn, db_path_str)
    window.show()
    
    return app.exec()


if __name__ == "__main__":
    sys.exit(main())
