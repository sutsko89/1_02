"""
Модуль безопасности: хэширование и проверка ПИН/пароля.
"""

import hashlib
import secrets
from typing import Optional


class SecurityModule:
    """Модуль для безопасного хэширования и проверки ПИН/пароля."""

    def __init__(self):
        """Инициализация модуля безопасности."""
        self.salt_length = 32

    def _generate_salt(self) -> str:
        """
        Генерация криптографически стойкой соли.

        Returns:
            str: Соль в виде hex-строки.
        """
        return secrets.token_hex(self.salt_length)

    def hash_pin(self, pin: str) -> str:
        """
        Хэширование ПИН-кода или пароля.

        Args:
            pin: ПИН-код (4-6 цифр) или пароль (8+ символов).

        Returns:
            str: Хэш в формате "salt$hash".
        """
        salt = self._generate_salt()
        # Использование SHA-256 с солью
        salted_hash = hashlib.sha256((salt + pin).encode('utf-8')).hexdigest()
        return f"{salt}${salted_hash}"

    def verify_pin(self, pin: str, stored_hash: str) -> bool:
        """
        Проверка ПИН-кода или пароля.

        Args:
            pin: Введённый ПИН-код или пароль.
            stored_hash: Сохранённый хэш в формате "salt$hash".

        Returns:
            bool: True, если ПИН/пароль верный.
        """
        try:
            salt, expected_hash = stored_hash.split('$')
            computed_hash = hashlib.sha256((salt + pin).encode('utf-8')).hexdigest()
            return secrets.compare_digest(computed_hash, expected_hash)
        except ValueError:
            # Неверный формат хэша
            return False

    def validate_pin_format(self, pin: str) -> tuple[bool, str]:
        """
        Проверка формата ПИН-кода или пароля.

        Args:
            pin: Строка для проверки.

        Returns:
            tuple[bool, str]: (успех, сообщение об ошибке).
        """
        if not pin:
            return False, "ПИН-код не может быть пустым"

        # Проверка на ПИН (только цифры, 4-6 символов)
        if pin.isdigit():
            if len(pin) < 4 or len(pin) > 6:
                return False, "ПИН-код должен содержать от 4 до 6 цифр"
            return True, ""

        # Проверка на пароль (минимум 8 символов)
        if len(pin) < 8:
            return False, "Пароль должен содержать минимум 8 символов"

        return True, ""


# Глобальный экземпляр
security_module = SecurityModule()
