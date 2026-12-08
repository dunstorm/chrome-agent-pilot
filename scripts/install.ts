#!/usr/bin/env bun
/**
 * Chrome Agent Pilot Installer
 *
 * 1. Ensures extension/manifest.json has a deterministic RSA public "key"
 *    so the unpacked extension gets a stable 32-char Chrome Extension ID.
 * 2. Computes the exact Extension ID from the DER SubjectPublicKeyInfo bytes.
 * 3. Installs the runtime native-host wrapper and ~/.chrome-agent-pilot/endpoints (0700).
 * 4. Writes NativeMessagingHosts/com.chromeagentpilot.relay.json for Chrome and any
 *    installed Chromium-based browser profiles under ~/Library/Application Support/.
 * 5. Syncs plugin/ + assets/logo.svg into ~/.gemini/config/plugins/chrome-agent-pilot/.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const EXTENSION_DIR = path.join(ROOT, "extension");
const MANIFEST_PATH = path.join(EXTENSION_DIR, "manifest.json");
const RELAY_SRC = path.join(ROOT, "relay", "native-host.ts");
const MCP_SRC = path.join(ROOT, "mcp", "chrome-agent-pilot-mcp.ts");
const MCP_CORE_SRC = path.join(ROOT, "mcp", "core.ts");
const TUNNEL_SRC = path.join(ROOT, "scripts", "tunnel.ts");
const PLUGIN_SRC = path.join(ROOT, "plugin");
const LOGO_SRC = path.join(ROOT, "assets", "logo.svg");
const PLUGIN_DEST = path.join(os.homedir(), ".gemini", "config", "plugins", "chrome-agent-pilot");
const RUNTIME_DIR = path.join(os.homedir(), ".chrome-agent-pilot");
const RUNTIME_ENDPOINTS_DIR = path.join(RUNTIME_DIR, "endpoints");
const RUNTIME_RELAY_TS = path.join(RUNTIME_DIR, "native-host.ts");
const RUNTIME_MCP_TS = path.join(RUNTIME_DIR, "chrome-agent-pilot-mcp.ts");
const RUNTIME_MCP_CORE_TS = path.join(RUNTIME_DIR, "core.ts");
const RUNTIME_NATIVE_HOST = path.join(RUNTIME_DIR, "native-host");
const RUNTIME_TUNNEL_BIN = path.join(RUNTIME_DIR, "tunnel");
const RUNTIME_RELAY_LOG = path.join(RUNTIME_DIR, "relay.log");
const OMP_DIR = path.join(os.homedir(), ".omp");
const OMP_SKILL_DEST = path.join(OMP_DIR, "skills", "chrome-agent-pilot", "SKILL.md");
// Absolute path to the bun binary running this installer (native hosts get no PATH).
const BUN_BIN = process.execPath;

const NATIVE_HOST_NAME = "com.chromeagentpilot.relay";

function computeChromeExtensionId(derPubKey: Buffer): string {
	const digest = crypto.createHash("sha256").update(derPubKey).digest().subarray(0, 16);
	let id = "";
	for (const byte of digest) {
		id += String.fromCharCode(97 + ((byte >> 4) & 0x0f));
		id += String.fromCharCode(97 + (byte & 0x0f));
	}
	return id;
}

async function generateRsaSpkiBase64(): Promise<string> {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "chrome-agent-pilot-key-"));
	const privPath = path.join(tmpDir, "private.pem");
	try {
		const gen = Bun.spawnSync(
			["openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", privPath],
			{ stdout: "pipe", stderr: "pipe" },
		);
		if (gen.exitCode !== 0) {
			throw new Error(`openssl genpkey failed: ${gen.stderr.toString()}`);
		}
		const pub = Bun.spawnSync(
			["openssl", "pkey", "-in", privPath, "-pubout", "-outform", "DER"],
			{ stdout: "pipe", stderr: "pipe" },
		);
		if (pub.exitCode !== 0 || pub.stdout.length === 0) {
			throw new Error(`openssl pkey -pubout failed: ${pub.stderr.toString()}`);
		}
		return Buffer.from(pub.stdout).toString("base64");
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
}

async function ensureManifestKey(): Promise<{ keyBase64: string; extensionId: string }> {
	const raw = await fs.readFile(MANIFEST_PATH, "utf8");
	const manifest = JSON.parse(raw) as Record<string, unknown>;

	let keyBase64 = typeof manifest.key === "string" ? manifest.key.replace(/\s+/g, "") : "";
	let derBuf: Buffer | null = null;

	if (keyBase64) {
		try {
			const candidate = Buffer.from(keyBase64, "base64");
			if (candidate.length >= 128 && candidate.toString("base64") === keyBase64) {
				derBuf = candidate;
			}
		} catch {
			derBuf = null;
		}
	}

	if (!derBuf) {
		keyBase64 = await generateRsaSpkiBase64();
		derBuf = Buffer.from(keyBase64, "base64");
		manifest.key = keyBase64;
		await fs.writeFile(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
	}

	return {
		keyBase64,
		extensionId: computeChromeExtensionId(derBuf),
	};
}

async function installNativeMessagingManifests(extensionId: string): Promise<string[]> {
	const appSupport = path.join(os.homedir(), "Library", "Application Support");
	const candidateDirs = [
		path.join(appSupport, "Google", "Chrome", "NativeMessagingHosts"),
		path.join(appSupport, "Google", "Chrome Beta", "NativeMessagingHosts"),
		path.join(appSupport, "Google", "Chrome Canary", "NativeMessagingHosts"),
		path.join(appSupport, "Google", "Chrome Dev", "NativeMessagingHosts"),
		path.join(appSupport, "Google", "Chrome for Testing", "NativeMessagingHosts"),
		path.join(appSupport, "Google", "ChromeForTesting", "NativeMessagingHosts"),
		path.join(appSupport, "Chromium", "NativeMessagingHosts"),
		path.join(appSupport, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts"),
	];

	const primaryDir = candidateDirs[0];
	await fs.mkdir(primaryDir, { recursive: true });

	const hostManifest = {
		name: NATIVE_HOST_NAME,
		description: "Chrome Agent Pilot native messaging host",
		path: RUNTIME_NATIVE_HOST,
		type: "stdio",
		allowed_origins: [`chrome-extension://${extensionId}/`],
	};
	const body = `${JSON.stringify(hostManifest, null, 2)}\n`;

	const installed: string[] = [];
	for (const dir of candidateDirs) {
		try {
			const st = await fs.stat(dir);
			if (!st.isDirectory()) continue;
			const dest = path.join(dir, `${NATIVE_HOST_NAME}.json`);
			await fs.writeFile(dest, body, { mode: 0o644 });
			installed.push(dest);
		} catch {
			// Browser directory does not exist on this machine; skip.
		}
	}
	return installed;
}

async function copyDirRecursive(src: string, dest: string): Promise<void> {
	await fs.mkdir(dest, { recursive: true });
	const entries = await fs.readdir(src, { withFileTypes: true });
	for (const entry of entries) {
		const srcPath = path.join(src, entry.name);
		const destPath = path.join(dest, entry.name);
		if (entry.isDirectory()) {
			await copyDirRecursive(srcPath, destPath);
		} else if (entry.isFile()) {
			await fs.copyFile(srcPath, destPath);
		}
	}
}

async function installRuntimeHost(): Promise<void> {
	await fs.mkdir(RUNTIME_DIR, { recursive: true, mode: 0o700 });
	await fs.mkdir(RUNTIME_ENDPOINTS_DIR, { recursive: true, mode: 0o700 });
	try {
		await fs.chmod(RUNTIME_DIR, 0o700);
		await fs.chmod(RUNTIME_ENDPOINTS_DIR, 0o700);
	} catch {}

	await fs.copyFile(RELAY_SRC, RUNTIME_RELAY_TS);
	await fs.chmod(RUNTIME_RELAY_TS, 0o644);
	await fs.copyFile(MCP_CORE_SRC, RUNTIME_MCP_CORE_TS);
	await fs.chmod(RUNTIME_MCP_CORE_TS, 0o644);
	await fs.copyFile(MCP_SRC, RUNTIME_MCP_TS);
	await fs.chmod(RUNTIME_MCP_TS, 0o644);

	const wrapper = `#!/bin/sh\nexec '${BUN_BIN}' run '${RUNTIME_RELAY_TS}' 2>>'${RUNTIME_RELAY_LOG}'\n`;
	await fs.writeFile(RUNTIME_NATIVE_HOST, wrapper, { mode: 0o755 });
	await fs.chmod(RUNTIME_NATIVE_HOST, 0o755);

	const tunnelWrapper = `#!/bin/sh\nexec '${BUN_BIN}' run '${TUNNEL_SRC}' "$@"\n`;
	await fs.writeFile(RUNTIME_TUNNEL_BIN, tunnelWrapper, { mode: 0o755 });
	await fs.chmod(RUNTIME_TUNNEL_BIN, 0o755);
}

async function installOmpSkill(): Promise<boolean> {
	try {
		const st = await fs.stat(OMP_DIR);
		if (!st.isDirectory()) return false;
	} catch {
		return false;
	}
	await fs.mkdir(path.dirname(OMP_SKILL_DEST), { recursive: true });
	await fs.copyFile(path.join(PLUGIN_SRC, "skills", "chrome-agent-pilot", "SKILL.md"), OMP_SKILL_DEST);
	return true;
}

async function installPlugin(): Promise<void> {
	await fs.rm(PLUGIN_DEST, { recursive: true, force: true });
	await copyDirRecursive(PLUGIN_SRC, PLUGIN_DEST);
	const assetsDestDir = path.join(PLUGIN_DEST, "assets");
	await fs.mkdir(assetsDestDir, { recursive: true });
	await fs.copyFile(LOGO_SRC, path.join(assetsDestDir, "logo.svg"));
	const serverDestDir = path.join(PLUGIN_DEST, "server");
	await fs.mkdir(serverDestDir, { recursive: true });
	await fs.copyFile(MCP_CORE_SRC, path.join(serverDestDir, "core.ts"));
	const serverEntry = path.join(serverDestDir, "chrome-agent-pilot-mcp.ts");
	await fs.copyFile(MCP_SRC, serverEntry);
	// The repo copy of mcp_config.json is a template; write machine-specific absolute paths here.
	const mcpConfig = { mcpServers: { "chrome-agent-pilot": { command: BUN_BIN, args: ["run", serverEntry] } } };
	await fs.writeFile(path.join(PLUGIN_DEST, "mcp_config.json"), `${JSON.stringify(mcpConfig, null, 2)}\n`, "utf8");
}

async function main(): Promise<void> {
	await installRuntimeHost();

	const { extensionId } = await ensureManifestKey();
	const installedHosts = await installNativeMessagingManifests(extensionId);
	await installPlugin();
	const ompSkillInstalled = await installOmpSkill();

	console.log("Chrome Agent Pilot installation complete:");
	console.log(`  Extension ID:   ${extensionId}`);
	console.log(`  Extension Path: ${EXTENSION_DIR}`);
	console.log(`  Native Host:    ${RUNTIME_NATIVE_HOST}`);
	console.log(`  Tunnel CLI:     ${RUNTIME_TUNNEL_BIN}`);
	console.log(`  Shared MCP:     ${RUNTIME_MCP_TS}`);
	console.log(`  Plugin Path:    ${PLUGIN_DEST}`);
	if (ompSkillInstalled) {
		console.log(`  OMP Skill:      ${OMP_SKILL_DEST}`);
	}
	console.log("  Native Messaging Hosts:");
	for (const p of installedHosts) {
		console.log(`    - ${p}`);
	}
	console.log("\nOne-time Chrome setup:");
	console.log("  1. Open chrome://extensions in Google Chrome");
	console.log("  2. Enable 'Developer mode' (top-right toggle)");
	console.log(`  3. Click 'Load unpacked' and select: ${EXTENSION_DIR}`);
}

await main();
