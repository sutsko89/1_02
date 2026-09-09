"""
Operations tab - main transactions view with filters, search, and export.
"""
from PyQt6.QtWidgets import (
    QWidget, QVBoxLayout, QHBoxLayout, QGroupBox, QLabel,
    QPushButton, QTableWidget, QTableWidgetItem, QHeaderView,
    QComboBox, QDateEdit, QLineEdit, QFileDialog, QMessageBox,
    QMenu
)
from PyQt6.QtCore import Qt, QDate
from PyQt6.QtGui import QColor
from datetime import datetime
from typing import Dict, Any, List

from app.domain.services import TransactionService, BalanceService
from app.ui.dialogs.transaction_dialog import TransactionDialog


class OperationsTab(QWidget):
    """Tab for viewing and managing transactions."""
    
    def __init__(self, db_connection, parent=None):
        super().__init__(parent)
        self.db = db_connection
        self.transaction_service = TransactionService(db_connection)
        self.balance_service = BalanceService(db_connection)
        
        self._current_filters: Dict[str, Any] = {}
        
        self._init_ui()
        self._load_categories()
        self._load_data()
    
    def _init_ui(self):
        layout = QVBoxLayout(self)
        layout.setContentsMargins(10, 10, 10, 10)
        
        # Filters group
        filters_group = QGroupBox("Фильтры")
        filters_layout = QHBoxLayout()
        
        # Search
        self.search_input = QLineEdit()
        self.search_input.setPlaceholderText("Поиск по описанию...")
        self.search_input.textChanged.connect(self._on_search_changed)
        filters_layout.addWidget(QLabel("Поиск:"))
        filters_layout.addWidget(self.search_input, 1)
        
        # Type filter
        self.type_filter = QComboBox()
        self.type_filter.addItems(["Все типы", "Доходы", "Расходы"])
        self.type_filter.currentIndexChanged.connect(self._on_filter_changed)
        filters_layout.addWidget(QLabel("Тип:"))
        filters_layout.addWidget(self.type_filter)
        
        # Category filter
        self.category_filter = QComboBox()
        self.category_filter.currentIndexChanged.connect(self._on_filter_changed)
        filters_layout.addWidget(QLabel("Категория:"))
        filters_layout.addWidget(self.category_filter)
        
        # Date filters
        self.date_from = QDateEdit()
        self.date_from.setCalendarPopup(True)
        self.date_from.setDate(QDate.currentDate().addMonths(-1))
        self.date_from.dateChanged.connect(self._on_filter_changed)
        
        self.date_to = QDateEdit()
        self.date_to.setCalendarPopup(True)
        self.date_to.setDate(QDate.currentDate())
        self.date_to.dateChanged.connect(self._on_filter_changed)
        
        filters_layout.addWidget(QLabel("С:"))
        filters_layout.addWidget(self.date_from)
        filters_layout.addWidget(QLabel("По:"))
        filters_layout.addWidget(self.date_to)
        
        filters_group.setLayout(filters_layout)
        layout.addWidget(filters_group)
        
        # Actions toolbar
        actions_layout = QHBoxLayout()
        
        self.add_button = QPushButton("➕ Добавить")
        self.add_button.clicked.connect(self._on_add)
        actions_layout.addWidget(self.add_button)
        
        self.template_button = QPushButton("📋 По шаблону")
        self.template_button.clicked.connect(self._on_template)
        actions_layout.addWidget(self.template_button)
        
        self.export_button = QPushButton("📤 Экспорт CSV")
        self.export_button.clicked.connect(self._on_export)
        actions_layout.addWidget(self.export_button)
        
        actions_layout.addStretch()
        layout.addLayout(actions_layout)
        
        # Transactions table
        self.table = QTableWidget()
        self.table.setColumnCount(6)
        self.table.setHorizontalHeaderLabels([
            "Дата", "Тип", "Категория", "Сумма", "Валюта", "Комментарий"
        ])
        self.table.horizontalHeader().setSectionResizeMode(QHeaderView.ResizeMode.Stretch)
        self.table.setAlternatingRowColors(True)
        self.table.setSelectionBehavior(QTableWidget.SelectionBehavior.SelectRows)
        self.table.setContextMenuPolicy(Qt.ContextMenuPolicy.CustomContextMenu)
        self.table.customContextMenuRequested.connect(self._show_context_menu)
        self.table.cellDoubleClicked.connect(self._on_edit)
        
        layout.addWidget(self.table)
        
        # Summary
        summary_layout = QHBoxLayout()
        self.income_label = QLabel("Доходы: 0 ₽")
        self.income_label.setStyleSheet("color: green; font-weight: bold;")
        
        self.expense_label = QLabel("Расходы: 0 ₽")
        self.expense_label.setStyleSheet("color: red; font-weight: bold;")
        
        self.balance_label = QLabel("Баланс: 0 ₽")
        self.balance_label.setStyleSheet("font-weight: bold; font-size: 12px;")
        
        summary_layout.addWidget(self.income_label)
        summary_layout.addWidget(self.expense_label)
        summary_layout.addWidget(self.balance_label)
        summary_layout.addStretch()
        
        layout.addLayout(summary_layout)
    
    def _load_categories(self):
        """Load categories into filter dropdown."""
        self.category_filter.clear()
        self.category_filter.addItem("Все категории", None)
        
        cursor = self.db.execute(
            "SELECT id, name FROM categories WHERE is_active = 1 ORDER BY name"
        )
        
        for row in cursor.fetchall():
            self.category_filter.addItem(row[1], row[0])
    
    def _apply_filters(self):
        """Apply current filters to data loading."""
        self._current_filters = {}
        
        type_idx = self.type_filter.currentIndex()
        if type_idx == 1:
            self._current_filters["type"] = "income"
        elif type_idx == 2:
            self._current_filters["type"] = "expense"
        
        cat_id = self.category_filter.currentData()
        if cat_id is not None:
            self._current_filters["category_id"] = cat_id
        
        self._current_filters["date_from"] = self.date_from.date().toString("yyyy-MM-dd")
        self._current_filters["date_to"] = self.date_to.date().toString("yyyy-MM-dd")
        
        self._load_data()
    
    def _on_search_changed(self, text: str):
        """Handle search input change."""
        if text.strip():
            self._current_filters["search"] = text.strip()
        else:
            self._current_filters.pop("search", None)
        
        self._load_data()
    
    def _on_filter_changed(self):
        """Handle filter change."""
        self._apply_filters()
    
    def _load_data(self):
        """Load transactions into table."""
        transactions = self.transaction_service.get_transactions(self._current_filters)
        
        self.table.setRowCount(0)
        
        for trans in transactions:
            row = self.table.rowCount()
            self.table.insertRow(row)
            
            date_item = QTableWidgetItem(trans.date)
            date_item.setData(Qt.ItemDataRole.UserRole, trans.id)
            self.table.setItem(row, 0, date_item)
            
            type_label = "Доход" if trans.type == "income" else "Расход"
            type_item = QTableWidgetItem(type_label)
            if trans.type == "income":
                type_item.setForeground(QColor("green"))
            else:
                type_item.setForeground(QColor("red"))
            self.table.setItem(row, 1, type_item)
            
            self.table.setItem(row, 2, QTableWidgetItem(trans.category_name or ""))
            
            amount_item = QTableWidgetItem(f"{trans.amount:,.2f}")
            amount_item.setTextAlignment(Qt.AlignmentFlag.AlignRight | Qt.AlignmentFlag.AlignVCenter)
            self.table.setItem(row, 3, amount_item)
            
            self.table.setItem(row, 4, QTableWidgetItem(trans.currency or "RUB"))
            
            self.table.setItem(row, 5, QTableWidgetItem(trans.description or ""))
        
        self._update_summary()
    
    def _update_summary(self):
        """Update summary labels."""
        summary = self.balance_service.calculate_balance(
            self._current_filters.get("date_from"),
            self._current_filters.get("date_to")
        )
        
        self.income_label.setText(f"Доходы: {summary['income']:,.2f} ₽")
        self.expense_label.setText(f"Расходы: {summary['expense']:,.2f} ₽")
        self.balance_label.setText(f"Баланс: {summary['balance']:,.2f} ₽")
    
    def _on_add(self):
        """Add new transaction."""
        dialog = TransactionDialog(self.db, parent=self)
        if dialog.exec():
            self._load_data()
            self._load_categories()
    
    def _on_edit(self, row: int, column: int):
        """Edit transaction on double-click."""
        trans_id = self.table.item(row, 0).data(Qt.ItemDataRole.UserRole)
        
        trans = self.transaction_service.get_transaction_by_id(trans_id)
        if not trans:
            return
        
        dialog = TransactionDialog(self.db, transaction=trans, parent=self)
        if dialog.exec():
            self._load_data()
    
    def _on_template(self):
        """Create transaction from template."""
        template_dialog = QMenu(self)
        templates = self.transaction_service.get_templates()
        
        if not templates:
            QMessageBox.information(self, "Шаблоны", "Нет сохранённых шаблонов.")
            return
        
        for template in templates:
            action = template_dialog.addAction(
                f"{template.category_name or 'Б/к'}: {template.amount:,.2f} {template.currency or 'RUB'} - {template.description or 'Б/о'}"
            )
            action.triggered.connect(lambda checked, t=template: self._create_from_template(t.id))
        
        template_dialog.exec()
    
    def _create_from_template(self, template_id: int):
        """Create transaction from selected template."""
        try:
            self.transaction_service.create_from_template(template_id)
            self._load_data()
            QMessageBox.information(self, "Успех", "Операция создана по шаблону.")
        except Exception as e:
            QMessageBox.critical(self, "Ошибка", f"Не удалось создать операцию: {e}")
    
    def _on_export(self):
        """Export transactions to CSV."""
        file_path, _ = QFileDialog.getSaveFileName(
            self,
            "Экспорт в CSV",
            f"operations_{datetime.now().strftime('%Y%m%d_%H%M%S')}.csv",
            "CSV Files (*.csv);;All Files (*)"
        )
        
        if not file_path:
            return
        
        try:
            count = self.transaction_service.export_to_csv(file_path, self._current_filters)
            QMessageBox.information(
                self,
                "Экспорт завершён",
                f"Экспортировано {count} операций в:\n{file_path}"
            )
        except Exception as e:
            QMessageBox.critical(self, "Ошибка экспорта", f"Не удалось экспортировать данные:\n{e}")
    
    def _show_context_menu(self, pos):
        """Show context menu for delete."""
        row = self.table.rowAt(pos.y())
        if row < 0:
            return
        
        trans_id = self.table.item(row, 0).data(Qt.ItemDataRole.UserRole)
        trans = self.transaction_service.get_transaction_by_id(trans_id)
        
        menu = QMenu(self)
        delete_action = menu.addAction("Удалить")
        
        action = menu.exec(self.table.viewport().mapToGlobal(pos))
        
        if action == delete_action:
            confirm = QMessageBox.question(
                self,
                "Подтверждение удаления",
                f"Удалить операцию на сумму {trans.amount:,.2f} {trans.currency or 'RUB'} от {trans.date}?",
                QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No
            )
            
            if confirm == QMessageBox.StandardButton.Yes:
                self.transaction_service.delete_transaction(trans_id)
                self._load_data()
                QMessageBox.information(self, "Удалено", "Операция удалена.")
