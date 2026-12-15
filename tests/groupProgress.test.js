"use strict";

/** Reproducible checks for the group playback progress contract (roadmap 003, stage 05).
 * Runs against the compiled out/ tree on plain Node with node:assert/strict: no Electron,
 * no test framework. Randomness inside the models (shuffle cycles, random mode, insertion
 * position) is controlled through a deterministic Math.random queue, all uuids are fixed.
 * The main-process modules that require Electron (ms.js, eventSender.js) are replaced by
 * stubs via require.cache before audioManager.js is loaded. The renderer reports are
 * replayed by hand through AudioManager (soundStarted / stopInstance / startFailed), each
 * addressed by the instance id of the launched copy it belongs to.
 *
 * Run: node tests/groupProgress.test.js (after npm run build). */

const assert = require("node:assert/strict");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const out = (...p) => path.join(ROOT, "out", ...p);

// --- Stub modules for the Electron-dependent main-process singletons. ---

const sentEvents = [];
const EventSenderStub = {
    send: (name, param) => sentEvents.push({ name, param }),
};

class MSStub { }
MSStub.instance = null;

function injectStubModule(absPath, exportsValue) {
    require.cache[absPath] = {
        id: absPath, filename: absPath, loaded: true,
        exports: exportsValue, children: [], parent: null, paths: [],
    };
}

injectStubModule(require.resolve(out("main", "eventSender.js")), { __esModule: true, default: EventSenderStub });
injectStubModule(require.resolve(out("main", "ms.js")), { __esModule: true, default: MSStub });
// DataAccess touches Electron (app.getPath at module scope) and the real save file: persist nothing.
injectStubModule(require.resolve(out("main", "data", "dataAccess.js")), {
    __esModule: true,
    default: { saveSoundboards: async () => { } },
});

// --- Compiled modules under test. ---

const { Group } = require(out("main", "data", "models", "group.js"));
const { Sound } = require(out("main", "data", "models", "sound.js"));
const { Soundboard } = require(out("main", "data", "models", "soundboard.js"));
const { BaseProperties } = require(out("main", "data", "models", "baseProperties.js"));
const SoundboardsCache = require(out("main", "data", "soundboardsCache.js")).default;
const AudioManager = require(out("main", "managers", "audioManager.js")).default;

// --- Fixed uuids. Sound names equal their uuid so launches can be asserted by name. ---

const U = {
    A: "A", B: "B", C: "C", D: "D", E: "E",
    S0: "S0", S1: "S1", S2: "S2", S3: "S3",
    X: "X", Y: "Y",
    gShuffle: "G-SHUFFLE-MAIN", gSeq: "G-SEQ", gSeqB: "G-SEQ-DELETE-B",
    g1: "G1", g2: "G2",
    gEmpty: "G-EMPTY", gNested: "G-NESTED", gNestedEmpty: "G-NESTED-EMPTY",
    gSh1: "G-SHUFFLE-SINGLE", gSh2: "G-SHUFFLE-PAIR",
    gRand: "G-RAND", gFirst: "G-FIRST", gComb: "G-COMB",
    board: "BOARD", board2: "BOARD-2",
};

// --- Deterministic Math.random control. ---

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

// --- Model helpers. ---

function makeSound(uuid, name = uuid) {
    return new Sound(new BaseProperties(uuid, name, 1, []), `C:/audio/${name}.mp3`);
}

function makeGroup(uuid, mode, busyPolicy, children, name = uuid) {
    return new Group(new BaseProperties(uuid, name, 1, []), mode, busyPolicy, children);
}

function sounds(...uuids) {
    return uuids.map(u => makeSound(u, u));
}

/** A fresh group over fresh sound objects in the same physical order (an app restart). */
function rebuildGroup(group) {
    const uuids = group.getChildren().map(c => c.getUuid());
    return makeGroup(group.getUuid(), group.mode, group.busyPolicy, sounds(...uuids));
}

function childOf(group, uuid) {
    const child = group.getChildren().find(c => c.getUuid() === uuid);
    assert.ok(child, `child ${uuid} not found in group ${group.getUuid()}`);
    return child;
}

function reorder(group, uuidOrder) {
    uuidOrder.forEach((uuid, index) => group.moveChild(childOf(group, uuid), index));
}

function launch(group) {
    return group.getDirectPlayables().map(p => p.getName());
}

function viewOf(group) {
    const view = group.getProgressView();
    return { playedCount: view.playedCount, totalCount: view.totalCount, playedChildUuids: view.playedChildUuids };
}

function freshSnapshot(mode, childUuids) {
    return { mode, childUuids, sequenceIndex: -1, shuffleOrder: [], shuffleIndex: 0, lastChoiceUuid: null };
}

/** The sequence cursor of a shuffle group is meaningless (live groups keep -1, restored
 * ones re-derive it from lastChoiceUuid), so it is normalized away for comparisons. */
function normalizeSnapshots(snapshots) {
    return snapshots.map(s => ({ ...s, sequenceIndex: s.mode === "sequence" ? s.sequenceIndex : -1 }));
}

function lastLaunchedUuids() {
    const plays = sentEvents.filter(e => e.name === "play");
    return plays[plays.length - 1].param.data.sounds.map(s => s.uuid);
}

/** The instance ids of the last launch, one per launched copy of a sound. */
function lastLaunchedInstances() {
    const plays = sentEvents.filter(e => e.name === "play");
    return plays[plays.length - 1].param.data.sounds.map(s => ({ instanceId: s.instanceId, uuid: s.uuid }));
}

/** The instance id the last launch gave to the specified sound: what the renderer reports back. */
function launchIdOf(uuid) {
    const instance = lastLaunchedInstances().find(i => i.uuid === uuid);
    assert.ok(instance, `sound ${uuid} was not part of the last launch`);
    return instance.instanceId;
}

// --- Check harness. ---

const results = [];
function check(name, fn) {
    try {
        fn();
        results.push({ name, ok: true });
    } catch (error) {
        results.push({ name, ok: false, error });
    }
}

/** Queue for checks that must await async SoundboardsCache methods; they run
 * sequentially after all synchronous checks, before the summary is printed. */
const asyncChecks = [];
function checkAsync(name, fn) {
    asyncChecks.push({ name, fn });
}

// --- Section 1 of the task: the examples from roadmap section 3. ---

/** Shuffle example: B and D played from A B C D; permutation to D C B A keeps 2/4 with
 * A and C as the remainder; +E -> 2/5; -B -> 1/4; -C -> 1/3; A and E close the cycle.
 * With persist=true every step is round-tripped through captureProgress + applyProgress
 * into a freshly built group (an application restart). */
