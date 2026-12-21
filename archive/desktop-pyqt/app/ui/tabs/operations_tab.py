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
    QFileDialog,
    QDialog,
)
from PyQt6.QtCore import Qt, QDate
from PyQt6.QtGui import QColor

from datetime import datetime
from typing import Optional, TYPE_CHECKING

from app.domain.services import TransactionService, BalanceService, CategoryService
from app.domain.models import Transaction
from app.ui.dialogs import TransactionDialog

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
        layout = QVBoxLayout()
        layout.setContentsMargins(10, 10, 10, 10)

        filter_layout = QHBoxLayout()

        self.search_input = QLineEdit()
        self.search_input.setPlaceholderText("Поиск по описанию...")
        self.search_input.textChanged.connect(self._on_search_changed)
        filter_layout.addWidget(self.search_input)

        self.type_filter = QComboBox()
        self.type_filter.addItem("Все типы", "")
        self.type_filter.addItem("Доходы", "income")
        self.type_filter.addItem("Расходы", "expense")
        self.type_filter.currentIndexChanged.connect(self._on_filter_changed)
        filter_layout.addWidget(self.type_filter)

        self.category_filter = QComboBox()
        self.category_filter.addItem("Все категории", None)
        self._load_categories()
        self.category_filter.currentIndexChanged.connect(self._on_filter_changed)
        filter_layout.addWidget(self.category_filter)

        self.date_from = QDateEdit()
        self.date_from.setDate(QDate.currentDate().addMonths(-1))
        self.date_from.setCalendarPopup(True)
        self.date_from.dateChanged.connect(self._on_filter_changed)
        filter_layout.addWidget(QLabel("С:"))
        filter_layout.addWidget(self.date_from)

        self.date_to = QDateEdit()
        self.date_to.setDate(QDate.currentDate())
        self.date_to.setCalendarPopup(True)
        self.date_to.dateChanged.connect(self._on_filter_changed)
        filter_layout.addWidget(QLabel("По:"))
        filter_layout.addWidget(self.date_to)

        self.add_button = QPushButton("Добавить")
        self.add_button.clicked.connect(self._on_add)
        filter_layout.addWidget(self.add_button)

        self.template_button = QPushButton("По шаблону")
        self.template_button.clicked.connect(self._on_template)
        filter_layout.addWidget(self.template_button)

        self.export_button = QPushButton("Экспорт CSV")
        self.export_button.clicked.connect(self._on_export)
        filter_layout.addWidget(self.export_button)

        layout.addLayout(filter_layout)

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

        self.table.setContextMenuPolicy(Qt.ContextMenuPolicy.CustomContextMenu)
        self.table.customContextMenuRequested.connect(self._show_context_menu)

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
        try:
            categories = self.category_service.get_categories(active_only=True)
            for cat in categories:
                self.category_filter.addItem(cat.name, cat.id)
        except Exception as e:
            print(f"Ошибка загрузки категорий: {e}")

    def _load_data(self) -> None:
        self.table.setRowCount(0)
        
        try:
            transactions = self.transaction_service.get_transactions(self._current_filters)
            
            for row, trans in enumerate(transactions):
                self.table.insertRow(row)
                
                date_item = QTableWidgetItem(trans.date)
                date_item.setData(Qt.ItemDataRole.UserRole, trans.id)
                self.table.setItem(row, 0, date_item)
                
                type_text = "Доход" if trans.type == "income" else "Расход"
                type_item = QTableWidgetItem(type_text)
                if trans.type == "income":
                    type_item.setForeground(QColor("green"))
                else:
                    type_item.setForeground(QColor("red"))
                self.table.setItem(row, 1, type_item)
                
                category = self.category_service.get_category_by_id(trans.category_id)
                cat_item = QTableWidgetItem(category.name)
                self.table.setItem(row, 2, cat_item)
                
                amount_item = QTableWidgetItem(f"{trans.amount:,.2f}")
                amount_item.setTextAlignment(Qt.AlignmentFlag.AlignRight | Qt.AlignmentFlag.AlignVCenter)
                self.table.setItem(row, 3, amount_item)
                
                currency_item = QTableWidgetItem(trans.currency or "RUB")
                self.table.setItem(row, 4, currency_item)
                
                desc_item = QTableWidgetItem(trans.description or "")
                self.table.setItem(row, 5, desc_item)
            
            self._update_summary()
            
        except Exception as e:
            QMessageBox.critical(self, "Ошибка", f"Не удалось загрузить операции: {e}")

    def _update_summary(self) -> None:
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
        self._current_filters = {}
        
        type_val = self.type_filter.currentData()
        if type_val:
            self._current_filters["type"] = type_val
        
        cat_id = self.category_filter.currentData()
        if cat_id is not None:
            self._current_filters["category_id"] = cat_id
        
        date_from = self.date_from.date().toString("yyyy-MM-dd")
        date_to = self.date_to.date().toString("yyyy-MM-dd")
        self._current_filters["date_from"] = date_from
        self._current_filters["date_to"] = date_to
        
        self._load_data()

    def _on_search_changed(self, text: str) -> None:
        if text:
            self._current_filters["search"] = text
        elif "search" in self._current_filters:
            del self._current_filters["search"]
        self._load_data()

    def _on_filter_changed(self) -> None:
        self._apply_filters()

    def _on_add(self) -> None:
        dlg = TransactionDialog(self.db, parent=self)
        if dlg.exec() == QDialog.DialogCode.Accepted:
            self._load_data()
            self._load_categories()

    def _on_template(self) -> None:
        """Создание операции по шаблону — меню с выбором существующих шаблонов."""
        from PyQt6.QtWidgets import QMenu
        templates = self.transaction_service.get_templates()
        if not templates:
            QMessageBox.information(self, "Шаблоны", "Нет сохранённых шаблонов. Создайте шаблон во вкладке «Шаблоны».")
            return
        menu = QMenu(self)
        for t in templates:
            cat = self.category_service.get_category_by_id(t.category_id)
            label = f"{cat.name}: {t.amount:,.2f} {t.currency or 'RUB'} — {t.description or 'без описания'}"
            action = menu.addAction(label)
            action.triggered.connect(lambda checked=False, tid=t.id: self._create_from_template(tid))
        menu.exec(self.mapToGlobal(self.template_button.pos()))

    def _create_from_template(self, template_id: int) -> None:
        try:
            template = self.transaction_service.get_transaction_by_id(template_id)
            self.transaction_service.create_transaction(
                type=template.type,
                category_id=template.category_id,
                amount=template.amount,
                date=datetime.now().strftime("%Y-%m-%d"),
                description=template.description,
                currency=template.currency or "RUB",
                is_template=False,
            )
            self._load_data()
            QMessageBox.information(self, "Готово", "Операция создана по шаблону.")
        except Exception as e:
            QMessageBox.critical(self, "Ошибка", f"Не удалось создать операцию: {e}")

    def _on_export(self) -> None:
        """Экспорт отфильтрованных операций в CSV."""
        default_name = f"operations_{datetime.now().strftime('%Y%m%d_%H%M%S')}.csv"
        file_path, _ = QFileDialog.getSaveFileName(
            self, "Экспорт в CSV", default_name, "CSV Files (*.csv);;All Files (*)"
        )
        if not file_path:
            return
        try:
            count = self.transaction_service.export_to_csv(file_path, self._current_filters)
            QMessageBox.information(
                self, "Экспорт завершён",
                f"Экспортировано {count} операций в:\n{file_path}"
            )
        except Exception as e:
            QMessageBox.critical(self, "Ошибка экспорта", f"Не удалось экспортировать данные:\n{e}")

    def _on_edit(self, index) -> None:
        row = index.row()
        trans_id = self.table.item(row, 0).data(Qt.ItemDataRole.UserRole)
        
        try:
            transaction = self.transaction_service.get_transaction_by_id(trans_id)
        except Exception as e:
            QMessageBox.critical(self, "Ошибка", f"Не удалось загрузить операцию: {e}")
            return
        
        dlg = TransactionDialog(self.db, transaction=transaction, parent=self)
        if dlg.exec() == QDialog.DialogCode.Accepted:
            self._load_data()

    def _show_context_menu(self, pos):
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
