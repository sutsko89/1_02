"""
Kaznachei - Personal Finance Tracker
Main entry point
"""
import sys
from pathlib import Path

app_path = Path(__file__).parent
sys.path.insert(0, str(app_path))

from app.ui.login_dialog import LoginDialog
from app.ui.main_window import MainWindow
from app.db.database import Database
from app.db.migrations import MigrationManager
from PyQt6.QtWidgets import QApplication


def main():
    app = QApplication(sys.argv)
    app.setApplicationName("Казначей")
    app.setOrganizationName("Kaznachei")
    
    db_path = Path(app.applicationDirPath()) / "kaznachei.db"
    db_path_str = str(db_path)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    
    try:
        migration_manager = MigrationManager(db_path_str)
        migration_manager.apply_all_migrations()
    except Exception as e:
        print(f"Migration error: {e}")
    
    db = Database(db_path_str)
    conn = db.get_connection()
    
    login = LoginDialog(conn)
    if login.exec() != LoginDialog.DialogCode.Accepted:
        return 1
    
    window = MainWindow(conn, db_path_str)
    window.show()
    
    return app.exec()


if __name__ == "__main__":
    sys.exit(main())