function runShuffleScenario(persist) {
    const launched = [];
    const views = [];
    const snapshots = [];
    let group = makeGroup(U.gShuffle, "shuffle", "app", sounds(U.A, U.B, U.C, U.D));

    const playNext = () => { launched.push(...launch(group)); };
    const checkpoint = () => {
        const snapshot = group.captureProgress();
        if (persist) {
            const fresh = rebuildGroup(group);
            assert.strictEqual(fresh.applyProgress(snapshot), true, "applyProgress must accept the captured snapshot");
            const restored = fresh.captureProgress();
            assert.strictEqual(restored.mode, snapshot.mode);
            assert.deepEqual(restored.childUuids, snapshot.childUuids);
            assert.deepEqual(restored.shuffleOrder, snapshot.shuffleOrder);
            assert.strictEqual(restored.shuffleIndex, snapshot.shuffleIndex);
            assert.strictEqual(restored.lastChoiceUuid, snapshot.lastChoiceUuid);
            group = fresh;
        }
        views.push(viewOf(group));
        snapshots.push(group.captureProgress());
        return snapshot;
    };

    withRandomQueue([0.6, 0.1, 0.1], q => {
        playNext(); // B — starts the cycle [B, D, A, C].
        checkpoint();
        playNext(); // D.
        checkpoint();
        assert.deepEqual(launched, ["B", "D"]);
        assert.strictEqual(q.length, 0, "cycle formation must consume exactly 3 values");
    });

    withNoRandom(() => {
        reorder(group, [U.D, U.C, U.B, U.A]);
        assert.deepEqual(group.getChildren().map(c => c.getUuid()), [U.D, U.C, U.B, U.A]);
        const snapshot = checkpoint();
        assert.deepEqual(viewOf(group), { playedCount: 2, totalCount: 4, playedChildUuids: [U.B, U.D] },
            "permutation to D C B A keeps 2/4");
        assert.deepEqual(snapshot.shuffleOrder.slice(snapshot.shuffleIndex), [U.A, U.C],
            "the remainder of the cycle stays A then C");
    });

    withRandomQueue([0.9], q => {
        group.addChild(makeSound(U.E, U.E));
        checkpoint();
        assert.deepEqual(viewOf(group), { playedCount: 2, totalCount: 5, playedChildUuids: [U.B, U.D] },
            "adding E gives 2/5");
        assert.strictEqual(q.length, 0);
    });

    withNoRandom(() => {
        group.removeChild(childOf(group, U.B));
        checkpoint();
        assert.deepEqual(viewOf(group), { playedCount: 1, totalCount: 4, playedChildUuids: [U.D] },
            "removing the played B gives 1/4");
        group.removeChild(childOf(group, U.C));
        const snapshot = checkpoint();
        assert.deepEqual(viewOf(group), { playedCount: 1, totalCount: 3, playedChildUuids: [U.D] },
            "removing the unplayed C gives 1/3");
        assert.deepEqual(snapshot.shuffleOrder.slice(snapshot.shuffleIndex), [U.A, U.E]);
    });

    withNoRandom(() => {
        playNext(); // A.
        checkpoint();
        playNext(); // E — cycle exhausted (3/3).
        checkpoint();
        assert.deepEqual(launched, ["B", "D", "A", "E"], "A and E each play once until the cycle ends");
        assert.deepEqual(viewOf(group), { playedCount: 3, totalCount: 3, playedChildUuids: [U.D, U.A, U.E] });
    });

    withRandomQueue([0.9, 0.9], q => {
        playNext(); // New cycle: D, not an immediate repeat of E.
        checkpoint();
        assert.strictEqual(launched[launched.length - 1], "D");
        assert.deepEqual(viewOf(group), { playedCount: 1, totalCount: 3, playedChildUuids: [U.D] });
        assert.strictEqual(q.length, 0);
    });

    assert.deepEqual(launched, ["B", "D", "A", "E", "D"]);
    return { launched, views, snapshots };
}

/** Sequence example. deleteBeforeLaunch=false: B played in A B C D, permutation to C A B D
 * gives 3/4 and D is next. deleteBeforeLaunch=true: B is removed before the next launch,
 * giving 2/3 with D still next. persist=true round-trips every step like a restart. */
function runSequenceScenario(deleteBeforeLaunch, persist) {
    const launched = [];
    const views = [];
    const snapshots = [];
    let group = makeGroup(deleteBeforeLaunch ? U.gSeqB : U.gSeq, "sequence", "app", sounds(U.A, U.B, U.C, U.D));

    const playNext = () => { launched.push(...launch(group)); };
    const checkpoint = () => {
        const snapshot = group.captureProgress();
        if (persist) {
            const fresh = rebuildGroup(group);
            assert.strictEqual(fresh.applyProgress(snapshot), true, "applyProgress must accept the captured snapshot");
            assert.deepEqual(fresh.captureProgress(), snapshot,
                "sequence progress must survive the round trip exactly");
            group = fresh;
        }
        views.push(viewOf(group));
        snapshots.push(group.captureProgress());
        return snapshot;
    };

    withNoRandom(() => {
        playNext(); // A.
        checkpoint();
        playNext(); // B.
        checkpoint();
        assert.deepEqual(launched, ["A", "B"], "B was played in A B C D");
        assert.deepEqual(viewOf(group), { playedCount: 2, totalCount: 4, playedChildUuids: [] });

        reorder(group, [U.C, U.A, U.B, U.D]);
        assert.deepEqual(group.getChildren().map(c => c.getUuid()), [U.C, U.A, U.B, U.D]);
        const afterReorder = checkpoint();
        assert.deepEqual(viewOf(group), { playedCount: 3, totalCount: 4, playedChildUuids: [] },
            "permutation to C A B D gives 3/4");
        assert.strictEqual(afterReorder.lastChoiceUuid, U.B);

        if (deleteBeforeLaunch) {
            group.removeChild(childOf(group, U.B));
            const afterRemove = checkpoint();
            assert.deepEqual(viewOf(group), { playedCount: 2, totalCount: 3, playedChildUuids: [] },
                "deleting B before the launch gives 2/3");
            assert.strictEqual(afterRemove.lastChoiceUuid, null);
            assert.strictEqual(afterRemove.sequenceIndex, 1, "cursor parked in front of D");
        }

        playNext(); // D in both branches.
        checkpoint();
        assert.strictEqual(launched[launched.length - 1], "D", "the next one to play is D");

        if (!deleteBeforeLaunch) {
            playNext(); // C — wraps around in the new order.
            checkpoint();
            assert.strictEqual(launched[launched.length - 1], "C");
        }
    });

    return { launched, views, snapshots };
}

