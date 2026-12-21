# Kaznachei v1.0.0

## 📱 Android APK

**Скачать:** `kaznachei-v1.0.apk` (932 KB) — доступен в GitHub Release (attach manually)

**Установка:**
1. Скачайте APK на Android-телефон
2. Откройте файл (разрешите установку из неизвестных источников)
3. Установите и запустите — иконка «К» появится на главном экране

**PWA-версия (без APK):** https://kaznachei-si8l.zai-ai.site
Откройте в Chrome → меню → «Установить приложение»

---

## ✨ Что нового в v1.0.0

### Desktop (Python + PyQt6)
- 🔒 **bcrypt** вместо SHA-256+salt (work-factor 12, формат `$2b$12$...`)
- 🗄️ **Миграция 004**: восстановлены `CHECK(type IN 'income','expense')` и `CHECK(amount > 0)` + `ON DELETE RESTRICT`
- ✨ **CSV-экспорт** операций (UTF-8, разделитель `;`)
- ⌨️ **Горячие клавиши**: `Ctrl+N` (добавить), `Ctrl+F` (поиск), `Ctrl+E` (экспорт), `Ctrl+B` (бэкап), `Ctrl+1..4` (вкладки)
- 🛠️ **Рабочая SettingsTab**: создание/восстановление бэкапов, смена ПИН с проверкой текущего
- 📋 **Рабочая TemplatesTab**: полный CRUD шаблонов через диалог
- 📚 README переписан, добавлен LICENSE (MIT)
- 🧹 Удалена утёкшая БД `kaznachei.db` из git

### Android (PWA → TWA APK)
- 📱 Trusted Web Activity APK (932 KB)
- 🔒 Тот же bcrypt-формат ПИН, что в desktop
- 💾 IndexedDB — данные хранятся локально на устройстве
- 📊 4 вкладки: Операции, Бюджеты, Шаблоны, Настройки
- 📤 CSV-экспорт, JSON backup/restore
- 📋 Bottom navigation, mobile-first дизайн
- 🔗 assetlinks.json размещён для fullscreen-режима (без URL-строки)

---

## 📦 Технологии

| Компонент | Стек |
|---|---|
| Desktop | Python 3.11+, PyQt6, SQLite, bcrypt |
| PWA | Next.js 16, React 19, Tailwind v4, bcryptjs, idb |
| APK | Bubblewrap TWA, Android SDK 36, Gradle 8.11 |

---

## 🔗 Ссылки

- **Desktop repo:** https://github.com/sutsko89/1_02
- **PR #2 (merged):** https://github.com/sutsko89/1_02/pull/2
- **PWA live:** https://kaznachei-si8l.zai-ai.site
- **assetlinks.json:** https://kaznachei-si8l.zai-ai.site/.well-known/assetlinks.json

---

## ⚠️ Известные ограничения

- **Блокировка при переборе ПИН** в desktop хранится в памяти процесса — после перезапуска счётчик обнуляется
- **CI workflow** (`.github/workflows/ci.yml`) не запушен — GitHub App не имеет `Workflows` permission. Добавьте вручную (YAML в описании PR #2)
- **APK подписан debug-ключом** — для публикации в Google Play нужен release-ключ и Google Play App Signing
- **Синхронизация между desktop и Android** — отсутствует (данные независимы, как было выбрано). Перенос только через CSV/JSON вручную

---

## 👨‍💻 Автор

sutsko89
