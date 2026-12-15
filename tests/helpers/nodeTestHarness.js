"use strict";

/** Shared plumbing for the plain-Node test files (no Electron, no test framework), on top
 * of the compiled out/ tree. The main-process modules that need Electron are replaced through
 * require.cache before anything from out/ is loaded: EventSender and the MS singleton become
 * recording stubs, and the electron module answers app.getPath("appData") with a temporary
 * directory, so the real DataAccess reads and writes there instead of the user's profile.
 *
 * installMainStubs() must be called before any out/main module is required. */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const out = (...p) => path.join(ROOT, "out", ...p);

// --- Module stubs. ---

function injectStubModule(absPath, exportsValue) {
    require.cache[absPath] = {
        id: absPath, filename: absPath, loaded: true,
        exports: exportsValue, children: [], parent: null, paths: [],
    };
}

class MSStub { }
MSStub.instance = null;
MSStub.defaultSoundsPath = "";

/** Replaces eventSender.js, ms.js and (when appDataPath is given) the electron module.
 * Returns the array every sent event is recorded in: [{ name, param }]. */
function installMainStubs({ appDataPath } = {}) {
    const sentEvents = [];
    injectStubModule(require.resolve(out("main", "eventSender.js")), {
        __esModule: true,
        default: { send: (name, param) => sentEvents.push({ name, param }) },
    });
    injectStubModule(require.resolve(out("main", "ms.js")), { __esModule: true, default: MSStub });
    if (appDataPath !== undefined) {
        injectStubModule(require.resolve("electron"), { app: { getPath: () => appDataPath } });
    }
    // The real DataAccess logs every save: keep the test output to the checks.
    const log = console.log;
    console.log = (...args) => {
        if (typeof args[0] === "string" && args[0].startsWith("Saved ")) return;
        log(...args);
    };
    return sentEvents;
}

// --- Temporary directories. ---

/** A fresh directory below the system temp folder: app data, source files and sounds location
 * of a test never touch the repository or the user's profile. cleanup() must be awaited
 * after the checks: a debounced playback-state write that a failed check left scheduled can
 * still recreate its file, so it gets the time to run before the folder goes away. */
function makeTempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mega-soundboard-test-"));
    return {
        dir,
        cleanup: async () => {
            const debounceMs = require(out("main", "data", "playbackStateCache.js")).default.saveDebounceMs;
            await new Promise(resolve => setTimeout(resolve, debounceMs + 100));
            await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        },
    };
}

// --- Compiled modules (call after installMainStubs). ---

function requireModels() {
    return {
        Group: require(out("main", "data", "models", "group.js")).Group,
        Sound: require(out("main", "data", "models", "sound.js")).Sound,
        Soundboard: require(out("main", "data", "models", "soundboard.js")).Soundboard,
        BaseProperties: require(out("main", "data", "models", "baseProperties.js")).BaseProperties,
    };
}

function requireAppModules() {
    return {
        ...requireModels(),
        SoundboardsCache: require(out("main", "data", "soundboardsCache.js")).default,
        AudioManager: require(out("main", "managers", "audioManager.js")).default,
        PlaybackStateCache: require(out("main", "data", "playbackStateCache.js")).default,
        DataAccess: require(out("main", "data", "dataAccess.js")).default,
    };
}

// --- Deterministic randomness. ---

/** Runs fn with Math.random serving values from a fixed queue (Fisher-Yates picks
 * j = floor(random * (i + 1)), so a queued 0.0 keeps the order, 0.9 reverses it). */
function withRandomQueue(values, fn) {
    const queue = [...values];
    const original = Math.random;
    Math.random = () => {
        assert.ok(queue.length > 0, "Math.random was called more times than queued");
        return queue.shift();
    };
    try {
        return fn(queue);
    } finally {
        Math.random = original;
    }
}

/** Runs fn with a Math.random that throws, guarding pure steps against hidden randomness. */
function withNoRandom(fn) {
    const original = Math.random;
    Math.random = () => { throw new Error("unexpected Math.random call"); };
    try {
        return fn();
    } finally {
        Math.random = original;
    }
}

// --- The application, booted and quit the way main.ts does it. ---

