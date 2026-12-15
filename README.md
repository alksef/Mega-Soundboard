<!-- PROJECT LOGO -->
<p align="center">
  <img src="src/res/img/icon.ico" alt="Logo" width="80" height="80">
  <h3 align="center">Mega Soundboard</h3>

  <p align="center">
    Play and manage sounds with keybinds
    <br/>
    <sub>Enhanced fork of <a href="https://github.com/Tom4nt/Mega-Soundboard">Tom4nt/Mega-Soundboard</a></sub>
    <br/><br/>
    <a href="https://github.com/alksef/Mega-Soundboard/releases">Download</a>
    ·
    <a href="docs/en/features.md">Docs (EN)</a>
    ·
    <a href="docs/ru/features.md">Документация (RU)</a>
    ·
    <a href="https://github.com/alksef/Mega-Soundboard/issues/new?assignees=alksef&labels=BUG&projects=&template=bug_report.md&title=">Report a Bug</a>
    ·
    <a href="https://github.com/alksef/Mega-Soundboard/issues/new?assignees=alksef&labels=New+Feature&projects=&template=feature-request.md&title=">Request a Feature</a>
  </p>
</p>

---

Mega Soundboard is an app that allows you to organize sound files and play them to two output devices at the same time, optionally with keybinds.

## What's New in This Fork

This fork extends the original [Mega Soundboard](https://github.com/Tom4nt/Mega-Soundboard) (v0.8.0) with deeper group playback control, state persistence, and reliability fixes:

- **Shuffle group mode** — plays every sound in a group once per cycle in random order and prevents immediate back-to-back repeats across cycle boundaries.
- **Per-group busy policy** — configure a group to skip repeated triggers while it is already playing instead of overlapping or interrupting itself.
- **Persistent group playback progress** — `Sequence` and `Shuffle` progress is saved across app restarts with stabilized sound/group UUIDs.
- **Reliable file moving (`Move sound`)** — falls back to the default `Sounds` folder when `soundsLocation` is not explicitly saved, syncs updated paths to the UI immediately, and safely handles cross-drive moves (`EXDEV` on Windows).
- **Split Sounds & Groups UI *(in progress)*** — dedicated Sounds grid and expandable Groups list on the same panel, inline group creation, drag-and-drop between sounds and groups, and live cycle counters.

Full documentation:
- Features: [English](docs/en/features.md) · [Русский](docs/ru/features.md)
- Fork enhancements: [English](docs/en/fork-changes.md) · [Русский](docs/ru/fork-changes.md)
- Changelog: [English](CHANGELOG.md) · [Русский](docs/ru/changelog.md)

## Main features
* Arrange sounds in soundboards and groups.
* Use global keybinds to switch to a different soundboard, play a sound/group, stop all sounds, disable/enable keybinds, and more.
* Play a random sound or group in a soundboard with a keybind.
* Decide what happens when you play a group: play all sounds at the same time, a random sound, a full-cycle shuffle, or the next sound in order.
* Configure volume per output device, soundboard, group and sound.
* Choose if sounds can overlap each other and if they loop. Both can be set with keybinds.
* Let Mega Soundboard virtually press a key (or keys) of your choice while a sound is playing. This is useful for push-to-talk.
* Folder-linked Soundboards: Sounds can be synced between a folder on your system and a Soundboard. They are synced instantly and based on events (no polling).
* Move the source audio file to a specified folder before importing a sound.

## Screenshots

<p align="center">
  <img src="doc/images/main.png" alt="Main window" width="640">
</p>

<details>
<summary>More screenshots (Add Soundboard, Settings, Quick Settings, Devices)</summary>

<table>
  <tr>
    <td align="center"><img src="doc/images/addSoundboard.png" alt="Add Soundboard" width="400"><br/><sub>Add Soundboard</sub></td>
    <td align="center"><img src="doc/images/settings.png" alt="Settings" width="400"><br/><sub>Settings</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="doc/images/quickSettings.png" alt="Quick Settings" width="400"><br/><sub>Quick Settings</sub></td>
    <td align="center"><img src="doc/images/devices.png" alt="Devices" width="400"><br/><sub>Devices</sub></td>
  </tr>
</table>

</details>

## Built With
* [Electron](https://www.electronjs.org/)
* [uiohook-napi](https://github.com/SnosMe/uiohook-napi/)

## Installation
Download a release of Mega Soundboard [here](https://github.com/alksef/Mega-Soundboard/releases). Currently prebuilt only on Windows.

## Contributing
### Prerequisites
* npm

### Build and run
1. Clone repo
2. Install dependencies with `npm install`
3. Run with `npm run start`

## License
Distributed under the MIT License. [More information](https://github.com/alksef/Mega-Soundboard/blob/master/LICENSE).
