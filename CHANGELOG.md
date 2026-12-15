# Changelog

> [История изменений (RU)](docs/ru/changelog.md)

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- **UI**: Updated the Audio Devices button icon to a speaker icon.
- **CI**: Added the Electron UI smoke test (`tests/groupUiSmoke.test.js`) to the Windows CI workflow.

### Fixed
- **Safe sound file moving & batch import**:
  - Reserved unique filenames per import (`sound (1).mp3`, …) and switched moves to hard-link + unlink (with `COPYFILE_EXCL` + unlink fallback on `EXDEV`/unsupported filesystems) so existing files are never overwritten.
  - Handled batch imports with `Promise.allSettled` so one locked or missing file is reported without cancelling or losing the rest of the batch.
- **Atomic & serialized persistence**:
  - Switched `DataAccess` writes (`Soundboards.json`, `Settings.json`, `PlaybackState.json`) to atomic temp-file writes with synchronous rename, serialized per-path async queues, and a shutdown sync barrier so interrupted or stale async writes never corrupt or overwrite newer data.
  - Included `soundboard.uuid` in `Soundboard.getSavable()` so `uiLayoutPrefs` (splitter size, section collapse state, group sort order) survives restarts.
  - Saved migrated soundboard data once on load when missing or duplicate UUIDs are generated.
- **Playback progress, Overlap & AudioPlayer reliability**:
  - Tracked every launched copy by a unique `instanceId` across IPC (`soundStarted`, `soundEnd`, `soundStartFailed`), keeping concurrent Overlap copies and `skipWhenPlaying` isolated.
  - Committed only confirmed started launches before `flushSync()` on exit, tracked independent `Combine` branches, and preserved `Sequence`/`Shuffle` order when multiple unconfirmed Overlap launches fail in any order while pruning settled launch history.
  - Made `AudioPlayer` instance removal idempotent, cancelled pending `createInstances()` loads on `Stop` (suppressing error UI for cancelled loads), and stopped started devices on partial multi-device `play()` failures.
  - Preserved child `isPlaying` state when ungrouping a playing group.

## [2.0.0-alpha] - 2026-12-15

### Added
- **Shuffle group playback mode** (`shuffle`):
  - Shuffles direct group items once per cycle so every sound plays once before repeating.
  - Prevents immediate back-to-back repeats across cycle boundaries when a group has 2 or more items.
  - Resets the cycle when the group's mode changes while preserving progress on rename or volume changes.
- **Per-group busy policy** (`app` / `skipWhenPlaying`):
  - Allows a group to ignore repeated triggers while it is already playing without advancing `Sequence` or `Shuffle` progress and without interrupting other sounds or groups.
- **Persistent group playback progress**:
  - Added `PlaybackStateCache` to persist `Sequence` and `Shuffle` progress across app restarts.
  - Stabilized sound and group UUID serialization on load and ensured copied groups start with independent progress.
  - Skipped triggers (`skipWhenPlaying`) and failed playback starts do not consume a turn.
- **Split Sounds & Groups UI**:
  - Dedicated Sounds grid and expandable Groups list on the same panel with saved layout preferences, inline group creation, drag-and-drop between sounds and groups, and live progress counters.
- **Documentation & CI/CD**:
  - Updated repository metadata, links, and issue templates for `alksef/Mega-Soundboard`.
  - Added bilingual feature and fork documentation ([docs/en/](docs/en/features.md), [docs/ru/](docs/ru/features.md)).
  - Added GitHub Actions workflows for `master` CI checks (`.github/workflows/ci.yml`) and tag-based Windows releases with changelog extraction (`.github/workflows/release.yml`).

### Changed
- Updated Electron to 45 and TypeScript to 6. The fork now uses its own app ID and GitHub update source.
- Compacted root `README.md` screenshots and added a dedicated **What's New in This Fork** summary.

### Fixed
- **Move sound / Move sounds**:
  - Added fallback to the default `Sounds` directory when `soundsLocation` has not been explicitly saved in Settings.
  - Emits updated `sound.asData()` paths immediately after moving so newly imported sounds play right away without restarting.
  - Handled cross-drive file moves on Windows (`EXDEV`) via copy + unlink fallback.

## [0.8.0] - 2024-09-10

Upstream base release from `Tom4nt/Mega-Soundboard`.
