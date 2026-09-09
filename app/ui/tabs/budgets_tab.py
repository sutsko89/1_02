"""
Вкладка "Бюджеты и категории" — базовая реализация.
"""

from PyQt6.QtWidgets import (
    QWidget,
    QVBoxLayout,
    QHBoxLayout,
    QPushButton,
    QLabel,
    QTableWidget,
    QTableWidgetItem,
    QProgressBar,
)

from PyQt6.QtCore import Qt

from app.domain.services import BudgetService
from app.db.database import Database


class BudgetsTab(QWidget):
    """Вкладка для управления бюджетами и категориями.

    Пока использует только базовый вывод сводки по бюджетам,
    но уже принимает db, чтобы избежать ошибок и подготовить
    дальнейшую реализацию.
    """

    def __init__(self, db: Database | None = None, parent=None):
        super().__init__(parent)
        self.db = db or Database()
        self.budget_service = BudgetService(self.db)
        self._init_ui()

    def _init_ui(self) -> None:
        """Инициализация интерфейса вкладки."""
        layout = QVBoxLayout()
        layout.setContentsMargins(10, 10, 10, 10)

        # Панель инструментов
        toolbar_layout = QHBoxLayout()

        self.add_button = QPushButton("Добавить категорию")
        self.add_button.clicked.connect(self._on_add)
        toolbar_layout.addWidget(self.add_button)

        self.edit_button = QPushButton("Редактировать")
        self.edit_button.clicked.connect(self._on_edit)
        toolbar_layout.addWidget(self.edit_button)

        self.delete_button = QPushButton("Удалить")
        self.delete_button.clicked.connect(self._on_delete)
        toolbar_layout.addWidget(self.delete_button)

        self.deactivate_button = QPushButton("Деактивировать")
        self.deactivate_button.clicked.connect(self._on_deactivate)
        toolbar_layout.addWidget(self.deactivate_button)

        toolbar_layout.addStretch()
        layout.addLayout(toolbar_layout)

        # Таблица категорий с прогресс-барами
        self.table = QTableWidget()
        self.table.setColumnCount(5)
        self.table.setHorizontalHeaderLabels([
            "Категория", "Тип", "Потрачено", "Лимит", "Прогресс"
        ])
        self.table.setAlternatingRowColors(True)
        self.table.horizontalHeader().setStretchLastSection(True)
        layout.addWidget(self.table)

        # Пока просто пустая таблица; позже сюда
        # будет подгружаться сводка через BudgetService.
        
        self.setLayout(layout)

    def _on_add(self) -> None:
        """Обработчик кнопки добавления категории (заглушка)."""
        print("Добавление категории...")

    def _on_edit(self) -> None:
        """Обработчик кнопки редактирования категории (заглушка)."""
        print("Редактирование категории...")

    def _on_delete(self) -> None:
        """Обработчик кнопки удаления категории (заглушка)."""
        print("Удаление категории...")

    def _on_deactivate(self) -> None:
        """Обработчик кнопки деактивации категории (заглушка)."""
        print("Деактивация категории...")
