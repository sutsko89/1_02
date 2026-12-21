"""
Кастомные исключения для доменного слоя приложения "Казначей".
"""


class DomainError(Exception):
    """Базовое исключение для доменной логики."""
    pass


class ValidationError(DomainError):
    """Ошибка валидации данных."""
    pass


class CategoryHasTransactionsError(DomainError):
    """Попытка удалить категорию, у которой есть связанные операции."""
    pass


class NotFoundError(DomainError):
    """Запрошенный объект не найден в БД."""
    pass


class BusinessRuleError(DomainError):
    """Нарушение бизнес-правила (например, превышение лимита при создании)."""
    pass
