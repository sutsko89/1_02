"""
Модуль безопасности: хэширование и проверка ПИН/пароля через bcrypt.

Раньше использовался SHA-256 + ручная соль (одна итерация) — слабо против
перебора на современном железе. Перешли на bcrypt (Blowfish-based key
stretching) с work-factor 12. Формат сохранённого хэша — стандартный
bcrypt "$2b$12$...".
"""

from typing import Optional

import bcrypt

from app.db.database import Database


class SecurityModule:
    """Модуль для безопасного хэширования и проверки ПИН/пароля."""

    # Work-factor bcrypt. 12 — баланс между скоростью (≈200 мс на современном CPU)
    # и устойчивостью к перебору. Для личного проекта — более чем достаточно.
    BCRYPT_ROUNDS = 12

    def __init__(self, db: Database = None):
        """Инициализация модуля безопасности."""
        self.db = db

    def hash_pin(self, pin: str) -> str:
        """
        Хэширование ПИН-кода или пароля через bcrypt.

        Args:
            pin: ПИН-код (4-6 цифр) или пароль (8+ символов).

        Returns:
            str: bcrypt-хэш в формате "$2b$12$...".
        """
        if not pin:
            raise ValueError("ПИН/пароль не может быть пустым")
        return bcrypt.hashpw(
            pin.encode("utf-8"),
            bcrypt.gensalt(rounds=self.BCRYPT_ROUNDS),
        ).decode("utf-8")

    def verify_pin(self, pin: str, stored_hash: Optional[str] = None) -> bool:
        """
        Проверка ПИН-кода или пароля.

        Args:
            pin: Введённый ПИН-код или пароль.
            stored_hash: Сохранённый bcrypt-хэш. Если None, берётся из БД.

        Returns:
            bool: True, если ПИН/пароль верный.
        """
        if not pin:
            return False

        if stored_hash is None:
            if self.db is None:
                return False
            conn = self.db.get_connection()
            result = conn.execute(
                "SELECT value FROM app_settings WHERE key = ?",
                ("pin_hash",),
            ).fetchone()
            if result is None:
                return False
            stored_hash = result["value"] if "value" in result.keys() else result[0]

        # bcrypt-хэш всегда начинается с "$2"
        if not stored_hash or not stored_hash.startswith("$2"):
            return False

        try:
            return bcrypt.checkpw(pin.encode("utf-8"), stored_hash.encode("utf-8"))
        except (ValueError, TypeError):
            return False

    def pin_exists(self) -> bool:
        """Проверка наличия установленного ПИН в БД."""
        if self.db is None:
            return False
        conn = self.db.get_connection()
        result = conn.execute(
            "SELECT value FROM app_settings WHERE key = ?",
            ("pin_hash",),
        ).fetchone()
        if result is None:
            return False
        value = result["value"] if "value" in result.keys() else result[0]
        return bool(value) and value.startswith("$2")

    def set_pin(self, pin: str) -> None:
        """Установка нового ПИН в БД."""
        if self.db is None:
            raise ValueError("Database not initialized")

        is_valid, error_msg = self.validate_pin_format(pin)
        if not is_valid:
            raise ValueError(error_msg)

        pin_hash = self.hash_pin(pin)
        conn = self.db.get_connection()
        conn.execute(
            "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)",
            ("pin_hash", pin_hash),
        )
        conn.commit()

    def validate_pin_format(self, pin: str) -> tuple[bool, str]:
        """
        Проверка формата ПИН-кода или пароля.

        Returns:
            tuple[bool, str]: (успех, сообщение об ошибке).
        """
        if not pin:
            return False, "ПИН-код не может быть пустым"

        # ПИН — только цифры, 4-6 символов
        if pin.isdigit():
            if len(pin) < 4 or len(pin) > 6:
                return False, "ПИН-код должен содержать от 4 до 6 цифр"
            return True, ""

        # Пароль — минимум 8 символов
        if len(pin) < 8:
            return False, "Пароль должен содержать минимум 8 символов"
        return True, ""


# Глобальный экземпляр без БД (для тестов формата ПИН).
# Для реальной работы с БД создавайте SecurityModule(db) явно.
security_module = SecurityModule()
