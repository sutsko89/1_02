"""
Модуль безопасности: хэширование и проверка ПИН/пароля.
"""

import hashlib
import secrets
from typing import Optional

from app.db.database import Database


class SecurityModule:
    """Модуль для безопасного хэширования и проверки ПИН/пароля."""

    def __init__(self, db: Database = None):
        """Инициализация модуля безопасности."""
        self.db = db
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

    def verify_pin(self, pin: str, stored_hash: Optional[str] = None) -> bool:
        """
        Проверка ПИН-кода или пароля.

        Args:
            pin: Введённый ПИН-код или пароль.
            stored_hash: Сохранённый хэш в формате "salt$hash". 
                         Если None, берётся из БД.

        Returns:
            bool: True, если ПИН/пароль верный.
        """
        if stored_hash is None:
            if self.db is None:
                return False
            # Получаем хэш из БД
            conn = self.db.get_connection()
            result = conn.execute(
                "SELECT value FROM app_settings WHERE key = ?",
                ('pin_hash',)
            ).fetchone()
            if result is None:
                return False
            stored_hash = result['value']
        
        try:
            salt, expected_hash = stored_hash.split('$')
            computed_hash = hashlib.sha256((salt + pin).encode('utf-8')).hexdigest()
            return secrets.compare_digest(computed_hash, expected_hash)
        except ValueError:
            # Неверный формат хэша
            return False

    def pin_exists(self) -> bool:
        """
        Проверка наличия установленного ПИН в БД.

        Returns:
            bool: True, если ПИН уже установлен.
        """
        if self.db is None:
            return False
        conn = self.db.get_connection()
        result = conn.execute(
            "SELECT value FROM app_settings WHERE key = ?",
            ('pin_hash',)
        ).fetchone()
        return result is not None and len(result['value']) > 0

    def set_pin(self, pin: str) -> None:
        """
        Установка нового ПИН в БД.

        Args:
            pin: ПИН-код или пароль для установки.
        """
        if self.db is None:
            raise ValueError("Database not initialized")
        
        # Проверяем формат
        is_valid, error_msg = self.validate_pin_format(pin)
        if not is_valid:
            raise ValueError(error_msg)
        
        # Хэшируем и сохраняем
        pin_hash = self.hash_pin(pin)
        conn = self.db.get_connection()
        conn.execute(
            "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)",
            ('pin_hash', pin_hash)
        )
        conn.commit()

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
