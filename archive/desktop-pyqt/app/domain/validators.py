"""
Валидаторы для приложения "Казначей".

Все функции бросают ValueError с понятным сообщением при ошибке.
"""
import re
from datetime import datetime
from math import isnan, isinf
from typing import Optional


def validate_category_name(name: str) -> None:
    """
    Валидация имени категории.
    
    Требования:
    - Не пустая строка
    - Длина <= 64 символов
    - Без экстремальных символов (только буквы, цифры, пробелы, дефис, underscore)
    
    :raises ValueError: Если имя некорректно
    """
    if not name or not isinstance(name, str):
        raise ValueError("Имя категории должно быть непустой строкой")
    
    name_stripped = name.strip()
    if len(name_stripped) == 0:
        raise ValueError("Имя категории не может состоять только из пробелов")
    
    if len(name_stripped) > 64:
        raise ValueError("Имя категории не должно превышать 64 символа")
    
    # Разрешаем буквы (включая кириллицу), цифры, пробелы, дефис, underscore
    if not re.match(r'^[\w\s\-а-яА-ЯёЁ]+$', name_stripped):
        raise ValueError(
            "Имя категории содержит недопустимые символы. "
            "Разрешены буквы, цифры, пробелы, дефис и underscore"
        )


def validate_transaction_amount(amount: float) -> None:
    """
    Валидация суммы операции.
    
    Требования:
    - amount > 0
    - Не NaN
    - Не inf
    
    :raises ValueError: Если сумма некорректна
    """
    if not isinstance(amount, (int, float)):
        raise ValueError("Сумма должна быть числом")
    
    if isnan(amount):
        raise ValueError("Сумма не может быть NaN")
    
    if isinf(amount):
        raise ValueError("Сумма не может быть бесконечностью")
    
    if amount <= 0:
        raise ValueError("Сумма операции должна быть положительной")


def validate_date_iso(date_str: str) -> None:
    """
    Валидация даты в формате ISO (YYYY-MM-DD).
    
    Требования:
    - Формат строго YYYY-MM-DD
    - Корректная календарная дата
    
    :raises ValueError: Если дата некорректна
    """
    if not date_str or not isinstance(date_str, str):
        raise ValueError("Дата должна быть непустой строкой")
    
    # Проверка формата через regex
    if not re.match(r'^\d{4}-\d{2}-\d{2}$', date_str):
        raise ValueError("Дата должна быть в формате YYYY-MM-DD")
    
    # Проверка корректности календарной даты
    try:
        datetime.strptime(date_str, "%Y-%m-%d")
    except ValueError:
        raise ValueError(f"Некорректная дата: {date_str}")


def validate_monthly_limit(value: float) -> None:
    """
    Валидация месячного лимита.
    
    Требования:
    - value >= 0
    - Не NaN
    
    :raises ValueError: Если лимит некорректен
    """
    if not isinstance(value, (int, float)):
        raise ValueError("Лимит должен быть числом")
    
    if isnan(value):
        raise ValueError("Лимит не может быть NaN")
    
    if value < 0:
        raise ValueError("Лимит не может быть отрицательным")


def validate_pin_code(pin: str) -> None:
    """
    Валидация ПИН-кода.
    
    Требования:
    - 4–6 цифр
    
    :raises ValueError: Если ПИН некорректен
    """
    if not pin or not isinstance(pin, str):
        raise ValueError("ПИН-код должен быть непустой строкой")
    
    if not re.match(r'^\d{4,6}$', pin):
        raise ValueError("ПИН-код должен содержать от 4 до 6 цифр")


def validate_password(password: str) -> None:
    """
    Валидация пароля.
    
    Требования:
    - Длина >= 8 символов
    - Наличие хотя бы одной буквы и одной цифры
    
    :raises ValueError: Если пароль некорректен
    """
    if not password or not isinstance(password, str):
        raise ValueError("Пароль должен быть непустой строкой")
    
    if len(password) < 8:
        raise ValueError("Пароль должен содержать не менее 8 символов")
    
    has_letter = any(c.isalpha() for c in password)
    has_digit = any(c.isdigit() for c in password)
    
    if not has_letter:
        raise ValueError("Пароль должен содержать хотя бы одну букву")
    
    if not has_digit:
        raise ValueError("Пароль должен содержать хотя бы одну цифру")


def validate_currency(currency: str) -> None:
    """
    Валидация кода валюты.
    
    Требования:
    - 3 буквы латиницы (стандарт ISO 4217)
    
    :raises ValueError: Если валюта некорректна
    """
    if not currency or not isinstance(currency, str):
        raise ValueError("Валюта должна быть непустой строкой")
    
    if not re.match(r'^[A-Z]{3}$', currency):
        raise ValueError("Валюта должна быть 3-буквенным кодом (ISO 4217)")


def validate_type(entity_type: str, allowed_types: Optional[tuple] = None) -> None:
    """
    Валидация типа сущности (income/expense).
    
    :param entity_type: Тип для проверки
    :param allowed_types: Кортеж допустимых типов (по умолчанию ("income", "expense"))
    :raises ValueError: Если тип недопустим
    """
    if allowed_types is None:
        allowed_types = ("income", "expense")
    
    if not entity_type or entity_type not in allowed_types:
        raise ValueError(f"Тип должен быть одним из: {', '.join(allowed_types)}")
