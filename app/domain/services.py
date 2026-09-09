"""
Domain services for Kaznachei application.
Handles business logic for categories, transactions, templates, budgets, and exports.
"""
import csv
import sqlite3
from datetime import datetime, date
from typing import List, Dict, Any, Optional
from pathlib import Path

from app.domain.models import Category, Transaction, AppSettings
from app.domain.validators import (
    validate_transaction_amount, validate_date, validate_category_type,
    validate_pin_format, validate_category_name, validate_category_limit
)
from app.domain.exceptions import ValidationError, DatabaseError


class CategoryService:
    """Service for category operations."""
    
    def __init__(self, db_connection: sqlite3.Connection):
        self.db = db_connection
    
    def get_categories(self, active_only: bool = False) -> List[Category]:
        """Get all categories, optionally filtered by active status."""
        query = "SELECT id, name, type, is_active, monthly_limit, created_at FROM categories"
        params = []
        
        if active_only:
            query += " WHERE is_active = 1"
        
        query += " ORDER BY type, name"
        
        cursor = self.db.execute(query, params)
        rows = cursor.fetchall()
        
        return [
            Category(
                id=row[0],
                name=row[1],
                type=row[2],
                is_active=bool(row[3]),
                monthly_limit=row[4] or 0.0,
                created_at=row[5]
            )
            for row in rows
        ]
    
    def get_category_by_id(self, category_id: int) -> Optional[Category]:
        """Get a single category by ID."""
        query = "SELECT id, name, type, is_active, monthly_limit, created_at FROM categories WHERE id = ?"
        cursor = self.db.execute(query, (category_id,))
        row = cursor.fetchone()
        
        if row is None:
            return None
        
        return Category(
            id=row[0],
            name=row[1],
            type=row[2],
            is_active=bool(row[3]),
            monthly_limit=row[4] or 0.0,
            created_at=row[5]
        )
    
    def create_category(self, name: str, type: str, monthly_limit: float = 0.0) -> Category:
        """Create a new category."""
        validate_category_name(name)
        validate_category_type(type)
        validate_category_limit(monthly_limit)
        
        existing = self.db.execute(
            "SELECT id FROM categories WHERE name = ? AND type = ?",
            (name, type)
        ).fetchone()
        
        if existing:
            raise ValidationError(f"Категория '{name}' типа '{type}' уже существует")
        
        created_at = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        
        cursor = self.db.execute(
            """INSERT INTO categories (name, type, is_active, monthly_limit, created_at)
               VALUES (?, ?, 1, ?, ?)""",
            (name, type, monthly_limit, created_at)
        )
        self.db.commit()
        
        return Category(
            id=cursor.lastrowid,
            name=name,
            type=type,
            is_active=True,
            monthly_limit=monthly_limit,
            created_at=created_at
        )
    
    def update_category(self, category_id: int, name: str, type: str, 
                        monthly_limit: float, is_active: bool) -> Category:
        """Update an existing category."""
        validate_category_name(name)
        validate_category_type(type)
        validate_category_limit(monthly_limit)
        
        existing = self.db.execute(
            "SELECT id FROM categories WHERE name = ? AND type = ? AND id != ?",
            (name, type, category_id)
        ).fetchone()
        
        if existing:
            raise ValidationError(f"Категория '{name}' типа '{type}' уже существует")
        
        self.db.execute(
            """UPDATE categories 
               SET name = ?, type = ?, monthly_limit = ?, is_active = ?
               WHERE id = ?""",
            (name, type, monthly_limit, 1 if is_active else 0, category_id)
        )
        self.db.commit()
        
        return self.get_category_by_id(category_id)
    
    def delete_category(self, category_id: int) -> bool:
        """Delete a category. Returns True if successful."""
        count = self.db.execute(
            "SELECT COUNT(*) FROM transactions WHERE category_id = ?",
            (category_id,)
        ).fetchone()[0]
        
        if count > 0:
            raise ValidationError(
                f"Невозможно удалить категорию: есть {count} связанных операций. "
                f"Рекомендуется сначала деактивировать категорию."
            )
        
        self.db.execute("DELETE FROM categories WHERE id = ?", (category_id,))
        self.db.commit()
        return True
    
    def deactivate_category(self, category_id: int) -> bool:
        """Deactivate a category (set is_active = 0)."""
        self.db.execute(
            "UPDATE categories SET is_active = 0 WHERE id = ?",
            (category_id,)
        )
        self.db.commit()
        return True
    
    def has_transactions(self, category_id: int) -> bool:
        """Check if category has related transactions."""
        count = self.db.execute(
            "SELECT COUNT(*) FROM transactions WHERE category_id = ?",
            (category_id,)
        ).fetchone()[0]
        return count > 0


