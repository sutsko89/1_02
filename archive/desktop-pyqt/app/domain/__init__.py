"""
Доменный слой приложения "Казначей".

Экспорт основных классов и функций.
"""
from app.domain.models import Category, Transaction, AppSettings, SchemaVersion
from app.domain.validators import (
    validate_category_name,
    validate_transaction_amount,
    validate_date_iso,
    validate_monthly_limit,
    validate_pin_code,
    validate_password,
    validate_currency,
    validate_type,
)
from app.domain.exceptions import (
    DomainError,
    ValidationError,
    CategoryHasTransactionsError,
    NotFoundError,
    BusinessRuleError,
)
from app.domain.services import (
    BalanceService,
    CategoryService,
    TransactionService,
    BudgetService,
)

__all__ = [
    # Модели
    "Category",
    "Transaction",
    "AppSettings",
    "SchemaVersion",
    # Валидаторы
    "validate_category_name",
    "validate_transaction_amount",
    "validate_date_iso",
    "validate_monthly_limit",
    "validate_pin_code",
    "validate_password",
    "validate_currency",
    "validate_type",
    # Исключения
    "DomainError",
    "ValidationError",
    "CategoryHasTransactionsError",
    "NotFoundError",
    "BusinessRuleError",
    # Сервисы
    "BalanceService",
    "CategoryService",
    "TransactionService",
    "BudgetService",
]
