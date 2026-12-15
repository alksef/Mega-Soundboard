# 002. Исправление бага перемещения звуков (Move sound / Move sounds)

Статус — баг-фикс для локального форка на Windows.

## Симптомы

При добавлении одного или нескольких звуков с включённой галочкой **Move sound** ([soundModal.ts](../../src/renderer/modals/soundModal.ts)) или **Move sounds** ([multiSoundModal.ts](../../src/renderer/modals/multiSoundModal.ts)) аудиофайлы не перемещаются в целевую папку звуков, либо после перемещения интерфейс ссылается на старый путь.

## Причины

1. **Пустой `soundsLocation` в настройках по умолчанию:**
   - В [settings.ts](../../src/main/data/models/settings.ts#L16) по умолчанию `soundsLocation = ""`.
   - В [settingsModal.ts](../../src/renderer/modals/settingsModal.ts#L62-L63) в поле ввода подставляется путь по умолчанию `MS.defaultSoundsPath` (`<appData>/MegaSoundboard/Sounds`), но только визуально — пока пользователь явно не нажмёт Save в Настройках, `soundsLocation` в `Settings.json` остаётся пустым.
   - В [soundboardsCache.ts](../../src/main/data/soundboardsCache.ts#L24-L35) при проверке `if (move && destinationPath)` пустая строка отменяет перемещение без какой-либо ошибки.

2. **Устаревший путь в событии `playablesAdded`:**
   - В [soundboardsCache.ts](../../src/main/data/soundboardsCache.ts#L34-L39) обновляется `sound.path = soundDestination`, но в `EventSender.send("playablesAdded", ...)` передаётся исходный `soundData` со старым `path` вместо `sound.asData()`.

3. **Ошибка `EXDEV` при переносе между разными дисками:**
   - В [soundboardsCache.ts](../../src/main/data/soundboardsCache.ts#L311-L314) `moveSound()` вызывает только `fs.rename(currentPath, newPath)`. На Windows перенос файла между разными логическими дисками (например, `D:\` → `C:\`) завершается ошибкой `EXDEV: cross-device link not permitted`.

## План исправления

### 1. Фолбэк для `soundsLocation`
В [SoundboardsCache.addSounds()](../../src/main/data/soundboardsCache.ts#L24):
- Заменить получение папки назначения на `const destinationPath = MS.instance.settingsCache.settings.soundsLocation || MS.defaultSoundsPath;`

### 2. Корректное обновление пути и синхронизация UI
В [SoundboardsCache.addSounds()](../../src/main/data/soundboardsCache.ts#L27-L45):
- Если `move` включён, сначала дожидаться/выполнять перенос файла, обновлять `sound.path = soundDestination` и только затем сохранять и отправлять `sound.asData()` в `EventSender.send("playablesAdded", ...)`.
- Не отправлять в UI исходный `soundData` со старым путём.

### 3. Безопасный перенос файлов между дисками
В [SoundboardsCache.moveSound()](../../src/main/data/soundboardsCache.ts#L311-L314):
- Если `path.resolve(currentPath) === path.resolve(newPath)`, пропускать операцию.
- Пытаться выполнить `fs.rename(currentPath, newPath)`.
- При ошибке с кодом `EXDEV` выполнять `fs.copyFile(currentPath, newPath)` и затем `fs.unlink(currentPath)`.

## Проверка

1. Сборка и линтер: `npm run build` (`eslint src`, `tsc --build`, `browserify`).
2. Ручная проверка в приложении:
   - Добавить звук с галочкой **Move sound** без предварительного сохранения Настроек (при пустом `soundsLocation` в `Settings.json`) — файл должен переместиться в `C:\Users\<User>\AppData\Roaming\MegaSoundboard\Sounds`.
   - Добавить звук с другого диска с галочкой **Move sound** — перенос должен пройти без `EXDEV`.
   - Воспроизвести добавленный звук сразу после добавления без перезапуска приложения.
   - Проверить добавление нескольких звуков через `MultiSoundModal` с галочкой **Move sounds**.
