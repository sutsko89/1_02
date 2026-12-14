"""
Вкладка "Настройки" — управление бэкапами, сменой ПИН/пароля, путём к БД.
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
    QMessageBox,
    QListWidget,
    QListWidgetItem,
    QDialog,
    QDialogButtonBox,
)
from PyQt6.QtCore import Qt

from datetime import datetime
from pathlib import Path

from app.db.database import Database
from app.db.backup import BackupManager
from app.security.auth import SecurityModule


class SettingsTab(QWidget):
    """Вкладка настроек приложения."""

    def __init__(self, db: Database | None = None, parent=None):
        super().__init__(parent)
        self.db = db or Database()
        self.backup_manager = BackupManager(self.db)
        self.security = SecurityModule(self.db)
        self._init_ui()
        self._load_settings()
        self._load_backups()

    def _init_ui(self) -> None:
        layout = QVBoxLayout()
        layout.setContentsMargins(10, 10, 10, 10)

        # --- База данных ---
        db_group = QGroupBox("База данных")
        db_layout = QVBoxLayout()

        db_path_layout = QHBoxLayout()
        db_path_layout.addWidget(QLabel("Путь к БД:"))
        self.db_path_input = QLineEdit(str(self.db.db_path))
        self.db_path_input.setReadOnly(True)
        db_path_layout.addWidget(self.db_path_input)
        browse_button = QPushButton("Обзор...")
        browse_button.clicked.connect(self._on_browse_db)
        db_path_layout.addWidget(browse_button)
        db_layout.addLayout(db_path_layout)

        db_group.setLayout(db_layout)
        layout.addWidget(db_group)

        # --- Безопасность ---
        security_group = QGroupBox("Безопасность")
        security_layout = QVBoxLayout()

        change_pin_button = QPushButton("🔑 Сменить ПИН/пароль")
        change_pin_button.clicked.connect(self._on_change_pin)
        security_layout.addWidget(change_pin_button)

        security_group.setLayout(security_layout)
        layout.addWidget(security_group)

        # --- Бэкапы ---
        backup_group = QGroupBox("Резервные копии и откат")
        backup_layout = QVBoxLayout()

        create_backup_button = QPushButton("💾 Создать бэкап")
        create_backup_button.clicked.connect(self._on_create_backup)
        backup_layout.addWidget(create_backup_button)

        backup_layout.addWidget(QLabel("Доступные резервные копии:"))
        self.backup_list = QListWidget()
        self.backup_list.setMaximumHeight(180)
        backup_layout.addWidget(self.backup_list)

        restore_button = QPushButton("⏮️ Восстановить из бэкапа")
        restore_button.clicked.connect(self._on_restore)
        backup_layout.addWidget(restore_button)

        backup_group.setLayout(backup_layout)
        layout.addWidget(backup_group)

        layout.addStretch()
        self.setLayout(layout)

    def _load_settings(self) -> None:
        self.db_path_input.setText(str(self.db.db_path))

    def _load_backups(self) -> None:
        self.backup_list.clear()
        backups = self.backup_manager.list_backups()
        for b in backups[:20]:
            name = b["name"]
            size_kb = b["size"] / 1024
            created = b["created_at"].strftime("%Y-%m-%d %H:%M:%S")
            display = f"{created}  ({size_kb:.1f} КБ)  {name}"
            item = QListWidgetItem(display)
            item.setData(Qt.ItemDataRole.UserRole, str(b["path"]))
            self.backup_list.addItem(item)

    def _on_browse_db(self) -> None:
        path, _ = QFileDialog.getOpenFileName(
            self, "Выберите базу данных", "", "SQLite DB (*.db)"
        )
        if path:
            self.db_path_input.setText(path)
            QMessageBox.information(
                self, "Смена БД",
                f"Путь изменён на:\n{path}\n\nДля применения перезапустите приложение."
            )

    def _on_create_backup(self) -> None:
        try:
            backup_path = self.backup_manager.create_backup("manual")
            self._load_backups()
            QMessageBox.information(
                self, "Бэкап создан",
                f"Резервная копия создана:\n{backup_path}"
            )
        except Exception as e:
            QMessageBox.critical(self, "Ошибка", f"Не удалось создать бэкап:\n{e}")

    def _on_restore(self) -> None:
        current_item = self.backup_list.currentItem()
        if not current_item:
            QMessageBox.warning(self, "Внимание", "Выберите резервную копию из списка.")
            return

        backup_path_str = current_item.data(Qt.ItemDataRole.UserRole)
        backup_path = Path(backup_path_str)

        if not backup_path.exists():
            QMessageBox.critical(self, "Ошибка", "Файл резервной копии не найден.")
            return

        reply = QMessageBox.question(
            self,
            "Подтверждение восстановления",
            f"Восстановить БД из:\n{backup_path.name}\n\n"
            f"ВСЕ изменения после этой резервной копии будут ПОТЕРЯНЫ.\n"
            f"Перед восстановлением будет создан protective-бэкап текущего состояния.",
            QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No,
            QMessageBox.StandardButton.No,
        )
        if reply != QMessageBox.StandardButton.Yes:
            return

        try:
            self.backup_manager.restore_from_backup(backup_path)
            QMessageBox.information(
                self, "Восстановлено",
                f"База восстановлена из:\n{backup_path.name}\n\n"
                f"Перезапустите приложение для применения изменений."
            )
        except Exception as e:
            QMessageBox.critical(self, "Ошибка", f"Не удалось восстановить БД:\n{e}")

    def _on_change_pin(self) -> None:
        """Диалог смены ПИН/пароля с проверкой текущего."""
        dialog = QDialog(self)
        dialog.setWindowTitle("Смена ПИН/пароля")
        dialog.setMinimumWidth(340)

        layout = QVBoxLayout()

        layout.addWidget(QLabel("Текущий ПИН/пароль:"))
        current_input = QLineEdit()
        current_input.setEchoMode(QLineEdit.EchoMode.Password)
        layout.addWidget(current_input)

        layout.addWidget(QLabel("Новый ПИН/пароль:"))
        new_input = QLineEdit()
        new_input.setEchoMode(QLineEdit.EchoMode.Password)
        layout.addWidget(new_input)

        layout.addWidget(QLabel("Подтвердите новый ПИН/пароль:"))
        confirm_input = QLineEdit()
        confirm_input.setEchoMode(QLineEdit.EchoMode.Password)
        layout.addWidget(confirm_input)

        hint = QLabel("ПИН: 4-6 цифр. Пароль: от 8 символов.")
        hint.setStyleSheet("color: #555; font-size: 11px;")
        layout.addWidget(hint)

        buttons = QDialogButtonBox(
            QDialogButtonBox.StandardButton.Ok | QDialogButtonBox.StandardButton.Cancel
        )
        buttons.accepted.connect(dialog.accept)
        buttons.rejected.connect(dialog.reject)
        layout.addWidget(buttons)

        dialog.setLayout(layout)

        if dialog.exec() != QDialog.DialogCode.Accepted:
            return

        current_pin = current_input.text().strip()
        new_pin = new_input.text().strip()
        confirm_pin = confirm_input.text().strip()

        if not self.security.verify_pin(current_pin):
            QMessageBox.critical(self, "Ошибка", "Неверный текущий ПИН/пароль.")
            return

        if new_pin != confirm_pin:
            QMessageBox.critical(self, "Ошибка", "Новый ПИН/пароль не совпадает с подтверждением.")
            return

        is_valid, error_msg = self.security.validate_pin_format(new_pin)
        if not is_valid:
            QMessageBox.critical(self, "Ошибка формата", error_msg)
            return

        try:
            self.security.set_pin(new_pin)
            QMessageBox.information(self, "Успех", "ПИН/пароль успешно изменён.")
        except Exception as e:
            QMessageBox.critical(self, "Ошибка", f"Не удалось изменить ПИН/пароль:\n{e}")
