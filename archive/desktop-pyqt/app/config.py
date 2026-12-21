"""
Конфигурация приложения.
"""

import os
from pathlib import Path

# Базовая директория приложения (где лежит main.py)
BASE_DIR = Path(__file__).resolve().parent.parent

# Директория с данными (рядом с исполняемым файлом)
DATA_DIR = BASE_DIR

# Файл базы данных
DB_PATH = DATA_DIR / "kaznachei.db"

# Директория для бэкапов
BACKUP_DIR = DATA_DIR / "backup"

# Директория с миграциями
MIGRATIONS_DIR = BASE_DIR / "migrations"

# Настройки безопасности
MAX_LOGIN_ATTEMPTS = 10
LOGIN_TIMEOUT_SECONDS = 60
MIN_PIN_LENGTH = 4
MAX_PIN_LENGTH = 6
MIN_PASSWORD_LENGTH = 8

# Локализация
DEFAULT_CURRENCY = "RUB"
LOCALE = "ru_RU"

# Версия схемы БД (текущая)
CURRENT_SCHEMA_VERSION = 1
