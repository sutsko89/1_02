"""
Вкладка "Операции" — заглушка.
"""

from PyQt6.QtWidgets import (
    QWidget,
    QVBoxLayout,
    QHBoxLayout,
    QPushButton,
    QLabel,
    QLineEdit,
    QComboBox,
    QTableWidget,
)
from PyQt6.QtCore import Qt


class OperationsTab(QWidget):
    """Вкладка для просмотра и управления операциями."""

    def __init__(self, parent=None):
        super().__init__(parent)
        self._init_ui()

    def _init_ui(self) -> None:
        """Инициализация интерфейса вкладки."""
        layout = QVBoxLayout()
        layout.setContentsMargins(10, 10, 10, 10)

        # Панель фильтров
        filter_layout = QHBoxLayout()

        # Поиск
        self.search_input = QLineEdit()
        self.search_input.setPlaceholderText("Поиск по описанию...")
        filter_layout.addWidget(self.search_input)

        # Тип операции
        self.type_filter = QComboBox()
        self.type_filter.addItem("Все типы", "")
        self.type_filter.addItem("Доходы", "income")
        self.type_filter.addItem("Расходы", "expense")
        filter_layout.addWidget(self.type_filter)

        # Кнопки
        self.add_button = QPushButton("Добавить")
        self.add_button.clicked.connect(self._on_add)
        filter_layout.addWidget(self.add_button)

        self.template_button = QPushButton("По шаблону")
        self.template_button.clicked.connect(self._on_template)
        filter_layout.addWidget(self.template_button)

        self.export_button = QPushButton("Экспорт")
        self.export_button.clicked.connect(self._on_export)
        filter_layout.addWidget(self.export_button)

        layout.addLayout(filter_layout)

        # Таблица операций
        self.table = QTableWidget()
        self.table.setColumnCount(5)
        self.table.setHorizontalHeaderLabels([
            "Дата", "Тип", "Категория", "Сумма", "Комментарий"
        ])
        self.table.setAlternatingRowColors(True)
        self.table.setSelectionBehavior(QTableWidget.SelectionBehavior.SelectRows)
        layout.addWidget(self.table)

        # Сводка за период
        summary_layout = QHBoxLayout()

        self.income_label = QLabel("Доходы: 0.00 ₽")
        self.income_label.setStyleSheet("color: green; font-weight: bold;")
        summary_layout.addWidget(self.income_label)

        self.expense_label = QLabel("Расходы: 0.00 ₽")
        self.expense_label.setStyleSheet("color: red; font-weight: bold;")
        summary_layout.addWidget(self.expense_label)

        self.balance_label = QLabel("Баланс: 0.00 ₽")
        self.balance_label.setStyleSheet("font-weight: bold;")
        summary_layout.addWidget(self.balance_label)

        summary_layout.addStretch()
        layout.addLayout(summary_layout)

        self.setLayout(layout)

    def _on_add(self) -> None:
        """Обработчик кнопки добавления операции (заглушка)."""
        print("Добавление операции...")

    def _on_template(self) -> None:
        """Обработчик кнопки создания операции по шаблону (заглушка)."""
        print("Создание операции по шаблону...")

    def _on_export(self) -> None:
        """Обработчик кнопки экспорта (заглушка)."""
        print("Экспорт операций в CSV...")
