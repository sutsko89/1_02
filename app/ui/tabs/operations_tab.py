"""
Вкладка "Операции" — просмотр и управление операциями.
Интегрирована с TransactionService и BalanceService из доменного слоя.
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
    QTableWidgetItem,
    QAbstractItemView,
    QMessageBox,
    QDateEdit,
)
from PyQt6.QtCore import Qt, QDate
from PyQt6.QtGui import QColor

from datetime import datetime
from typing import Optional, TYPE_CHECKING

from app.domain.services import TransactionService, BalanceService, CategoryService
from app.domain.validators import ValidationError
from app.domain.models import Transaction

if TYPE_CHECKING:
    from app.db.database import Database


class OperationsTab(QWidget):
    """Вкладка для просмотра и управления операциями."""

    def __init__(self, db: 'Database', parent=None):
        super().__init__(parent)
        self.db = db
        self.transaction_service = TransactionService(db)
        self.balance_service = BalanceService(db)
        self.category_service = CategoryService(db)
        
        self._current_filters = {}
        self._init_ui()
        self._load_data()

    def _init_ui(self) -> None:
        """Инициализация интерфейса вкладки."""
        layout = QVBoxLayout()
        layout.setContentsMargins(10, 10, 10, 10)

        # Панель фильтров
        filter_layout = QHBoxLayout()

        # Поиск
        self.search_input = QLineEdit()
        self.search_input.setPlaceholderText("Поиск по описанию...")
        self.search_input.textChanged.connect(self._on_search_changed)
        filter_layout.addWidget(self.search_input)

        # Тип операции
        self.type_filter = QComboBox()
        self.type_filter.addItem("Все типы", "")
        self.type_filter.addItem("Доходы", "income")
        self.type_filter.addItem("Расходы", "expense")
        self.type_filter.currentIndexChanged.connect(self._on_filter_changed)
        filter_layout.addWidget(self.type_filter)

        # Категория
        self.category_filter = QComboBox()
        self.category_filter.addItem("Все категории", None)
        self._load_categories()
        self.category_filter.currentIndexChanged.connect(self._on_filter_changed)
        filter_layout.addWidget(self.category_filter)

        # Дата от
        self.date_from = QDateEdit()
        self.date_from.setDate(QDate.currentDate().addMonths(-1))
        self.date_from.setCalendarPopup(True)
        self.date_from.dateChanged.connect(self._on_filter_changed)
        filter_layout.addWidget(QLabel("С:"))
        filter_layout.addWidget(self.date_from)

        # Дата до
        self.date_to = QDateEdit()
        self.date_to.setDate(QDate.currentDate())
        self.date_to.setCalendarPopup(True)
        self.date_to.dateChanged.connect(self._on_filter_changed)
        filter_layout.addWidget(QLabel("По:"))
        filter_layout.addWidget(self.date_to)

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
        self.table.setColumnCount(6)
        self.table.setHorizontalHeaderLabels([
            "Дата", "Тип", "Категория", "Сумма", "Валюта", "Комментарий"
        ])
        self.table.setAlternatingRowColors(True)
        self.table.setSelectionBehavior(QAbstractItemView.SelectionBehavior.SelectRows)
        self.table.setEditTriggers(QAbstractItemView.EditTrigger.NoEditTriggers)
        self.table.horizontalHeader().setStretchLastSection(True)
        self.table.doubleClicked.connect(self._on_edit)
        layout.addWidget(self.table)

        # Контекстное меню для удаления
        self.table.setContextMenuPolicy(Qt.ContextMenuPolicy.CustomContextMenu)
        self.table.customContextMenuRequested.connect(self._show_context_menu)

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

    def _load_categories(self) -> None:
        """Загрузка списка категорий в фильтр."""
        try:
            categories = self.category_service.get_categories(active_only=True)
            for cat in categories:
                self.category_filter.addItem(cat.name, cat.id)
        except Exception as e:
            print(f"Ошибка загрузки категорий: {e}")

    def _load_data(self) -> None:
        """Загрузка операций из БД с применением фильтров."""
        self.table.setRowCount(0)
        
        try:
            transactions = self.transaction_service.get_transactions(self._current_filters)
            
            for row, trans in enumerate(transactions):
                self.table.insertRow(row)
                
                # Дата
                date_item = QTableWidgetItem(trans.date)
                date_item.setData(Qt.ItemDataRole.UserRole, trans.id)
                self.table.setItem(row, 0, date_item)
                
                # Тип
                type_text = "Доход" if trans.type == "income" else "Расход"
                type_item = QTableWidgetItem(type_text)
                if trans.type == "income":
                    type_item.setForeground(QColor("green"))
                else:
                    type_item.setForeground(QColor("red"))
                self.table.setItem(row, 1, type_item)
                
                # Категория
                category = self.category_service.get_category_by_id(trans.category_id)
                cat_item = QTableWidgetItem(category.name)
                self.table.setItem(row, 2, cat_item)
                
                # Сумма
                amount_item = QTableWidgetItem(f"{trans.amount:,.2f}")
                amount_item.setTextAlignment(Qt.AlignmentFlag.AlignRight | Qt.AlignmentFlag.AlignVCenter)
                self.table.setItem(row, 3, amount_item)
                
                # Валюта
                currency_item = QTableWidgetItem(trans.currency or "RUB")
                self.table.setItem(row, 4, currency_item)
                
                # Комментарий
                desc_item = QTableWidgetItem(trans.description or "")
                self.table.setItem(row, 5, desc_item)
            
            self._update_summary()
            
        except Exception as e:
            QMessageBox.critical(self, "Ошибка", f"Не удалось загрузить операции: {e}")

    def _update_summary(self) -> None:
        """Обновление сводки за период."""
        try:
            result = self.balance_service.calculate_balance(
                date_from=self._current_filters.get("date_from"),
                date_to=self._current_filters.get("date_to"),
            )
            
            self.income_label.setText(f"Доходы: {result['income']:,.2f} ₽")
            self.expense_label.setText(f"Расходы: {result['expense']:,.2f} ₽")
            self.balance_label.setText(f"Баланс: {result['balance']:,.2f} ₽")
        except Exception as e:
            print(f"Ошибка расчёта сводки: {e}")

    def _apply_filters(self) -> None:
        """Применение текущих фильтров."""
        self._current_filters = {}
        
        # Тип
        type_val = self.type_filter.currentData()
        if type_val:
            self._current_filters["type"] = type_val
        
        # Категория
        cat_id = self.category_filter.currentData()
        if cat_id is not None:
            self._current_filters["category_id"] = cat_id
        
        # Даты
        date_from = self.date_from.date().toString("yyyy-MM-dd")
        date_to = self.date_to.date().toString("yyyy-MM-dd")
        self._current_filters["date_from"] = date_from
        self._current_filters["date_to"] = date_to
        
        self._load_data()

    def _on_search_changed(self, text: str) -> None:
        """Обработчик изменения поискового запроса."""
        if text:
            self._current_filters["search"] = text
        elif "search" in self._current_filters:
            del self._current_filters["search"]
        self._load_data()

    def _on_filter_changed(self) -> None:
        """Обработчик изменения фильтров."""
        self._apply_filters()

    def _on_add(self) -> None:
        """Обработчик кнопки добавления операции: добавляет строку в БД и обновляет таблицу."""
        # Пример: создаём простую операцию расхода "Продукты" на текущую дату
        try:
            # Находим/создаём категорию "Продукты" расходов
            categories = self.category_service.get_categories(type="expense", active_only=True)
            category = next((c for c in categories if c.name == "Продукты"), None)
            if category is None:
                category = self.category_service.create_category("Продукты", "expense", 0.0)

            # Создаём операцию расхода 100 RUB на сегодня
            today = datetime.now().strftime("%Y-%m-%d")
            self.transaction_service.create_transaction(
                type="expense",
                category_id=category.id,
                amount=100.0,
                date=today,
                description="Тестовая операция",
                currency="RUB",
                is_template=False,
            )
            
            self._load_data()
            QMessageBox.information(
                self,
                "Операция добавлена",
                "Создана тестовая операция расхода 100.00 ₽ по категории 'Продукты'."
            )
        except ValidationError as e:
            QMessageBox.warning(self, "Ошибка валидации", str(e))
        except Exception as e:
            QMessageBox.critical(self, "Ошибка", f"Не удалось добавить операцию: {e}")

    def _on_template(self) -> None:
        """Обработчик кнопки создания операции по шаблону."""
        QMessageBox.information(self, "Шаблон", "Диалог выбора шаблона будет реализован на следующем этапе.")

    def _on_export(self) -> None:
        """Обработчик кнопки экспорта."""
        QMessageBox.information(self, "Экспорт", "Функция экспорта в CSV будет реализована на следующем этапе.")

    def _on_edit(self, index) -> None:
        """Обработчик двойного клика для редактирования."""
        row = index.row()
        trans_id = self.table.item(row, 0).data(Qt.ItemDataRole.UserRole)
        QMessageBox.information(self, "Редактирование", f"Редактирование операции #{trans_id} будет реализовано на следующем этапе.")

    def _show_context_menu(self, pos):
        """Контекстное меню для удаления операции."""
        row = self.table.rowAt(pos.y())
        if row < 0:
            return
        
        trans_id = self.table.item(row, 0).data(Qt.ItemDataRole.UserRole)
        
        reply = QMessageBox.question(
            self,
            "Удаление операции",
            f"Вы уверены, что хотите удалить операцию #{trans_id}?",
            QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No,
            QMessageBox.StandardButton.No
        )
        
        if reply == QMessageBox.StandardButton.Yes:
            try:
                self.transaction_service.delete_transaction(trans_id)
                self._load_data()
                QMessageBox.information(self, "Успешно", "Операция удалена.")
            except Exception as e:
                QMessageBox.critical(self, "Ошибка", f"Не удалось удалить операцию: {e}")
