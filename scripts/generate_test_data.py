"""
Script to generate test data for performance testing.
Creates 10,000 transactions and 50 categories.
"""
import sqlite3
import random
from datetime import datetime, timedelta
from pathlib import Path


def generate_test_data(db_path: str, num_categories: int = 50, num_transactions: int = 10000):
    """
    Generate test data for performance testing.
    
    Args:
        db_path: Path to the SQLite database
        num_categories: Number of categories to create
        num_transactions: Number of transactions to create
    """
    conn = sqlite3.connect(db_path)
    cursor = conn.cursor()
    
    # Clear existing data (except settings)
    cursor.execute("DELETE FROM transactions")
    cursor.execute("DELETE FROM categories")
    
    # Generate categories
    category_names = [
        "Продукты", "Рестораны", "Транспорт", "Такси", "Бензин",
        "ЖКХ", "Интернет", "Телефон", "Подписки", "Развлечения",
        "Кино", "Спорт", "Одежда", "Обувь", "Электроника",
        "Бытовая техника", "Мебель", "Дом", "Ремонт", "Стройка",
        "Здоровье", "Лекарства", "Врачи", "Спортзал", "Красота",
        "Салон", "Парикмахерская", "Образование", "Курсы", "Книги",
        "Путешествия", "Отели", "Авиабилеты", "Страховка", "Подарки",
        "Благотворительность", "Инвестиции", "Кредиты", "Налоги", "Штрафы",
        "Зарплата", "Премия", "Дивиденды", "Проценты", "Кэшбэк",
        "Возвраты", "Продажи", "Аренда", "Субсидии", "Другое"
    ]
    
    categories = []
    for i in range(num_categories):
        name = category_names[i % len(category_names)]
        if i >= len(category_names):
            name = f"{name} {i // len(category_names) + 1}"
        
        type = "expense" if i < num_categories * 0.8 else "income"
        monthly_limit = random.randint(5000, 50000) if type == "expense" else 0
        
        created_at = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        
        cursor.execute(
            """INSERT INTO categories (name, type, is_active, monthly_limit, created_at)
               VALUES (?, ?, 1, ?, ?)""",
            (name, type, monthly_limit, created_at)
        )
        
        categories.append({
            'id': cursor.lastrowid,
            'name': name,
            'type': type
        })
    
    print(f"Создано {len(categories)} категорий")
    
    # Generate transactions
    expense_categories = [c for c in categories if c['type'] == 'expense']
    income_categories = [c for c in categories if c['type'] == 'income']
    
    start_date = datetime.now() - timedelta(days=365)
    
    for i in range(num_transactions):
        # 90% expenses, 10% income
        if random.random() < 0.9:
            category = random.choice(expense_categories)
            trans_type = 'expense'
            amount = round(random.uniform(100, 15000), 2)
        else:
            category = random.choice(income_categories)
            trans_type = 'income'
            amount = round(random.uniform(5000, 100000), 2)
        
        date = start_date + timedelta(days=random.randint(0, 365))
        date_str = date.strftime("%Y-%m-%d")
        
        descriptions = [
            "Покупка в магазине", "Оплата услуг", "Перевод",
            "Снятие наличных", "Онлайн-покупка", "Подписка",
            "Коммунальные платежи", "Транспорт", "Развлечения",
            "Питание", "Покупки", "Услуги", "Прочее"
        ]
        
        description = random.choice(descriptions)
        currency = "RUB"
        created_at = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        
        cursor.execute(
            """INSERT INTO transactions (type, amount, category_id, date, description, 
                                        currency, is_template, created_at)
               VALUES (?, ?, ?, ?, ?, ?, 0, ?)""",
            (trans_type, amount, category['id'], date_str, description, currency, created_at)
        )
        
        if (i + 1) % 1000 == 0:
            print(f"Создано {i + 1} операций...")
    
    conn.commit()
    conn.close()
    
    print(f"\nГотово! Создано {num_transactions} операций в {num_categories} категориях.")
    print(f"База данных: {db_path}")


if __name__ == "__main__":
    # Default path - adjust as needed
    db_path = Path(__file__).parent.parent / "kaznachei.db"
    
    if not db_path.exists():
        print(f"База данных не найдена: {db_path}")
        print("Создайте базу данных, запустив приложение.")
        exit(1)
    
    confirm = input(f"Генерировать тестовые данные в {db_path}? (yes/no): ")
    
    if confirm.lower() != 'yes':
        print("Отменено.")
        exit(0)
    
    generate_test_data(str(db_path))
