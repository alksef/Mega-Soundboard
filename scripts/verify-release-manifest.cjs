"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

function stripQuotes(value) {
	const trimmed = value.trim();
	if ((trimmed.startsWith("'") && trimmed.endsWith("'")) ||
		(trimmed.startsWith("\"") && trimmed.endsWith("\""))) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

/** Parses the top-level fields and `files` entries of electron-builder's latest.yml structurally. */
function parseManifest(yml) {
	const top = {};
	const files = [];
	let inFiles = false;
	let filesIndent = -1;
	let currentFile = null;

	for (const rawLine of yml.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;

		const indent = rawLine.length - rawLine.trimStart().length;

		if (indent === 0) {
			inFiles = false;
			currentFile = null;
			const sep = trimmed.indexOf(":");
			if (sep < 0) continue;
			const key = trimmed.slice(0, sep).trim();
			const val = trimmed.slice(sep + 1).trim();
			if (key === "files" && val === "") {
				inFiles = true;
				filesIndent = -1;
			} else {
				top[key] = stripQuotes(val);
			}
			continue;
		}

		if (inFiles) {
			if (filesIndent < 0) filesIndent = indent;
			if (trimmed.startsWith("- ")) {
				currentFile = {};
				files.push(currentFile);
				const rest = trimmed.slice(2).trim();
				const sep = rest.indexOf(":");
				if (sep >= 0) {
					const key = rest.slice(0, sep).trim();
					const val = rest.slice(sep + 1).trim();
					currentFile[key] = stripQuotes(val);
				}
			} else if (currentFile && indent > filesIndent) {
				const sep = trimmed.indexOf(":");
				if (sep >= 0) {
					const key = trimmed.slice(0, sep).trim();
					const val = trimmed.slice(sep + 1).trim();
					currentFile[key] = stripQuotes(val);
				}
			}
		}
	}

	return { top, files };
}

function verifyReleaseManifest(distDir = "dist", manifestPath = path.join(distDir, "latest.yml")) {
	const yml = fs.readFileSync(manifestPath, "utf8");
	const { top, files } = parseManifest(yml);

	const exeName = top.path;
	const topSha = top.sha512;
	const firstFile = files[0];
	const urlName = firstFile && firstFile.url;
	const fileSha = firstFile && firstFile.sha512;

	if (!exeName || !urlName || !topSha || !fileSha) {
		throw new Error(`${manifestPath} is missing path, top-level sha512, files[0].url, or files[0].sha512`);
	}

	if (exeName !== urlName) {
		throw new Error(`latest.yml path (${exeName}) !== files[0].url (${urlName})`);
	}

	const exePath = path.join(distDir, exeName);
	if (!fs.existsSync(exePath)) {
		throw new Error(`Installer missing: ${exePath}`);
	}

	const blockmapPath = path.join(distDir, `${exeName}.blockmap`);
	if (!fs.existsSync(blockmapPath)) {
		throw new Error(`Blockmap missing: ${blockmapPath}`);
	}

	const actualSha = crypto.createHash("sha512").update(fs.readFileSync(exePath)).digest("base64");
	if (actualSha !== topSha || actualSha !== fileSha) {
		throw new Error(
			`SHA-512 mismatch for ${exeName}: actual=${actualSha}, latest.yml=${topSha}, files[0]=${fileSha}`);
	}

	return { exeName, sha512: actualSha };
}

if (require.main === module) {
	const distDir = process.argv[2] || "dist";
	const res = verifyReleaseManifest(distDir);
	console.log(`Verified ${res.exeName}, ${res.exeName}.blockmap, and SHA-512 (${res.sha512})`);
}

module.exports = { verifyReleaseManifest, parseManifest };
