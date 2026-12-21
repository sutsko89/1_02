"""
Тесты для валидаторов приложения "Казначей".
"""
import pytest
from math import nan, inf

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


class TestValidateCategoryName:
    """Тесты валидации имени категории."""
    
    def test_valid_name_simple(self):
        """Простое валидное имя."""
        validate_category_name("Продукты")  # Не должно бросать исключение
    
    def test_valid_name_with_spaces(self):
        """Имя с пробелами."""
        validate_category_name("Домашние расходы")  # Не должно бросать исключение
    
    def test_valid_name_with_hyphen(self):
        """Имя с дефисом."""
        validate_category_name("Авто-расходы")  # Не должно бросать исключение
    
    def test_valid_name_with_underscore(self):
        """Имя с underscore."""
        validate_category_name("IT_услуги")  # Не должно бросать исключение
    
    def test_valid_name_max_length(self):
        """Имя максимальной длины (64 символа)."""
        validate_category_name("A" * 64)  # Не должно бросать исключение
    
    def test_invalid_empty_string(self):
        """Пустая строка."""
        with pytest.raises(ValueError, match="непустой строкой"):
            validate_category_name("")
    
    def test_invalid_whitespace_only(self):
        """Строка только из пробелов."""
        with pytest.raises(ValueError, match="только из пробелов"):
            validate_category_name("   ")
    
    def test_invalid_too_long(self):
        """Слишком длинное имя."""
        with pytest.raises(ValueError, match="64 символа"):
            validate_category_name("A" * 65)
    
    def test_invalid_special_chars(self):
        """Недопустимые специальные символы."""
        with pytest.raises(ValueError, match="недопустимые символы"):
            validate_category_name("Test@Category!")
    
    def test_invalid_none(self):
        """None вместо строки."""
        with pytest.raises(ValueError):
            validate_category_name(None)


class TestValidateTransactionAmount:
    """Тесты валидации суммы операции."""
    
    def test_valid_positive(self):
        """Положительная сумма."""
        validate_transaction_amount(100.50)  # Не должно бросать исключение
    
    def test_valid_integer(self):
        """Целочисленная сумма."""
        validate_transaction_amount(1000)  # Не должно бросать исключение
    
    def test_valid_small_amount(self):
        """Маленькая положительная сумма."""
        validate_transaction_amount(0.01)  # Не должно бросать исключение
    
    def test_invalid_zero(self):
        """Нулевая сумма."""
        with pytest.raises(ValueError, match="положительной"):
            validate_transaction_amount(0)
    
    def test_invalid_negative(self):
        """Отрицательная сумма."""
        with pytest.raises(ValueError, match="положительной"):
            validate_transaction_amount(-100)
    
    def test_invalid_nan(self):
        """NaN."""
        with pytest.raises(ValueError, match="NaN"):
            validate_transaction_amount(nan)
    
    def test_invalid_inf(self):
        """Бесконечность."""
        with pytest.raises(ValueError, match="бесконечностью"):
            validate_transaction_amount(inf)
    
    def test_invalid_string(self):
        """Строка вместо числа."""
        with pytest.raises(ValueError, match="числом"):
            validate_transaction_amount("100")


class TestValidateDateISO:
    """Тесты валидации даты в формате ISO."""
    
    def test_valid_date(self):
        """Валидная дата."""
        validate_date_iso("2024-01-15")  # Не должно бросать исключение
    
    def test_valid_date_leap_year(self):
        """Дата високосного года."""
        validate_date_iso("2024-02-29")  # Не должно бросать исключение
    
    def test_invalid_format_no_dashes(self):
        """Неверный формат без дефисов."""
        with pytest.raises(ValueError, match="YYYY-MM-DD"):
            validate_date_iso("20240115")
    
    def test_invalid_format_slashes(self):
        """Неверный формат со слешами."""
        with pytest.raises(ValueError, match="YYYY-MM-DD"):
            validate_date_iso("15/01/2024")
    
    def test_invalid_date_not_exist(self):
        """Несуществующая дата."""
        with pytest.raises(ValueError, match="Некорректная дата"):
            validate_date_iso("2024-02-30")
    
    def test_invalid_date_month_13(self):
        """13-й месяц."""
        with pytest.raises(ValueError, match="Некорректная дата"):
            validate_date_iso("2024-13-01")
    
    def test_invalid_empty(self):
        """Пустая строка."""
        with pytest.raises(ValueError, match="непустой строкой"):
            validate_date_iso("")
    
    def test_invalid_none(self):
        """None вместо строки."""
        with pytest.raises(ValueError):
            validate_date_iso(None)


