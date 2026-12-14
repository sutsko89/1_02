"""
Вкладка "Шаблоны" — CRUD шаблонов операций.
"""

from PyQt6.QtWidgets import (
    QWidget,
    QVBoxLayout,
    QHBoxLayout,
    QPushButton,
    QTableWidget,
    QTableWidgetItem,
    QAbstractItemView,
    QMessageBox,
)
from PyQt6.QtCore import Qt
from PyQt6.QtGui import QColor

from app.db.database import Database
from app.domain.services import TransactionService, CategoryService
from app.ui.dialogs.transaction_dialog import TransactionDialog


class TemplatesTab(QWidget):
    """Вкладка для управления шаблонами операций."""

    def __init__(self, db: Database | None = None, parent=None):
        super().__init__(parent)
        self.db = db or Database()
        self.transaction_service = TransactionService(self.db)
        self.category_service = CategoryService(self.db)
        self._init_ui()
        self._load_data()

    def _init_ui(self) -> None:
        layout = QVBoxLayout()
        layout.setContentsMargins(10, 10, 10, 10)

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

        self.table = QTableWidget()
        self.table.setColumnCount(4)
        self.table.setHorizontalHeaderLabels(["Категория", "Тип", "Сумма", "Описание"])
        self.table.setAlternatingRowColors(True)
        self.table.setSelectionBehavior(QAbstractItemView.SelectionBehavior.SelectRows)
        self.table.setEditTriggers(QAbstractItemView.EditTrigger.NoEditTriggers)
        self.table.horizontalHeader().setStretchLastSection(True)
        layout.addWidget(self.table)

        self.setLayout(layout)

    def _load_data(self) -> None:
        self.table.setRowCount(0)
        try:
            templates = self.transaction_service.get_templates()
            for row, t in enumerate(templates):
                self.table.insertRow(row)

                try:
                    cat = self.category_service.get_category_by_id(t.category_id)
                    cat_name = cat.name
                except Exception:
                    cat_name = "(удалена)"

                cat_item = QTableWidgetItem(cat_name)
                cat_item.setData(Qt.ItemDataRole.UserRole, t.id)
                self.table.setItem(row, 0, cat_item)

                type_text = "Доход" if t.type == "income" else "Расход"
                type_item = QTableWidgetItem(type_text)
                type_item.setForeground(QColor("green") if t.type == "income" else QColor("red"))
                self.table.setItem(row, 1, type_item)

                amount_item = QTableWidgetItem(f"{t.amount:,.2f} {t.currency or 'RUB'}")
                amount_item.setTextAlignment(Qt.AlignmentFlag.AlignRight | Qt.AlignmentFlag.AlignVCenter)
                self.table.setItem(row, 2, amount_item)

                self.table.setItem(row, 3, QTableWidgetItem(t.description or ""))
        except Exception as e:
            QMessageBox.critical(self, "Ошибка", f"Не удалось загрузить шаблоны: {e}")

    def _selected_template_id(self) -> int | None:
        row = self.table.currentRow()
        if row < 0:
            QMessageBox.warning(self, "Выбор", "Сначала выберите шаблон в таблице.")
            return None
        item = self.table.item(row, 0)
        if item is None:
            return None
        tid = item.data(Qt.ItemDataRole.UserRole)
        return int(tid) if tid is not None else None

    def _on_add(self) -> None:
        dlg = TransactionDialog(self.db, is_template_mode=True, parent=self)
        if dlg.exec() == dlg.DialogCode.Accepted:
            self._load_data()

    def _on_edit(self) -> None:
        tid = self._selected_template_id()
        if tid is None:
            return
        try:
            template = self.transaction_service.get_transaction_by_id(tid)
        except Exception as e:
            QMessageBox.critical(self, "Ошибка", f"Не удалось загрузить шаблон: {e}")
            return
        dlg = TransactionDialog(self.db, transaction=template, is_template_mode=True, parent=self)
        if dlg.exec() == dlg.DialogCode.Accepted:
            self._load_data()

    def _on_delete(self) -> None:
        tid = self._selected_template_id()
        if tid is None:
            return
        reply = QMessageBox.question(
            self,
            "Удаление шаблона",
            f"Удалить шаблон #{tid}?\nРанее созданные по нему операции не пострадают.",
            QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No,
            QMessageBox.StandardButton.No,
        )
        if reply == QMessageBox.StandardButton.Yes:
            try:
                self.transaction_service.delete_transaction(tid)
                self._load_data()
                QMessageBox.information(self, "Удалено", "Шаблон удалён.")
            except Exception as e:
                QMessageBox.critical(self, "Ошибка", f"Не удалось удалить: {e}")
