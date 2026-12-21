"""
Тесты для сервисов доменного слоя приложения "Казначей".
"""
import pytest
import os
import tempfile
from pathlib import Path
from datetime import datetime

from app.db.database import Database
from app.domain.services import (
    BalanceService,
    CategoryService,
    TransactionService,
    BudgetService,
)
from app.domain.exceptions import (
    ValidationError,
    CategoryHasTransactionsError,
    NotFoundError,
)


@pytest.fixture
def test_db():
    """Фикстура для создания временной тестовой БД."""
    # Создаём временный файл
    fd, db_path = tempfile.mkstemp(suffix=".db")
    os.close(fd)
    
    # Настраиваем базу данных (передаём как Path)
    db = Database(db_path=Path(db_path))
    
    # Применяем миграцию вручную для тестов (закрываем соединение после инициализации)
    conn = db.get_connection()
    conn.executescript("""
        CREATE TABLE schema_version (
            version INTEGER NOT NULL PRIMARY KEY,
            applied_at TEXT NOT NULL
        );
        
        CREATE TABLE app_settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        
        CREATE TABLE categories (
            id INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            type TEXT NOT NULL,
            is_active INTEGER DEFAULT 1,
            monthly_limit REAL DEFAULT 0,
            created_at TEXT NOT NULL,
            UNIQUE(name, type)
        );
        
        CREATE TABLE transactions (
            id INTEGER PRIMARY KEY,
            type TEXT NOT NULL,
            amount REAL NOT NULL,
            category_id INTEGER NOT NULL,
            date TEXT NOT NULL,
            description TEXT,
            currency TEXT DEFAULT 'RUB',
            is_template INTEGER DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NULL,
            FOREIGN KEY (category_id) REFERENCES categories(id)
        );
        
        INSERT INTO schema_version (version, applied_at) VALUES (1, datetime('now'));
    """)
    conn.commit()
    conn.close()  # Закрываем соединение, чтобы избежать блокировок
    
    yield db
    
    # Cleanup
    try:
        os.unlink(db_path)
    except:
        pass


