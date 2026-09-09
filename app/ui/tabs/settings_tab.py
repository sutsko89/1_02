"""
Settings tab - application settings, PIN management, backups and restore.
"""
from PyQt6.QtWidgets import (
    QWidget, QVBoxLayout, QHBoxLayout, QGroupBox, QLabel,
    QPushButton, QLineEdit, QFileDialog, QMessageBox, QListWidget, QListWidgetItem
)
from PyQt6.QtCore import Qt
from pathlib import Path
from datetime import datetime
import shutil
import os

from app.db.backup import BackupManager
from app.security.auth import SecurityModule
from app.domain.services import AppSettingsService


class SettingsTab(QWidget):
    """Tab for application settings and database management."""
    
    def __init__(self, db_connection, db_path: str, parent=None):
        super().__init__(parent)
        self.db = db_connection
        self.db_path = db_path
        self.backup_manager = BackupManager(db_path)
        self.security = SecurityModule(db_connection)
        self.settings_service = AppSettingsService(db_connection)
        
        self._init_ui()
        self._load_settings()
        self._load_backups()
    
    def _init_ui(self):
        layout = QVBoxLayout(self)
        layout.setContentsMargins(10, 10, 10, 10)
        
        # Database settings
        db_group = QGroupBox("База данных")
        db_layout = QVBoxLayout()
        
        # DB path
        db_path_layout = QHBoxLayout()
        self.db_path_input = QLineEdit()
        self.db_path_input.setReadOnly(True)
        db_path_layout.addWidget(QLabel("Путь к БД:"))
        db_path_layout.addWidget(self.db_path_input, 1)
        
        self.browse_db_button = QPushButton("Обзор...")
        self.browse_db_button.clicked.connect(self._on_browse_db)
        db_path_layout.addWidget(self.browse_db_button)
        
        db_layout.addLayout(db_path_layout)
        
        # Base currency
        currency_layout = QHBoxLayout()
        self.currency_input = QLineEdit("RUB")
        self.currency_input.setMaxLength(3)
        currency_layout.addWidget(QLabel("Базовая валюта:"))
        currency_layout.addWidget(self.currency_input)
        currency_layout.addStretch()
        db_layout.addLayout(currency_layout)
        
        # Save currency button
        self.save_currency_button = QPushButton("Сохранить валюту")
        self.save_currency_button.clicked.connect(self._on_save_currency)
        db_layout.addWidget(self.save_currency_button)
        
        db_group.setLayout(db_layout)
        layout.addWidget(db_group)
        
        # Security settings
        security_group = QGroupBox("Безопасность")
        security_layout = QVBoxLayout()
        
        self.change_pin_button = QPushButton("🔑 Сменить ПИН/пароль")
        self.change_pin_button.clicked.connect(self._on_change_pin)
        security_layout.addWidget(self.change_pin_button)
        
        security_group.setLayout(security_layout)
        layout.addWidget(security_group)
        
        # Backup and restore
        backup_group = QGroupBox("Резервные копии и откат")
        backup_layout = QVBoxLayout()
        
        # Create backup button
        self.create_backup_button = QPushButton("💾 Создать бэкап")
        self.create_backup_button.clicked.connect(self._on_create_backup)
        backup_layout.addWidget(self.create_backup_button)
        
        # Backups list
        backup_layout.addWidget(QLabel("Доступные резервные копии:"))
        self.backup_list = QListWidget()
        self.backup_list.setMaximumHeight(200)
        backup_layout.addWidget(self.backup_list)
        
        # Restore button
        self.restore_button = QPushButton("⏮️ Восстановить из бэкапа")
        self.restore_button.clicked.connect(self._on_restore)
        backup_layout.addWidget(self.restore_button)
        
        backup_group.setLayout(backup_layout)
        layout.addWidget(backup_group)
        
        layout.addStretch()
    
    def _load_settings(self):
        """Load current settings."""
        self.db_path_input.setText(self.db_path)
        
        base_currency = self.settings_service.get_base_currency()
        self.currency_input.setText(base_currency)
    
    def _load_backups(self):
        """Load list of available backups."""
        self.backup_list.clear()
        
        backup_dir = Path(self.db_path).parent / "backup"
        
        if not backup_dir.exists():
            return
        
        backup_files = sorted(
            backup_dir.glob("kaznachei_backup_*.db"),
            key=lambda x: x.name,
            reverse=True
        )
        
        for backup_file in backup_files[:20]:  # Show last 20
            # Extract timestamp from filename
            try:
                parts = backup_file.stem.split('_')
                if len(parts) >= 4:
                    date_part = parts[2]  # YYYYMMDD
                    time_part = parts[3]  # HHMMSS
                    version_part = parts[4] if len(parts) > 4 else "?"
                    
                    display_name = f"{date_part[:4]}-{date_part[4:6]}-{date_part[6:8]} {time_part[:2]}:{time_part[2:4]}:{time_part[4:6]} (v{version_part})"
                else:
                    display_name = backup_file.name
            except:
                display_name = backup_file.name
            
            item = QListWidgetItem(display_name)
            item.setData(Qt.ItemDataRole.UserRole, str(backup_file))
            self.backup_list.addItem(item)
    
    def _on_browse_db(self):
        """Browse for database file."""
        file_path, _ = QFileDialog.getOpenFileName(
            self,
            "Выберите файл базы данных",
            str(Path(self.db_path).parent),
            "SQLite DB (*.db);;All Files (*)"
        )
        
        if file_path:
            # Just display the path - actual switching requires restart
            QMessageBox.information(
                self,
                "Путь изменён",
                f"Путь к БД: {file_path}\n\n"
                f"Для применения изменений необходимо перезапустить приложение "
                f"и скопировать файл БД в нужное место."
            )
            self.db_path_input.setText(file_path)
    
    def _on_save_currency(self):
        """Save base currency setting."""
        currency = self.currency_input.text().strip().upper()
        
        if len(currency) != 3:
            QMessageBox.warning(self, "Ошибка", "Валюта должна состоять из 3 букв (например, RUB, USD, EUR).")
            return
        
        self.settings_service.set_base_currency(currency)
        QMessageBox.information(self, "Сохранено", f"Базовая валюта установлена: {currency}")
    
    def _on_change_pin(self):
        """Change PIN/password."""
        from PyQt6.QtWidgets import QDialog, QVBoxLayout, QLabel, QLineEdit, QPushButton, QDialogButtonBox
        
        dialog = QDialog(self)
        dialog.setWindowTitle("Смена ПИН/пароля")
        dialog.setMinimumWidth(300)
        
        layout = QVBoxLayout()
        
        layout.addWidget(QLabel("Текущий ПИН/пароль:"))
        current_pin = QLineEdit()
        current_pin.setEchoMode(QLineEdit.EchoMode.Password)
        layout.addWidget(current_pin)
        
        layout.addWidget(QLabel("Новый ПИН/пароль:"))
        new_pin = QLineEdit()
        new_pin.setEchoMode(QLineEdit.EchoMode.Password)
        layout.addWidget(new_pin)
        
        layout.addWidget(QLabel("Подтвердите новый ПИН/пароль:"))
        confirm_pin = QLineEdit()
        confirm_pin.setEchoMode(QLineEdit.EchoMode.Password)
        layout.addWidget(confirm_pin)
        
        buttons = QDialogButtonBox(
            QDialogButtonBox.StandardButton.Ok | QDialogButtonBox.StandardButton.Cancel
        )
        buttons.accepted.connect(dialog.accept)
        buttons.rejected.connect(dialog.reject)
        layout.addWidget(buttons)
        
        dialog.setLayout(layout)
        
        if dialog.exec() != QDialog.DialogCode.Accepted:
            return
        
        # Verify current PIN
        if not self.security.verify_pin(current_pin.text().strip()):
            QMessageBox.critical(self, "Ошибка", "Неверный текущий ПИН/пароль.")
            return
        
        # Validate new PIN
        new_pin_text = new_pin.text().strip()
        confirm_pin_text = confirm_pin.text().strip()
        
        if new_pin_text != confirm_pin_text:
            QMessageBox.critical(self, "Ошибка", "Новый ПИН/пароль не совпадает с подтверждением.")
            return
        
        # Check format
        is_pin = new_pin_text.isdigit() and 4 <= len(new_pin_text) <= 6
        is_password = len(new_pin_text) >= 8
        
        if not (is_pin or is_password):
            QMessageBox.critical(
                self, "Ошибка",
                "ПИН должен быть 4-6 цифр, пароль — минимум 8 символов."
            )
            return
        
        # Set new PIN
        try:
            self.security.set_pin(new_pin_text)
            QMessageBox.information(self, "Успех", "ПИН/пароль успешно изменён.")
        except Exception as e:
            QMessageBox.critical(self, "Ошибка", f"Не удалось изменить ПИН/пароль: {e}")
    
    def _on_create_backup(self):
        """Create manual backup."""
        try:
            backup_path = self.backup_manager.create_backup()
            self._load_backups()
            QMessageBox.information(
                self,
                "Бэкап создан",
                f"Резервная копия создана:\n{backup_path}"
            )
        except Exception as e:
            QMessageBox.critical(self, "Ошибка", f"Не удалось создать бэкап:\n{e}")
    
    def _on_restore(self):
        """Restore from selected backup."""
        current_item = self.backup_list.currentItem()
        
        if not current_item:
            QMessageBox.warning(self, "Внимание", "Выберите резервную копию для восстановления.")
            return
        
        backup_path = current_item.data(Qt.ItemDataRole.UserRole)
        
        if not backup_path or not Path(backup_path).exists():
            QMessageBox.critical(self, "Ошибка", "Файл резервной копии не найден.")
            return
        
        confirm = QMessageBox.question(
            self,
            "Подтверждение восстановления",
            f"Вы уверены, что хотите восстановить базу данных из:\n{backup_path}\n\n"
            f"ВСЕ изменения после даты этого бэкапа будут ПОТЕРЯНЫ!",
            QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No,
            QMessageBox.StandardButton.No
        )
        
        if confirm != QMessageBox.StandardButton.Yes:
            return
        
        try:
            # Create backup of current DB before restore
            try:
                pre_restore_backup = self.backup_manager.create_backup()
            except:
                pass  # Continue even if pre-restore backup fails
            
            # Restore
            self.backup_manager.restore_from_backup(backup_path)
            
            QMessageBox.information(
                self,
                "Восстановление",
                f"База данных восстановлена из:\n{backup_path}\n\n"
                f"Приложение будет закрыто для применения изменений."
            )
            
            # Request application restart
            self._request_restart()
            
        except Exception as e:
            QMessageBox.critical(self, "Ошибка", f"Не удалось восстановить базу данных:\n{e}")
    
    def _request_restart(self):
        """Request application restart."""
        # This would be handled by the main window
        # For now, just close the window
        from PyQt6.QtWidgets import QApplication
        QApplication.instance().quit()
