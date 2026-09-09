"""
Вкладка "Настройки" — базовая реализация.
"""

from PyQt6.QtWidgets import (
    QWidget,
    QVBoxLayout,
    QHBoxLayout,
    QPushButton,
    QLabel,
    QLineEdit,
    QGroupBox,
    QFileDialog,
)

from app.db.database import Database


class SettingsTab(QWidget):
    """Вкладка настроек приложения.

    Пока заглушка, но уже принимает db, чтобы позже
    работать с настройками и бэкапами через DAL.
    """

    def __init__(self, db: Database | None = None, parent=None):
        super().__init__(parent)
        self.db = db or Database()
        self._init_ui()

    def _init_ui(self) -> None:
        """Инициализация интерфейса вкладки."""
        layout = QVBoxLayout()
        layout.setContentsMargins(10, 10, 10, 10)

        # Группа "Основные настройки"
        basic_group = QGroupBox("Основные настройки")
        basic_layout = QVBoxLayout()

        # Базовая валюта
        currency_layout = QHBoxLayout()
        currency_layout.addWidget(QLabel("Базовая валюта:"))
        self.currency_input = QLineEdit("RUB")
        self.currency_input.setFixedWidth(100)
        currency_layout.addWidget(self.currency_input)
        currency_layout.addStretch()
        basic_layout.addLayout(currency_layout)

        # Путь к БД
        db_layout = QHBoxLayout()
        db_layout.addWidget(QLabel("Путь к базе данных:"))
        self.db_path_input = QLineEdit(str(self.db.db_path))
        self.db_path_input.setReadOnly(True)
        db_layout.addWidget(self.db_path_input)

        browse_button = QPushButton("Обзор...")
        browse_button.clicked.connect(self._on_browse_db)
        db_layout.addWidget(browse_button)

        basic_layout.addLayout(db_layout)
        basic_group.setLayout(basic_layout)
        layout.addWidget(basic_group)

        # Группа "Безопасность"
        security_group = QGroupBox("Безопасность")
        security_layout = QVBoxLayout()

        # Смена ПИН
        pin_layout = QHBoxLayout()
        change_pin_button = QPushButton("Сменить ПИН/пароль")
        change_pin_button.clicked.connect(self._on_change_pin)
        pin_layout.addWidget(change_pin_button)
        pin_layout.addStretch()
        security_layout.addLayout(pin_layout)

        security_group.setLayout(security_layout)
        layout.addWidget(security_group)

        # Группа "Резервные копии"
        backup_group = QGroupBox("Резервные копии и откат")
        backup_layout = QVBoxLayout()

        # Кнопка создания бэкапа
        create_backup_button = QPushButton("Создать бэкап")
        create_backup_button.clicked.connect(self._on_create_backup)
        backup_layout.addWidget(create_backup_button)

        # Список бэкапов (заглушка)
        self.backup_list_label = QLabel("Список бэкапов будет здесь")
        backup_layout.addWidget(self.backup_list_label)

        # Кнопка восстановления
        restore_button = QPushButton("Восстановить из бэкапа")
        restore_button.clicked.connect(self._on_restore)
        backup_layout.addWidget(restore_button)

        backup_group.setLayout(backup_layout)
        layout.addWidget(backup_group)

        layout.addStretch()
        self.setLayout(layout)

    def _on_browse_db(self) -> None:
        """Обработчик выбора пути к БД (заглушка)."""
        path, _ = QFileDialog.getOpenFileName(
            self, "Выберите базу данных", "", "SQLite DB (*.db)"
        )
        if path:
            self.db_path_input.setText(path)

    def _on_change_pin(self) -> None:
        """Обработчик смены ПИН (заглушка)."""
        print("Смена ПИН/пароля...")

    def _on_create_backup(self) -> None:
        """Обработчик создания бэкапа (заглушка)."""
        print("Создание бэкапа...")

    def _on_restore(self) -> None:
        """Обработчик восстановления из бэкапа (заглушка)."""
        print("Восстановление из бэкапа...")
