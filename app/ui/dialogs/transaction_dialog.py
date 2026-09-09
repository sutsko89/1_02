"""
Диалог добавления/редактирования операции.
"""

from datetime import datetime
from typing import Optional, TYPE_CHECKING

from PyQt6.QtWidgets import (
    QDialog,
    QVBoxLayout,
    QHBoxLayout,
    QLabel,
    QLineEdit,
    QComboBox,
    QDateEdit,
    QPushButton,
    QMessageBox,
)
from PyQt6.QtCore import Qt, QDate

from app.domain.services import CategoryService, TransactionService
from app.domain.exceptions import ValidationError
from app.domain.models import Transaction

if TYPE_CHECKING:
    from app.db.database import Database


class TransactionDialog(QDialog):
    """Диалог для добавления новой операции или редактирования существующей."""

    def __init__(
        self,
        db: "Database",
        transaction: Optional[Transaction] = None,
        parent=None,
    ):
        super().__init__(parent)
        self.db = db
        self.category_service = CategoryService(db)
        self.transaction_service = TransactionService(db)
        self._transaction = transaction

        self.setWindowTitle(
            "Добавить операцию" if transaction is None else "Редактировать операцию"
        )
        self.setModal(True)
        self.setFixedSize(420, 320)

        self._init_ui()
        self.type_combo.currentIndexChanged.connect(self._on_type_changed)
        self._load_categories()
        if transaction is not None:
            self._fill_from_transaction(transaction)

    def _init_ui(self) -> None:
        layout = QVBoxLayout()
        layout.setContentsMargins(20, 20, 20, 20)
        layout.setSpacing(12)

        # Тип операции
        type_layout = QHBoxLayout()
        type_layout.addWidget(QLabel("Тип:"))

        self.type_combo = QComboBox()
        self.type_combo.addItem("Доход", "income")
        self.type_combo.addItem("Расход", "expense")
        type_layout.addWidget(self.type_combo)
        type_layout.addStretch()
        layout.addLayout(type_layout)

        # Категория
        category_layout = QHBoxLayout()
        category_layout.addWidget(QLabel("Категория:"))

        self.category_combo = QComboBox()
        category_layout.addWidget(self.category_combo)
        category_layout.addStretch()
        layout.addLayout(category_layout)

        # Сумма
        amount_layout = QHBoxLayout()
        amount_layout.addWidget(QLabel("Сумма:"))

        self.amount_edit = QLineEdit()
        self.amount_edit.setPlaceholderText("Например, 100.50")
        amount_layout.addWidget(self.amount_edit)
        amount_layout.addStretch()
        layout.addLayout(amount_layout)

        # Валюта
        currency_layout = QHBoxLayout()
        currency_layout.addWidget(QLabel("Валюта:"))

        self.currency_edit = QLineEdit("RUB")
        self.currency_edit.setMaxLength(3)
        currency_layout.addWidget(self.currency_edit)
        currency_layout.addStretch()
        layout.addLayout(currency_layout)

        # Дата
        date_layout = QHBoxLayout()
        date_layout.addWidget(QLabel("Дата:"))

        self.date_edit = QDateEdit()
        self.date_edit.setCalendarPopup(True)
        self.date_edit.setDate(QDate.currentDate())
        date_layout.addWidget(self.date_edit)
        date_layout.addStretch()
        layout.addLayout(date_layout)

        # Комментарий
        comment_layout = QHBoxLayout()
        comment_layout.addWidget(QLabel("Комментарий:"))

        self.comment_edit = QLineEdit()
        self.comment_edit.setPlaceholderText("Необязательное описание")
        comment_layout.addWidget(self.comment_edit)
        layout.addLayout(comment_layout)

        # Кнопки
        buttons_layout = QHBoxLayout()
        buttons_layout.addStretch()

        self.save_button = QPushButton("Сохранить")
        self.save_button.clicked.connect(self._on_save)
        buttons_layout.addWidget(self.save_button)

        cancel_button = QPushButton("Отмена")
        cancel_button.clicked.connect(self.reject)
        buttons_layout.addWidget(cancel_button)

        layout.addLayout(buttons_layout)

        self.setLayout(layout)

    def _on_type_changed(self) -> None:
        """Обработчик смены типа операции: перезагрузка списка категорий."""
        self._load_categories()

    def _load_categories(self, type_val: Optional[str] = None) -> None:
        """Заполнение списка категорий в комбобоксе по типу операции."""
        self.category_combo.clear()

        if type_val is None:
            type_val = self.type_combo.currentData()

        try:
            categories = self.category_service.get_categories(
                type=type_val, active_only=True
            )
            for cat in categories:
                label = f"{cat.name} ({'доход' if cat.type == 'income' else 'расход'})"
                self.category_combo.addItem(label, cat.id)
        except Exception as e:
            QMessageBox.critical(self, "Ошибка", f"Не удалось загрузить категории: {e}")

    def _fill_from_transaction(self, transaction: Transaction) -> None:
        """Заполнение полей из существующей операции."""
        # Тип
        idx = self.type_combo.findData(transaction.type)
        if idx >= 0:
            self.type_combo.setCurrentIndex(idx)
        # Перезагружаем категории под выбранный тип
        self._load_categories(transaction.type)

        # Категория
        cat_idx = self.category_combo.findData(transaction.category_id)
        if cat_idx >= 0:
            self.category_combo.setCurrentIndex(cat_idx)

        # Сумма
        self.amount_edit.setText(str(transaction.amount))

        # Валюта
        self.currency_edit.setText(transaction.currency or "RUB")

        # Дата
        try:
            dt = datetime.strptime(transaction.date, "%Y-%m-%d")
            self.date_edit.setDate(QDate(dt.year, dt.month, dt.day))
        except Exception:
            pass

        # Комментарий
        if transaction.description:
            self.comment_edit.setText(transaction.description)

    def _on_save(self) -> None:
        """Сохранение операции в БД."""
        type_val = self.type_combo.currentData()
        category_id = self.category_combo.currentData()
        amount_text = self.amount_edit.text().strip().replace(",", ".")
        currency = self.currency_edit.text().strip().upper() or "RUB"
        date_str = self.date_edit.date().toString("yyyy-MM-dd")
        description = self.comment_edit.text().strip() or None

        # Простая проверка суммы
        try:
            amount = float(amount_text)
        except ValueError:
            QMessageBox.warning(self, "Ошибка", "Сумма должна быть числом.")
            return

        if category_id is None:
            QMessageBox.warning(self, "Ошибка", "Выберите категорию.")
            return

        try:
            if self._transaction is None:
                # Создание новой операции
                self.transaction_service.create_transaction(
                    type=type_val,
                    category_id=category_id,
                    amount=amount,
                    date=date_str,
                    description=description,
                    currency=currency,
                    is_template=False,
                )
            else:
                # Обновление существующей операции
                self.transaction_service.update_transaction(
                    self._transaction.id,
                    type=type_val,
                    category_id=category_id,
                    amount=amount,
                    date=date_str,
                    description=description,
                    currency=currency,
                )

            self.accept()
        except ValidationError as e:
            QMessageBox.warning(self, "Ошибка валидации", str(e))
        except Exception as e:
            QMessageBox.critical(
                self, "Ошибка", f"Не удалось сохранить операцию: {e}"
            )
