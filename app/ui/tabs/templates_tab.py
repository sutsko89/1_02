"""
Templates tab - manage transaction templates for quick entry.
"""
from PyQt6.QtWidgets import (
    QWidget, QVBoxLayout, QHBoxLayout, QLabel,
    QPushButton, QTableWidget, QTableWidgetItem, QHeaderView,
    QMessageBox
)
from PyQt6.QtCore import Qt
from PyQt6.QtGui import QColor

from app.domain.services import TransactionService, CategoryService


class TemplatesTab(QWidget):
    """Tab for managing transaction templates."""
    
    def __init__(self, db_connection, parent=None):
        super().__init__(parent)
        self.db = db_connection
        self.transaction_service = TransactionService(db_connection)
        self.category_service = CategoryService(db_connection)
        
        self._init_ui()
        self._load_data()
    
    def _init_ui(self):
        layout = QVBoxLayout(self)
        layout.setContentsMargins(10, 10, 10, 10)
        
        # Info label
        info_label = QLabel("Шаблоны используются для быстрого создания типовых операций (ЖКХ, подписки, регулярные траты).")
        info_label.setWordWrap(True)
        layout.addWidget(info_label)
        
        # Actions toolbar
        actions_layout = QHBoxLayout()
        
        self.add_button = QPushButton("➕ Добавить шаблон")
        self.add_button.clicked.connect(self._on_add)
        actions_layout.addWidget(self.add_button)
        
        self.edit_button = QPushButton("✏️ Редактировать")
        self.edit_button.clicked.connect(self._on_edit)
        actions_layout.addWidget(self.edit_button)
        
        self.delete_button = QPushButton("🗑️ Удалить")
        self.delete_button.clicked.connect(self._on_delete)
        actions_layout.addWidget(self.delete_button)
        
        actions_layout.addStretch()
        layout.addLayout(actions_layout)
        
        # Templates table
        self.table = QTableWidget()
        self.table.setColumnCount(4)
        self.table.setHorizontalHeaderLabels([
            "Категория", "Тип", "Сумма", "Описание"
        ])
        self.table.horizontalHeader().setSectionResizeMode(QHeaderView.ResizeMode.Stretch)
        self.table.setAlternatingRowColors(True)
        self.table.setSelectionBehavior(QTableWidget.SelectionBehavior.SelectRows)
        
        layout.addWidget(self.table)
    
    def _load_data(self):
        """Load templates into table."""
        templates = self.transaction_service.get_templates()
        
        self.table.setRowCount(0)
        
        for template in templates:
            row = self.table.rowCount()
            self.table.insertRow(row)
            
            # Template ID
            template_id_item = QTableWidgetItem(str(template.id))
            template_id_item.setData(Qt.ItemDataRole.UserRole, template.id)
            self.table.setItem(row, 0, template_id_item)
            
            # Category
            self.table.setItem(row, 1, QTableWidgetItem(template.category_name or "Без категории"))
            
            # Type
            type_label = "Доход" if template.type == "income" else "Расход"
            type_item = QTableWidgetItem(type_label)
            if template.type == "income":
                type_item.setForeground(QColor("green"))
            else:
                type_item.setForeground(QColor("red"))
            self.table.setItem(row, 2, type_item)
            
            # Amount
            amount_item = QTableWidgetItem(f"{template.amount:,.2f} {template.currency or 'RUB'}")
            amount_item.setTextAlignment(Qt.AlignmentFlag.AlignRight | Qt.AlignmentFlag.AlignVCenter)
            self.table.setItem(row, 3, amount_item)
            
            # Description
            self.table.setItem(row, 4, QTableWidgetItem(template.description or "Без описания"))
        
        # Hide ID column
        self.table.setColumnHidden(0, True)
    
    def _on_add(self):
        """Add new template."""
        from app.ui.dialogs.transaction_dialog import TransactionDialog
        
        dialog = TransactionDialog(self.db, is_template_mode=True, parent=self)
        if dialog.exec():
            self._load_data()
    
    def _on_edit(self):
        """Edit selected template."""
        row = self.table.currentRow()
        if row < 0:
            QMessageBox.warning(self, "Внимание", "Выберите шаблон для редактирования.")
            return
        
        template_id = int(self.table.item(row, 0).text())
        template = self.transaction_service.get_transaction_by_id(template_id)
        
        if not template or not template.is_template:
            QMessageBox.warning(self, "Ошибка", "Шаблон не найден.")
            return
        
        from app.ui.dialogs.transaction_dialog import TransactionDialog
        
        dialog = TransactionDialog(self.db, transaction=template, is_template_mode=True, parent=self)
        if dialog.exec():
            self._load_data()
    
    def _on_delete(self):
        """Delete selected template."""
        row = self.table.currentRow()
        if row < 0:
            QMessageBox.warning(self, "Внимание", "Выберите шаблон для удаления.")
            return
        
        template_id = int(self.table.item(row, 0).text())
        template = self.transaction_service.get_transaction_by_id(template_id)
        
        if not template or not template.is_template:
            QMessageBox.warning(self, "Ошибка", "Шаблон не найден.")
            return
        
        confirm = QMessageBox.question(
            self,
            "Подтверждение удаления",
            f"Удалить шаблон '{template.description or 'Без названия'}'? "
            f"Операции, созданные по этому шаблону ранее, останутся.",
            QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No
        )
        
        if confirm == QMessageBox.StandardButton.Yes:
            self.transaction_service.delete_transaction(template_id)
            self._load_data()
            QMessageBox.information(self, "Удалено", "Шаблон удалён.")
