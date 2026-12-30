<div align="center">

<img src="public/app-icon.png" alt="Setmix Logo" width="128" height="128" />

# Setmix

**DJ set preparation, beatgrid & structure editor, and audio converter**

[![Release](https://img.shields.io/github/v/release/TViN-X/Setmix?style=flat-square&color=38bdf8)](https://github.com/TViN-X/Setmix/releases/latest)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-6366f1?style=flat-square)](https://github.com/TViN-X/Setmix/releases)
[![Tauri](https://img.shields.io/badge/Tauri-2.x-24c8db?style=flat-square&logo=tauri&logoColor=white)](https://tauri.app/)
[![React](https://img.shields.io/badge/React-19-38bdf8?style=flat-square&logo=react&logoColor=white)](https://react.dev/)
[![Support](https://img.shields.io/badge/CloudTips-%E2%98%95%20Buy%20me%20a%20coffee-f59e0b?style=flat-square)](https://pay.cloudtips.ru/p/d0ada6de)

[Русский](#-русский) • [English](#-english) • [Download](#-download)

</div>

---

## Screenshots

<p align="center">
  <img src="docs/images/main.jpg" alt="Setmix — Main Workspace" width="100%" />
</p>

<p align="center">
  <img src="docs/images/editor.jpg" alt="Setmix — Beat Grid & Structure Editor" width="100%" />
</p>

---

## 🇷🇺 Русский

**Setmix** — современное десктопное приложение для диджеев: подготовка сетов, точный анализ BPM и тональности, визуальный редактор битовой сетки и клубной структуры трека, конвертация аудио и экспорт на USB для **Pioneer DJ / Rekordbox** и **Denon DJ / Engine DJ**.

### Основные возможности

- **Умная библиотека и дерево проектов**
  - Разделённые категории **Плейлисты** (с группами, например *Techno sets*) и **Папки** (реальные папки с диска с рекурсивным подсчётом треков).
  - Надёжный drag & drop для треков, плейлистов, групп и папок.
  - Обнаружение удалённых/перемещённых треков с одиночным и массовым поиском по папке.
- **Глубокий аудиоанализ**
  - Автоматическое определение **BPM**, тональности (**Camelot Wheel**), энергии, громкости и клубной структуры (*Intro / Buildup / Drop / Groove / Breakdown / Outro*).
  - Фоновый анализ плейлистов, папок (с опцией **«Включая подпапки»**) и всей библиотеки без блокировки интерфейса.
- **Модальный редактор сетки и структуры (Beat Grid Editor)**
  - Спектральная RGB-волна в стиле Traktor с обзором всего трека и цветовой шкалой фраз.
  - Ручная правка BPM (`±0.01`, `÷2`, `×2`, **Tap BPM** по кнопке или клавише `T`) и позиции 1-го бита.
  - Автоматическое выравнивание секций при сдвиге сетки и повторный анализ структуры **с сохранением ручной сетки**.
  - **Hot Cue 1–8** (включая Auto-Cue по секциям) и **Main Cue / Memory Cue**.
- **Интеллектуальная сборка сета**
  - Автоматический подбор порядка треков по тональности (Camelot), темпу, энергии и груву с оценкой плавности переходов и прослушиванием стыков.
- **Конвертация и экспорт**
  - Пакетная конвертация (`MP3`, `FLAC`, `WAV`, `AIFF`, `M4A`, `AAC`, `OGG`, `OPUS`) с сохранением тегов и обложек.
  - Экспорт плейлистов в папку, на USB для **Pioneer / Denon** и по сети (**StagelinQ / SSH**).
- **Умный поиск и удобство**
  - Глобальный поиск (`Ctrl+K`) по трекам, сетам, папкам, жанрам, диапазону BPM (`128-132`), Camelot (`8A`) и рейтингу (`5*`).
  - Автоматический учёт раскладки клавиатуры (**RU ↔ EN**) во всех поисках и фильтре жанров.
  - Интерактивное двухэтапное обучение при первом запуске (и повторный запуск из настроек).
  - Тёмная, светлая и системная темы, выбор порядка строк трека и видимости тега жанра.
  - **Интеграция с проводником Windows** (галочка в инсталляторе и автоматическое включение при автообновлении): «Открыть в Setmix» и «Конвертировать в Setmix».
  - Автоматическая проверка и тихая установка обновлений из GitHub Releases.

### Горячие клавиши

| Клавиша | Действие |
| --- | --- |
| `Space` | Воспроизведение / пауза |
| `←` / `→` | Предыдущий / следующий трек (в редакторе: ±1 бит) |
| `↑` / `↓` | Громкость ±5% |
| `Ctrl + K` | Умный поиск по библиотеке |
| `T` | Настучать BPM (в редакторе сетки) |
| `Q` / `W` | Поставить Main Cue / выбранный Hot Cue |
| `1–8` | Выбор слота Hot Cue |
| `?` | Справка по горячим клавишам |

---

## 🇬🇧 English

**Setmix** is a modern desktop app for DJs designed for set preparation, accurate BPM & key detection, visual beatgrid and club structure editing, batch audio conversion, and USB export for **Pioneer DJ / Rekordbox** and **Denon DJ / Engine DJ**.

### Key Features

- **Organized Library Tree**
  - Separate **Playlists** (with custom groups such as *Techno sets*) and **Folders** (disk folders with recursive track counts).
  - Smooth pointer-based drag & drop for tracks, playlists, groups, and nested folders.
  - Missing/moved track detection with single-file and recursive bulk folder relinking.
- **Audio Analysis**
  - Detects **BPM**, key (**Camelot Wheel**), energy, loudness, and club structure (*Intro / Buildup / Drop / Groove / Breakdown / Outro*).
  - Non-blocking background analysis for playlists, folders (with optional **Include subfolders**), and the entire library.
- **Modal Beat Grid & Structure Editor**
  - High-contrast spectral RGB waveform with overview bar and interactive phrase timeline.
  - Precision BPM controls (`±0.01`, `÷2`, `×2`, **Tap BPM** button & `T` hotkey) and first-beat nudging.
  - Automatic section realignment when adjusting the grid, plus structure re-detection that **preserves your manual beatgrid**.
  - **Hot Cue 1–8** (with Auto-Cue from detected sections) and **Main Cue / Memory Cue**.
- **Smart Set Builder**
  - Automatically orders tracks by Camelot key, tempo, energy arc, and groove with transition scoring and seam auditioning.
- **Conversion & Export**
  - Batch conversion (`MP3`, `FLAC`, `WAV`, `AIFF`, `M4A`, `AAC`, `OGG`, `OPUS`) preserving tags and cover art.
  - Export sets to a folder, **Pioneer / Denon** USB drives, or over the network (**StagelinQ / SSH**).
- **Productivity & Polish**
  - Global smart search (`Ctrl+K`) supporting BPM ranges (`128-132`), Camelot keys (`8A`), and ratings (`5*`).
  - Automatic **RU ↔ EN** keyboard layout matching across all search bars and genre selectors.
  - Two-stage interactive onboarding tour (replayable anytime from Settings).
  - Dark, light, and system themes, customizable track row order, and toggleable genre tag.
  - **Windows Explorer integration** (optional checkbox in the installer, auto-enabled on in-app updates): *Open in Setmix* and *Convert in Setmix*.
  - Built-in silent auto-updates from GitHub Releases.

---

## ⬇ Download

Latest builds for **Windows** (`.exe` / `.msi`), **macOS** (Universal `.dmg`), and **Linux** (`.AppImage` / `.deb`) are available on the [Releases page](https://github.com/TViN-X/Setmix/releases/latest).

## 🛠 Development

```bash
npm install
npm run tauri:dev
```

Production build:

```bash
npm run build
npm run tauri:build
```

> Requirements: Node.js 20+, Rust (stable), and Tauri v2 platform dependencies.

---

## ☕ Support / Поддержать проект

If **Setmix** saves you time preparing DJ sets, you can optionally buy me a coffee via **CloudTips** (СБП / card):

<p align="center">
  <a href="https://pay.cloudtips.ru/p/d0ada6de">
    <img src="public/cloudtips-qr.png" alt="CloudTips QR Code" width="160" />
  </a>
  <br />
  <a href="https://pay.cloudtips.ru/p/d0ada6de">pay.cloudtips.ru/p/d0ada6de</a>
</p>