// --- Section 4 of the task: AudioManager with a stubbed MS singleton. ---

/** Builds a soundboard-based environment: a real Soundboard/Sound/Group object tree found
 * through a stubbed soundboardsCache, an event-recording EventSender and a capture-recording
 * PlaybackStateCache. */
function makeAudioEnv(childrenFactory) {
    const soundboard = new Soundboard(new BaseProperties(U.board2, "Test board", 1, []), null, childrenFactory());
    const registry = new Map([[soundboard.getUuid(), soundboard]]);
    for (const child of soundboard.findChildrenRecursive(() => true)) registry.set(child.getUuid(), child);

    const captures = [];
    MSStub.instance = {
        soundboardsCache: {
            find: uuid => registry.get(uuid) ?? null,
            getAllSounds: uuid => {
                const base = registry.get(uuid);
                if (!base) return [];
                return base.findChildrenRecursive
                    ? base.findChildrenRecursive(p => !(p instanceof Group))
                    : [base];
            },
            getGeneralTree: () => ({ nodes: [] }),
            findSoundboardOf: () => soundboard,
        },
        settingsCache: {
            settings: {
                quickActionStates: new Map([["toggleSoundOverlap", true], ["toggleSoundLooping", false]]),
                pttKeys: [],
            },
            getDevices: () => [],
        },
        keybindManager: { holdKeys: () => "test-hold", releaseKeys: () => undefined },
        playbackStateCache: { capture: group => captures.push(group) },
    };
    return { audio: new AudioManager(), captures };
}

// =====================================================================================
// Checks.
// =====================================================================================

check("compiled models load from out/ without Electron", () => {
    assert.strictEqual(typeof Group, "function");
    assert.strictEqual(typeof Sound, "function");
    assert.strictEqual(typeof Soundboard, "function");
    assert.strictEqual(typeof AudioManager, "function");
});

// --- Shuffle example (roadmap section 3). ---

let shufMem;
let shufPersist;
check("shuffle example: passes in memory", () => { shufMem = runShuffleScenario(false); });
check("shuffle example: passes after captureProgress + applyProgress restarts", () => { shufPersist = runShuffleScenario(true); });
check("shuffle example: restarts do not change the outcome", () => {
    assert.deepEqual(shufPersist.launched, shufMem.launched);
    assert.deepEqual(shufPersist.views, shufMem.views);
    assert.deepEqual(normalizeSnapshots(shufPersist.snapshots), normalizeSnapshots(shufMem.snapshots));
});
check("shuffle example: full launch order is B, D, A, E, D", () => {
    assert.deepEqual(shufMem.launched, ["B", "D", "A", "E", "D"]);
});

// --- Sequence example (roadmap section 3). ---

let seqMem;
let seqPersist;
let seqDelMem;
let seqDelPersist;
check("sequence example: passes in memory", () => { seqMem = runSequenceScenario(false, false); });
check("sequence example: passes after captureProgress + applyProgress restarts", () => { seqPersist = runSequenceScenario(false, true); });
check("sequence example: restarts do not change the outcome", () => {
    assert.deepEqual(seqPersist.launched, seqMem.launched);
    assert.deepEqual(seqPersist.views, seqMem.views);
    assert.deepEqual(seqPersist.snapshots, seqMem.snapshots);
});
check("sequence delete-B branch: passes in memory", () => { seqDelMem = runSequenceScenario(true, false); });
check("sequence delete-B branch: passes after captureProgress + applyProgress restarts", () => { seqDelPersist = runSequenceScenario(true, true); });
check("sequence delete-B branch: restarts do not change the outcome", () => {
    assert.deepEqual(seqDelPersist.launched, seqDelMem.launched);
    assert.deepEqual(seqDelPersist.views, seqDelMem.views);
    assert.deepEqual(seqDelPersist.snapshots, seqDelMem.snapshots);
});
check("sequence example: launch order is A, B, D, C", () => assert.deepEqual(seqMem.launched, ["A", "B", "D", "C"]));
check("sequence delete-B branch: launch order is A, B, D", () => assert.deepEqual(seqDelMem.launched, ["A", "B", "D"]));

// --- Shuffle for groups of 0, 1 and 2 sounds, cycle transitions. ---

check("shuffle of an empty group: 0/0 and launching throws without touching progress", () => {
    withNoRandom(() => {
        const group = makeGroup(U.gEmpty, "shuffle", "app", []);
        const version = group.getProgressVersion();
        assert.deepEqual(viewOf(group), { playedCount: 0, totalCount: 0, playedChildUuids: [] });
        assert.throws(() => group.getDirectPlayables(), /The group is empty/);
        assert.strictEqual(group.getProgressVersion(), version);
        assert.deepEqual(group.captureProgress(), freshSnapshot("shuffle", []));
    });
});

check("shuffle of a single-sound group: replays the only sound across cycles", () => {
    withNoRandom(() => {
        const group = makeGroup(U.gSh1, "shuffle", "app", sounds(U.A));
        assert.deepEqual(launch(group), ["A"]);
        assert.deepEqual(viewOf(group), { playedCount: 1, totalCount: 1, playedChildUuids: [U.A] });
        assert.deepEqual(launch(group), ["A"]); // N=1: the anti-repeat rule does not apply.
        assert.deepEqual(viewOf(group), { playedCount: 1, totalCount: 1, playedChildUuids: [U.A] });
    });
});

check("shuffle of a two-sound group: a new cycle never repeats the last sound immediately", () => {
    // r >= 0.5 keeps the pair in place in Fisher-Yates (j = 1), r < 0.5 reverses it.
    withRandomQueue([0.9, 0.0, 0.9], q => {
        const group = makeGroup(U.gSh2, "shuffle", "app", sounds(U.A, U.B));
        const launched = [];
        launched.push(...launch(group)); // First cycle [A, B] -> A.
        launched.push(...launch(group)); // B — cycle exhausted.
        assert.deepEqual(launched, ["A", "B"]);
        // Fisher-Yates with r = 0.0 yields [B, A]; the anti-repeat swap turns it back into [A, B].
        launched.push(...launch(group));
        assert.strictEqual(launched[2], "A", "the new cycle must not start with the last sound B");
        launched.push(...launch(group));
        assert.deepEqual(launched, ["A", "B", "A", "B"]);
        assert.strictEqual(q.length, 0);
    });
});

// --- All five modes. ---

