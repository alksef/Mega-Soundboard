"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

function verifyReleaseManifest(distDir = "dist", manifestPath = path.join(distDir, "latest.yml")) {
	const yml = fs.readFileSync(manifestPath, "utf8");
	const pathMatch = yml.match(/^path:\s*(.+)$/m);
	const urlMatch = yml.match(/^\s*-\s*url:\s*(.+)$/m);
	const topShaMatch = yml.match(/^sha512:\s*(\S+)/m);
	const fileShaMatch = yml.match(/^\s*sha512:\s*(\S+)/m);

	if (!pathMatch || !urlMatch || !topShaMatch || !fileShaMatch) {
		throw new Error(`${manifestPath} is missing path, url, or sha512`);
	}

	const exeName = pathMatch[1].trim();
	const urlName = urlMatch[1].trim();
	const topSha = topShaMatch[1].trim();
	const fileSha = fileShaMatch[1].trim();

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

module.exports = { verifyReleaseManifest };
