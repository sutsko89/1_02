"""
Тесты для модуля безопасности.
"""

import pytest

from app.security.auth import SecurityModule, security_module


class TestSecurityModule:
    """Тесты для класса SecurityModule."""

    def setup_method(self):
        """Создание экземпляра SecurityModule для каждого теста."""
        self.module = SecurityModule()

    def test_hash_pin_different_for_same_input(self):
        """Тест что хэши одного ПИН различаются (из-за соли)."""
        pin = "1234"
        hash1 = self.module.hash_pin(pin)
        hash2 = self.module.hash_pin(pin)
        assert hash1 != hash2  # Соли разные

    def test_verify_pin_correct(self):
        """Тест проверки верного ПИН."""
        pin = "5678"
        stored_hash = self.module.hash_pin(pin)
        assert self.module.verify_pin(pin, stored_hash) is True

    def test_verify_pin_incorrect(self):
        """Тест проверки неверного ПИН."""
        pin = "1234"
        stored_hash = self.module.hash_pin(pin)
        assert self.module.verify_pin("5678", stored_hash) is False

    def test_validate_pin_format_valid_4_digits(self):
        """Тест валидации ПИН из 4 цифр."""
        success, message = self.module.validate_pin_format("1234")
        assert success is True
        assert message == ""

    def test_validate_pin_format_valid_6_digits(self):
        """Тест валидации ПИН из 6 цифр."""
        success, message = self.module.validate_pin_format("123456")
        assert success is True
        assert message == ""

    def test_validate_pin_format_invalid_3_digits(self):
        """Тест валидации ПИН из 3 цифр (невалидно)."""
        success, message = self.module.validate_pin_format("123")
        assert success is False
        assert "4 до 6" in message

    def test_validate_pin_format_invalid_7_digits(self):
        """Тест валидации ПИН из 7 цифр (невалидно)."""
        success, message = self.module.validate_pin_format("1234567")
        assert success is False
        assert "4 до 6" in message

    def test_validate_pin_format_valid_password(self):
        """Тест валидации пароля от 8 символов."""
        success, message = self.module.validate_pin_format("mypassword")
        assert success is True
        assert message == ""

    def test_validate_pin_format_invalid_short_password(self):
        """Тест валидации короткого пароля (невалидно)."""
        success, message = self.module.validate_pin_format("short")
        assert success is False
        assert "минимум 8" in message

    def test_validate_pin_format_empty(self):
        """Тест валидации пустой строки."""
        success, message = self.module.validate_pin_format("")
        assert success is False
        assert "пустым" in message

    def test_verify_pin_invalid_hash_format(self):
        """Тест проверки с некорректным форматом хэша."""
        assert self.module.verify_pin("1234", "invalid_hash") is False

    def test_global_security_module_exists(self):
        """Тест существования глобального экземпляра."""
        assert security_module is not None
        assert isinstance(security_module, SecurityModule)