check("mode first: always plays the first child", () => {
    withNoRandom(() => {
        const group = makeGroup(U.gFirst, "first", "app", sounds(U.A, U.B, U.C));
        assert.deepEqual(launch(group), ["A"]);
        assert.deepEqual(launch(group), ["A"]);
        assert.strictEqual(group.captureProgress().lastChoiceUuid, U.A);
        assert.deepEqual(viewOf(group), { playedCount: 0, totalCount: 3, playedChildUuids: [] });
    });
});

check("mode random: follows the seeded queue", () => {
    withRandomQueue([0.55, 0.0], q => {
        const group = makeGroup(U.gRand, "random", "app", sounds(U.A, U.B, U.C, U.D));
        assert.deepEqual(launch(group), ["C"]); // floor(0.55 * 4) = 2.
        assert.deepEqual(launch(group), ["A"]);
        assert.strictEqual(group.captureProgress().lastChoiceUuid, U.A);
        assert.deepEqual(viewOf(group), { playedCount: 0, totalCount: 4, playedChildUuids: [] });
        assert.strictEqual(q.length, 0);
    });
});

check("mode sequence: walks children in order and wraps around", () => {
    withNoRandom(() => {
        const group = makeGroup("G-SEQ-MINI", "sequence", "app", sounds(U.A, U.B, U.C));
        const launched = [];
        for (let i = 0; i < 4; i++) launched.push(...launch(group));
        assert.deepEqual(launched, ["A", "B", "C", "A"]);
        assert.deepEqual(viewOf(group), { playedCount: 1, totalCount: 3, playedChildUuids: [] });
    });
});

check("mode shuffle: every child plays exactly once per cycle", () => {
    withRandomQueue([0.1, 0.1], q => {
        const group = makeGroup("G-SHUF-MINI", "shuffle", "app", sounds(U.A, U.B, U.C)); // Cycle [B, C, A].
        const launched = [];
        launched.push(...launch(group));
        assert.deepEqual(viewOf(group), { playedCount: 1, totalCount: 3, playedChildUuids: ["B"] });
        launched.push(...launch(group));
        assert.deepEqual(viewOf(group), { playedCount: 2, totalCount: 3, playedChildUuids: ["B", "C"] });
        launched.push(...launch(group));
        assert.deepEqual(launched, ["B", "C", "A"]);
        assert.deepEqual(viewOf(group), { playedCount: 3, totalCount: 3, playedChildUuids: ["B", "C", "A"] });
        assert.strictEqual(q.length, 0);
    });
});

check("mode combine: plays all children at once without consuming a choice", () => {
    withNoRandom(() => {
        const group = makeGroup(U.gComb, "combine", "app", sounds(U.A, U.B, U.C));
        const version = group.getProgressVersion();
        assert.deepEqual(launch(group), ["A", "B", "C"]);
        assert.strictEqual(group.captureProgress().lastChoiceUuid, null);
        assert.strictEqual(group.getProgressVersion(), version);
        assert.deepEqual(viewOf(group), { playedCount: 0, totalCount: 3, playedChildUuids: [] });
    });
});

// --- resetProgress isolation. ---

check("resetProgress: clears one group and does not touch another", () => {
    let g1;
    withRandomQueue([0.6, 0.1, 0.1], q => {
        g1 = makeGroup("G-RESET-1", "shuffle", "app", sounds(U.A, U.B, U.C, U.D));
        launch(g1); // B.
        launch(g1); // D — 2/4.
        assert.deepEqual(viewOf(g1), { playedCount: 2, totalCount: 4, playedChildUuids: [U.B, U.D] });
        assert.strictEqual(q.length, 0);
    });
    withNoRandom(() => {
        const g2 = makeGroup("G-RESET-2", "sequence", "app", sounds(U.X, U.Y));
        launch(g2); // X — 1/2.
        const g2Snapshot = g2.captureProgress();

        g1.resetProgress();
        assert.deepEqual(viewOf(g1), { playedCount: 0, totalCount: 4, playedChildUuids: [] });
        assert.deepEqual(g1.captureProgress(), freshSnapshot("shuffle", [U.A, U.B, U.C, U.D]));
        assert.deepEqual(viewOf(g2), { playedCount: 1, totalCount: 2, playedChildUuids: [] },
            "the other group keeps its progress");
        assert.deepEqual(g2.captureProgress(), g2Snapshot);

        withRandomQueue([0.9, 0.9, 0.9], q => {
            assert.deepEqual(launch(g1), ["A"]); // Fresh cycle in the untouched order.
            assert.strictEqual(q.length, 0);
        });
    });
});

// --- applyProgress validation. ---

check("applyProgress: accepts the same uuid set in another order and rebuilds the cycle", () => {
    let snapshot;
    withRandomQueue([0.6, 0.1, 0.1], q => {
        const source = makeGroup(U.gShuffle, "shuffle", "app", sounds(U.A, U.B, U.C, U.D));
        launch(source); // B.
        launch(source); // D.
        snapshot = source.captureProgress();
        assert.strictEqual(q.length, 0);
    });
    const target = makeGroup("G-APPLY-REORDER", "shuffle", "app", sounds(U.D, U.C, U.B, U.A));
    withNoRandom(() => assert.strictEqual(target.applyProgress(snapshot), true));
    assert.deepEqual(viewOf(target), { playedCount: 2, totalCount: 4, playedChildUuids: [U.B, U.D] });
    assert.deepEqual(target.captureProgress().shuffleOrder.slice(target.captureProgress().shuffleIndex), [U.A, U.C]);
    assert.strictEqual(target.captureProgress().lastChoiceUuid, U.D);
    withNoRandom(() => assert.deepEqual(launch(target), ["A"]), "the restored cycle continues with A");
});

check("applyProgress: accepts a cycle that has not started yet", () => {
    const group = makeGroup("G-APPLY-FRESH", "shuffle", "app", sounds(U.A, U.B, U.C, U.D));
    assert.strictEqual(group.applyProgress(freshSnapshot("shuffle", [U.A, U.B, U.C, U.D])), true);
    assert.deepEqual(viewOf(group), { playedCount: 0, totalCount: 4, playedChildUuids: [] });
});

function rejectionCheck(name, overrides) {
    check(name, () => {
        const group = makeGroup("G-APPLY-BAD", "shuffle", "app", sounds(U.A, U.B, U.C, U.D));
        const before = group.captureProgress();
        const version = group.getProgressVersion();
        assert.strictEqual(group.applyProgress({ ...group.captureProgress(), ...overrides }), false,
            "the damaged snapshot must be rejected");
        assert.deepEqual(group.captureProgress(), before, "a rejection must reset the group to the fresh state");
        assert.strictEqual(group.getProgressVersion(), version + 1, "a rejection counts as a state change");
        assert.deepEqual(viewOf(group), { playedCount: 0, totalCount: 4, playedChildUuids: [] });
    });
}

