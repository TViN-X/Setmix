# Setmix

Настольное приложение (Tauri v2 + React 19 + TypeScript + Rust) для работы с музыкальными сетами: конвертация аудио, анализ BPM/тональности, редактирование тегов, сортировка по Camelot и экспорт сета.

## Требования (Windows)

- Node.js LTS
- Rust toolchain (через rustup) + MSVC Build Tools
- `ffmpeg` + `ffprobe` в `PATH` (либо приложение скачает их само при первом запуске)

Проверка:

```powershell
ffmpeg -version
ffprobe -version
```

## Запуск

```powershell
git clone https://github.com/TViN-X/Setmix.git
cd Setmix
npm install
npm run tauri:dev
```

Проверки перед сборкой:

```powershell
npm run lint
npm run build
cd src-tauri; cargo check
```

Сборка релиза: `npm run tauri:build`.

## Возможности

- Добавление файлов через диалог или drag-and-drop на окно (`tauri://drag-drop`).
- Плеер: воспроизведение, перемотка, громкость (сохраняется в `localStorage`), очередь «предыдущий/следующий», медиа-хоткеи (`MediaSession`).
- Анализ BPM и тональности (Essentia.js в Web Worker, UI не блокируется).
- Редактирование тегов MP3/M4A с атомарной перезаписью исходника.
- Сортировка сета по Camelot с учётом BPM и half/double-time переходов.
- Пакетная конвертация с прогрессом, ETA и отменой; запись во временный `.part`-файл и публикация результата только после успеха.
- Экспорт сета с шаблонным именованием и опциональной конвертацией.

## Как работает конвертация

- Файлы можно перетащить прямо на окно приложения или добавить через кнопку (системный диалог).
- Выходной файл сохраняется в выбранную папку (по умолчанию — рядом с исходником) под именем `<имя>.<расширение>`.
  - Если такой файл уже существует или совпадает с исходником, к имени добавляется суффикс ` (1)`, ` (2)` и т.д. — существующие файлы и исходник не перезаписываются.
  - Формат определяет расширение: `aac → m4a`, `opus → ogg`, остальные — как указано (`mp3`, `flac`, `wav`).
- Качество (`eco|balanced|best`) маппится на параметры `ffmpeg` в `src-tauri/src/convert.rs` (функция `quality_args`).
- Параллельность конвертаций адаптивная: зависит от числа ядер CPU (1–6 одновременных задач).

## Структура

- `src/App.tsx` — композиция UI и хуков.
- `src/features/app/hooks/` — `usePlayer`, `useConversionQueue`, `useTagEditor`, `useAudioAnalysis`, `useWindowControls`.
- `src/features/set/camelot-order.ts` — сортировка по Camelot/BPM.
- `src/workers/audio-analysis.worker.ts` — Essentia WASM в Web Worker.
- `src/lib/tauri-*.ts` — обёртки над командами Tauri.
- `src-tauri/src/` — Rust-бэкенд: `main.rs`, `models.rs`, `ffmpeg.rs`, `probe.rs`, `tags.rs`, `convert.rs`, `export.rs`, `splash.rs`, `tasks.rs`.

## Безопасность

- `assetProtocol.scope.allow` в `src-tauri/tauri.conf.json` ограничен пользовательскими папками (`$HOME`, `$AUDIO`, `$VIDEO`, `$DESKTOP`, `$DOCUMENT`, `$DOWNLOAD`).
- Дополнительно backend точечно разрешает чтение каждого выбранного пользователем файла через `asset_protocol_scope().allow_file(...)` (команды `get_file_infos`, `get_file_infos_enriched`, `analyze_files`).
- Архив `ffmpeg.zip` проверяется по SHA-256 перед распаковкой; загрузка ограничена таймаутами.
