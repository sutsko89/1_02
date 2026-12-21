"""
Диалог создания и редактирования категории.
"""

from typing import Optional, TYPE_CHECKING

from PyQt6.QtWidgets import (
    QDialog,
    QVBoxLayout,
    QHBoxLayout,
    QLabel,
    QLineEdit,
    QComboBox,
    QDialogButtonBox,
    QCheckBox,
    QMessageBox,
)
from PyQt6.QtCore import Qt

from app.domain.services import CategoryService
from app.domain.models import Category
from app.domain.exceptions import ValidationError

if TYPE_CHECKING:
    from app.db.database import Database


class CategoryDialog(QDialog):
    """Диалог для создания/редактирования категории расходов или доходов."""

    def __init__(
        self,
        db: "Database",
        category: Optional[Category] = None,
        parent=None,
    ):
        super().__init__(parent)
        self.db = db
        self.category_service = CategoryService(db)
        self._category = category

        self.setWindowTitle(
            "Новая категория" if category is None else "Редактировать категорию"
        )
        self.setModal(True)
        self.setFixedSize(420, 260)

        self._init_ui()
        if category is not None:
            self._fill_from_category(category)

    def _init_ui(self) -> None:
        layout = QVBoxLayout()
        layout.setContentsMargins(20, 20, 20, 20)
        layout.setSpacing(12)

        # Имя категории
        name_layout = QHBoxLayout()
        name_layout.addWidget(QLabel("Название:"))

        self.name_edit = QLineEdit()
        self.name_edit.setPlaceholderText("Например, Продукты")
        name_layout.addWidget(self.name_edit)
        layout.addLayout(name_layout)

        # Тип категории
        type_layout = QHBoxLayout()
        type_layout.addWidget(QLabel("Тип:"))

        self.type_combo = QComboBox()
        self.type_combo.addItem("Доход", "income")
        self.type_combo.addItem("Расход", "expense")
        type_layout.addWidget(self.type_combo)
        type_layout.addStretch()
        layout.addLayout(type_layout)

        # Месячный лимит
        limit_layout = QHBoxLayout()
        limit_layout.addWidget(QLabel("Месячный лимит:"))

        self.limit_edit = QLineEdit()
        self.limit_edit.setPlaceholderText("0 = без лимита")
        limit_layout.addWidget(self.limit_edit)
        limit_layout.addStretch()
        layout.addLayout(limit_layout)

        # Активность
        self.active_checkbox = QCheckBox("Активна")
        self.active_checkbox.setChecked(True)
        layout.addWidget(self.active_checkbox)

        # Кнопки
        buttons = QDialogButtonBox(
            QDialogButtonBox.StandardButton.Ok | QDialogButtonBox.StandardButton.Cancel
        )
        buttons.accepted.connect(self._on_accept)
        buttons.rejected.connect(self.reject)
        layout.addWidget(buttons)

        self.setLayout(layout)

    def _fill_from_category(self, category: Category) -> None:
        """Заполнить поля из существующей категории."""
        self.name_edit.setText(category.name)
        idx = self.type_combo.findData(category.type)
        if idx >= 0:
            self.type_combo.setCurrentIndex(idx)
        if category.monthly_limit > 0:
            self.limit_edit.setText(str(category.monthly_limit))
        else:
            self.limit_edit.clear()
        self.active_checkbox.setChecked(category.is_active)

    def _on_accept(self) -> None:
        """Сохранить категорию в БД."""
        name = self.name_edit.text().strip()
        type_val = self.type_combo.currentData()
        limit_text = self.limit_edit.text().strip().replace(",", ".")
        is_active = self.active_checkbox.isChecked()

        # Простейшая проверка лимита
        if limit_text:
            try:
                monthly_limit = float(limit_text)
            except ValueError:
                QMessageBox.warning(self, "Ошибка", "Лимит должен быть числом.")
                return
        else:
            monthly_limit = 0.0

        try:
            if self._category is None:
                # Создание новой категории
                self.category_service.create_category(
                    name=name,
                    type=type_val,
                    monthly_limit=monthly_limit,
                )
            else:
                # Обновление существующей категории
                self.category_service.update_category(
                    self._category.id,
                    name=name,
                    monthly_limit=monthly_limit,
                    is_active=is_active,
                )
            self.accept()
        except ValidationError as e:
            QMessageBox.warning(self, "Ошибка валидации", str(e))
        except Exception as e:
            QMessageBox.critical(self, "Ошибка", f"Не удалось сохранить категорию: {e}")
