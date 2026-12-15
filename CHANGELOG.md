# Changelog

> [История изменений (RU)](docs/ru/changelog.md)

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.0.0-alpha.2] - 2026-12-16

### Fixed

- Dropping multiple files opens the import dialog again. Moving files keeps existing files intact and gives duplicate names a numeric suffix.
- If a file is locked or missing, the rest of the batch can still be imported. If saving the library fails, retrying in the import dialog saves the changes without adding the sounds again.
- Settings, soundboards and playback progress are now saved atomically. Stable IDs preserve panel preferences across restarts.
- Sequence and Shuffle keep track of overlapping sounds and nested groups independently. Failed starts roll back progress and confirmed playback is saved on exit.
- Stop cancels sounds that are still loading. Ungrouping preserves the playback indicators of active sounds.
- Windows installer filenames now match the update manifest. The release workflow checks installer hashes and attachment names before publication.

### Changed

- The Audio Devices button now uses a speaker icon.
- Windows CI now runs the Electron UI smoke test.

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
