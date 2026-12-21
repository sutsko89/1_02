"""
Точка входа в приложение.
Инициализация QApplication, применение миграций и открытие окна входа.
"""

import sys

from PyQt6.QtWidgets import QApplication

from app.db.database import Database
from app.db.migrations import MigrationManager
from app.ui.login_dialog import LoginDialog
from app.ui.main_window import MainWindow


def main() -> int:
    """
    Главная функция приложения.

    Returns:
        int: Код выхода приложения.
    """
    # Создание приложения
    app = QApplication(sys.argv)
    app.setApplicationName("Казначей")
    app.setOrganizationName("Kaznachei")

    # Инициализация базы данных и применение миграций
    db = Database()
    migration_manager = MigrationManager(db)
    applied_count = migration_manager.apply_all_migrations()

    if applied_count > 0:
        print(f"Применено миграций: {applied_count}")

    current_version = migration_manager.get_current_version()
    print(f"Текущая версия схемы БД: {current_version}")

    # Показ диалога входа (передаём объект БД)
    login_dialog = LoginDialog(db=db)
    result = login_dialog.exec()

    # Проверка результата входа
    if result == LoginDialog.DialogCode.Accepted:
        # Успешный вход — показываем главное окно
        main_window = MainWindow(db=db)
        main_window.show()
        return app.exec()

    # Отмена или закрытие — выход
    return 0


if __name__ == "__main__":
    sys.exit(main())
