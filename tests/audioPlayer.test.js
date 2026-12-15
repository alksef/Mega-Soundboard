"use strict";

/** Checks for AudioPlayer instance lifecycle races (review of b457c6e, item 2).
 * Runs against the compiled out/ tree on plain Node with node:assert/strict and stubs
 * for window/Audio/AudioInstance.
 *
 * Run: node tests/audioPlayer.test.js (after npm run build). */

const assert = require("node:assert/strict");
const path = require("node:path");

const out = path.join(__dirname, "..", "out");
const { Event } = require(path.join(out, "shared", "events"));
const AudioInstance = require(path.join(out, "renderer", "models", "audioInstance")).default;

const startedIds = [];
const failedIds = [];
const endedIds = [];

global.HTMLElement = class FakeHTMLElement { };
global.customElements = { define() { } };
global.document = {
    querySelector() { return null; },
    querySelectorAll() { return []; },
    createElement() { return { style: {}, classList: { add() { }, remove() { } }, appendChild() { } }; },
};

global.window = {
    addListener() { },
    addEventListener() { },
    getInitialContent() { return {}; },
    events: {
        play: new Event(),
        stop: new Event(),
        playError: new Event(),
    },
    actions: {
        soundStarted(id) { startedIds.push(id); },
        soundStartFailed(id) { failedIds.push(id); },
        soundEnd(id) { endedIds.push(id); },
    },
};

global.Audio = class FakeAudio {
    constructor() {
        this.src = "";
        this.loop = false;
        this.readyState = 1;
        this.volume = 1;
        this.sinkId = "";
        this.error = null;
        this.paused = false;
    }
    load() { }
    pause() { this.paused = true; }
    async setSinkId(id) { this.sinkId = id; }
    addEventListener() { }
    async play() { }
};

const modalsPath = require.resolve(path.join(out, "renderer", "modals"));
require.cache[modalsPath] = {
    id: modalsPath,
    filename: modalsPath,
    loaded: true,
    exports: {
        MessageModal: class FakeMessageModal {
            async open() { }
        },
    },
};

const AudioPlayer = require(path.join(out, "renderer", "audioPlayer")).default;
const { createRunner } = require("./helpers/nodeTestHarness");
const { checkAsync, run } = createRunner();

function resetCounts() {
    startedIds.length = 0;
    failedIds.length = 0;
    endedIds.length = 0;
}

checkAsync("2. stopping pending A while B plays does not remove B when A's play() rejects", async () => {
    resetCounts();
    let rejectPlayA;
    const playPromiseA = new Promise((_, reject) => { rejectPlayA = reject; });
    const playPromiseB = Promise.resolve();

    const fakeA = {
        playableUuid: "A",
        instanceId: "inst-A",
        onEnd: new Event(),
        stopCalled: false,
        play() { return playPromiseA; },
        stop() { this.stopCalled = true; },
        updateVolume() { },
    };
    const fakeB = {
        playableUuid: "B",
        instanceId: "inst-B",
        onEnd: new Event(),
        stopCalled: false,
        play() { return playPromiseB; },
        stop() { this.stopCalled = true; },
        updateVolume() { },
    };

    const origCreate = AudioInstance.create;
    AudioInstance.create = async (uuid) => (uuid === "A" ? fakeA : fakeB);

    try {
        const player = new AudioPlayer();
        const playA = player.handlePlay({
            data: { sounds: [{ uuid: "A", instanceId: "inst-A", path: "a.mp3", volume: 1 }], devices: [], loops: false },
            softError: true,
        });
        await new Promise(r => setImmediate(r));

        const playB = player.handlePlay({
            data: { sounds: [{ uuid: "B", instanceId: "inst-B", path: "b.mp3", volume: 1 }], devices: [], loops: false },
            softError: true,
        });
        await playB;

        // Stop A while A's play() is still pending, then reject A's play() (like pause() rejecting play()).
        await player.handleStop("A");
        assert.strictEqual(fakeA.stopCalled, true);
        rejectPlayA(new DOMException("The play() request was interrupted by a call to pause()", "AbortError"));
        await playA;

        assert.deepEqual(failedIds, [], "already-stopped A must not report soundStartFailed");
        assert.deepEqual(startedIds, ["inst-B"]);
        assert.strictEqual(player.playingInstances.length, 1, "B must remain in playingInstances");
        assert.strictEqual(player.playingInstances[0], fakeB);

        // B can still be stopped normally.
        await player.handleStop("B");
        assert.strictEqual(fakeB.stopCalled, true);
        assert.strictEqual(player.playingInstances.length, 0);
    } finally {
        AudioInstance.create = origCreate;
    }
});

