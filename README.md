# Bolt Linker

Tampermonkey-скрипт: швидко відкриває сторінку ресторану в Bolt Food за ID інтеграції.

## Встановлення

1. Встанови [Tampermonkey](https://www.tampermonkey.net/).
2. Відкрий [bolt-linker.user.js (raw)](https://raw.githubusercontent.com/Makson369/bolt-linker/main/bolt-linker.user.js) — Tampermonkey запропонує встановити.

Оновлення підтягуються автоматично (Tampermonkey перевіряє `@updateURL`).

## Як користуватися

- **Alt+B** — панель пошуку за назвою або Integration ID. Enter/клік відкриває Bolt і копіює посилання.
- **«БАЗА: N ID»** — перегляд усієї бази з пошуком.
- **Кнопка «B»** з'являється біля полів, де стоїть відомий Integration ID (Choice CRM, адмінка інтеграцій).
- **Sync Now** — примусово оновити базу (інакше кеш 5 хв), **Edit Sheet** — відкрити таблицю.

## Дані

База — опублікований CSV з Google Sheets: колонки `Rest ID`, `Integration ID`, `Назва`.
