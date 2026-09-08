"""
Диалог входа в приложение.
"""

from PyQt6.QtWidgets import (
    QDialog,
    QVBoxLayout,
    QHBoxLayout,
    QLabel,
    QLineEdit,
    QPushButton,
    QMessageBox,
)
from PyQt6.QtCore import Qt
from PyQt6.QtGui import QFont

from app.db.database import Database
from app.security.auth import SecurityModule


class LoginDialog(QDialog):
    """Диалоговое окно входа с вводом ПИН-кода."""

    def __init__(self, db: Database = None, parent=None):
        super().__init__(parent)
        self.db = db or Database()
        self.security = SecurityModule(self.db)
        self.is_first_run = not self.security.pin_exists()
        
        self.setWindowTitle("Казначей — " + ("Создание ПИН" if self.is_first_run else "Вход"))
        self.setFixedSize(350, 250)
        self.setWindowModality(Qt.WindowModality.ApplicationModal)

        # Счётчик попыток входа
        self.attempts = 0
        self.max_attempts = 3

        self._init_ui()

    def _init_ui(self) -> None:
        """Инициализация интерфейса."""
        layout = QVBoxLayout()
        layout.setSpacing(15)
        layout.setContentsMargins(30, 30, 30, 30)

        # Заголовок
        title_label = QLabel("Первый запуск! Создайте ПИН-код" if self.is_first_run else "Введите ПИН-код")
        title_label.setFont(QFont("Segoe UI", 16, QFont.Weight.Bold))
        title_label.setAlignment(Qt.AlignmentFlag.AlignCenter)
        layout.addWidget(title_label)

        # Подсказка
        hint_text = "ПИН: 4-6 цифр\nПароль: от 8 символов (буквы + цифры)"
        hint_label = QLabel(hint_text)
        hint_label.setAlignment(Qt.AlignmentFlag.AlignCenter)
        hint_label.setStyleSheet("color: #555; font-size: 11px;")
        layout.addWidget(hint_label)

        # Поле ввода ПИН
        self.pin_input = QLineEdit()
        self.pin_input.setPlaceholderText("Введите ПИН-код")
        self.pin_input.setEchoMode(QLineEdit.EchoMode.Password)
        self.pin_input.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self.pin_input.setFont(QFont("Segoe UI", 18))
        self.pin_input.setMaxLength(20)
        self.pin_input.setMinimumHeight(40)
        layout.addWidget(self.pin_input)

        # Поле подтверждения (только при первом запуске)
        if self.is_first_run:
            self.confirm_input = QLineEdit()
            self.confirm_input.setPlaceholderText("Подтвердите ПИН-код")
            self.confirm_input.setEchoMode(QLineEdit.EchoMode.Password)
            self.confirm_input.setAlignment(Qt.AlignmentFlag.AlignCenter)
            self.confirm_input.setFont(QFont("Segoe UI", 18))
            self.confirm_input.setMaxLength(20)
            self.confirm_input.setMinimumHeight(40)
            layout.addWidget(self.confirm_input)

        # Кнопки
        button_layout = QHBoxLayout()
        button_layout.setSpacing(10)

        self.login_button = QPushButton("Создать ПИН" if self.is_first_run else "Войти")
        self.login_button.clicked.connect(self._on_login)
        self.login_button.setDefault(True)
        self.login_button.setMinimumHeight(35)
        self.login_button.setStyleSheet("""
            QPushButton {
                background-color: #4CAF50;
                color: white;
                border: none;
                border-radius: 4px;
                font-size: 14px;
                font-weight: bold;
            }
            QPushButton:hover {
                background-color: #45a049;
            }
            QPushButton:pressed {
                background-color: #3d8b40;
            }
        """)
        button_layout.addWidget(self.login_button)

        if not self.is_first_run:
            self.reset_button = QPushButton("Сбросить ПИН")
            self.reset_button.clicked.connect(self._on_reset)
            self.reset_button.setMinimumHeight(35)
            self.reset_button.setStyleSheet("""
                QPushButton {
                    background-color: #f44336;
                    color: white;
                    border: none;
                    border-radius: 4px;
                    font-size: 12px;
                }
                QPushButton:hover {
                    background-color: #da190b;
                }
            """)
            button_layout.addWidget(self.reset_button)

        layout.addLayout(button_layout)

        # Статус
        self.status_label = QLabel("")
        self.status_label.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self.status_label.setStyleSheet("color: #d32f2f; font-size: 12px; font-weight: bold;")
        self.status_label.setWordWrap(True)
        layout.addWidget(self.status_label)

        self.setLayout(layout)

        # Фокус на поле ввода
        self.pin_input.setFocus()

        # Обработка Enter
        self.pin_input.returnPressed.connect(self._on_login)
        
        if self.is_first_run:
            self.confirm_input.returnPressed.connect(self._on_login)

    def _on_login(self) -> None:
        """Обработчик кнопки входа с реальной проверкой/созданием ПИН."""
        pin = self.pin_input.text().strip()

        if not pin:
            self.status_label.setText("Введите ПИН-код")
            return

        # Валидация ПИН (4-6 цифр или пароль 8+ символов)
        is_valid_pin = pin.isdigit() and 4 <= len(pin) <= 6
        is_valid_password = len(pin) >= 8
        
        if not (is_valid_pin or is_valid_password):
            self.attempts += 1
            self.status_label.setText(f"Неверный формат. Попытка {self.attempts}/{self.max_attempts}")
            
            if self.attempts >= self.max_attempts:
                QMessageBox.critical(
                    self,
                    "Превышено количество попыток",
                    f"Вы превысили лимит попыток ({self.max_attempts}).\nПриложение будет закрыто."
                )
                self.reject()
            return

        if self.is_first_run:
            # Режим создания ПИН: нужно подтверждение
            confirm = self.confirm_input.text().strip()
            
            if pin != confirm:
                self.status_label.setText("ПИН-коды не совпадают!")
                self.confirm_input.clear()
                self.confirm_input.setFocus()
                return
            
            # Создаём ПИН через SecurityModule
            try:
                self.security.set_pin(pin)
                self.accept()
            except Exception as e:
                self.status_label.setText(f"Ошибка создания ПИН: {str(e)}")
        else:
            # Режим входа: проверка ПИН
            try:
                if self.security.verify_pin(pin):
                    self.accept()
                else:
                    self.attempts += 1
                    self.status_label.setText(f"Неверный ПИН. Попытка {self.attempts}/{self.max_attempts}")
                    
                    if self.attempts >= self.max_attempts:
                        QMessageBox.critical(
                            self,
                            "Превышено количество попыток",
                            f"Вы превысили лимит попыток ({self.max_attempts}).\nПриложение будет закрыто."
                        )
                        self.reject()
            except Exception as e:
                self.status_label.setText(f"Ошибка проверки: {str(e)}")

    def _on_reset(self) -> None:
        """Обработчик кнопки сброса ПИН с реальным удалением БД."""
        reply = QMessageBox.question(
            self,
            "Сброс ПИН",
            "ВНИМАНИЕ! Вы уверены?\n\nВсе данные будут БЕЗВОЗВРАТНО удалены!\nБудет создана новая пустая база данных.",
            QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No,
            QMessageBox.StandardButton.No
        )

        if reply == QMessageBox.StandardButton.Yes:
            # Закрываем БД и удаляем файл
            try:
                self.db.close()
                if self.db.db_path.exists():
                    # Создаём бэкап перед удалением
                    from app.db.backup import BackupManager
                    backup_manager = BackupManager()
                    backup_manager.create_backup("before_pin_reset")
                    self.db.db_path.unlink()
                
                # Пересоздаём БД с миграциями
                from app.db.migrations import MigrationManager
                db_new = Database()
                db_new.ensure_dirs()
                mm = MigrationManager(db_new)
                mm.apply_all_migrations()
                
                # Сбрасываем флаг первого запуска
                self.is_first_run = True
                self.setWindowTitle("Казначей — Создание ПИН")
                self.status_label.setText("База данных сброшена. Создайте новый ПИН.")
                self.pin_input.clear()
                if hasattr(self, 'confirm_input'):
                    self.confirm_input.clear()
                self.pin_input.setFocus()
                
            except Exception as e:
                QMessageBox.critical(
                    self,
                    "Ошибка сброса ПИН",
                    f"Не удалось сбросить базу данных:\n{str(e)}"
                )

    def get_pin(self) -> str:
        """Получение введённого ПИН-кода."""
        return self.pin_input.text().strip()
