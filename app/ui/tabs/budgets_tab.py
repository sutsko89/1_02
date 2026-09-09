"""
Budgets and Categories tab.
"""
from PyQt6.QtWidgets import (
    QWidget, QVBoxLayout, QHBoxLayout, QGroupBox, QLabel,
    QPushButton, QTableWidget, QTableWidgetItem, QHeaderView,
    QProgressBar, QMessageBox, QDateEdit
)
from PyQt6.QtCore import Qt, QDate
from PyQt6.QtGui import QColor
from datetime import date
from typing import Dict, Any, List

from app.domain.services import CategoryService, BalanceService
from app.ui.dialogs.category_dialog import CategoryDialog


class BudgetsTab(QWidget):
    def __init__(self, db_connection, parent=None):
        super().__init__(parent)
        self.db = db_connection
        self.category_service = CategoryService(db_connection)
        self.balance_service = BalanceService(db_connection)
        self._init_ui()
        self._load_data()
    
    def _init_ui(self):
        layout = QVBoxLayout(self)
        layout.setContentsMargins(10, 10, 10, 10)
        
        period_group = QGroupBox("Период")
        period_layout = QHBoxLayout()
        self.month_select = QDateEdit()
        self.month_select.setCalendarPopup(True)
        self.month_select.setDate(QDate.currentDate())
        self.month_select.dateChanged.connect(self._on_period_changed)
        period_layout.addWidget(QLabel("Месяц:"))
        period_layout.addWidget(self.month_select)
        period_layout.addStretch()
        period_group.setLayout(period_layout)
        layout.addWidget(period_group)
        
        actions_layout = QHBoxLayout()
        self.add_button = QPushButton("➕ Добавить категорию")
        self.add_button.clicked.connect(self._on_add)
        actions_layout.addWidget(self.add_button)
        self.edit_button = QPushButton("✏️ Редактировать")
        self.edit_button.clicked.connect(self._on_edit)
        actions_layout.addWidget(self.edit_button)
        self.delete_button = QPushButton("🗑️ Удалить")
        self.delete_button.clicked.connect(self._on_delete)
        actions_layout.addWidget(self.delete_button)
        self.deactivate_button = QPushButton("⏸️ Деактивировать")
        self.deactivate_button.clicked.connect(self._on_deactivate)
        actions_layout.addWidget(self.deactivate_button)
        actions_layout.addStretch()
        layout.addLayout(actions_layout)
        
        self.table = QTableWidget()
        self.table.setColumnCount(5)
        self.table.setHorizontalHeaderLabels(["Категория", "Тип", "Потрачено", "Лимит", "Прогресс"])
        self.table.horizontalHeader().setSectionResizeMode(QHeaderView.ResizeMode.Stretch)
        self.table.setAlternatingRowColors(True)
        self.table.setSelectionBehavior(QTableWidget.SelectionBehavior.SelectRows)
        layout.addWidget(self.table)
        
        self.exceeded_label = QLabel("")
        self.exceeded_label.setStyleSheet("color: red; font-weight: bold;")
        self.exceeded_label.setWordWrap(True)
        layout.addWidget(self.exceeded_label)
    
    def _on_period_changed(self):
        self._load_data()
    
    def _load_data(self):
        month = self.month_select.date().toString("yyyy-MM")
        categories = self.category_service.get_categories()
        progress_data = self.balance_service.get_all_categories_progress(month)
        progress_map = {p['category_id']: p for p in progress_data}
        self.table.setRowCount(0)
        exceeded_list = []
        for cat in categories:
            row = self.table.rowCount()
            self.table.insertRow(row)
            name_item = QTableWidgetItem(cat.name)
            name_item.setData(Qt.ItemDataRole.UserRole, cat.id)
            self.table.setItem(row, 0, name_item)
            type_label = "Доход" if cat.type == "income" else "Расход"
            self.table.setItem(row, 1, QTableWidgetItem(type_label))
            progress = progress_map.get(cat.id, {})
            spent = progress.get('spent', 0.0)
            limit = progress.get('monthly_limit', 0.0)
            is_exceeded = progress.get('is_exceeded', False)
            self.table.setItem(row, 2, QTableWidgetItem(f"{spent:,.2f} ₽"))
            self.table.setItem(row, 3, QTableWidgetItem(f"{limit:,.2f} ₽" if limit > 0 else "—"))
            progress_percent = progress.get('progress_percent', 0)
            progress_bar = QProgressBar()
            progress_bar.setValue(int(progress_percent))
            progress_bar.setFormat(f"{progress_percent:.0f}%")
            if is_exceeded:
                progress_bar.setStyleSheet("QProgressBar::chunk { background-color: red; }")
                exceeded_list.append(cat.name)
            elif progress_percent > 80:
                progress_bar.setStyleSheet("QProgressBar::chunk { background-color: orange; }")
            else:
                progress_bar.setStyleSheet("QProgressBar::chunk { background-color: green; }")
            self.table.setCellWidget(row, 4, progress_bar)
        if exceeded_list:
            self.exceeded_label.setText("⚠️ Превышение лимита: " + ", ".join(exceeded_list))
        else:
            self.exceeded_label.setText("")
    
    def _on_add(self):
        dialog = CategoryDialog(self.db, parent=self)
        if dialog.exec():
            self._load_data()
    
    def _on_edit(self):
        row = self.table.currentRow()
        if row < 0:
            QMessageBox.warning(self, "Внимание", "Выберите категорию для редактирования.")
            return
        cat_id = self.table.item(row, 0).data(Qt.ItemDataRole.UserRole)
        cat = self.category_service.get_category_by_id(cat_id)
        if not cat:
            return
        dialog = CategoryDialog(self.db, category=cat, parent=self)
        if dialog.exec():
            self._load_data()
    
    def _on_delete(self):
        row = self.table.currentRow()
        if row < 0:
            QMessageBox.warning(self, "Внимание", "Выберите категорию для удаления.")
            return
        cat_id = self.table.item(row, 0).data(Qt.ItemDataRole.UserRole)
        cat = self.category_service.get_category_by_id(cat_id)
        if not cat:
            return
        if self.category_service.has_transactions(cat_id):
            QMessageBox.warning(self, "Невозможно удалить", f"У категории '{cat.name}' есть связанные операции.")
            return
        confirm = QMessageBox.question(self, "Подтверждение", f"Удалить категорию '{cat.name}'?",
                                       QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No)
        if confirm == QMessageBox.StandardButton.Yes:
            self.category_service.delete_category(cat_id)
            self._load_data()
            QMessageBox.information(self, "Удалено", "Категория удалена.")
    
    def _on_deactivate(self):
        row = self.table.currentRow()
        if row < 0:
            QMessageBox.warning(self, "Внимание", "Выберите категорию для деактивации.")
            return
        cat_id = self.table.item(row, 0).data(Qt.ItemDataRole.UserRole)
        cat = self.category_service.get_category_by_id(cat_id)
        if not cat:
            return
        confirm = QMessageBox.question(self, "Подтверждение", f"Деактивировать категорию '{cat.name}'?",
                                       QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No)
        if confirm == QMessageBox.StandardButton.Yes:
            self.category_service.deactivate_category(cat_id)
            self._load_data()
            QMessageBox.information(self, "Деактивировано", "Категория деактивирована.")
