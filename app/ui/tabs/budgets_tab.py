"""
Вкладка "Бюджеты и категории" — реализация UI работы с лимитами по категориям.
"""

from datetime import datetime
from typing import Optional

from PyQt6.QtWidgets import (
    QWidget,
    QVBoxLayout,
    QHBoxLayout,
    QPushButton,
    QLabel,
    QTableWidget,
    QTableWidgetItem,
    QProgressBar,
    QComboBox,
    QMessageBox,
    QDialog,
)
from PyQt6.QtCore import Qt

from app.domain.services import BudgetService, CategoryService
from app.domain.exceptions import CategoryHasTransactionsError, ValidationError
from app.db.database import Database
from app.ui.dialogs.category_dialog import CategoryDialog


class BudgetsTab(QWidget):
    """Вкладка для управления бюджетами и категориями расходов."""

    def __init__(self, db: Database | None = None, parent=None):
        super().__init__(parent)
        self.db = db or Database()
        self.budget_service = BudgetService(self.db)
        self.category_service = CategoryService(self.db)
        self._init_ui()
        self._reload_table()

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

        # Выбор месяца
        month_layout = QHBoxLayout()
        month_layout.addWidget(QLabel("Месяц:"))

        self.month_combo = QComboBox()
        self._fill_months()
        self.month_combo.currentIndexChanged.connect(self._reload_table)
        month_layout.addWidget(self.month_combo)
        month_layout.addStretch()
        layout.addLayout(month_layout)

        # Таблица категорий с прогресс-барами
        self.table = QTableWidget()
        self.table.setColumnCount(5)
        self.table.setHorizontalHeaderLabels(
            ["Категория", "Тип", "Потрачено", "Лимит", "Прогресс"]
        )
        self.table.setAlternatingRowColors(True)
        self.table.horizontalHeader().setStretchLastSection(True)
        layout.addWidget(self.table)

        self.setLayout(layout)

    def _fill_months(self) -> None:
        """Заполнить комбобокс последними 12 месяцами."""
        self.month_combo.clear()
        now = datetime.now()
        for i in range(12):
            month = now.month - i
            year = now.year
            while month <= 0:
                month += 12
                year -= 1
            month_str = f"{year}-{month:02d}"
            self.month_combo.addItem(month_str)

        # Установить текущий месяц
        self.month_combo.setCurrentIndex(0)

    def _reload_table(self) -> None:
        """Перезагрузить таблицу бюджетов для выбранного месяца."""
        month = self.month_combo.currentText() or datetime.now().strftime("%Y-%m")

        try:
            budgets = self.budget_service.get_budgets_summary(month)
        except ValidationError as e:
            QMessageBox.warning(self, "Ошибка", str(e))
            return
        except Exception as e:
            QMessageBox.critical(self, "Ошибка", f"Не удалось загрузить сводку бюджетов: {e}")
            return

        self.table.clearContents()
        self.table.setRowCount(len(budgets))

        for row_idx, b in enumerate(budgets):
            # Имя категории с привязкой ID в UserRole
            name_item = QTableWidgetItem(b["name"])
            name_item.setData(Qt.ItemDataRole.UserRole, b["category_id"]) 
            self.table.setItem(row_idx, 0, name_item)

            # Тип операции
            type_item = QTableWidgetItem("Расход")
            self.table.setItem(row_idx, 1, type_item)

            # Потрачено
            spent_item = QTableWidgetItem(f"{b['spent']:.2f}")
            self.table.setItem(row_idx, 2, spent_item)

            # Лимит
            if b["limit"] <= 0:
                limit_text = "Без лимита"
            else:
                limit_text = f"{b['limit']:.2f}"
            limit_item = QTableWidgetItem(limit_text)
            self.table.setItem(row_idx, 3, limit_item)

            # Прогресс
            progress = QProgressBar()
            if b["limit"] <= 0:
                progress.setMinimum(0)
                progress.setMaximum(1)
                progress.setValue(0)
                progress.setFormat("Без лимита")
            else:
                progress.setMinimum(0)
                progress.setMaximum(100)
                progress.setValue(int(b["percent"]))
                progress.setFormat(f"{b['percent']:.1f}%")

            if b["is_over_limit"]:
                progress.setStyleSheet(
                    "QProgressBar::chunk { background-color: #d9534f; }"
                )
                # Подсветка строки
                for col in range(4):
                    item = self.table.item(row_idx, col)
                    if item is not None:
                        item.setBackground(Qt.red)

            self.table.setCellWidget(row_idx, 4, progress)

    def _get_selected_category_id(self) -> Optional[int]:
        """Получить ID выбранной категории из таблицы."""
        row = self.table.currentRow()
        if row < 0:
            QMessageBox.warning(self, "Выбор", "Сначала выберите категорию в таблице.")
            return None
        item = self.table.item(row, 0)
        if item is None:
            QMessageBox.warning(self, "Выбор", "Не удалось определить выбранную категорию.")
            return None
        cat_id = item.data(Qt.ItemDataRole.UserRole)
        return int(cat_id) if cat_id is not None else None

    def _on_add(self) -> None:
        """Обработчик кнопки добавления категории."""
        dialog = CategoryDialog(self.db, parent=self)
        if dialog.exec() == QDialog.DialogCode.Accepted:
            self._reload_table()

    def _on_edit(self) -> None:
        """Обработчик кнопки редактирования категории."""
        category_id = self._get_selected_category_id()
        if category_id is None:
            return

        try:
            category = self.category_service.get_category_by_id(category_id)
        except Exception as e:
            QMessageBox.critical(self, "Ошибка", f"Не удалось получить категорию: {e}")
            return

        dialog = CategoryDialog(self.db, category=category, parent=self)
        if dialog.exec() == QDialog.DialogCode.Accepted:
            self._reload_table()

    def _on_delete(self) -> None:
        """Обработчик кнопки удаления категории."""
        category_id = self._get_selected_category_id()
        if category_id is None:
            return

        try:
            # Сначала пытаемся удалить без force
            self.category_service.delete_category(category_id)
            self._reload_table()
        except CategoryHasTransactionsError as e:
            # Предупреждаем пользователя и предлагаем принудительное удаление
            reply = QMessageBox.question(
                self,
                "Удаление категории",
                f"{e}\n\nПринудительно удалить категорию вместе с её операциями?",
                QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No,
            )
            if reply == QMessageBox.StandardButton.Yes:
                try:
                    self.category_service.delete_category(category_id, force=True)
                    self._reload_table()
                except Exception as ex:
                    QMessageBox.critical(
                        self, "Ошибка", f"Не удалось принудительно удалить категорию: {ex}"
                    )
        except Exception as e:
            QMessageBox.critical(self, "Ошибка", f"Не удалось удалить категорию: {e}")

    def _on_deactivate(self) -> None:
        """Обработчик кнопки деактивации категории."""
        category_id = self._get_selected_category_id()
        if category_id is None:
            return

        try:
            self.category_service.update_category(category_id, is_active=False)
            self._reload_table()
        except Exception as e:
            QMessageBox.critical(self, "Ошибка", f"Не удалось деактивировать категорию: {e}")
