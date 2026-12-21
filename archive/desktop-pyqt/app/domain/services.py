"""
Бизнес-логика приложения "Казначей".

Сервисы для работы с категориями, операциями, балансами и бюджетами.
"""
from datetime import datetime
from typing import Optional, List, Dict, Any

from app.db.database import Database
from app.domain.models import Category, Transaction
from app.domain.validators import (
    validate_category_name,
    validate_transaction_amount,
    validate_date_iso,
    validate_monthly_limit,
    validate_type,
)
from app.domain.exceptions import (
    ValidationError,
    CategoryHasTransactionsError,
    NotFoundError,
)


class BalanceService:
    """
    Сервис для расчёта балансов и финансовых показателей.
    
    Зависит от Database для получения данных.
    """
    
    def __init__(self, db: Database):
        self.db = db
    
    def calculate_balance(
        self,
        category_id: Optional[int] = None,
        date_from: Optional[str] = None,
        date_to: Optional[str] = None,
    ) -> Dict[str, float]:
        """
        Расчёт баланса за период с опциональным фильтром по категории.
        
        :param category_id: ID категории (None = все категории)
        :param date_from: Начальная дата периода (YYYY-MM-DD)
        :param date_to: Конечная дата периода (YYYY-MM-DD)
        :return: dict с ключами income, expense, balance
        """
        conn = self.db.get_connection()
        conn.row_factory = self.db._row_factory
        
        conditions = []
        params = {}
        
        if category_id is not None:
            conditions.append("category_id = :category_id")
            params["category_id"] = category_id
        
        if date_from is not None:
            conditions.append("date >= :date_from")
            params["date_from"] = date_from
        
        if date_to is not None:
            conditions.append("date <= :date_to")
            params["date_to"] = date_to
        
        where_clause = ""
        if conditions:
            where_clause = "WHERE " + " AND ".join(conditions)
        
        query = f"""
            SELECT 
                COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0) as income,
                COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0) as expense
            FROM transactions
            {where_clause}
        """
        
        cursor = conn.execute(query, params)
        row = cursor.fetchone()
        
        income = float(row["income"])
        expense = float(row["expense"])
        balance = income - expense
        
        return {
            "income": income,
            "expense": expense,
            "balance": balance,
        }
    
    def calculate_category_progress(
        self,
        category_id: int,
        month: str,
    ) -> Dict[str, Any]:
        """
        Расчёт прогресса расходов по категории за месяц.
        
        :param category_id: ID категории расходов
        :param month: Месяц в формате YYYY-MM
        :return: dict с ключами spent, limit, percent, is_over_limit
        """
        try:
            datetime.strptime(month, "%Y-%m")
        except ValueError:
            raise ValidationError("Месяц должен быть в формате YYYY-MM")
        
        conn = self.db.get_connection()
        conn.row_factory = self.db._row_factory
        
        cursor = conn.execute(
            "SELECT monthly_limit FROM categories WHERE id = :id",
            {"id": category_id}
        )
        row = cursor.fetchone()
        
        if row is None:
            raise NotFoundError(f"Категория с ID {category_id} не найдена")
        
        limit = float(row["monthly_limit"] or 0)
        
        date_from = f"{month}-01"
        if month.endswith("-12"):
            date_to = f"{int(month.split('-')[0]) + 1}-01-01"
        else:
            next_month = datetime.strptime(month, "%Y-%m")
            if next_month.month == 12:
                date_to = f"{next_month.year + 1}-01-01"
            else:
                date_to = f"{next_month.year}-{next_month.month + 1:02d}-01"
        
        cursor = conn.execute(
            """
            SELECT COALESCE(SUM(amount), 0) as spent
            FROM transactions
            WHERE type = 'expense'
              AND category_id = :category_id
              AND date >= :date_from
              AND date < :date_to
            """,
            {
                "category_id": category_id,
                "date_from": date_from,
                "date_to": date_to,
            }
        )
        result = cursor.fetchone()
        spent = float(result["spent"])
        
        if limit > 0:
            percent = (spent / limit) * 100
        else:
            percent = 0.0
        
        is_over_limit = spent > limit and limit > 0
        
        return {
            "spent": spent,
            "limit": limit,
            "percent": percent,
            "is_over_limit": is_over_limit,
        }