/** Boots the main-process side of the app against the stubbed app data directory: soundboards
 * and playback state are read from disk and the progress is restored into the loaded groups,
 * exactly like init() in main.ts. PTT keys held/released by the audio manager are recorded. */
async function startApp({ overlap = true, loop = false } = {}) {
    const { SoundboardsCache, AudioManager, PlaybackStateCache, DataAccess } = requireAppModules();
    const soundboardsCache = new SoundboardsCache(await DataAccess.getSoundboardsFromSaveFile());
    const playbackStateCache = new PlaybackStateCache(await DataAccess.getPlaybackState());
    playbackStateCache.restore(soundboardsCache.soundboards);

    const keybinds = { held: 0, released: 0 };
    const audioManager = new AudioManager();
    MSStub.instance = {
        soundboardsCache,
        audioManager,
        playbackStateCache,
        settingsCache: {
            settings: {
                soundsLocation: "",
                pttKeys: [],
                quickActionStates: new Map([
                    ["toggleSoundOverlap", overlap],
                    ["toggleSoundLooping", loop],
                ]),
            },
            getDevices: () => [],
        },
        keybindManager: {
            holdKeys: () => { keybinds.held++; return "test-hold"; },
            releaseKeys: () => { keybinds.released++; },
        },
    };
    return { soundboardsCache, audioManager, playbackStateCache, keybinds };
}

/** What the before-quit handler in main.ts does, in its order. */
function quitApp(app) {
    app.audioManager.commitStartedLaunches();
    app.playbackStateCache.flushSync();
}

/** The sounds of the last sent play event: [{ uuid, instanceId, path }] per launched copy. */
function lastLaunch(sentEvents) {
    const plays = sentEvents.filter(e => e.name === "play");
    assert.ok(plays.length > 0, "no play event was sent");
    return plays[plays.length - 1].param.data.sounds;
}

/** The uuids of the sounds of the last launch, in order. */
function lastLaunchedUuids(sentEvents) {
    return lastLaunch(sentEvents).map(s => s.uuid);
}

/** The instance id the last launch gave to the specified sound: what the renderer reports back. */
function launchIdOf(sentEvents, uuid) {
    const instance = lastLaunch(sentEvents).find(s => s.uuid === uuid);
    assert.ok(instance, `sound ${uuid} was not part of the last launch`);
    return instance.instanceId;
}

/** Events named name sent since the mark, as [{ name, param }]. */
function eventsSince(sentEvents, mark, name) {
    return sentEvents.slice(mark).filter(e => e.name === name);
}

// --- Check harness. ----

/** Collects checks and prints a TAP-like summary. Synchronous checks run at once; the async
 * ones run sequentially from run(), which sets the exit code when anything failed. */
function createRunner() {
    const results = [];
    const asyncChecks = [];

    return {
        check(name, fn) {
            try {
                fn();
                results.push({ name, ok: true });
            } catch (error) {
                results.push({ name, ok: false, error });
            }
        },
        checkAsync(name, fn) {
            asyncChecks.push({ name, fn });
        },
        async run() {
            for (const { name, fn } of asyncChecks) {
                try {
                    await fn();
                    results.push({ name, ok: true });
                } catch (error) {
                    results.push({ name, ok: false, error });
                }
            }

            let failed = 0;
            results.forEach((result, index) => {
                if (result.ok) {
                    console.log(`ok ${index + 1} - ${result.name}`);
                } else {
                    failed++;
                    console.log(`not ok ${index + 1} - ${result.name}`);
                    const stack = String(result.error?.stack ?? result.error);
                    console.log(stack.split("\n").slice(0, 6).map(l => `    ${l}`).join("\n"));
                }
            });
            console.log(`\n${results.length - failed}/${results.length} checks passed`);
            if (failed > 0) process.exitCode = 1;
            return failed;
        },
    };
}

module.exports = {
    MSStub,
    out,
    installMainStubs,
    makeTempDir,
    requireModels,
    requireAppModules,
    withRandomQueue,
    withNoRandom,
    startApp,
    quitApp,
    lastLaunch,
    lastLaunchedUuids,
    launchIdOf,
    eventsSince,
    createRunner,
};
