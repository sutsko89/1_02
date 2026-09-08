"""
Модели данных для приложения "Казначей".

Используются dataclasses для представления сущностей предметной области.
"""
from dataclasses import dataclass, field
from datetime import datetime
from typing import Optional


@dataclass
class Category:
    """Категория доходов или расходов."""
    id: int
    name: str
    type: str  # "income" или "expense"
    is_active: bool = True
    monthly_limit: float = 0.0
    created_at: str = field(default_factory=lambda: datetime.now().isoformat())

    def __post_init__(self):
        if self.type not in ("income", "expense"):
            raise ValueError(f"Недопустимый тип категории: {self.type}")
        if self.monthly_limit < 0:
            raise ValueError("Лимит не может быть отрицательным")

    @classmethod
    def from_db_row(cls, row: dict) -> "Category":
        """Создание модели из строки БД."""
        return cls(
            id=row["id"],
            name=row["name"],
            type=row["type"],
            is_active=bool(row["is_active"]),
            monthly_limit=float(row["monthly_limit"] or 0),
            created_at=row["created_at"],
        )

    def to_db_dict(self) -> dict:
        """Преобразование модели в словарь для вставки/обновления в БД."""
        return {
            "name": self.name,
            "type": self.type,
            "is_active": 1 if self.is_active else 0,
            "monthly_limit": self.monthly_limit,
            "created_at": self.created_at,
        }

    def __repr__(self):
        return f"Category(id={self.id}, name='{self.name}', type='{self.type}')"


@dataclass
class Transaction:
    """Финансовая операция (доход или расход)."""
    id: int
    type: str  # "income" или "expense"
    amount: float
    category_id: int
    date: str  # YYYY-MM-DD
    description: Optional[str] = None
    currency: str = "RUB"
    is_template: bool = False
    created_at: str = field(default_factory=lambda: datetime.now().isoformat())
    updated_at: Optional[str] = None

    def __post_init__(self):
        if self.type not in ("income", "expense"):
            raise ValueError(f"Недопустимый тип операции: {self.type}")
        if self.amount <= 0:
            raise ValueError("Сумма должна быть положительной")

    @classmethod
    def from_db_row(cls, row) -> "Transaction":
        """Создание модели из строки БД."""
        return cls(
            id=row["id"],
            type=row["type"],
            amount=float(row["amount"]),
            category_id=row["category_id"],
            date=row["date"],
            description=row["description"] if row["description"] else None,
            currency=row["currency"] if row["currency"] else "RUB",
            is_template=bool(row["is_template"]) if row["is_template"] is not None else False,
            created_at=row["created_at"],
            updated_at=row["updated_at"] if row["updated_at"] else None,
        )

    def to_db_dict(self, include_id: bool = False) -> dict:
        """Преобразование модели в словарь для вставки/обновления в БД."""
        result = {
            "type": self.type,
            "amount": self.amount,
            "category_id": self.category_id,
            "date": self.date,
            "description": self.description,
            "currency": self.currency,
            "is_template": 1 if self.is_template else 0,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }
        if include_id:
            result["id"] = self.id
        return result

    def __repr__(self):
        return f"Transaction(id={self.id}, type='{self.type}', amount={self.amount}, date='{self.date}')"


@dataclass
class AppSettings:
    """Настройки приложения (ключ-значение)."""
    key: str
    value: str

    @classmethod
    def from_db_row(cls, row: dict) -> "AppSettings":
        """Создание модели из строки БД."""
        return cls(
            key=row["key"],
            value=row["value"],
        )

    def to_db_dict(self) -> dict:
        """Преобразование модели в словарь для вставки/обновления в БД."""
        return {
            "key": self.key,
            "value": self.value,
        }

    def __repr__(self):
        return f"AppSettings(key='{self.key}', value='{self.value}')"


@dataclass
class SchemaVersion:
    """Версия схемы базы данных."""
    version: int
    applied_at: str

    @classmethod
    def from_db_row(cls, row: dict) -> "SchemaVersion":
        """Создание модели из строки БД."""
        return cls(
            version=row["version"],
            applied_at=row["applied_at"],
        )

    def to_db_dict(self) -> dict:
        """Преобразование модели в словарь для вставки в БД."""
        return {
            "version": self.version,
            "applied_at": self.applied_at,
        }

    def __repr__(self):
        return f"SchemaVersion(version={self.version}, applied_at='{self.applied_at}')"