class TestCategoryService:
    """Тесты сервиса категорий."""
    
    def test_create_category_expense(self, test_db):
        """Создание категории расходов."""
        service = CategoryService(test_db)
        
        category = service.create_category(
            name="Продукты",
            type="expense",
            monthly_limit=15000.0,
        )
        
        assert category.id is not None
        assert category.name == "Продукты"
        assert category.type == "expense"
        assert category.monthly_limit == 15000.0
        assert category.is_active is True
    
    def test_create_category_income(self, test_db):
        """Создание категории доходов."""
        service = CategoryService(test_db)
        
        category = service.create_category(
            name="Зарплата",
            type="income",
        )
        
        assert category.type == "income"
        assert category.monthly_limit == 0.0
    
    def test_create_category_duplicate(self, test_db):
        """Попытка создания дубликата категории."""
        service = CategoryService(test_db)
        
        service.create_category("Продукты", "expense")
        
        with pytest.raises(ValidationError, match="уже существует"):
            service.create_category("Продукты", "expense")
    
    def test_create_category_same_name_different_type(self, test_db):
        """Создание категорий с одинаковым именем, но разным типом."""
        service = CategoryService(test_db)
        
        cat1 = service.create_category("Бонус", "income")
        cat2 = service.create_category("Бонус", "expense")
        
        assert cat1.id != cat2.id
        assert cat1.type == "income"
        assert cat2.type == "expense"
    
    def test_get_categories_all(self, test_db):
        """Получение всех категорий."""
        service = CategoryService(test_db)
        
        service.create_category("Продукты", "expense")
        service.create_category("Зарплата", "income")
        service.create_category("Развлечения", "expense")
        
        categories = service.get_categories(active_only=False)
        
        assert len(categories) == 3
    
    def test_get_categories_by_type(self, test_db):
        """Получение категорий по типу."""
        service = CategoryService(test_db)
        
        service.create_category("Продукты", "expense")
        service.create_category("Зарплата", "income")
        service.create_category("Развлечения", "expense")
        
        expenses = service.get_categories(type="expense")
        incomes = service.get_categories(type="income")
        
        assert len(expenses) == 2
        assert len(incomes) == 1
        assert all(c.type == "expense" for c in expenses)
        assert all(c.type == "income" for c in incomes)
    
    def test_update_category_name(self, test_db):
        """Обновление имени категории."""
        service = CategoryService(test_db)
        
        category = service.create_category("Старое имя", "expense")
        
        updated = service.update_category(category.id, name="Новое имя")
        
        assert updated.name == "Новое имя"
    
    def test_update_category_limit(self, test_db):
        """Обновление лимита категории."""
        service = CategoryService(test_db)
        
        category = service.create_category("Продукты", "expense", monthly_limit=10000)
        
        updated = service.update_category(category.id, monthly_limit=20000)
        
        assert updated.monthly_limit == 20000
    
    def test_delete_category_no_transactions(self, test_db):
        """Удаление категории без операций."""
        service = CategoryService(test_db)
        
        category = service.create_category("Тест", "expense")
        
        service.delete_category(category.id)
        
        categories = service.get_categories(active_only=False)
        assert len(categories) == 0
    
    def test_delete_category_with_transactions(self, test_db):
        """Попытка удаления категории с операциями."""
        cat_service = CategoryService(test_db)
        trans_service = TransactionService(test_db)
        
        category = cat_service.create_category("Продукты", "expense")
        trans_service.create_transaction(
            type="expense",
            category_id=category.id,
            amount=1000,
            date="2024-01-15",
        )
        
        with pytest.raises(CategoryHasTransactionsError, match="связанных операций"):
            cat_service.delete_category(category.id)
    
    def test_delete_category_force(self, test_db):
        """Принудительное удаление категории с операциями."""
        cat_service = CategoryService(test_db)
        trans_service = TransactionService(test_db)
        
        category = cat_service.create_category("Продукты", "expense")
        trans_service.create_transaction(
            type="expense",
            category_id=category.id,
            amount=1000,
            date="2024-01-15",
        )
        
        cat_service.delete_category(category.id, force=True)
        
        categories = cat_service.get_categories(active_only=False)
        assert len(categories) == 0
    
    def test_get_category_not_found(self, test_db):
        """Получение несуществующей категории."""
        service = CategoryService(test_db)
        
        with pytest.raises(NotFoundError, match="не найдена"):
            service.get_category_by_id(999)


