"""
Тесты для моделей данных приложения "Казначей".
"""
import pytest
from datetime import datetime

from app.domain.models import Category, Transaction, AppSettings, SchemaVersion


class TestCategory:
    """Тесты модели Category."""
    
    def test_create_category_valid(self):
        """Создание валидной категории."""
        category = Category(
            id=1,
            name="Продукты",
            type="expense",
            is_active=True,
            monthly_limit=10000.0,
            created_at="2024-01-01T00:00:00",
        )
        
        assert category.id == 1
        assert category.name == "Продукты"
        assert category.type == "expense"
        assert category.is_active is True
        assert category.monthly_limit == 10000.0
    
    def test_create_category_invalid_type(self):
        """Создание категории с недопустимым типом."""
        with pytest.raises(ValueError, match="Недопустимый тип категории"):
            Category(
                id=1,
                name="Тест",
                type="invalid",
            )
    
    def test_create_category_negative_limit(self):
        """Создание категории с отрицательным лимитом."""
        with pytest.raises(ValueError, match="Лимит не может быть отрицательным"):
            Category(
                id=1,
                name="Тест",
                type="expense",
                monthly_limit=-100,
            )
    
    def test_category_from_db_row(self):
        """Создание модели из строки БД."""
        row = {
            "id": 5,
            "name": "Зарплата",
            "type": "income",
            "is_active": 1,
            "monthly_limit": 0,
            "created_at": "2024-01-15T10:30:00",
        }
        
        category = Category.from_db_row(row)
        
        assert category.id == 5
        assert category.name == "Зарплата"
        assert category.type == "income"
        assert category.is_active is True
        assert category.monthly_limit == 0.0
    
    def test_category_to_db_dict(self):
        """Преобразование модели в словарь для БД."""
        category = Category(
            id=1,
            name="Развлечения",
            type="expense",
            is_active=False,
            monthly_limit=5000.0,
            created_at="2024-01-01T00:00:00",
        )
        
        db_dict = category.to_db_dict()
        
        assert db_dict["name"] == "Развлечения"
        assert db_dict["type"] == "expense"
        assert db_dict["is_active"] == 0
        assert db_dict["monthly_limit"] == 5000.0
    
    def test_category_repr(self):
        """Проверка строкового представления."""
        category = Category(
            id=42,
            name="Тест",
            type="income",
        )
        
        repr_str = repr(category)
        
        assert "id=42" in repr_str
        assert "name='Тест'" in repr_str
        assert "type='income'" in repr_str


class TestTransaction:
    """Тесты модели Transaction."""
    
    def test_create_transaction_valid(self):
        """Создание валидной операции."""
        transaction = Transaction(
            id=1,
            type="expense",
            amount=1500.50,
            category_id=3,
            date="2024-01-15",
            description="Обед в кафе",
            currency="RUB",
            is_template=False,
        )
        
        assert transaction.id == 1
        assert transaction.type == "expense"
        assert transaction.amount == 1500.50
        assert transaction.category_id == 3
        assert transaction.date == "2024-01-15"
        assert transaction.description == "Обед в кафе"
        assert transaction.currency == "RUB"
        assert transaction.is_template is False
    
    def test_create_transaction_invalid_type(self):
        """Создание операции с недопустимым типом."""
        with pytest.raises(ValueError, match="Недопустимый тип операции"):
            Transaction(
                id=1,
                type="transfer",
                amount=100,
                category_id=1,
                date="2024-01-15",
            )
    
    def test_create_transaction_zero_amount(self):
        """Создание операции с нулевой суммой."""
        with pytest.raises(ValueError, match="Сумма должна быть положительной"):
            Transaction(
                id=1,
                type="expense",
                amount=0,
                category_id=1,
                date="2024-01-15",
            )
    
    def test_create_transaction_negative_amount(self):
        """Создание операции с отрицательной суммой."""
        with pytest.raises(ValueError, match="Сумма должна быть положительной"):
            Transaction(
                id=1,
                type="expense",
                amount=-100,
                category_id=1,
                date="2024-01-15",
            )
    
    def test_transaction_from_db_row(self):
        """Создание модели из строки БД."""
        row = {
            "id": 10,
            "type": "income",
            "amount": 50000,
            "category_id": 2,
            "date": "2024-01-20",
            "description": "Премия",
            "currency": "RUB",
            "is_template": 0,
            "created_at": "2024-01-20T15:00:00",
            "updated_at": None,
        }
        
        transaction = Transaction.from_db_row(row)
        
        assert transaction.id == 10
        assert transaction.type == "income"
        assert transaction.amount == 50000.0
        assert transaction.category_id == 2
        assert transaction.description == "Премия"
        assert transaction.is_template is False
        assert transaction.updated_at is None
    
    def test_transaction_to_db_dict(self):
        """Преобразование модели в словарь для БД."""
        transaction = Transaction(
            id=5,
            type="expense",
            amount=2000,
            category_id=4,
            date="2024-01-18",
            description="Такси",
            currency="RUB",
            is_template=True,
        )
        
        db_dict = transaction.to_db_dict(include_id=True)
        
        assert db_dict["id"] == 5
        assert db_dict["type"] == "expense"
        assert db_dict["amount"] == 2000
        assert db_dict["is_template"] == 1
    
    def test_transaction_repr(self):
        """Проверка строкового представления."""
        transaction = Transaction(
            id=99,
            type="income",
            amount=100500,
            category_id=1,
            date="2024-12-31",
        )
        
        repr_str = repr(transaction)
        
        assert "id=99" in repr_str
        assert "amount=100500" in repr_str
        assert "date='2024-12-31'" in repr_str


class TestAppSettings:
    """Тесты модели AppSettings."""
    
    def test_create_settings_valid(self):
        """Создание валидных настроек."""
        settings = AppSettings(
            key="pin_hash",
            value="abc123hash",
        )
        
        assert settings.key == "pin_hash"
        assert settings.value == "abc123hash"
    
    def test_settings_from_db_row(self):
        """Создание модели из строки БД."""
        row = {
            "key": "currency",
            "value": "EUR",
        }
        
        settings = AppSettings.from_db_row(row)
        
        assert settings.key == "currency"
        assert settings.value == "EUR"
    
    def test_settings_to_db_dict(self):
        """Преобразование модели в словарь для БД."""
        settings = AppSettings(
            key="db_path",
            value="/path/to/db.sqlite",
        )
        
        db_dict = settings.to_db_dict()
        
        assert db_dict["key"] == "db_path"
        assert db_dict["value"] == "/path/to/db.sqlite"


class TestSchemaVersion:
    """Тесты модели SchemaVersion."""
    
    def test_create_version_valid(self):
        """Создание валидной версии схемы."""
        version = SchemaVersion(
            version=3,
            applied_at="2024-01-20T12:00:00",
        )
        
        assert version.version == 3
        assert version.applied_at == "2024-01-20T12:00:00"
    
    def test_version_from_db_row(self):
        """Создание модели из строки БД."""
        row = {
            "version": 1,
            "applied_at": "2024-01-01T00:00:00",
        }
        
        version = SchemaVersion.from_db_row(row)
        
        assert version.version == 1
        assert version.applied_at == "2024-01-01T00:00:00"
    
    def test_version_to_db_dict(self):
        """Преобразование модели в словарь для БД."""
        version = SchemaVersion(
            version=2,
            applied_at="2024-02-01T10:00:00",
        )
        
        db_dict = version.to_db_dict()
        
        assert db_dict["version"] == 2
        assert db_dict["applied_at"] == "2024-02-01T10:00:00"
