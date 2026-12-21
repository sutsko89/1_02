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
from PyQt6.QtCore import Qt, QTimer
from PyQt6.QtGui import QFont

from datetime import datetime

from app.config import MAX_LOGIN_ATTEMPTS, LOGIN_TIMEOUT_SECONDS
from app.db.database import Database
from app.security.auth import SecurityModule


class LoginDialog(QDialog):
    """Диалоговое окно входа с вводом ПИН-кода/пароля."""

    def __init__(self, db: Database = None, parent=None):
        super().__init__(parent)
        self.db = db or Database()
        self.security = SecurityModule(self.db)
        self.is_first_run = not self.security.pin_exists()
        
        self.setWindowTitle("Казначей — " + ("Создание ПИН" if self.is_first_run else "Вход"))
        # Чуть увеличиваем окно, чтобы текст заголовка не обрезался
        self.setFixedSize(420, 260)
        self.setWindowModality(Qt.WindowModality.ApplicationModal)

        # Счётчик попыток входа и тайм-аут
        self.attempts = 0
        self.max_attempts = MAX_LOGIN_ATTEMPTS
        self.lock_timer = QTimer(self)
        self.lock_timer.setSingleShot(True)
        self.lock_timer.timeout.connect(self._on_timeout_end)

        self._init_ui()

    def _init_ui(self) -> None:
        """Инициализация интерфейса."""
        layout = QVBoxLayout()
        layout.setSpacing(15)
        layout.setContentsMargins(30, 20, 30, 20)

        # Заголовок
        title_label = QLabel(
            "Первый запуск! Создайте ПИН-код" if self.is_first_run else "Введите ПИН-код или пароль"
        )
        title_label.setFont(QFont("Segoe UI", 14, QFont.Weight.Bold))
        title_label.setAlignment(Qt.AlignmentFlag.AlignCenter)
        layout.addWidget(title_label)

        # Подсказка
        hint_text = "ПИН: 4-6 цифр\nПароль: от 8 символов (буквы + цифры)"
        hint_label = QLabel(hint_text)
        hint_label.setAlignment(Qt.AlignmentFlag.AlignCenter)
        hint_label.setStyleSheet("color: #555; font-size: 11px;")
        layout.addWidget(hint_label)

        # Поле ввода ПИН/пароля
        self.pin_input = QLineEdit()
        self.pin_input.setPlaceholderText("Введите ПИН-код или пароль")
        self.pin_input.setEchoMode(QLineEdit.EchoMode.Password)
        self.pin_input.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self.pin_input.setFont(QFont("Segoe UI", 16))
        self.pin_input.setMaxLength(64)
        self.pin_input.setMinimumHeight(40)
        layout.addWidget(self.pin_input)

        # Поле подтверждения (только при первом запуске)
        if self.is_first_run:
            self.confirm_input = QLineEdit()
            self.confirm_input.setPlaceholderText("Подтвердите ПИН-код или пароль")
            self.confirm_input.setEchoMode(QLineEdit.EchoMode.Password)
            self.confirm_input.setAlignment(Qt.AlignmentFlag.AlignCenter)
            self.confirm_input.setFont(QFont("Segoe UI", 16))
            self.confirm_input.setMaxLength(64)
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

    def _handle_failed_attempt(self, message: str) -> None:
        """Общая обработка неудачной попытки входа."""
        self.attempts += 1
        self.status_label.setText(f"{message} Попытка {self.attempts}/{self.max_attempts}.")

        if self.attempts >= self.max_attempts:
            # Запускаем тайм-аут согласно спецификации (30–60 секунд, у нас из config)
            self._start_timeout()

    def _start_timeout(self) -> None:
        """Блокировка ввода на время тайм-аута."""
        # Отключаем элементы ввода
        self.pin_input.setEnabled(False)
        if self.is_first_run:
            self.confirm_input.setEnabled(False)
        self.login_button.setEnabled(False)
        if hasattr(self, "reset_button"):
            self.reset_button.setEnabled(False)

        self.status_label.setText(
            f"Превышено количество попыток. Ввод заблокирован на {LOGIN_TIMEOUT_SECONDS} секунд."
        )

        # Запускаем таймер
        self.lock_timer.start(int(LOGIN_TIMEOUT_SECONDS * 1000))

    def _on_timeout_end(self) -> None:
        """Разблокировка ввода после тайм-аута."""
        self.attempts = 0
        self.pin_input.setEnabled(True)
        if self.is_first_run:
            self.confirm_input.setEnabled(True)
        self.login_button.setEnabled(True)
        if hasattr(self, "reset_button"):
            self.reset_button.setEnabled(True)
        self.status_label.setText("Попробуйте снова.")
        self.pin_input.clear()
        if self.is_first_run:
            self.confirm_input.clear()
        self.pin_input.setFocus()

    def _on_login(self) -> None:
        """Обработчик кнопки входа с проверкой/созданием ПИН/пароля."""
        # Если сейчас идёт тайм-аут — игнорируем попытки
        if self.lock_timer.isActive():
            return

        pin = self.pin_input.text().strip()

        if not pin:
            self.status_label.setText("Введите ПИН-код или пароль")
            return

        # Валидация ПИН (4-6 цифр) или пароля (минимум 8 символов)
        is_valid_pin = pin.isdigit() and 4 <= len(pin) <= 6
        is_valid_password = len(pin) >= 8
        
        if not (is_valid_pin or is_valid_password):
            self._handle_failed_attempt("Неверный формат.")
            return

        if self.is_first_run:
            # Режим создания ПИН/пароля: нужно подтверждение
            confirm = self.confirm_input.text().strip()
            
            if pin != confirm:
                self.status_label.setText("ПИН/пароль не совпадают!")
                self.confirm_input.clear()
                self.confirm_input.setFocus()
                return
            
            # Создаём ПИН/пароль через SecurityModule
            try:
                self.security.set_pin(pin)
                self.accept()
            except Exception as e:
                self.status_label.setText(f"Ошибка создания ПИН/пароля: {str(e)}")
        else:
            # Режим входа: проверка ПИН/пароля
            try:
                if self.security.verify_pin(pin):
                    self.accept()
                else:
                    self._handle_failed_attempt("Неверный ПИН/пароль.")
            except Exception as e:
                self.status_label.setText(f"Ошибка проверки: {str(e)}")

    def _on_reset(self) -> None:
        """Обработчик кнопки сброса ПИН с созданием новой пустой БД и переименованием старой."""
        reply = QMessageBox.question(
            self,
            "Сброс ПИН",
            "ВНИМАНИЕ! Вы уверены?\n\nСброс ПИН-кода создаст новую пустую базу."
            " Все текущие данные будут недоступны, но будут сохранены в резервной копии.",
            QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No,
            QMessageBox.StandardButton.No
        )

        if reply == QMessageBox.StandardButton.Yes:
            try:
                # Создаём бэкап перед любыми изменениями
                from app.db.backup import BackupManager
                backup_manager = BackupManager(self.db)
                backup_manager.create_backup("before_pin_reset")

                # Переименовываем текущую БД в *_old_<timestamp>.db
                if self.db.db_path.exists():
                    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
                    old_name = self.db.db_path.with_name(
                        f"{self.db.db_path.stem}_old_{timestamp}.db"
                    )
                    self.db.db_path.rename(old_name)

                # Пересоздаём БД с миграциями
                from app.db.migrations import MigrationManager
                db_new = Database()
                db_new.ensure_dirs()
                mm = MigrationManager(db_new)
                mm.apply_all_migrations()

                # Сбрасываем флаг первого запуска
                self.db = db_new
                self.security = SecurityModule(self.db)
                self.is_first_run = True
                self.setWindowTitle("Казначей — Создание ПИН")
                self.status_label.setText("База данных сброшена. Создайте новый ПИН/пароль.")
                self.pin_input.clear()
                if hasattr(self, "confirm_input"):
                    self.confirm_input.clear()
                self.pin_input.setFocus()
                
            except Exception as e:
                QMessageBox.critical(
                    self,
                    "Ошибка сброса ПИН",
                    f"Не удалось сбросить базу данных:\n{str(e)}"
                )

    def get_pin(self) -> str:
        """Получение введённого ПИН-кода/пароля."""
        return self.pin_input.text().strip()