class TestTransactionService:
    """Тесты сервиса операций."""
    
    def test_create_transaction_expense(self, test_db):
        """Создание операции расхода."""
        cat_service = CategoryService(test_db)
        trans_service = TransactionService(test_db)
        
        category = cat_service.create_category("Продукты", "expense")
        
        transaction = trans_service.create_transaction(
            type="expense",
            category_id=category.id,
            amount=1500.50,
            date="2024-01-15",
            description="Обед в кафе",
        )
        
        assert transaction.id is not None
        assert transaction.type == "expense"
        assert transaction.amount == 1500.50
        assert transaction.category_id == category.id
        assert transaction.date == "2024-01-15"
        assert transaction.description == "Обед в кафе"
        assert transaction.currency == "RUB"
        assert transaction.is_template is False
    
    def test_create_transaction_income(self, test_db):
        """Создание операции дохода."""
        cat_service = CategoryService(test_db)
        trans_service = TransactionService(test_db)
        
        category = cat_service.create_category("Зарплата", "income")
        
        transaction = trans_service.create_transaction(
            type="income",
            category_id=category.id,
            amount=50000,
            date="2024-01-20",
        )
        
        assert transaction.type == "income"
        assert transaction.amount == 50000
    
    def test_create_transaction_invalid_category(self, test_db):
        """Создание операции с несуществующей категорией."""
        service = TransactionService(test_db)
        
        with pytest.raises(NotFoundError):
            service.create_transaction(
                type="expense",
                category_id=999,
                amount=1000,
                date="2024-01-15",
            )
    
    def test_create_transaction_template(self, test_db):
        """Создание шаблона операции."""
        cat_service = CategoryService(test_db)
        trans_service = TransactionService(test_db)
        
        category = cat_service.create_category("Продукты", "expense")
        
        transaction = trans_service.create_transaction(
            type="expense",
            category_id=category.id,
            amount=2000,
            date="2024-01-15",
            is_template=True,
        )
        
        assert transaction.is_template is True
    
    def test_get_transactions_all(self, test_db):
        """Получение всех операций."""
        cat_service = CategoryService(test_db)
        trans_service = TransactionService(test_db)
        
        cat_expense = cat_service.create_category("Продукты", "expense")
        cat_income = cat_service.create_category("Зарплата", "income")
        
        trans_service.create_transaction("expense", cat_expense.id, 1000, "2024-01-15")
        trans_service.create_transaction("expense", cat_expense.id, 500, "2024-01-16")
        trans_service.create_transaction("income", cat_income.id, 50000, "2024-01-20")
        
        transactions = trans_service.get_transactions()
        
        assert len(transactions) == 3
    
    def test_get_transactions_by_type(self, test_db):
        """Получение операций по типу."""
        cat_service = CategoryService(test_db)
        trans_service = TransactionService(test_db)
        
        cat_expense = cat_service.create_category("Продукты", "expense")
        cat_income = cat_service.create_category("Зарплата", "income")
        
        trans_service.create_transaction("expense", cat_expense.id, 1000, "2024-01-15")
        trans_service.create_transaction("expense", cat_expense.id, 500, "2024-01-16")
        trans_service.create_transaction("income", cat_income.id, 50000, "2024-01-20")
        
        expenses = trans_service.get_transactions({"type": "expense"})
        incomes = trans_service.get_transactions({"type": "income"})
        
        assert len(expenses) == 2
        assert len(incomes) == 1
    
    def test_get_transactions_by_date_range(self, test_db):
        """Получение операций по диапазону дат."""
        cat_service = CategoryService(test_db)
        trans_service = TransactionService(test_db)
        
        cat = cat_service.create_category("Продукты", "expense")
        
        trans_service.create_transaction("expense", cat.id, 1000, "2024-01-10")
        trans_service.create_transaction("expense", cat.id, 2000, "2024-01-15")
        trans_service.create_transaction("expense", cat.id, 3000, "2024-01-20")
        
        transactions = trans_service.get_transactions({
            "date_from": "2024-01-12",
            "date_to": "2024-01-18",
        })
        
        assert len(transactions) == 1
        assert transactions[0].amount == 2000
    
    def test_get_transactions_search(self, test_db):
        """Поиск операций по описанию."""
        cat_service = CategoryService(test_db)
        trans_service = TransactionService(test_db)
        
        cat = cat_service.create_category("Продукты", "expense")
        
        trans_service.create_transaction("expense", cat.id, 1000, "2024-01-15", "Обед в кафе")
        trans_service.create_transaction("expense", cat.id, 2000, "2024-01-16", "Такси")
        trans_service.create_transaction("expense", cat.id, 3000, "2024-01-17", "Кафе с друзьями")
        
        transactions = trans_service.get_transactions({"search": "кафе"})
        
        assert len(transactions) == 2
    
    def test_update_transaction(self, test_db):
        """Обновление операции."""
        cat_service = CategoryService(test_db)
        trans_service = TransactionService(test_db)
        
        cat = cat_service.create_category("Продукты", "expense")
        transaction = trans_service.create_transaction("expense", cat.id, 1000, "2024-01-15")
        
        updated = trans_service.update_transaction(transaction.id, amount=1500, description="Новое описание")
        
        assert updated.amount == 1500
        assert updated.description == "Новое описание"
        assert updated.updated_at is not None
    
    def test_delete_transaction(self, test_db):
        """Удаление операции."""
        cat_service = CategoryService(test_db)
        trans_service = TransactionService(test_db)
        
        cat = cat_service.create_category("Продукты", "expense")
        transaction = trans_service.create_transaction("expense", cat.id, 1000, "2024-01-15")
        
        trans_service.delete_transaction(transaction.id)
        
        transactions = trans_service.get_transactions()
        assert len(transactions) == 0
    
    def test_get_templates(self, test_db):
        """Получение списка шаблонов."""
        cat_service = CategoryService(test_db)
        trans_service = TransactionService(test_db)
        
        cat = cat_service.create_category("Продукты", "expense")
        
        trans_service.create_transaction("expense", cat.id, 1000, "2024-01-15", is_template=True)
        trans_service.create_transaction("expense", cat.id, 2000, "2024-01-16", is_template=False)
        trans_service.create_transaction("expense", cat.id, 3000, "2024-01-17", is_template=True)
        
        templates = trans_service.get_templates()
        
        assert len(templates) == 2
        assert all(t.is_template for t in templates)


