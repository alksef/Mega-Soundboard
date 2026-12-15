# Mega Soundboard — Features & Fork Guide

> [Читать на русском](../ru/features.md) · [Fork Changes](fork-changes.md) · [Back to README](../../README.md)

This document describes the core features of Mega Soundboard and the enhancements introduced in the [alksef/Mega-Soundboard](https://github.com/alksef/Mega-Soundboard) fork (based on upstream v0.8.0).

---

## 1. Soundboards & Folder Sync

- **Multiple soundboards** — organize sounds into separate boards and switch between them from the sidebar or via global keybinds.
- **Folder-linked soundboards** — link a soundboard to a local folder for instant, event-driven synchronization (no polling).
- **Package export / import (`.mspkg`)** — share or back up soundboards as `.mspkg` packages.

## 2. Dual Audio Output & Volume Control

- **Two simultaneous output devices** — route audio to a **Main device** (e.g., headphones) and a **Secondary device** (e.g., a virtual audio cable) at the same time.
- **Layered volume control** — adjust volume independently per output device, soundboard, group, and individual sound.

## 3. Global Keybinds & Push-to-Talk

- **Background global hotkeys** — powered by `uiohook-napi`, keybinds work while the app is minimized to the tray or running behind fullscreen games.
- **Active-soundboard scope** — playable keybinds match items on the currently active soundboard.
- **Trigger on release** — optional setting to process keybinds on key release instead of key press.
- **Virtual Push-to-Talk (PTT)** — automatically holds a configured key (or key combination) while audio is playing.
- **Quick Actions** — global toggles and actions (with optional keybinds):
  - **Stop sounds** — stop all currently playing audio.
  - **Play random sound** — play a random root item from the active soundboard.
  - **Keybinds** — enable or disable global keybinds.
  - **Overlap sounds** — allow or disallow overlapping playback globally.
  - **Loop sounds** — toggle looping playback.

## 4. Groups & Playback Modes

Groups let you combine multiple sounds under a single trigger (click or keybind) and choose how they play:

| Mode | Behavior |
| --- | --- |
| **Shuffle** *(fork)* | Shuffles all direct items in the group once per cycle so every sound plays once before repeating. Prevents the last sound of a cycle from matching the first sound of the next cycle (when 2+ items exist). |
| **Sequence** | Plays items one by one in order, wrapping around at the end. |
| **Random** | Picks a random item on each trigger (can repeat). |
| **First** | Always plays the first item in the group. |
| **Combine** | Plays all items in the group simultaneously. |

### Group Busy Policy *(fork)*

Each group has a **Busy Policy** setting:
- **Follow app setting (`app`)** — uses the global **Overlap sounds** toggle.
- **Skip while playing (`skipWhenPlaying`)** — ignores repeated triggers while that specific group is already playing, without advancing `Sequence` or `Shuffle` progress and without interrupting other sounds/groups.

### Persistent Progress *(fork)*

- `Sequence` and `Shuffle` progress is saved across application restarts using stabilized sound and group UUIDs.
- Renaming items or changing volume preserves progress; failed starts or skipped triggers do not consume a turn.

## 5. Importing & Moving Audio Files

- When adding one or multiple sounds, you can enable **Move sound** / **Move sounds** to move source files into your configured sounds folder.
- **Fork reliability fixes**:
  - Falls back to the default `Sounds` folder if `soundsLocation` has not been explicitly saved in Settings yet.
  - Immediately updates the UI with the moved file path so sounds play right away without restarting.
  - Safely handles cross-drive moves on Windows (`EXDEV`) via copy + remove fallback.

## 6. Split Sounds & Groups UI *(in progress)*

Active development in this fork is introducing a unified panel layout where **Sounds** (grid) and **Groups** (expandable list) are visible together on the same panel, with inline group creation, drag-and-drop between sounds and groups, per-item controls, and live `playedCount / totalCount` cycle indicators.
