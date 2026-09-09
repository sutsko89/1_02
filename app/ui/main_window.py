"""
Main window for Kaznachei application.
"""
from PyQt6.QtWidgets import QMainWindow, QWidget, QVBoxLayout, QHBoxLayout, QLabel, QPushButton, QTabWidget, QMessageBox
from PyQt6.QtCore import Qt
import sqlite3

from app.ui.tabs.operations_tab import OperationsTab
from app.ui.tabs.budgets_tab import BudgetsTab
from app.ui.tabs.templates_tab import TemplatesTab
from app.ui.tabs.settings_tab import SettingsTab


class MainWindow(QMainWindow):
    def __init__(self, db_connection: sqlite3.Connection, db_path: str, parent=None):
        super().__init__(parent)
        self.db = db_connection
        self.db_path = db_path
        self._init_ui()
    
    def _init_ui(self):
        self.setWindowTitle("Казначей — Учёт личных финансов")
        self.setMinimumSize(1000, 700)
        
        central_widget = QWidget()
        self.setCentralWidget(central_widget)
        layout = QVBoxLayout(central_widget)
        
        header_layout = QHBoxLayout()
        header_label = QLabel("Казначей")
        header_label.setStyleSheet("font-size: 18px; font-weight: bold;")
        header_layout.addWidget(header_label)
        header_layout.addStretch()
        
        logout_button = QPushButton("Выход")
        logout_button.clicked.connect(self._on_logout)
        header_layout.addWidget(logout_button)
        
        layout.addLayout(header_layout)
        
        self.tabs = QTabWidget()
        
        self.operations_tab = OperationsTab(self.db)
        self.tabs.addTab(self.operations_tab, "💰 Операции")
        
        self.budgets_tab = BudgetsTab(self.db)
        self.tabs.addTab(self.budgets_tab, "📊 Бюджеты и категории")
        
        self.templates_tab = TemplatesTab(self.db)
        self.tabs.addTab(self.templates_tab, "📋 Шаблоны")
        
        self.settings_tab = SettingsTab(self.db, self.db_path)
        self.tabs.addTab(self.settings_tab, "⚙️ Настройки")
        
        layout.addWidget(self.tabs)
    
    def _on_logout(self):
        confirm = QMessageBox.question(
            self, "Выход", "Вы действительно хотите выйти?",
            QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No
        )
        if confirm == QMessageBox.StandardButton.Yes:
            self.close()