class TestBalanceService:
    """Тесты сервиса расчёта балансов."""
    
    def test_calculate_balance_empty(self, test_db):
        """Расчёт баланса при отсутствии операций."""
        service = BalanceService(test_db)
        
        result = service.calculate_balance()
        
        assert result["income"] == 0
        assert result["expense"] == 0
        assert result["balance"] == 0
    
    def test_calculate_balance_with_operations(self, test_db):
        """Расчёт баланса с операциями."""
        cat_service = CategoryService(test_db)
        trans_service = TransactionService(test_db)
        balance_service = BalanceService(test_db)
        
        cat_income = cat_service.create_category("Зарплата", "income")
        cat_expense = cat_service.create_category("Продукты", "expense")
        
        trans_service.create_transaction("income", cat_income.id, 50000, "2024-01-20")
        trans_service.create_transaction("expense", cat_expense.id, 15000, "2024-01-15")
        trans_service.create_transaction("expense", cat_expense.id, 5000, "2024-01-18")
        
        result = balance_service.calculate_balance()
        
        assert result["income"] == 50000
        assert result["expense"] == 20000
        assert result["balance"] == 30000
    
    def test_calculate_balance_by_category(self, test_db):
        """Расчёт баланса по конкретной категории."""
        cat_service = CategoryService(test_db)
        trans_service = TransactionService(test_db)
        balance_service = BalanceService(test_db)
        
        cat1 = cat_service.create_category("Продукты", "expense")
        cat2 = cat_service.create_category("Развлечения", "expense")
        
        trans_service.create_transaction("expense", cat1.id, 10000, "2024-01-15")
        trans_service.create_transaction("expense", cat2.id, 5000, "2024-01-16")
        
        result = balance_service.calculate_balance(category_id=cat1.id)
        
        assert result["expense"] == 10000
        assert result["income"] == 0
    
    def test_calculate_balance_by_date_range(self, test_db):
        """Расчёт баланса по диапазону дат."""
        cat_service = CategoryService(test_db)
        trans_service = TransactionService(test_db)
        balance_service = BalanceService(test_db)
        
        cat = cat_service.create_category("Продукты", "expense")
        
        trans_service.create_transaction("expense", cat.id, 1000, "2024-01-10")
        trans_service.create_transaction("expense", cat.id, 2000, "2024-01-15")
        trans_service.create_transaction("expense", cat.id, 3000, "2024-01-20")
        
        result = balance_service.calculate_balance(
            date_from="2024-01-12",
            date_to="2024-01-18",
        )
        
        assert result["expense"] == 2000
    
    def test_calculate_category_progress(self, test_db):
        """Расчёт прогресса категории за месяц."""
        cat_service = CategoryService(test_db)
        trans_service = TransactionService(test_db)
        balance_service = BalanceService(test_db)
        
        cat = cat_service.create_category("Продукты", "expense", monthly_limit=10000)
        
        trans_service.create_transaction("expense", cat.id, 3000, "2024-01-10")
        trans_service.create_transaction("expense", cat.id, 4000, "2024-01-15")
        
        progress = balance_service.calculate_category_progress(cat.id, "2024-01")
        
        assert progress["spent"] == 7000
        assert progress["limit"] == 10000
        assert progress["percent"] == 70.0
        assert progress["is_over_limit"] is False
    
    def test_calculate_category_progress_over_limit(self, test_db):
        """Расчёт прогресса категории с превышением лимита."""
        cat_service = CategoryService(test_db)
        trans_service = TransactionService(test_db)
        balance_service = BalanceService(test_db)
        
        cat = cat_service.create_category("Продукты", "expense", monthly_limit=10000)
        
        trans_service.create_transaction("expense", cat.id, 6000, "2024-01-10")
        trans_service.create_transaction("expense", cat.id, 6000, "2024-01-15")
        
        progress = balance_service.calculate_category_progress(cat.id, "2024-01")
        
        assert progress["spent"] == 12000
        assert progress["limit"] == 10000
        assert progress["percent"] == 120.0
        assert progress["is_over_limit"] is True
    
    def test_calculate_category_progress_no_limit(self, test_db):
        """Расчёт прогресса категории без лимита."""
        cat_service = CategoryService(test_db)
        trans_service = TransactionService(test_db)
        balance_service = BalanceService(test_db)
        
        cat = cat_service.create_category("Продукты", "expense", monthly_limit=0)
        
        trans_service.create_transaction("expense", cat.id, 50000, "2024-01-15")
        
        progress = balance_service.calculate_category_progress(cat.id, "2024-01")
        
        assert progress["spent"] == 50000
        assert progress["limit"] == 0
        assert progress["percent"] == 0.0
        assert progress["is_over_limit"] is False


