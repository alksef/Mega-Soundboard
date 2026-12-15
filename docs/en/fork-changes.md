# What's New in This Fork

> [Читать на русском](../ru/fork-changes.md) · [All Features](features.md) · [Back to README](../../README.md)

This document details all features, architectural improvements, and bug fixes added in the [alksef/Mega-Soundboard](https://github.com/alksef/Mega-Soundboard) fork on top of upstream [Tom4nt/Mega-Soundboard](https://github.com/Tom4nt/Mega-Soundboard) (v0.8.0).

---

## 1. Shuffle Group Playback Mode

- Added a new `shuffle` mode alongside `sequence`, `random`, `first`, and `combine`.
- Shuffles all direct children of a group once per cycle so every sound plays once before any repeats occur.
- When a group has 2 or more items, the last played sound of a finished cycle is prevented from immediately repeating as the first sound of the next cycle.
- Resets the cycle cleanly when the group's mode changes; preserves progress on rename or volume changes.

## 2. Per-Group Busy Policy (`Skip while playing`)

- Added a **Busy Policy** option per group (`app` or `skipWhenPlaying`).
- When set to `skipWhenPlaying`, repeated triggers (click or keybind) are ignored while that specific group is already playing.
- Skipped triggers do **not** advance `Sequence` or `Shuffle` progress and do **not** interrupt other playing sounds or groups.
- Tracked per group/instance so identical audio files in different groups do not block each other.

## 3. Persistent Playback Progress & Stable UUIDs

- Added persistent playback state (`PlaybackStateCache`) for `Sequence` and `Shuffle` groups.
- Stabilized sound and group UUID serialization so progress survives normal application restarts.
- Copied or newly created groups start with their own independent progress.
- Failed playback starts or skipped triggers do not consume a turn.

## 4. Reliable File Moving (`Move sound` / `Move sounds`)

Fixed three issues when importing audio with **Move sound** / **Move sounds** enabled:
- **Default folder fallback**: uses the default `Sounds` directory when `soundsLocation` has not yet been explicitly saved in Settings.
- **Immediate UI sync**: emits updated `sound.asData()` paths after moving so newly added sounds play immediately without restarting the app.
- **Cross-drive moves on Windows**: handles `EXDEV` errors (e.g., moving from `D:\` to `C:\`) by falling back to copy + unlink.

## 5. Split Sounds & Groups Panel UI *(in progress)*

Active work to replace the combined root tile list with a dedicated two-section layout on the same panel:
- Top **Sounds** grid and bottom expandable **Groups** list with a draggable splitter and saved layout preferences.
- Inline group creation (`Shuffle` by default), empty groups support, per-item playback controls, and live `playedCount / totalCount` progress indicators.
- Explicit drag-and-drop between sounds, groups, and disk files, plus progress preservation when reordering items inside a group.