rejectionCheck("applyProgress: rejects a changed mode", { mode: "random" });
rejectionCheck("applyProgress: rejects a changed composition", { childUuids: [U.A, U.B, U.C] });
rejectionCheck("applyProgress: rejects duplicated uuids in the cycle", { shuffleOrder: [U.A, U.B, U.C, U.C], shuffleIndex: 4 });
rejectionCheck("applyProgress: rejects foreign uuids in the cycle", { shuffleOrder: [U.B, U.D, U.A, "FOREIGN"], shuffleIndex: 2 });
rejectionCheck("applyProgress: rejects a shuffle index beyond the queue", { shuffleOrder: [U.B, U.D, U.A, U.C], shuffleIndex: 5 });
rejectionCheck("applyProgress: rejects a negative shuffle index", { shuffleIndex: -1 });
rejectionCheck("applyProgress: rejects an out-of-range sequence cursor", { sequenceIndex: 4 });
rejectionCheck("applyProgress: rejects a negative sequence cursor", { sequenceIndex: -2 });
rejectionCheck("applyProgress: rejects a non-integer sequence cursor", { sequenceIndex: 2.5 });

// --- AudioManager. ---

check("AudioManager: launching an empty group is a no-op for audio and progress", () => {
    const emptyGroup = makeGroup(U.gEmpty, "shuffle", "app", []);
    const nestedEmpty = makeGroup(U.gNested, "shuffle", "app", [makeGroup(U.gNestedEmpty, "shuffle", "app", [])]);
    const { audio, captures } = makeAudioEnv(() => [makeSound(U.S0, "S0"), emptyGroup, nestedEmpty]);

    audio.play(U.S0, false); // Active audio that must survive the empty-group launches.
    assert.deepEqual(audio.playingInstances, [U.S0]);

    for (const group of [emptyGroup, nestedEmpty]) {
        const before = group.captureProgress();
        const version = group.getProgressVersion();
        const mark = sentEvents.length;
        assert.doesNotThrow(() => audio.play(group.getUuid(), false), "an empty group must not throw");
        assert.deepEqual(sentEvents.slice(mark), [{ name: "playError", param: "The group is empty." }],
            "only a soft error event is sent");
        assert.deepEqual(audio.playingInstances, [U.S0], "the active sound must keep playing");
        assert.deepEqual(group.captureProgress(), before, "the progress must stay untouched");
        assert.strictEqual(group.getProgressVersion(), version);
    }
    assert.strictEqual(captures.length, 0);

    audio.stopAll();
    assert.deepEqual(audio.playingInstances, []);
});

check("AudioManager.startFailed: rolls the consumed variant back when the version is unchanged", () => {
    let group;
    const { audio, captures } = makeAudioEnv(() => [group = makeGroup(U.gSeq, "sequence", "app", sounds(U.S1, U.S2, U.S3))]);

    audio.play(U.gSeq, false); // S1.
    audio.soundStarted(launchIdOf(U.S1));
    const snapshotAfterFirst = group.captureProgress(); // The state play #2 will roll back to.
    audio.play(U.gSeq, false); // S2.
    assert.deepEqual(lastLaunchedUuids(), [U.S2]);
    assert.deepEqual(snapshotAfterFirst, {
        mode: "sequence", childUuids: [U.S1, U.S2, U.S3], sequenceIndex: 0,
        shuffleOrder: [], shuffleIndex: 0, lastChoiceUuid: U.S1,
    });
    const versionBeforeFailure = group.getProgressVersion();

    const mark = sentEvents.length;
    audio.startFailed(launchIdOf(U.S2));

    assert.deepEqual(group.captureProgress(), snapshotAfterFirst, "the progress must be rolled back");
    assert.strictEqual(group.getProgressVersion(), versionBeforeFailure + 1);
    assert.strictEqual(captures.length, 1, "the rolled-back snapshot is captured for persistence");
    assert.strictEqual(captures[0], group);
    const events = sentEvents.slice(mark);
    assert.ok(events.some(e => e.name === "groupProgressChanged"), "the renderer learns about the rollback");
    assert.ok(events.some(e => e.name === "stop" && e.param === U.S2));
    assert.deepEqual(audio.playingInstances, [U.S1], "only the failed sound stops");

    audio.play(U.gSeq, false);
    assert.deepEqual(lastLaunchedUuids(), [U.S2], "the failed variant is not consumed and plays again");
});

check("AudioManager.startFailed: keeps newer progress when the version has changed", () => {
    let group;
    const { audio, captures } = makeAudioEnv(() => [group = makeGroup(U.gSeqB, "sequence", "app", sounds(U.S1, U.S2, U.S3))]);

    audio.play(U.gSeqB, false); // S1.
    audio.play(U.gSeqB, false); // S2 — a pending launch with a stale snapshot.
    const versionAfterPlay = group.getProgressVersion();
    group.resetProgress(); // A newer change: bumps the version.
    const versionAfterReset = group.getProgressVersion();
    const snapshotAfterReset = group.captureProgress();

    const mark = sentEvents.length;
    audio.startFailed(launchIdOf(U.S2));

    assert.notStrictEqual(versionAfterReset, versionAfterPlay);
    assert.strictEqual(group.getProgressVersion(), versionAfterReset, "the version must stay untouched");
    assert.deepEqual(group.captureProgress(), snapshotAfterReset, "the stale snapshot must not overwrite the reset");
    assert.strictEqual(captures.length, 0, "a skipped rollback must not capture the stale snapshot");
    const events = sentEvents.slice(mark);
    assert.ok(!events.some(e => e.name === "groupProgressChanged"), "no rollback notification is sent");
    assert.deepEqual(audio.playingInstances, [U.S1], "the failed sound instance is still removed");
});

check("AudioManager: stopping a launched sound commits the group progress", () => {
    let group;
    const { audio, captures } = makeAudioEnv(() => [group = makeGroup("G-COMMIT", "sequence", "app", sounds(U.S1, U.S2))]);

    audio.play("G-COMMIT", false); // S1, cursor at 0.
    assert.strictEqual(captures.length, 0);
    audio.stopInstance(launchIdOf(U.S1));
    assert.strictEqual(captures.length, 1, "the settled launch commits its progress");
    assert.strictEqual(captures[0], group);
    assert.deepEqual(audio.playingInstances, []);
});