checkAsync("2. partial play() failure on multi-device instance stops started devices before removing", async () => {
    resetCounts();
    let stopCount = 0;
    const fakeMulti = {
        playableUuid: "M",
        instanceId: "inst-M",
        onEnd: new Event(),
        async play() { throw new Error("second device failed"); },
        stop() { stopCount++; },
        updateVolume() { },
    };

    const origCreate = AudioInstance.create;
    AudioInstance.create = async () => fakeMulti;

    try {
        const player = new AudioPlayer();
        await player.handlePlay({
            data: { sounds: [{ uuid: "M", instanceId: "inst-M", path: "m.mp3", volume: 1 }], devices: [], loops: false },
            softError: true,
        });

        assert.strictEqual(stopCount, 1, "started devices on M must be stopped on partial play() failure");
        assert.deepEqual(failedIds, ["inst-M"]);
        assert.strictEqual(player.playingInstances.length, 0);
    } finally {
        AudioInstance.create = origCreate;
    }
});

checkAsync("2. stopping A while createInstances() is pending cancels A and allows a later launch of A", async () => {
    resetCounts();
    let resolveCreate1;
    let createCall = 0;
    const playCalls = [];

    const makeFake = (id) => ({
        playableUuid: "A",
        instanceId: id,
        onEnd: new Event(),
        stopCalled: false,
        async play() { playCalls.push(id); },
        stop() { this.stopCalled = true; },
        updateVolume() { },
    });
    const fake1 = makeFake("inst-A1");
    const fake2 = makeFake("inst-A2");

    const origCreate = AudioInstance.create;
    AudioInstance.create = async () => {
        createCall++;
        if (createCall === 1) {
            return await new Promise(resolve => { resolveCreate1 = () => resolve(fake1); });
        }
        return fake2;
    };

    try {
        const player = new AudioPlayer();
        const play1 = player.handlePlay({
            data: { sounds: [{ uuid: "A", instanceId: "inst-A1", path: "a.mp3", volume: 1 }], devices: [], loops: false },
            softError: true,
        });
        await new Promise(r => setImmediate(r));

        // Stop A before createInstances() resolves.
        await player.handleStop("A");
        resolveCreate1();
        await play1;

        assert.deepEqual(playCalls, [], "cancelled inst-A1 must never call play()");
        assert.strictEqual(fake1.stopCalled, true, "cancelled inst-A1 must be stopped/disposed");
        assert.strictEqual(player.playingInstances.length, 0);
        assert.deepEqual(failedIds, []);

        // A fresh launch of the same playableUuid A after Stop must play normally.
        await player.handlePlay({
            data: { sounds: [{ uuid: "A", instanceId: "inst-A2", path: "a.mp3", volume: 1 }], devices: [], loops: false },
            softError: true,
        });
        assert.deepEqual(playCalls, ["inst-A2"]);
        assert.deepEqual(startedIds, ["inst-A2"]);
        assert.strictEqual(player.playingInstances.length, 1);
    } finally {
        AudioInstance.create = origCreate;
    }
});

checkAsync("3. rejected createInstances() after handleStop suppresses error sound and modal", async () => {
    resetCounts();
    let rejectCreate;
    let uiErrorCount = 0;

    const origCreate = AudioInstance.create;
    AudioInstance.create = async () => await new Promise((_, reject) => { rejectCreate = reject; });

    const player = new AudioPlayer();
    player.playUI = async (kind) => { if (kind === "error") uiErrorCount++; };

    try {
        const playPromise = player.handlePlay({
            data: { sounds: [{ uuid: "A", instanceId: "inst-err", path: "missing.mp3", volume: 1 }], devices: [], loops: false },
            softError: false,
        });
        await new Promise(r => setImmediate(r));

        await player.handleStop("A");
        rejectCreate(new Error("Make sure the file exists at missing.mp3."));
        await playPromise;

        assert.deepEqual(failedIds, [], "cancelled launch must not call soundStartFailed");
        assert.strictEqual(uiErrorCount, 0, "cancelled launch must not play error UI sound");
        assert.strictEqual(player.playingInstances.length, 0);
    } finally {
        AudioInstance.create = origCreate;
    }
});

(async () => {
    await run();
})();