class CategoryService:
    """
    Сервис для управления категориями.
    """
    
    def __init__(self, db: Database):
        self.db = db
    
    def create_category(
        self,
        name: str,
        type: str,
        monthly_limit: float = 0.0,
    ) -> Category:
        validate_category_name(name)
        validate_type(type)
        validate_monthly_limit(monthly_limit)
        
        name_stripped = name.strip()
        
        conn = self.db.get_connection()
        conn.row_factory = self.db._row_factory
        
        cursor = conn.execute(
            "SELECT id FROM categories WHERE name = :name AND type = :type",
            {"name": name_stripped, "type": type}
        )
        if cursor.fetchone() is not None:
            raise ValidationError(f"Категория '{name_stripped}' типа '{type}' уже существует")
        
        created_at = datetime.now().isoformat()
        
        cursor = conn.execute(
            """
            INSERT INTO categories (name, type, is_active, monthly_limit, created_at)
            VALUES (:name, :type, :is_active, :monthly_limit, :created_at)
            """,
            {
                "name": name_stripped,
                "type": type,
                "is_active": 1,
                "monthly_limit": monthly_limit,
                "created_at": created_at,
            }
        )
        
        category_id = cursor.lastrowid
        
        return Category(
            id=category_id,
            name=name_stripped,
            type=type,
            is_active=True,
            monthly_limit=monthly_limit,
            created_at=created_at,
        )
    
    def get_categories(
        self,
        type: Optional[str] = None,
        active_only: bool = True,
    ) -> List[Category]:
        conn = self.db.get_connection()
        conn.row_factory = self.db._row_factory
        
        conditions = []
        params = {}
        
        if type is not None:
            conditions.append("type = :type")
            params["type"] = type
        
        if active_only:
            conditions.append("is_active = 1")
        
        where_clause = ""
        if conditions:
            where_clause = "WHERE " + " AND ".join(conditions)
        
        query = f"""
            SELECT id, name, type, is_active, monthly_limit, created_at
            FROM categories
            {where_clause}
            ORDER BY type, name
        """
        
        cursor = conn.execute(query, params)
        rows = cursor.fetchall()
        
        return [Category.from_db_row(row) for row in rows]
    
    def get_category_by_id(self, category_id: int) -> Category:
        conn = self.db.get_connection()
        conn.row_factory = self.db._row_factory
        
        cursor = conn.execute(
            "SELECT id, name, type, is_active, monthly_limit, created_at FROM categories WHERE id = :id",
            {"id": category_id}
        )
        row = cursor.fetchone()
        
        if row is None:
            raise NotFoundError(f"Категория с ID {category_id} не найдена")
        
        return Category.from_db_row(row)
    
    def update_category(
        self,
        category_id: int,
        name: Optional[str] = None,
        monthly_limit: Optional[float] = None,
        is_active: Optional[bool] = None,
    ) -> Category:
        existing = self.get_category_by_id(category_id)
        
        updates = {}
        
        if name is not None:
            validate_category_name(name)
            name_stripped = name.strip()
            
            if name_stripped != existing.name:
                conn = self.db.get_connection()
                conn.row_factory = self.db._row_factory
                cursor = conn.execute(
                    "SELECT id FROM categories WHERE name = :name AND type = :type AND id != :id",
                    {"name": name_stripped, "type": existing.type, "id": category_id}
                )
                if cursor.fetchone() is not None:
                    raise ValidationError(f"Категория '{name_stripped}' типа '{existing.type}' уже существует")
            
            updates["name"] = name_stripped
        
        if monthly_limit is not None:
            validate_monthly_limit(monthly_limit)
            updates["monthly_limit"] = monthly_limit
        
        if is_active is not None:
            updates["is_active"] = 1 if is_active else 0
        
        if not updates:
            return existing
        
        conn = self.db.get_connection()
        conn.row_factory = self.db._row_factory
        
        set_clause = ", ".join(f"{key} = :{key}" for key in updates.keys())
        updates["id"] = category_id
        
        conn.execute(f"UPDATE categories SET {set_clause} WHERE id = :id", updates)
        
        return self.get_category_by_id(category_id)
    
    def delete_category(self, category_id: int, force: bool = False) -> None:
        self.get_category_by_id(category_id)
        
        conn = self.db.get_connection()
        conn.row_factory = self.db._row_factory
        
        if not force:
            cursor = conn.execute(
                "SELECT COUNT(*) as cnt FROM transactions WHERE category_id = :id",
                {"id": category_id}
            )
            row = cursor.fetchone()
            if row["cnt"] > 0:
                raise CategoryHasTransactionsError(
                    f"Невозможно удалить категорию: у неё есть {row['cnt']} связанных операций. "
                    "Используйте force=True для принудительного удаления."
                )
        else:
            conn.execute("DELETE FROM transactions WHERE category_id = :id", {"id": category_id})
        
        conn.execute("DELETE FROM categories WHERE id = :id", {"id": category_id})


