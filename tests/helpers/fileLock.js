"use strict";

/** Locks a file the way another program (a media player, an editor) holds it: readable, but
 * without delete sharing, so it cannot be moved or deleted. Node opens every file with full
 * sharing, hence a separate Windows PowerShell process (tests/helpers/holdFileLock.ps1).
 *
 * const lock = await lockFile("C:\\somewhere\\busy.wav");
 * try { ... } finally { await lock.release(); }
 *
 * Returns null where the lock cannot be created (other platforms): callers skip the check. */

const { spawn } = require("node:child_process");
const path = require("node:path");

async function lockFile(file) {
    if (process.platform !== "win32") return null;

    const child = spawn("powershell.exe", [
        "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-File", path.join(__dirname, "holdFileLock.ps1"), file,
    ], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });

    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; });
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`The lock helper did not start.\n${stderr}`)), 30000);
        child.stdout.on("data", chunk => {
            if (!String(chunk).includes("locked")) return;
            clearTimeout(timer);
            resolve();
        });
        child.on("error", error => { clearTimeout(timer); reject(error); });
        child.on("exit", code => { clearTimeout(timer); reject(new Error(`The lock helper exited early (${code}).\n${stderr}`)); });
    });

    return {
        async release() {
            child.stdin.end("release\n");
            await new Promise(resolve => child.on("exit", resolve));
        },
    };
}

module.exports = { lockFile };
