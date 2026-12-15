"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { verifyReleaseManifest } = require("../verify-release-manifest.cjs");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-manifest-"));
try {
	const exeName = "Mega-Soundboard-Setup-2.0.0-alpha.1.exe";
	const exePath = path.join(tmpDir, exeName);
	const blockmapPath = path.join(tmpDir, `${exeName}.blockmap`);
	const manifestPath = path.join(tmpDir, "latest.yml");

	const payload = Buffer.from("installer-binary-content-12345");
	fs.writeFileSync(exePath, payload);
	fs.writeFileSync(blockmapPath, "blockmap");

	const sha = crypto.createHash("sha512").update(payload).digest("base64");
	const validManifest = [
		"version: 2.0.0-alpha.1",
		"files:",
		`  - url: ${exeName}`,
		`    sha512: ${sha}`,
		"    size: 30",
		`path: ${exeName}`,
		`sha512: ${sha}`,
		"",
	].join("\n");
	fs.writeFileSync(manifestPath, validManifest);

	// 1. Valid manifest passes.
	const verified = verifyReleaseManifest(tmpDir, manifestPath);
	assert.strictEqual(verified.exeName, exeName);
	assert.strictEqual(verified.sha512, sha);

	// 2. Swapped key order (top-level sha512/path before files:, nested sha512 before url) passes.
	fs.writeFileSync(manifestPath, [
		"version: 2.0.0-alpha.1",
		`sha512: ${sha}`,
		`path: ${exeName}`,
		"files:",
		`  - sha512: ${sha}`,
		`    url: ${exeName}`,
		"    size: 30",
		"",
	].join("\n"));
	assert.strictEqual(verifyReleaseManifest(tmpDir, manifestPath).sha512, sha);

	// 3. Missing files[0].sha512 with valid top-level sha512 must fail.
	fs.writeFileSync(manifestPath, [
		"version: 2.0.0-alpha.1",
		`sha512: ${sha}`,
		`path: ${exeName}`,
		"files:",
		`  - url: ${exeName}`,
		"    size: 30",
		"",
	].join("\n"));
	assert.throws(() => verifyReleaseManifest(tmpDir, manifestPath), /missing/i);

	// 4. Valid top-level sha512 before files: and wrong nested files[0].sha512 must fail.
	const wrongSha = crypto.createHash("sha512").update("wrong").digest("base64");
	fs.writeFileSync(manifestPath, [
		"version: 2.0.0-alpha.1",
		`sha512: ${sha}`,
		`path: ${exeName}`,
		"files:",
		`  - url: ${exeName}`,
		`    sha512: ${wrongSha}`,
		"    size: 30",
		"",
	].join("\n"));
	assert.throws(() => verifyReleaseManifest(tmpDir, manifestPath), /SHA-512 mismatch/);

	// 5. Flipping a single byte in the installer fails verification.
	fs.writeFileSync(manifestPath, validManifest);
	const tampered = Buffer.from(payload);
	tampered[0] ^= 0xff;
	fs.writeFileSync(exePath, tampered);
	assert.throws(() => verifyReleaseManifest(tmpDir, manifestPath), /SHA-512 mismatch/);

	// 6. Missing blockmap fails.
	fs.writeFileSync(exePath, payload);
	fs.rmSync(blockmapPath);
	assert.throws(() => verifyReleaseManifest(tmpDir, manifestPath), /Blockmap missing/);

	console.log("verify-release-manifest.test.cjs: all assertions passed");
} finally {
	fs.rmSync(tmpDir, { recursive: true, force: true });
}
