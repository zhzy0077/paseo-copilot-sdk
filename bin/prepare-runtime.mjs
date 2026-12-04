import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
	access,
	copyFile,
	cp,
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../", import.meta.url));
const dependencies = join(source, "node_modules");
const lockfile = await readFile(join(source, "package-lock.json"));
const launcher = await readFile(join(source, "bin", "runtime.mjs"));
const sdkArtifacts = await readdir(join(dependencies, "@microsoft"));
const cacheKey = createHash("sha256")
	.update(lockfile)
	.update(launcher)
	.update(JSON.stringify([process.platform, process.arch, sdkArtifacts.sort()]))
	.digest("hex");
const cache = join(homedir(), ".cache", "paseo-copilot-sdk");
const installation = join(cache, cacheKey);
const installedLauncher = join(installation, "runtime.mjs");

async function installed() {
	try {
		await access(installedLauncher);
		return true;
	} catch (error) {
		if (error.code === "ENOENT") return false;
		throw error;
	}
}

// Paseo relocates the staged checkout after build and evaluates the server bundle from
// its worker. Keep the native SDK and its launcher together at a stable path.
if (!(await installed())) {
	await mkdir(cache, { recursive: true, mode: 0o700 });
	const staging = await mkdtemp(join(cache, ".staging-"));
	try {
		await cp(dependencies, join(staging, "node_modules"), {
			recursive: true,
			verbatimSymlinks: true,
			mode: constants.COPYFILE_FICLONE,
		});
		await copyFile(
			join(source, "bin", "runtime.mjs"),
			join(staging, "runtime.mjs"),
		);
		try {
			await rename(staging, installation);
		} catch (error) {
			// A parallel installation may have published the same locked runtime first.
			if (!(await installed())) throw error;
		}
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

await writeFile(
	join(source, "server", "runtime-command.ts"),
	`export const sdkCommand: readonly [string, ...string[]] = ${JSON.stringify(["node", installedLauncher])};\n`,
);
