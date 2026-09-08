"""
Главное окно приложения с вкладками.
"""

from PyQt6.QtWidgets import (
    QMainWindow,
    QWidget,
    QVBoxLayout,
    QTabWidget,
    QLabel,
    QPushButton,
    QHBoxLayout,
)
from PyQt6.QtCore import Qt
from PyQt6.QtGui import QFont

from app.ui.tabs.operations_tab import OperationsTab
from app.ui.tabs.budgets_tab import BudgetsTab
from app.ui.tabs.templates_tab import TemplatesTab
from app.ui.tabs.settings_tab import SettingsTab


class MainWindow(QMainWindow):
    """Главное окно приложения с вкладками."""

    def __init__(self, parent=None):
        super().__init__(parent)
        self.setWindowTitle("Казначей — Учёт личных финансов")
        self.setMinimumSize(900, 600)

        self._init_ui()

    def _init_ui(self) -> None:
        """Инициализация интерфейса главного окна."""
        # Центральный виджет
        central_widget = QWidget()
        self.setCentralWidget(central_widget)

        layout = QVBoxLayout()
        layout.setContentsMargins(10, 10, 10, 10)
        central_widget.setLayout(layout)

        # Заголовок
        header_layout = QHBoxLayout()

        title_label = QLabel("Казначей")
        title_label.setFont(QFont("Arial", 18, QFont.Weight.Bold))
        header_layout.addWidget(title_label)

        header_layout.addStretch()

        # Кнопка выхода
        logout_button = QPushButton("Выход")
        logout_button.clicked.connect(self._on_logout)
        header_layout.addWidget(logout_button)

        layout.addLayout(header_layout)

        # Вкладки
        self.tabs = QTabWidget()

        # Вкладка "Операции"
        self.operations_tab = OperationsTab()
        self.tabs.addTab(self.operations_tab, "Операции")

        # Вкладка "Бюджеты и категории"
        self.budgets_tab = BudgetsTab()
        self.tabs.addTab(self.budgets_tab, "Бюджеты и категории")

        # Вкладка "Шаблоны"
        self.templates_tab = TemplatesTab()
        self.tabs.addTab(self.templates_tab, "Шаблоны")

        # Вкладка "Настройки"
        self.settings_tab = SettingsTab()
        self.tabs.addTab(self.settings_tab, "Настройки")

        layout.addWidget(self.tabs)

    def _on_logout(self) -> None:
        """Обработчик кнопки выхода (заглушка)."""
        from PyQt6.QtWidgets import QMessageBox

        reply = QMessageBox.question(
            self,
            "Выход",
            "Вы действительно хотите выйти?",
            QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No,
            QMessageBox.StandardButton.No
        )

        if reply == QMessageBox.StandardButton.Yes:
            self.close()

    def get_current_tab_index(self) -> int:
        """Получение индекса текущей вкладки."""
        return self.tabs.currentIndex()

    def set_current_tab_index(self, index: int) -> None:
        """Установка текущей вкладки по индексу."""
        self.tabs.setCurrentIndex(index)