class TransactionService:
    """
    Сервис для управления финансовыми операциями.
    """
    
    def __init__(self, db: Database):
        self.db = db
        self.category_service = CategoryService(db)
    
    def create_transaction(
        self,
        type: str,
        category_id: int,
        amount: float,
        date: str,
        description: Optional[str] = None,
        currency: str = "RUB",
        is_template: bool = False,
    ) -> Transaction:
        validate_type(type)
        validate_transaction_amount(amount)
        validate_date_iso(date)
        
        self.category_service.get_category_by_id(category_id)
        
        if description is not None and len(description) > 500:
            raise ValidationError("Описание не должно превышать 500 символов")
        
        created_at = datetime.now().isoformat()
        
        conn = self.db.get_connection()
        conn.row_factory = self.db._row_factory
        
        cursor = conn.execute(
            """
            INSERT INTO transactions 
            (type, amount, category_id, date, description, currency, is_template, created_at)
            VALUES (:type, :amount, :category_id, :date, :description, :currency, :is_template, :created_at)
            """,
            {
                "type": type,
                "amount": amount,
                "category_id": category_id,
                "date": date,
                "description": description,
                "currency": currency,
                "is_template": 1 if is_template else 0,
                "created_at": created_at,
            }
        )
        
        transaction_id = cursor.lastrowid
        
        return Transaction(
            id=transaction_id,
            type=type,
            amount=amount,
            category_id=category_id,
            date=date,
            description=description,
            currency=currency,
            is_template=is_template,
            created_at=created_at,
            updated_at=None,
        )
    
    def get_transactions(
        self,
        filters: Optional[Dict[str, Any]] = None,
    ) -> List[Transaction]:
        if filters is None:
            filters = {}
        
        conn = self.db.get_connection()
        conn.row_factory = self.db._row_factory
        
        conditions = []
        params = {}
        
        if "date_from" in filters and filters["date_from"]:
            conditions.append("t.date >= :date_from")
            params["date_from"] = filters["date_from"]
        
        if "date_to" in filters and filters["date_to"]:
            conditions.append("t.date <= :date_to")
            params["date_to"] = filters["date_to"]
        
        if "type" in filters and filters["type"]:
            conditions.append("t.type = :type")
            params["type"] = filters["type"]
        
        if "category_id" in filters and filters["category_id"] is not None:
            conditions.append("t.category_id = :category_id")
            params["category_id"] = filters["category_id"]
        
        if "is_template" in filters and filters["is_template"] is not None:
            conditions.append("t.is_template = :is_template")
            params["is_template"] = 1 if filters["is_template"] else 0
        
        if "search" in filters and filters["search"]:
            search_term = filters["search"]
            conditions.append("""(
                t.description LIKE :search_lower 
                OR t.description LIKE :search_upper 
                OR t.description LIKE :search_title
                OR c.name LIKE :search_lower 
                OR c.name LIKE :search_upper 
                OR c.name LIKE :search_title
            )""")
            params["search_lower"] = f"%{search_term}%"
            params["search_upper"] = f"%{search_term.upper()}%"
            params["search_title"] = f"%{search_term.capitalize()}%"
        
        where_clause = ""
        if conditions:
            where_clause = "WHERE " + " AND ".join(conditions)
        
        query = f"""
            SELECT t.id, t.type, t.amount, t.category_id, t.date, t.description,
                   t.currency, t.is_template, t.created_at, t.updated_at
            FROM transactions t
            JOIN categories c ON t.category_id = c.id
            {where_clause}
            ORDER BY t.date DESC, t.id DESC
        """
        
        cursor = conn.execute(query, params)
        rows = cursor.fetchall()
        
        return [Transaction.from_db_row(row) for row in rows]
    
    def get_transaction_by_id(self, transaction_id: int) -> Transaction:
        conn = self.db.get_connection()
        conn.row_factory = self.db._row_factory
        
        cursor = conn.execute(
            """
            SELECT id, type, amount, category_id, date, description,
                   currency, is_template, created_at, updated_at
            FROM transactions
            WHERE id = :id
            """,
            {"id": transaction_id}
        )
        row = cursor.fetchone()
        
        if row is None:
            raise NotFoundError(f"Операция с ID {transaction_id} не найдена")
        
        return Transaction.from_db_row(row)
    
    def update_transaction(
        self,
        transaction_id: int,
        **kwargs,
    ) -> Transaction:
        existing = self.get_transaction_by_id(transaction_id)
        
        updates = {}
        
        if "type" in kwargs and kwargs["type"] is not None:
            validate_type(kwargs["type"])
            updates["type"] = kwargs["type"]
        
        if "amount" in kwargs and kwargs["amount"] is not None:
            validate_transaction_amount(kwargs["amount"])
            updates["amount"] = kwargs["amount"]
        
        if "category_id" in kwargs and kwargs["category_id"] is not None:
            self.category_service.get_category_by_id(kwargs["category_id"])
            updates["category_id"] = kwargs["category_id"]
        
        if "date" in kwargs and kwargs["date"] is not None:
            validate_date_iso(kwargs["date"])
            updates["date"] = kwargs["date"]
        
        if "description" in kwargs:
            if kwargs["description"] is not None and len(kwargs["description"]) > 500:
                raise ValidationError("Описание не должно превышать 500 символов")
            updates["description"] = kwargs["description"]
        
        if "currency" in kwargs and kwargs["currency"] is not None:
            updates["currency"] = kwargs["currency"]
        
        if "is_template" in kwargs and kwargs["is_template"] is not None:
            updates["is_template"] = 1 if kwargs["is_template"] else 0
        
        if not updates:
            return existing
        
        updates["updated_at"] = datetime.now().isoformat()
        updates["id"] = transaction_id
        
        conn = self.db.get_connection()
        conn.row_factory = self.db._row_factory
        
        set_clause = ", ".join(f"{key} = :{key}" for key in updates.keys())
        
        conn.execute(f"UPDATE transactions SET {set_clause} WHERE id = :id", updates)
        
        return self.get_transaction_by_id(transaction_id)
    
    def delete_transaction(self, transaction_id: int) -> None:
        self.get_transaction_by_id(transaction_id)
        
        conn = self.db.get_connection()
        conn.execute("DELETE FROM transactions WHERE id = :id", {"id": transaction_id})

    def export_to_csv(
        self,
        filepath: str,
        filters: Optional[Dict[str, Any]] = None,
    ) -> int:
        """
        Экспорт операций в CSV-файл (UTF-8, разделитель ';').
        
        :param filepath: Путь к выходному файлу.
        :param filters: Опциональные фильтры (как в get_transactions).
        :return: Количество экспортированных операций.
        """
        import csv

        transactions = self.get_transactions(filters)

        categories = {
            c.id: c.name
            for c in self.category_service.get_categories(active_only=False)
        }

        with open(filepath, "w", newline="", encoding="utf-8") as f:
            writer = csv.writer(f, delimiter=";")
            writer.writerow(
                ["Дата", "Тип", "Категория", "Сумма", "Валюта", "Комментарий"]
            )
            for trans in transactions:
                type_label = "Доход" if trans.type == "income" else "Расход"
                cat_name = categories.get(trans.category_id, "")
                writer.writerow(
                    [
                        trans.date,
                        type_label,
                        cat_name,
                        f"{trans.amount:.2f}",
                        trans.currency or "RUB",
                        trans.description or "",
                    ]
                )

        return len(transactions)
    
    def get_templates(self) -> List[Transaction]:
        return self.get_transactions({"is_template": True})


class BudgetService:
    """
    Сервис для работы с бюджетами и сводками по категориям.
    
    Надстройка над BalanceService и CategoryService.
    """
    
    def __init__(self, db: Database):
        self.db = db
        self.balance_service = BalanceService(db)
        self.category_service = CategoryService(db)
    
    def get_budgets_summary(self, month: str) -> List[Dict[str, Any]]:
        try:
            datetime.strptime(month, "%Y-%m")
        except ValueError:
            raise ValidationError("Месяц должен быть в формате YYYY-MM")
        
        categories = self.category_service.get_categories(type="expense", active_only=True)
        
        budgets = []
        for category in categories:
            progress = self.balance_service.calculate_category_progress(
                category_id=category.id,
                month=month,
            )
            
            budgets.append({
                "category_id": category.id,
                "name": category.name,
                "spent": progress["spent"],
                "limit": progress["limit"],
                "percent": progress["percent"],
                "is_over_limit": progress["is_over_limit"],
            })
        
        budgets.sort(key=lambda x: (not x["is_over_limit"], -x["percent"]))
        
        return budgets
