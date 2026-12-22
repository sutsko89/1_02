# Google Диск для синхронизации — разовая настройка (v1.7.0)

Google Диск — основной бесплатный транспорт семейной синхронизации «Казначея»
(Яндекс.Диск с 22.06.2026 отдаёт WebDAV только по подписке Яндекс 360 — HTTP 402).
Бэкенда нет: приложение общается с Google напрямую, данные семьи лежат в папке
`Kaznachei/<familyId>` на Диске владельца в зашифрованном виде (E2E AES-256-GCM).

Настройка выполняется ОДИН раз владельцем репозитория, занимает ~10 минут.

## 1. Google Cloud Console (у вас как у владельца проекта)

1. Откройте https://console.cloud.google.com/ → создайте проект (например, `kaznachei`).
2. **APIs & Services → Library → Google Drive API → Enable.**
3. **OAuth consent screen**:
   - User Type: **External**;
   - App name: «Казначей», укажите свою почту;
   - **Scopes → Add scope → `https://www.googleapis.com/auth/drive.file`**
     (non-sensitive — верификация Google не нужна);
   - **Publishing status: обязательно `IN PRODUCTION`**
     (в статусе Testing refresh-токены протухают через 7 дней — это главная
     ошибка настройки!).
4. **Credentials → Create credentials → OAuth client ID**:
   - Application type: **Desktop app** (Google требует client_secret для
     Desktop-клиентов даже с PKCE — приложение передаёт его нативно);
   - redirect URI (`http://127.0.0.1:PORT`) регистрировать НЕ нужно — loopback
     разрешён для Desktop-клиентов по умолчанию;
   - скопируйте **Client ID** и **Client Secret**.

## 2. GitHub Secrets (Settings → Secrets and variables → Actions → New repository secret)

| Secret | Значение |
| --- | --- |
| `GDRIVE_CLIENT_ID` | Client ID из шага 1 (`…apps.googleusercontent.com`) |
| `GDRIVE_CLIENT_SECRET` | Client Secret из шага 1 |

Значения попадают в APK только через `GDRIVE_CLIENT_ID`/`GDRIVE_CLIENT_SECRET`
→ `buildConfigField` (build.gradle) → `BuildConfig`. **В git они не коммятся.**
CI (release.yml) подставляет их при сборке подписанного релиза; без секретов
приложение собирается, но при попытке входа честно сообщит, что OAuth-клиент
не настроен.

## 3. Как это выглядит у пользователя

1. «Настройки → Семья и синхронизация → Подключить Google Диск (бесплатно)».
2. Откроется Chrome Custom Tab входа Google (PKCE + loopback redirect
   `127.0.0.1`). Scope — только `drive.file`: приложение видит ТОЛЬКО файлы,
   созданные им самим, остальные файлы Диска недоступны.
3. refresh_token хранится в EncryptedSharedPreferences телефона; access-токен
   живёт в памяти и обновляется автоматически.
4. QR-код подключения второго устройства передаёт `familyId`, ключ семьи,
   `rootFolderId` и `refreshToken` — второй телефон работает с той же папкой
   без ввода пароля Google. Отозвать доступ: myaccount.google.com/permissions.

## Если доступ отозван / refresh-токен истёк

Приложение покажет «Доступ к Google Диску отозван — подключите заново»,
синхронизация остановится (как при отзыве устройства). Лечится повторным
входом: отключить синхронизацию → подключить заново → на втором телефоне
показать новый QR.
