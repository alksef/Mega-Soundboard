# AGENTS.md

Instructions for AI coding agents working in `Mega-Soundboard-fork` (`alksef/Mega-Soundboard`).

## Project Overview

Electron + TypeScript desktop soundboard application for Windows (fork of `Tom4nt/Mega-Soundboard` v0.8.0).

- **Main process**: `src/main/` — app lifecycle, data models (`Group`, `Sound`, `Soundboard`, `Settings`, `PlaybackState`), caches (`SoundboardsCache`, `PlaybackStateCache`), `AudioManager`, `KeybindHandler`, `ipcHandler.ts`.
- **Renderer process**: `src/renderer/` — UI custom elements, modals, `AudioPlayer`.
- **Shared**: `src/shared/` — IPC action/event contracts, shared interfaces (`dataInterfaces.ts`), `preload.ts`.
- **Resources**: `src/res/` — HTML, CSS, icons, `news.html` (copied to `out/res/` during build).
- **Tests**: `tests/` — plain Node (`node:assert/strict`) tests running against compiled `out/`.
- **Docs**: `docs/en/`, `docs/ru/`, `docs/roadmaps/`.

## Build, Lint & Test Commands

Run all commands from the repository root:

```powershell
npm run build   # Runs eslint on src/, copies src/res, compiles tsc --build, bundles renderer & preload
npm test        # Runs node tests/groupProgress.test.js (requires compiled out/ from npm run build)
npm run start   # Builds and launches Electron
npm run dist    # Builds and packages Windows installer locally (electron-builder -p never)
```

Always run `npm run build` and `npm test` after modifying TypeScript/JS code.

## Architecture & Conventions

- **Main/Renderer boundary**: Keep Electron/Node APIs in `src/main/` and expose them through `src/shared/preload.ts` and `src/shared/ipcActions.ts` / `ipcEvents.ts`.
- **Group playback progress**: `Sequence` and `Shuffle` state is owned by the main process (`PlaybackStateCache` + `AudioManager`) and tracked by stable item UUIDs (`IGroupProgressView`). Do not derive playback progress from UI playing indicators alone.
- **File moves on Windows**: File operations across drives can raise `EXDEV`; keep the copy + unlink fallback in `SoundboardsCache`.

## Documentation & Release Workflow

- **Bilingual docs**:
  - User & fork docs live in `docs/en/` and `docs/ru/` (`features.md`, `fork-changes.md`).
  - `CHANGELOG.md` (English) is the source of truth for GitHub Releases; `docs/ru/changelog.md` is its Russian localization.
- **CI / Releases**:
  - `.github/workflows/ci.yml` runs `npm ci`, `npm run build`, and `npm test` on `windows-latest` for every push/PR to `master`.
  - `.github/workflows/release.yml` triggers on version tags (`vMAJOR.MINOR.PATCH` or `MAJOR.MINOR.PATCH`), waits for CI, packages the Windows installer, and extracts release notes from `CHANGELOG.md` via `scripts/extract-changelog.cjs`.
- Before tagging a release, move items from `## [Unreleased]` to `## [X.Y.Z] - YYYY-MM-DD` in both `CHANGELOG.md` and `docs/ru/changelog.md`.
