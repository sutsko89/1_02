"""
Точка входа в приложение.
Инициализация QApplication, проверка БД и миграций, открытие окна входа.
"""

import sys
from pathlib import Path

from PyQt6.QtWidgets import QApplication
from PyQt6.QtCore import Qt

from app.config import DB_PATH, BACKUP_DIR
from app.db.database import Database
from app.db.migrations import MigrationManager
from app.ui.login_dialog import LoginDialog
from app.ui.main_window import MainWindow


def ensure_directories() -> None:
    """Создание необходимых директорий."""
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)


def initialize_database() -> None:
    """Инициализация базы данных и применение миграций."""
    db = Database()
    db.ensure_dirs()

    migration_manager = MigrationManager(db)
    applied_count = migration_manager.apply_all_migrations()

    if applied_count > 0:
        print(f"Применено миграций: {applied_count}")

    current_version = migration_manager.get_current_version()
    print(f"Текущая версия схемы БД: {current_version}")


def main() -> int:
    """
    Главная функция приложения.

    Returns:
        int: Код выхода приложения.
    """
    # Настройка высококонтрастного режима для лучшего качества изображения
    try:
        Qt.ApplicationAttribute.AA_EnableHighDpiScaling = Qt.ApplicationAttribute.AA_EnableHighDpiScaling
    except AttributeError:
        pass

    # Создание приложения
    app = QApplication(sys.argv)
    app.setApplicationName("Казначей")
    app.setOrganizationName("Kaznachei")

    # Инициализация базы данных
    ensure_directories()
    initialize_database()

    # Показ диалога входа
    login_dialog = LoginDialog()
    result = login_dialog.exec()

    # Проверка результата входа
    if result == LoginDialog.DialogCode.Accepted:
        # Успешный вход — показываем главное окно
        main_window = MainWindow()
        main_window.show()
        return app.exec()
    elif result == 2:  # Код для сброса ПИН
        # Сброс ПИН — создание новой пустой БД
        from app.db.backup import BackupManager

        backup_manager = BackupManager()
        if DB_PATH.exists():
            backup_manager.create_backup("before_pin_reset")
            DB_PATH.unlink()

        # Повторная инициализация БД
        initialize_database()

        # Перезапуск диалога входа
        login_dialog = LoginDialog()
        if login_dialog.exec() == LoginDialog.DialogCode.Accepted:
            main_window = MainWindow()
            main_window.show()
            return app.exec()
    else:
        # Отмена или закрытие — выход
        return 0

    return 0


if __name__ == "__main__":
    sys.exit(main())
