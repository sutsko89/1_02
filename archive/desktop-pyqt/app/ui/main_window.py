"""
Главное окно приложения с вкладками.
"""

from PyQt6.QtWidgets import (
    QMainWindow,
    QWidget,
    QVBoxLayout,
    QTabWidget,
    QLabel,
    QPushButton,
    QHBoxLayout,
    QMessageBox,
)
from PyQt6.QtCore import Qt
from PyQt6.QtGui import QFont, QShortcut, QKeySequence

from app.ui.tabs.operations_tab import OperationsTab
from app.ui.tabs.budgets_tab import BudgetsTab
from app.ui.tabs.templates_tab import TemplatesTab
from app.ui.tabs.settings_tab import SettingsTab


class MainWindow(QMainWindow):
    """Главное окно приложения с вкладками."""

    def __init__(self, db=None, parent=None):
        super().__init__(parent)
        self.db = db
        
        from app import APP_VERSION
        self.setWindowTitle(f"Казначей v{APP_VERSION} — Учёт личных финансов")
        self.setMinimumSize(1000, 700)

        self._init_ui()
        self._setup_shortcuts()

    def _init_ui(self) -> None:
        central_widget = QWidget()
        self.setCentralWidget(central_widget)

        layout = QVBoxLayout()
        layout.setContentsMargins(10, 10, 10, 10)
        central_widget.setLayout(layout)

        header_layout = QHBoxLayout()

        title_label = QLabel("Казначей")
        title_label.setFont(QFont("Segoe UI", 20, QFont.Weight.Bold))
        title_label.setStyleSheet("color: #2E7D32; padding: 5px;")
        header_layout.addWidget(title_label)

        header_layout.addStretch()

        logout_button = QPushButton("Выход")
        logout_button.clicked.connect(self._on_logout)
        logout_button.setStyleSheet("""
            QPushButton {
                background-color: #f44336;
                color: white;
                border: none;
                border-radius: 4px;
                padding: 8px 16px;
                font-size: 13px;
                font-weight: bold;
            }
            QPushButton:hover {
                background-color: #da190b;
            }
        """)
        header_layout.addWidget(logout_button)

        layout.addLayout(header_layout)

        self.tabs = QTabWidget()
        self.tabs.setFont(QFont("Segoe UI", 11))
        
        if self.db:
            self.operations_tab = OperationsTab(db=self.db)
            self.budgets_tab = BudgetsTab(db=self.db)
            self.templates_tab = TemplatesTab(db=self.db)
            self.settings_tab = SettingsTab(db=self.db)
        else:
            self.operations_tab = OperationsTab()
            self.budgets_tab = BudgetsTab()
            self.templates_tab = TemplatesTab()
            self.settings_tab = SettingsTab()
        
        self.tabs.addTab(self.operations_tab, "💰 Операции")
        self.tabs.addTab(self.budgets_tab, "📊 Бюджеты и категории")
        self.tabs.addTab(self.templates_tab, "📋 Шаблоны")
        self.tabs.addTab(self.settings_tab, "⚙️ Настройки")

        layout.addWidget(self.tabs)

    def _setup_shortcuts(self) -> None:
        """Настройка горячих клавиш."""
        # Ctrl+N — добавить операцию
        QShortcut(QKeySequence("Ctrl+N"), self, activated=self._sc_add_operation)
        # Ctrl+F — фокус на поиск
        QShortcut(QKeySequence("Ctrl+F"), self, activated=self._sc_focus_search)
        # Ctrl+E — экспорт в CSV
        QShortcut(QKeySequence("Ctrl+E"), self, activated=self._sc_export)
        # Ctrl+B — создать бэкап
        QShortcut(QKeySequence("Ctrl+B"), self, activated=self._sc_backup)
        # Ctrl+1..4 — переключение вкладок
        for i in range(4):
            QShortcut(
                QKeySequence(f"Ctrl+{i+1}"),
                self,
                activated=lambda idx=i: self.tabs.setCurrentIndex(idx),
            )

    def _sc_add_operation(self) -> None:
        self.tabs.setCurrentIndex(0)
        self.operations_tab.add_button.click()

    def _sc_focus_search(self) -> None:
        self.tabs.setCurrentIndex(0)
        self.operations_tab.search_input.setFocus()

    def _sc_export(self) -> None:
        self.tabs.setCurrentIndex(0)
        self.operations_tab._on_export()

    def _sc_backup(self) -> None:
        self.tabs.setCurrentIndex(3)
        self.settings_tab._on_create_backup()

    def _on_logout(self) -> None:
        reply = QMessageBox.question(
            self,
            "Выход",
            "Вы действительно хотите выйти?",
            QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No,
            QMessageBox.StandardButton.No
        )

        if reply == QMessageBox.StandardButton.Yes:
            self.close()

    def get_current_tab_index(self) -> int:
        return self.tabs.currentIndex()

    def set_current_tab_index(self, index: int) -> None:
        self.tabs.setCurrentIndex(index)
