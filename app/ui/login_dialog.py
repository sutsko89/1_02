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


class LoginDialog(QDialog):
    """Диалоговое окно входа с вводом ПИН-кода."""

    def __init__(self, parent=None):
        super().__init__(parent)
        self.setWindowTitle("Казначей — Вход")
        self.setFixedSize(300, 200)
        self.setWindowModality(Qt.WindowModality.ApplicationModal)

        # Счётчик попыток входа (заглушка)
        self.attempts = 0
        self.max_attempts = 10

        self._init_ui()

    def _init_ui(self) -> None:
        """Инициализация интерфейса."""
        layout = QVBoxLayout()
        layout.setSpacing(15)
        layout.setContentsMargins(20, 20, 20, 20)

        # Заголовок
        title_label = QLabel("Введите ПИН-код")
        title_label.setFont(QFont("Arial", 14, QFont.Weight.Bold))
        title_label.setAlignment(Qt.AlignmentFlag.AlignCenter)
        layout.addWidget(title_label)

        # Подсказка
        hint_label = QLabel("ПИН: 4-6 цифр\nПароль: от 8 символов")
        hint_label.setAlignment(Qt.AlignmentFlag.AlignCenter)
        hint_label.setStyleSheet("color: gray; font-size: 10px;")
        layout.addWidget(hint_label)

        # Поле ввода ПИН
        self.pin_input = QLineEdit()
        self.pin_input.setPlaceholderText("ПИН-код")
        self.pin_input.setEchoMode(QLineEdit.EchoMode.Password)
        self.pin_input.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self.pin_input.setFont(QFont("Arial", 16))
        self.pin_input.setMaxLength(20)
        layout.addWidget(self.pin_input)

        # Кнопки
        button_layout = QHBoxLayout()

        self.login_button = QPushButton("Войти")
        self.login_button.clicked.connect(self._on_login)
        self.login_button.setDefault(True)
        button_layout.addWidget(self.login_button)

        self.reset_button = QPushButton("Сбросить ПИН")
        self.reset_button.clicked.connect(self._on_reset)
        self.reset_button.setStyleSheet("color: red;")
        button_layout.addWidget(self.reset_button)

        layout.addLayout(button_layout)

        # Статус
        self.status_label = QLabel("")
        self.status_label.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self.status_label.setStyleSheet("color: red;")
        layout.addWidget(self.status_label)

        self.setLayout(layout)

        # Фокус на поле ввода
        self.pin_input.setFocus()

        # Обработка Enter
        self.pin_input.returnPressed.connect(self._on_login)

    def _on_login(self) -> None:
        """Обработчик кнопки входа (заглушка)."""
        pin = self.pin_input.text().strip()

        if not pin:
            self.status_label.setText("Введите ПИН-код")
            return

        # ЗАГЛУШКА: принимаем любой ПИН длиной 4-6 цифр или пароль 8+ символов
        if pin.isdigit() and 4 <= len(pin) <= 6:
            self.accept()
        elif len(pin) >= 8:
            self.accept()
        else:
            self.attempts += 1
            self.status_label.setText(f"Неверный формат. Попытка {self.attempts}/{self.max_attempts}")

            if self.attempts >= self.max_attempts:
                QMessageBox.warning(
                    self,
                    "Превышено количество попыток",
                    f"Вы превысили лимит попыток ({self.max_attempts}).\nПодождите 60 секунд."
                )
                self.pin_input.setEnabled(False)
                self.login_button.setEnabled(False)

    def _on_reset(self) -> None:
        """Обработчик кнопки сброса ПИН (заглушка)."""
        reply = QMessageBox.question(
            self,
            "Сброс ПИН",
            "Вы уверены? Все данные будут удалены и создана новая база данных.",
            QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No,
            QMessageBox.StandardButton.No
        )

        if reply == QMessageBox.StandardButton.Yes:
            # ЗАГЛУШКА: просто закрываем диалог
            self.done(2)  # Код 2 для сброса

    def get_pin(self) -> str:
        """Получение введённого ПИН-кода."""
        return self.pin_input.text().strip()