// --- startFailed vs. reorders and composition changes (review 003, P1 #2). ---

/** Simulates what SoundboardsCache.copyOrMove does around a same-parent drag: the reorder
 * itself plus an immediate persistence of the (already advanced) cursor. */
function reorderAndCapture(group, uuidOrder) {
    reorder(group, uuidOrder);
    MSStub.instance.playbackStateCache.capture(group);
}

check("Group: reorders and composition edits do not bump the run generation", () => {
    withRandomQueue([0.6, 0.1, 0.1, 0.0], q => {
        const shuffle = makeGroup("G-RUN-SHUF", "shuffle", "app", sounds(U.A, U.B, U.C, U.D));
        launch(shuffle); // Consumption bumps the run generation once.
        assert.strictEqual(shuffle.getRunVersion(), 1);
        reorder(shuffle, [U.D, U.C, U.B, U.A]);
        shuffle.addChild(makeSound(U.E, U.E));
        shuffle.removeChild(childOf(shuffle, U.A));
        shuffle.sortChildren();
        assert.strictEqual(shuffle.getRunVersion(), 1,
            "composition and order changes must keep the run generation");
        assert.ok(shuffle.getProgressVersion() > 1, "but they do bump the progress version");
        assert.strictEqual(q.length, 0);
    });
    withNoRandom(() => {
        const seq = makeGroup("G-RUN-SEQ", "sequence", "app", sounds(U.X, U.Y));
        launch(seq);
        seq.resetProgress();
        assert.strictEqual(seq.getRunVersion(), 2, "a consumption and a reset each bump the run generation");
    });
});

check("AudioManager.startFailed: a reorder between play and failure does not consume the variant (sequence)", () => {
    let group;
    const { audio, captures } = makeAudioEnv(() => [group = makeGroup("G-REORD-SEQ", "sequence", "app", sounds(U.S1, U.S2, U.S3))]);

    audio.play("G-REORD-SEQ", false); // S1 is consumed and fails to start.
    assert.deepEqual(lastLaunchedUuids(), [U.S1]);
    const runVersionAfterPlay = group.getRunVersion();

    // The user drags S3 to the front while the failed start is still pending.
    reorderAndCapture(group, [U.S3, U.S1, U.S2]);
    assert.strictEqual(group.getRunVersion(), runVersionAfterPlay,
        "a reorder must keep the rollback applicable");

    const mark = sentEvents.length;
    const capturesAfterMove = captures.length;
    audio.startFailed(launchIdOf(U.S1));

    assert.deepEqual(group.getChildren().map(c => c.getUuid()), [U.S3, U.S1, U.S2]);
    assert.deepEqual(group.captureProgress(), {
        mode: "sequence", childUuids: [U.S3, U.S1, U.S2], sequenceIndex: -1,
        shuffleOrder: [], shuffleIndex: 0, lastChoiceUuid: null,
    }, "the failed choice must be un-consumed in the new order");
    assert.deepEqual(viewOf(group), { playedCount: 0, totalCount: 3, playedChildUuids: [] });
    assert.strictEqual(group.getRunVersion(), runVersionAfterPlay);
    assert.strictEqual(captures.length, capturesAfterMove + 1,
        "the rolled-back state overrides the advanced cursor copyOrMove persisted");
    const events = sentEvents.slice(mark);
    assert.ok(events.some(e => e.name === "groupProgressChanged"), "the renderer learns about the rollback");

    const rolledBackSnapshot = group.captureProgress();
    audio.play("G-REORD-SEQ", false);
    assert.deepEqual(lastLaunchedUuids(), [U.S3], "the next one to play is C (here S3)");

    // After loading the persisted rolled-back state the same next choice follows.
    const restored = rebuildGroup(group);
    withNoRandom(() => assert.strictEqual(restored.applyProgress(rolledBackSnapshot), true));
    assert.deepEqual(viewOf(restored), { playedCount: 0, totalCount: 3, playedChildUuids: [] });
    withNoRandom(() => assert.deepEqual(launch(restored), [U.S3]));
});

check("AudioManager.startFailed: a composition change reconciles instead of resetting (sequence)", () => {
    let group;
    const { audio, captures } = makeAudioEnv(() => [group = makeGroup("G-ADD-SEQ", "sequence", "app", sounds(U.S1, U.S2, U.S3))]);

    audio.play("G-ADD-SEQ", false); // S1 consumed, pending failure.
    withNoRandom(() => group.addChild(makeSound("S4", "S4"))); // Composition change while pending.
    audio.startFailed(launchIdOf(U.S1));

    // The snapshot no longer fits, so only the failed choice is taken back; the added S4
    // (inserted before the last child, like everywhere in the app) keeps its place.
    assert.deepEqual(group.getChildren().map(c => c.getUuid()), [U.S1, U.S2, "S4", U.S3]);
    assert.deepEqual(group.captureProgress(), {
        mode: "sequence", childUuids: [U.S1, U.S2, "S4", U.S3], sequenceIndex: -1,
        shuffleOrder: [], shuffleIndex: 0, lastChoiceUuid: null,
    });
    assert.deepEqual(viewOf(group), { playedCount: 0, totalCount: 4, playedChildUuids: [] });
    assert.strictEqual(captures.length, 1, "the reconciled state is captured for persistence");
    audio.play("G-ADD-SEQ", false);
    assert.deepEqual(lastLaunchedUuids(), [U.S1], "the failed choice is available again");
});

check("AudioManager.startFailed: removing the failed child keeps the earlier progress (sequence)", () => {
    let group;
    const { audio } = makeAudioEnv(() => [group = makeGroup("G-DEL-SEQ", "sequence", "app", sounds(U.S1, U.S2, U.S3))]);

    audio.play("G-DEL-SEQ", false); // S1 plays fine.
    audio.play("G-DEL-SEQ", false); // S2 is consumed and fails to start.
    assert.deepEqual(lastLaunchedUuids(), [U.S2]);

    withNoRandom(() => group.removeChild(childOf(group, U.S2))); // Deleted while the failure is pending.
    audio.startFailed(launchIdOf(U.S2));

    // S1 stays anchored as the last played child; the next launch continues with S3.
    assert.deepEqual(group.getChildren().map(c => c.getUuid()), [U.S1, U.S3]);
    assert.deepEqual(group.captureProgress(), {
        mode: "sequence", childUuids: [U.S1, U.S3], sequenceIndex: 0,
        shuffleOrder: [], shuffleIndex: 0, lastChoiceUuid: U.S1,
    });
    assert.deepEqual(viewOf(group), { playedCount: 1, totalCount: 2, playedChildUuids: [] });
    audio.play("G-DEL-SEQ", false);
    assert.deepEqual(lastLaunchedUuids(), [U.S3]);
});