class TestValidateMonthlyLimit:
    """Тесты валидации месячного лимита."""
    
    def test_valid_positive(self):
        """Положительный лимит."""
        validate_monthly_limit(10000)  # Не должно бросать исключение
    
    def test_valid_zero(self):
        """Нулевой лимит (без лимита)."""
        validate_monthly_limit(0)  # Не должно бросать исключение
    
    def test_valid_float(self):
        """Дробный лимит."""
        validate_monthly_limit(10000.50)  # Не должно бросать исключение
    
    def test_invalid_negative(self):
        """Отрицательный лимит."""
        with pytest.raises(ValueError, match="отрицательным"):
            validate_monthly_limit(-100)
    
    def test_invalid_nan(self):
        """NaN."""
        with pytest.raises(ValueError, match="NaN"):
            validate_monthly_limit(nan)
    
    def test_invalid_string(self):
        """Строка вместо числа."""
        with pytest.raises(ValueError, match="числом"):
            validate_monthly_limit("10000")


class TestValidatePinCode:
    """Тесты валидации ПИН-кода."""
    
    def test_valid_4_digits(self):
        """4 цифры."""
        validate_pin_code("1234")  # Не должно бросать исключение
    
    def test_valid_5_digits(self):
        """5 цифр."""
        validate_pin_code("56789")  # Не должно бросать исключение
    
    def test_valid_6_digits(self):
        """6 цифр."""
        validate_pin_code("123456")  # Не должно бросать исключение
    
    def test_invalid_3_digits(self):
        """3 цифры (слишком мало)."""
        with pytest.raises(ValueError, match="от 4 до 6 цифр"):
            validate_pin_code("123")
    
    def test_invalid_7_digits(self):
        """7 цифр (слишком много)."""
        with pytest.raises(ValueError, match="от 4 до 6 цифр"):
            validate_pin_code("1234567")
    
    def test_invalid_letters(self):
        """Буквы вместо цифр."""
        with pytest.raises(ValueError, match="от 4 до 6 цифр"):
            validate_pin_code("12ab")
    
    def test_invalid_empty(self):
        """Пустая строка."""
        with pytest.raises(ValueError, match="непустой строкой"):
            validate_pin_code("")
    
    def test_invalid_none(self):
        """None вместо строки."""
        with pytest.raises(ValueError):
            validate_pin_code(None)


class TestValidatePassword:
    """Тесты валидации пароля."""
    
    def test_valid_min_length(self):
        """Минимальная длина (8 символов)."""
        validate_password("pass1234")  # Не должно бросать исключение
    
    def test_valid_longer(self):
        """Длинный пароль."""
        validate_password("MySecureP@ssw0rd123")  # Не должно бросать исключение
    
    def test_invalid_short(self):
        """Слишком короткий пароль."""
        with pytest.raises(ValueError, match="не менее 8 символов"):
            validate_password("short1")
    
    def test_invalid_no_letter(self):
        """Пароль без букв."""
        with pytest.raises(ValueError, match="хотя бы одну букву"):
            validate_password("12345678")
    
    def test_invalid_no_digit(self):
        """Пароль без цифр."""
        with pytest.raises(ValueError, match="хотя бы одну цифру"):
            validate_password("abcdefgh")
    
    def test_invalid_empty(self):
        """Пустая строка."""
        with pytest.raises(ValueError, match="непустой строкой"):
            validate_password("")
    
    def test_invalid_none(self):
        """None вместо строки."""
        with pytest.raises(ValueError):
            validate_password(None)


class TestValidateCurrency:
    """Тесты валидации кода валюты."""
    
    def test_valid_rub(self):
        """RUB."""
        validate_currency("RUB")  # Не должно бросать исключение
    
    def test_valid_usd(self):
        """USD."""
        validate_currency("USD")  # Не должно бросать исключение
    
    def test_valid_eur(self):
        """EUR."""
        validate_currency("EUR")  # Не должно бросать исключение
    
    def test_invalid_lowercase(self):
        """Строчные буквы."""
        with pytest.raises(ValueError, match="3-буквенным кодом"):
            validate_currency("rub")
    
    def test_invalid_length(self):
        """Неверная длина."""
        with pytest.raises(ValueError, match="3-буквенным кодом"):
            validate_currency("RU")
    
    def test_invalid_numbers(self):
        """Цифры вместо букв."""
        with pytest.raises(ValueError, match="3-буквенным кодом"):
            validate_currency("123")
    
    def test_invalid_empty(self):
        """Пустая строка."""
        with pytest.raises(ValueError, match="непустой строкой"):
            validate_currency("")


class TestValidateType:
    """Тесты валидации типа сущности."""
    
    def test_valid_income(self):
        """Тип income."""
        validate_type("income")  # Не должно бросать исключение
    
    def test_valid_expense(self):
        """Тип expense."""
        validate_type("expense")  # Не должно бросать исключение
    
    def test_invalid_transfer(self):
        """Недопустимый тип transfer."""
        with pytest.raises(ValueError, match="одним из"):
            validate_type("transfer")
    
    def test_invalid_empty(self):
        """Пустая строка."""
        with pytest.raises(ValueError, match="одним из"):
            validate_type("")
    
    def test_custom_allowed_types(self):
        """Пользовательский набор допустимых типов."""
        validate_type("type1", allowed_types=("type1", "type2"))  # Не должно бросать исключение
        
        with pytest.raises(ValueError):
            validate_type("type3", allowed_types=("type1", "type2"))