class TransactionService:
    """Service for transaction operations."""
    
    def __init__(self, db_connection: sqlite3.Connection):
        self.db = db_connection
    
    def get_transactions(self, filters: Dict[str, Any] = None) -> List[Transaction]:
        """Get transactions with optional filters."""
        query = """
            SELECT t.id, t.type, t.amount, t.category_id, t.date, t.description,
                   t.currency, t.is_template, t.created_at, t.updated_at,
                   c.name as category_name
            FROM transactions t
            LEFT JOIN categories c ON t.category_id = c.id
            WHERE 1=1
        """
        params = []
        
        if filters:
            if filters.get("type"):
                query += " AND t.type = ?"
                params.append(filters["type"])
            
            if filters.get("category_id"):
                query += " AND t.category_id = ?"
                params.append(filters["category_id"])
            
            if filters.get("date_from"):
                query += " AND t.date >= ?"
                params.append(filters["date_from"])
            
            if filters.get("date_to"):
                query += " AND t.date <= ?"
                params.append(filters["date_to"])
            
            if filters.get("search"):
                query += " AND (t.description LIKE ? OR c.name LIKE ?)"
                search_term = f"%{filters['search']}%"
                params.extend([search_term, search_term])
            
            if filters.get("is_template") is not None:
                query += " AND t.is_template = ?"
                params.append(1 if filters["is_template"] else 0)
        
        query += " ORDER BY t.date DESC, t.created_at DESC"
        
        cursor = self.db.execute(query, params)
        rows = cursor.fetchall()
        
        return [
            Transaction(
                id=row[0],
                type=row[1],
                amount=row[2],
                category_id=row[3],
                date=row[4],
                description=row[5] or "",
                currency=row[6] or "RUB",
                is_template=bool(row[7]),
                created_at=row[8],
                updated_at=row[9],
                category_name=row[10]
            )
            for row in rows
        ]
    
    def get_transaction_by_id(self, transaction_id: int) -> Optional[Transaction]:
        """Get a single transaction by ID."""
        query = """
            SELECT t.id, t.type, t.amount, t.category_id, t.date, t.description,
                   t.currency, t.is_template, t.created_at, t.updated_at,
                   c.name as category_name
            FROM transactions t
            LEFT JOIN categories c ON t.category_id = c.id
            WHERE t.id = ?
        """
        cursor = self.db.execute(query, (transaction_id,))
        row = cursor.fetchone()
        
        if row is None:
            return None
        
        return Transaction(
            id=row[0],
            type=row[1],
            amount=row[2],
            category_id=row[3],
            date=row[4],
            description=row[5] or "",
            currency=row[6] or "RUB",
            is_template=bool(row[7]),
            created_at=row[8],
            updated_at=row[9],
            category_name=row[10]
        )
    
    def create_transaction(self, type: str, amount: float, category_id: int,
                           date: str, description: str = "", currency: str = "RUB",
                           is_template: bool = False) -> Transaction:
        """Create a new transaction."""
        validate_transaction_amount(amount)
        validate_date(date)
        validate_category_type(type)
        
        cat = self.db.execute(
            "SELECT id FROM categories WHERE id = ?",
            (category_id,)
        ).fetchone()
        
        if not cat:
            raise ValidationError(f"Категория с ID {category_id} не найдена")
        
        now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        
        cursor = self.db.execute(
            """INSERT INTO transactions (type, amount, category_id, date, description, 
                                        currency, is_template, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            (type, amount, category_id, date, description, currency, 
             1 if is_template else 0, now)
        )
        self.db.commit()
        
        return self.get_transaction_by_id(cursor.lastrowid)
    
    def update_transaction(self, transaction_id: int, type: str, amount: float,
                           category_id: int, date: str, description: str = "",
                           currency: str = "RUB") -> Transaction:
        """Update an existing transaction."""
        validate_transaction_amount(amount)
        validate_date(date)
        validate_category_type(type)
        
        now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        
        self.db.execute(
            """UPDATE transactions 
               SET type = ?, amount = ?, category_id = ?, date = ?, 
                   description = ?, currency = ?, updated_at = ?
               WHERE id = ?""",
            (type, amount, category_id, date, description, currency, now, transaction_id)
        )
        self.db.commit()
        
        return self.get_transaction_by_id(transaction_id)
    
    def delete_transaction(self, transaction_id: int) -> bool:
        """Delete a transaction."""
        self.db.execute("DELETE FROM transactions WHERE id = ?", (transaction_id,))
        self.db.commit()
        return True
    
    def get_templates(self) -> List[Transaction]:
        """Get all templates (transactions with is_template = 1)."""
        return self.get_transactions({"is_template": True})
    
    def create_template(self, category_id: int, type: str, amount: float,
                        description: str = "") -> Transaction:
        """Create a new template."""
        return self.create_transaction(
            type=type,
            amount=amount,
            category_id=category_id,
            date=date.today().strftime("%Y-%m-%d"),
            description=description,
            is_template=True
        )
    
    def update_template(self, transaction_id: int, category_id: int, type: str,
                        amount: float, description: str = "") -> Transaction:
        """Update an existing template."""
        return self.update_transaction(
            transaction_id=transaction_id,
            type=type,
            amount=amount,
            category_id=category_id,
            date=date.today().strftime("%Y-%m-%d"),
            description=description
        )
    
    def create_from_template(self, template_id: int) -> Transaction:
        """Create a new transaction from a template."""
        template = self.get_transaction_by_id(template_id)
        
        if not template or not template.is_template:
            raise ValidationError("Шаблон не найден")
        
        return self.create_transaction(
            type=template.type,
            amount=template.amount,
            category_id=template.category_id,
            date=date.today().strftime("%Y-%m-%d"),
            description=template.description,
            currency=template.currency,
            is_template=False
        )
    
    def export_to_csv(self, filepath: str, filters: Dict[str, Any] = None) -> int:
        """Export transactions to CSV file. Returns count of exported rows."""
        transactions = self.get_transactions(filters)
        
        with open(filepath, 'w', newline='', encoding='utf-8') as f:
            writer = csv.writer(f, delimiter=';')
            writer.writerow(['Дата', 'Тип', 'Категория', 'Сумма', 'Валюта', 'Комментарий'])
            
            for trans in transactions:
                type_label = 'Доход' if trans.type == 'income' else 'Расход'
                writer.writerow([
                    trans.date,
                    type_label,
                    trans.category_name or '',
                    f"{trans.amount:.2f}",
                    trans.currency or 'RUB',
                    trans.description or ''
                ])
        
        return len(transactions)


class BalanceService:
    """Service for balance and budget calculations."""
    
    def __init__(self, db_connection: sqlite3.Connection):
        self.db = db_connection
    
    def calculate_balance(self, date_from: str = None, 
                          date_to: str = None) -> Dict[str, float]:
        """Calculate total income, expense, and balance for a period."""
        query = """
            SELECT 
                COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0) as income,
                COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0) as expense
            FROM transactions
            WHERE is_template = 0
        """
        params = []
        
        if date_from:
            query += " AND date >= ?"
            params.append(date_from)
        
        if date_to:
            query += " AND date <= ?"
            params.append(date_to)
        
        cursor = self.db.execute(query, params)
        row = cursor.fetchone()
        
        income = row[0] or 0.0
        expense = row[1] or 0.0
        
        return {
            'income': income,
            'expense': expense,
            'balance': income - expense
        }
    
    def get_category_progress(self, category_id: int, 
                               month: str = None) -> Dict[str, Any]:
        """Get budget progress for a category (spent vs limit)."""
        if month is None:
            month = date.today().strftime("%Y-%m")
        
        cat_row = self.db.execute(
            """SELECT id, name, type, monthly_limit 
               FROM categories WHERE id = ?""",
            (category_id,)
        ).fetchone()
        
        if not cat_row:
            return None
        
        category_id, name, type, monthly_limit = cat_row
        
        if type == 'expense' and monthly_limit > 0:
            month_start = f"{month}-01"
            if month.endswith('-12'):
                month_end = f"{int(month.split('-')[0]) + 1}-01-01"
            else:
                next_month = int(month.split('-')[1]) + 1
                month_end = f"{month.split('-')[0]}-{next_month:02d}-01"
            
            spent_row = self.db.execute(
                """SELECT COALESCE(SUM(amount), 0)
                   FROM transactions
                   WHERE category_id = ? AND type = 'expense'
                     AND is_template = 0
                     AND date >= ? AND date < ?""",
                (category_id, month_start, month_end)
            ).fetchone()
            
            spent = spent_row[0] or 0.0
            progress = (spent / monthly_limit * 100) if monthly_limit > 0 else 0
            
            return {
                'category_id': category_id,
                'category_name': name,
                'type': type,
                'monthly_limit': monthly_limit,
                'spent': spent,
                'remaining': monthly_limit - spent,
                'progress_percent': min(progress, 100),
                'is_exceeded': spent > monthly_limit
            }
        else:
            return {
                'category_id': category_id,
                'category_name': name,
                'type': type,
                'monthly_limit': monthly_limit,
                'spent': 0.0,
                'remaining': monthly_limit,
                'progress_percent': 0,
                'is_exceeded': False
            }
    
    def get_all_categories_progress(self, month: str = None) -> List[Dict[str, Any]]:
        """Get budget progress for all categories."""
        categories = self.db.execute(
            "SELECT id FROM categories WHERE is_active = 1 ORDER BY type, name"
        ).fetchall()
        
        progress_list = []
        for (cat_id,) in categories:
            progress = self.get_category_progress(cat_id, month)
            if progress:
                progress_list.append(progress)
        
        return progress_list
    
    def get_exceeded_categories(self, month: str = None) -> List[Dict[str, Any]]:
        """Get list of categories that exceeded their budget."""
        all_progress = self.get_all_categories_progress(month)
        return [p for p in all_progress if p.get('is_exceeded', False)]


class AppSettingsService:
    """Service for application settings."""
    
    def __init__(self, db_connection: sqlite3.Connection):
        self.db = db_connection
    
    def get_setting(self, key: str, default: str = None) -> Optional[str]:
        """Get a setting value by key."""
        row = self.db.execute(
            "SELECT value FROM app_settings WHERE key = ?",
            (key,)
        ).fetchone()
        
        return row[0] if row else default
    
    def set_setting(self, key: str, value: str) -> None:
        """Set a setting value."""
        self.db.execute(
            """INSERT INTO app_settings (key, value) 
               VALUES (?, ?)
               ON CONFLICT(key) DO UPDATE SET value = ?""",
            (key, value, value)
        )
        self.db.commit()
    
    def get_all_settings(self) -> Dict[str, str]:
        """Get all settings as a dictionary."""
        rows = self.db.execute(
            "SELECT key, value FROM app_settings"
        ).fetchall()
        
        return {row[0]: row[1] for row in rows}
    
    def get_db_version(self) -> int:
        """Get current database schema version."""
        version = self.get_setting('db_version', '0')
        return int(version)
    
    def set_db_version(self, version: int) -> None:
        """Set database schema version."""
        self.set_setting('db_version', str(version))
    
    def get_base_currency(self) -> str:
        """Get base currency setting."""
        return self.get_setting('base_currency', 'RUB')
    
    def set_base_currency(self, currency: str) -> None:
        """Set base currency."""
        self.set_setting('base_currency', currency.upper())