check("AudioManager.startFailed: a reorder keeps played uuids and re-offers the failed choice (shuffle)", () => {
    let group;
    const { audio, captures } = makeAudioEnv(() => [group = makeGroup("G-REORD-SHUF", "shuffle", "app", sounds(U.S1, U.S2, U.S3, U.S4))]);

    withRandomQueue([0.6, 0.1, 0.1], q => {
        audio.play("G-REORD-SHUF", false); // S2 — starts the cycle [S2, S4, S1, S3].
        audio.soundStarted(launchIdOf(U.S2));
        assert.deepEqual(lastLaunchedUuids(), [U.S2]);
        audio.play("G-REORD-SHUF", false); // S4 — consumed and fails to start.
        assert.deepEqual(lastLaunchedUuids(), [U.S4]);
        assert.strictEqual(q.length, 0);
    });
    assert.deepEqual(viewOf(group), { playedCount: 2, totalCount: 4, playedChildUuids: [U.S2, U.S4] });

    // Drag while the failure is pending: reorder plus the immediate persistence of copyOrMove.
    reorderAndCapture(group, [U.S4, U.S3, U.S2, U.S1]);
    const capturesAfterMove = captures.length;

    audio.startFailed(launchIdOf(U.S4));

    // Rolled back by uuid: S2 stays played, S4 is back in the remainder of the cycle.
    assert.deepEqual(viewOf(group), { playedCount: 1, totalCount: 4, playedChildUuids: [U.S2] });
    const snapshot = group.captureProgress();
    assert.deepEqual(snapshot.shuffleOrder.slice(snapshot.shuffleIndex), [U.S4, U.S1, U.S3]);
    assert.strictEqual(snapshot.lastChoiceUuid, U.S2);
    assert.strictEqual(captures.length, capturesAfterMove + 1);
    assert.deepEqual(audio.playingInstances, [U.S2], "only the failed sound stops");

    // After loading the persisted rolled-back state the failed choice plays again.
    const restored = rebuildGroup(group);
    withNoRandom(() => assert.strictEqual(restored.applyProgress(snapshot), true));
    assert.deepEqual(viewOf(restored), { playedCount: 1, totalCount: 4, playedChildUuids: [U.S2] });
    withNoRandom(() => assert.deepEqual(launch(restored), [U.S4], "the failed choice is available again"));
});

check("AudioManager.startFailed: a composition change reconciles the played list (shuffle)", () => {
    let group;
    const { audio } = makeAudioEnv(() => [group = makeGroup("G-ADD-SHUF", "shuffle", "app", sounds(U.S1, U.S2, U.S3, U.S4))]);

    withRandomQueue([0.6, 0.1, 0.1], q => {
        audio.play("G-ADD-SHUF", false); // S2 — cycle [S2, S4, S1, S3].
        audio.play("G-ADD-SHUF", false); // S4 — consumed, pending failure. 2/4.
        assert.strictEqual(q.length, 0);
    });
    withRandomQueue([0.0], q => {
        group.addChild(makeSound("S5", "S5")); // Inserted into the remainder at position 2.
        assert.strictEqual(q.length, 0);
    });
    audio.startFailed(launchIdOf(U.S4));

    assert.deepEqual(viewOf(group), { playedCount: 1, totalCount: 5, playedChildUuids: [U.S2] },
        "S4 is un-consumed, the added S5 keeps its place in the remainder");
    const snapshot = group.captureProgress();
    assert.deepEqual(snapshot.shuffleOrder, [U.S2, U.S4, "S5", U.S1, U.S3]);
    assert.strictEqual(snapshot.lastChoiceUuid, U.S2);
    withNoRandom(() => assert.deepEqual(launch(group), [U.S4], "the failed choice is available again"));
});

check("AudioManager.startFailed: a newer launch keeps an older failed-sound rollback skipped", () => {
    let group;
    const { audio, captures } = makeAudioEnv(() => [group = makeGroup("G-STALE", "sequence", "app", sounds(U.S1, U.S2, U.S3))]);

    audio.play("G-STALE", false); // S1 — older pending launch.
    const olderLaunchId = launchIdOf(U.S1);
    audio.play("G-STALE", false); // S2 — a newer launch consumes the variant again.
    const snapshot = group.captureProgress();
    const runVersion = group.getRunVersion();

    const mark = sentEvents.length;
    audio.startFailed(olderLaunchId); // The stale answer about the older launch must not roll back.

    assert.strictEqual(group.getRunVersion(), runVersion);
    assert.deepEqual(group.captureProgress(), snapshot, "the newer consumption stays in place");
    assert.strictEqual(captures.length, 0, "a skipped rollback must not capture");
    const events = sentEvents.slice(mark);
    assert.ok(!events.some(e => e.name === "groupProgressChanged"), "no rollback notification is sent");
    assert.deepEqual(audio.playingInstances, [U.S2], "the failed sound's instance is still removed");
});

// --- Soundboard.sortChildren. ---

check("Soundboard.sortChildren: sorts only root sounds, groups keep their places and content", () => {
    withRandomQueue([0.9], q => {
        const g1 = makeGroup(U.g1, "shuffle", "app", [makeSound("Z1", "zeta"), makeSound("Z2", "alpha")]);
        launch(g1); // zeta — a started cycle [zeta, alpha], 1/2.
        assert.deepEqual(viewOf(g1), { playedCount: 1, totalCount: 2, playedChildUuids: ["Z1"] });
        const g1Version = g1.getProgressVersion();
        const g2 = makeGroup(U.g2, "random", "app", [makeSound("M1", "m")]);

        const board = new Soundboard(new BaseProperties(U.board, "Board", 1, []), null,
            [g1, makeSound("C1", "c"), g2, makeSound("A1", "a"), makeSound("B1", "b")]);
        board.sortChildren();

        assert.deepEqual(board.getChildren().map(c => c.getUuid()), [U.g1, "A1", U.g2, "B1", "C1"],
            "groups stay on their indices, sounds fill the remaining slots sorted");
        assert.deepEqual(g1.getChildren().map(c => c.getUuid()), ["Z1", "Z2"], "the group content stays untouched");
        assert.deepEqual(viewOf(g1), { playedCount: 1, totalCount: 2, playedChildUuids: ["Z1"] },
            "the group progress stays untouched");
        assert.strictEqual(g1.getProgressVersion(), g1Version);

        board.sortChildren(); // Idempotent.
        assert.deepEqual(board.getChildren().map(c => c.getUuid()), [U.g1, "A1", U.g2, "B1", "C1"]);
        assert.strictEqual(q.length, 0);
    });
});