class TestBudgetService:
    """Тесты сервиса бюджетов."""
    
    def test_get_budgets_summary_empty(self, test_db):
        """Получение сводки при отсутствии категорий."""
        service = BudgetService(test_db)
        
        budgets = service.get_budgets_summary("2024-01")
        
        assert len(budgets) == 0
    
    def test_get_budgets_summary(self, test_db):
        """Получение сводки по бюджетам."""
        cat_service = CategoryService(test_db)
        trans_service = TransactionService(test_db)
        budget_service = BudgetService(test_db)
        
        cat1 = cat_service.create_category("Продукты", "expense", monthly_limit=10000)
        cat2 = cat_service.create_category("Развлечения", "expense", monthly_limit=5000)
        cat3 = cat_service.create_category("Зарплата", "income")  # Доходы не должны попасть в сводку
        
        trans_service.create_transaction("expense", cat1.id, 8000, "2024-01-10")  # 80%
        trans_service.create_transaction("expense", cat2.id, 6000, "2024-01-15")  # 120% (превышение)
        
        budgets = budget_service.get_budgets_summary("2024-01")
        
        assert len(budgets) == 2
        
        # Сначала должны идти категории с превышением
        assert budgets[0]["is_over_limit"] is True
        assert budgets[0]["name"] == "Развлечения"
        assert budgets[0]["percent"] == 120.0
        
        assert budgets[1]["is_over_limit"] is False
        assert budgets[1]["name"] == "Продукты"
        assert budgets[1]["percent"] == 80.0
    
    def test_get_budgets_summary_invalid_month(self, test_db):
        """Получение сводки с неверным форматом месяца."""
        service = BudgetService(test_db)
        
        with pytest.raises(ValidationError, match="YYYY-MM"):
            service.get_budgets_summary("01-2024")
