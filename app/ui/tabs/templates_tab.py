"""
Вкладка "Шаблоны" — базовая реализация.
"""

from PyQt6.QtWidgets import (
    QWidget,
    QVBoxLayout,
    QHBoxLayout,
    QPushButton,
    QTableWidget,
)

from app.db.database import Database
from app.domain.services import TransactionService


class TemplatesTab(QWidget):
    """Вкладка для управления шаблонами операций.

    Пока использует базовый интерфейс, но уже принимает db,
    чтобы работать с TransactionService и избежать ошибок
    при передаче db из MainWindow.
    """

    def __init__(self, db: Database | None = None, parent=None):
        super().__init__(parent)
        self.db = db or Database()
        self.transaction_service = TransactionService(self.db)
        self._init_ui()

    def _init_ui(self) -> None:
        """Инициализация интерфейса вкладки."""
        layout = QVBoxLayout()
        layout.setContentsMargins(10, 10, 10, 10)

        # Панель инструментов
        toolbar_layout = QHBoxLayout()

        self.add_button = QPushButton("Добавить шаблон")
        self.add_button.clicked.connect(self._on_add)
        toolbar_layout.addWidget(self.add_button)

        self.edit_button = QPushButton("Редактировать")
        self.edit_button.clicked.connect(self._on_edit)
        toolbar_layout.addWidget(self.edit_button)

        self.delete_button = QPushButton("Удалить")
        self.delete_button.clicked.connect(self._on_delete)
        toolbar_layout.addWidget(self.delete_button)

        toolbar_layout.addStretch()
        layout.addLayout(toolbar_layout)

        # Таблица шаблонов
        self.table = QTableWidget()
        self.table.setColumnCount(4)
        self.table.setHorizontalHeaderLabels([
            "Категория", "Тип", "Сумма", "Описание"
        ])
        self.table.setAlternatingRowColors(True)
        self.table.setSelectionBehavior(QTableWidget.SelectionBehavior.SelectRows)
        layout.addWidget(self.table)

        self.setLayout(layout)

    def _on_add(self) -> None:
        """Обработчик кнопки добавления шаблона (заглушка)."""
        print("Добавление шаблона...")

    def _on_edit(self) -> None:
        """Обработчик кнопки редактирования шаблона (заглушка)."""
        print("Редактирование шаблона...")

    def _on_delete(self) -> None:
        """Обработчик кнопки удаления шаблона (заглушка)."""
        print("Удаление шаблона...")