// --- SoundboardsCache.createEmptyGroup root order (review 003-r2, P1 #2). ---

/** Creates groups sequentially through the real SoundboardsCache.createEmptyGroup (it takes
 * no index: the production code must compute the append position itself) and checks the
 * model order after every step, the index carried by playablesAdded, a manual permutation
 * before reload and the order after a model-level restart (save + convert). */
async function runCreationOrderScenario(boardUuid, initial, createdNames) {
    const board = new Soundboard(new BaseProperties(boardUuid, "Board", 1, []), null, initial);
    MSStub.instance = { playbackStateCache: { capture: () => { } } };
    const cache = new SoundboardsCache([board]);
    const initialUuids = initial.map(c => c.getUuid());
    const initialNames = initial.map(c => c.getName());
    const mark = sentEvents.length;

    const createdUuids = [];
    for (const name of createdNames) {
        const group = await cache.createEmptyGroup(boardUuid, name);
        createdUuids.push(group.getUuid());
        assert.strictEqual(group.getName(), name);
        assert.deepEqual(board.getChildren().map(c => c.getUuid()), [...initialUuids, ...createdUuids],
            "every created group must be appended at the end of the root order");
    }

    const events = sentEvents.slice(mark).filter(e => e.name === "playablesAdded");
    assert.strictEqual(events.length, createdNames.length);
    events.forEach((e, i) => {
        const args = e.param;
        assert.strictEqual(args.parentUuid, boardUuid);
        assert.strictEqual(args.index, initialUuids.length + i,
            "playablesAdded must carry the backend insertion index the UI relies on");
        assert.strictEqual(args.playables.length, 1);
        assert.strictEqual(args.playables[0].playable.name, createdNames[i]);
        assert.strictEqual(args.initialExpanded, true);
    });

    // Manual reorder before reload: the last created group moves to the front.
    const children = board.getChildren();
    board.moveChild(children[children.length - 1], 0);
    const orderAfterReorder = board.getChildren().map(c => c.getName());
    assert.deepEqual(orderAfterReorder,
        [createdNames[createdNames.length - 1], ...initialNames, ...createdNames.slice(0, -1)]);

    // A model-level restart (save + convert) must keep the same manual order.
    const restored = Soundboard.convert(board.getSavable());
    assert.deepEqual(restored.getChildren().map(c => c.getName()), orderAfterReorder);
}

checkAsync("createEmptyGroup: sequential A, B, C on an empty board keeps the creation order",
    () => runCreationOrderScenario("BOARD-CREATE-EMPTY", [], ["A", "B", "C"]));

checkAsync("createEmptyGroup: sequential X, Y, Z appends after interleaved sounds and groups",
    () => runCreationOrderScenario("BOARD-CREATE-MIXED",
        [makeSound("I1"), makeGroup("G-PRE", "shuffle", "app", [makeSound("I2")]), makeSound("I3")],
        ["X", "Y", "Z"]));

checkAsync("createGroup: the fresh group keeps the picked order (main first, copy second)", async () => {
    const board = new Soundboard(new BaseProperties("BOARD-GROUP", "Board", 1, []), null,
        [makeSound(U.A), makeSound(U.B), makeSound(U.C)]);
    MSStub.instance = { playbackStateCache: { capture: () => { } } };
    const cache = new SoundboardsCache([board]);
    const mark = sentEvents.length;

    const group = await cache.createGroup(U.A, U.B, false);

    assert.deepEqual(group.getChildren().map(c => c.getName()), [U.A, U.B],
        "the group content must keep the picked order instead of reversing it");
    assert.deepEqual(board.getChildren().map(c => c.getUuid()), [group.getUuid(), U.C],
        "the group replaces the main object at its position");
    const added = sentEvents.slice(mark).filter(e => e.name === "playablesAdded");
    assert.strictEqual(added.length, 1);
    assert.strictEqual(added[0].param.parentUuid, "BOARD-GROUP");
    assert.strictEqual(added[0].param.index, 0);
});

check("getContainerNames: a container answers its content as a names-only tree, nested groups included", () => {
    const inner = makeGroup("G-NAMES-INNER", "shuffle", "app", [makeSound("N4", "Inner Sound")], "Inner Group");
    const outer = makeGroup("G-NAMES-OUTER", "sequence", "app", [makeSound("N2", "First"), inner], "Outer Group");
    const board = new Soundboard(new BaseProperties("BOARD-NAMES", "Board", 1, []), null,
        [makeSound("N1", "Root Sound"), outer]);
    const cache = new SoundboardsCache([board]);

    const sound = (uuid, name) => ({ uuid, name, isGroup: false, children: [] });
    // The soundboard: every direct and nested entry in order, names only.
    assert.deepEqual(cache.getContainerNames("BOARD-NAMES"), [
        sound("N1", "Root Sound"),
        { uuid: "G-NAMES-OUTER", name: "Outer Group", isGroup: true, children: [
            sound("N2", "First"),
            { uuid: "G-NAMES-INNER", name: "Inner Group", isGroup: true, children: [sound("N4", "Inner Sound")] },
        ] },
    ]);
    // A group answers with its own content only.
    assert.deepEqual(cache.getContainerNames("G-NAMES-INNER"), [sound("N4", "Inner Sound")]);
    // A sound is not a container, and neither is an unknown uuid.
    assert.deepEqual(cache.getContainerNames("N1"), []);
    assert.deepEqual(cache.getContainerNames("N-MISSING"), []);
});

// --- Summary. ---

(async () => {
    for (const { name, fn } of asyncChecks) {
        try {
            await fn();
            results.push({ name, ok: true });
        } catch (error) {
            results.push({ name, ok: false, error });
        }
    }

    let failed = 0;
    for (const [index, result] of results.entries()) {
        if (result.ok) {
            console.log(`ok ${index + 1} - ${result.name}`);
        } else {
            failed++;
            console.log(`not ok ${index + 1} - ${result.name}`);
            const stack = String(result.error?.stack ?? result.error);
            console.log(stack.split("\n").slice(0, 5).map(l => `    ${l}`).join("\n"));
        }
    }
    console.log(`\n${results.length - failed}/${results.length} checks passed`);
    if (failed > 0) process.exitCode = 1;
})();
