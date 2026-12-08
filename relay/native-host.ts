#!/usr/bin/env bun
/**
 * Chrome Agent Pilot — Native Messaging Host & Authenticated Localhost Relay
 *
 * Spawned by Chrome via Native Messaging (`com.chromeagentpilot.relay`).
 * Bridges 4-byte LE length-prefixed stdio JSON frames from the Chrome extension
 * to a token-authenticated localhost HTTP + multiplexed WebSocket server.
 *
 * CRITICAL: stdout is strictly reserved for Chrome Native Messaging binary frames.
 * Never call console.log() anywhere in this file — always log to stderr.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ServerWebSocket } from "bun";

const VERSION = "1.0.0";
const MAX_NATIVE_MSG_BYTES = 950_000;
const EXT_RPC_TIMEOUT_MS = 30_000;

function log(...args: unknown[]): void {
	console.error("[chrome-agent-pilot-relay]", ...args);
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

interface PendingExtReq {
	resolve: (value: unknown) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

interface WsClientData {
	clientId: string;
	claimedTabIds: Set<number>;
}

const bearerToken = crypto.randomBytes(32).toString("hex");
const tokenBuf = Buffer.from(bearerToken, "utf8");
const startedAt = new Date().toISOString();

let extensionConnected = false;
let paused = false;
let attachedCount = 0;
let browserInfo = "";
let profileId = "";
let profileName = "Default";
let shuttingDown = false;
let endpointFilePath: string | null = null;
let endpointWriteChain: Promise<void> = Promise.resolve();

const pendingExtReqs = new Map<string, PendingExtReq>();
const wsClients = new Map<string, ServerWebSocket<WsClientData>>();

// ---------------------------------------------------------------------------
// Native Messaging Stdio Framing
// ---------------------------------------------------------------------------

function sendToExtension(msg: unknown): void {
	if (shuttingDown) {
		throw new Error("Relay is shutting down.");
	}
	const payload = Buffer.from(JSON.stringify(msg), "utf8");
	if (payload.byteLength > MAX_NATIVE_MSG_BYTES) {
		throw new Error(
			`Native Messaging payload too large (${payload.byteLength} bytes > ${MAX_NATIVE_MSG_BYTES} limit).`,
		);
	}
	const header = Buffer.allocUnsafe(4);
	header.writeUInt32LE(payload.byteLength, 0);
	const frame = Buffer.concat([header, payload]);
	process.stdout.write(frame);
}

function extRequest(action: string, params: Record<string, unknown> = {}, timeoutMs = EXT_RPC_TIMEOUT_MS): Promise<unknown> {
	if (!extensionConnected) {
		return Promise.reject(
			new Error("Chrome Agent Pilot extension is not connected to the native messaging host."),
		);
	}
	const reqId = crypto.randomUUID();
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			pendingExtReqs.delete(reqId);
			reject(new Error(`Extension request "${action}" timed out after ${timeoutMs}ms.`));
		}, timeoutMs);
		pendingExtReqs.set(reqId, { resolve, reject, timer });
		try {
			sendToExtension({ type: "request", reqId, action, params });
		} catch (err) {
			pendingExtReqs.delete(reqId);
			clearTimeout(timer);
			reject(err instanceof Error ? err : new Error(String(err)));
		}
	});
}

function rejectAllPendingExtReqs(reason: string): void {
	for (const [, pending] of pendingExtReqs) {
		clearTimeout(pending.timer);
		pending.reject(new Error(reason));
	}
	pendingExtReqs.clear();
}

function wsSendSafe(ws: ServerWebSocket<WsClientData>, payload: unknown): void {
	try {
		ws.send(JSON.stringify(payload));
	} catch {
		// Ignore send errors on closing sockets.
	}
}

function handleExtensionMessage(raw: unknown): void {
	if (!raw || typeof raw !== "object") return;
	const msg = raw as Record<string, unknown>;
	const type = typeof msg.type === "string" ? msg.type : "";

	switch (type) {
		case "hello": {
			extensionConnected = true;
			if (typeof msg.paused === "boolean") paused = msg.paused;
			if (typeof msg.browser === "string") browserInfo = msg.browser;
			if (typeof msg.attachedCount === "number") attachedCount = msg.attachedCount;
			if (typeof msg.profileId === "string" && msg.profileId.trim()) profileId = msg.profileId.trim();
			if (typeof msg.profileName === "string" && msg.profileName.trim()) {
				profileName = msg.profileName.trim().slice(0, 32);
			}
			void scheduleEndpointWrite();
			log(`Extension connected (profile=${profileName}, paused=${paused}, attached=${attachedCount})`);
			return;
		}
		case "profileUpdated": {
			if (typeof msg.profileId === "string" && msg.profileId.trim()) profileId = msg.profileId.trim();
			if (typeof msg.profileName === "string" && msg.profileName.trim()) {
				profileName = msg.profileName.trim().slice(0, 32);
			}
			void scheduleEndpointWrite();
			for (const ws of wsClients.values()) {
				wsSendSafe(ws, { type: "profileUpdated", profileId, profileName });
			}
			log(`Profile updated (profile=${profileName}, profileId=${profileId})`);
			return;
		}
		case "pong": {
			extensionConnected = true;
			return;
		}
		case "stateUpdate": {
			extensionConnected = true;
			if (typeof msg.paused === "boolean") paused = msg.paused;
			if (typeof msg.attachedCount === "number") attachedCount = msg.attachedCount;
			return;
		}
		case "response": {
			const reqId = typeof msg.reqId === "string" ? msg.reqId : "";
			const entry = pendingExtReqs.get(reqId);
			if (!entry) return;
			pendingExtReqs.delete(reqId);
			clearTimeout(entry.timer);
			if (msg.ok) {
				entry.resolve(msg.result);
			} else {
				const errMsg = typeof msg.error === "string" ? msg.error : "Extension command failed";
				entry.reject(new Error(errMsg));
			}
			return;
		}
		case "cdpEvent": {
			const tabId = Number(msg.tabId);
			if (!Number.isFinite(tabId)) return;
			const eventPayload = {
				type: "cdpEvent",
				tabId,
				method: msg.method,
				params: msg.params ?? {},
			};
			for (const ws of wsClients.values()) {
				if (ws.data.claimedTabIds.has(tabId)) {
					wsSendSafe(ws, eventPayload);
				}
			}
			return;
		}
		case "tabDetached":
		case "tabClosed": {
			const tabId = Number(msg.tabId);
			if (!Number.isFinite(tabId)) return;
			if (typeof msg.attachedCount === "number") attachedCount = msg.attachedCount;
			const payload =
				type === "tabDetached"
					? { type: "tabDetached", tabId, reason: msg.reason ?? "detached" }
					: { type: "tabClosed", tabId };
			for (const ws of wsClients.values()) {
				if (ws.data.claimedTabIds.delete(tabId)) {
					wsSendSafe(ws, payload);
				}
			}
			return;
		}
		case "pausedChanged": {
			paused = Boolean(msg.paused);
			if (typeof msg.attachedCount === "number") {
				attachedCount = msg.attachedCount;
			} else if (paused) {
				attachedCount = 0;
			}
			for (const ws of wsClients.values()) {
				if (paused) ws.data.claimedTabIds.clear();
				wsSendSafe(ws, { type: "pausedChanged", paused });
			}
			return;
		}
		default:
			return;
	}
}

let stdinBuf: Buffer = Buffer.alloc(0);

function processStdinChunks(chunk: Buffer): void {
	stdinBuf = stdinBuf.length === 0 ? chunk : Buffer.concat([stdinBuf, chunk]);
	while (stdinBuf.length >= 4) {
		const msgLen = stdinBuf.readUInt32LE(0);
		if (msgLen > 4 * 1024 * 1024) {
			log(`Invalid native message frame size: ${msgLen}`);
			shutdown(1);
			return;
		}
		if (stdinBuf.length < 4 + msgLen) break;
		const jsonSlice = stdinBuf.subarray(4, 4 + msgLen).toString("utf8");
		stdinBuf = stdinBuf.subarray(4 + msgLen);
		try {
			const parsed = JSON.parse(jsonSlice);
			handleExtensionMessage(parsed);
		} catch (err) {
			log("Failed to parse native message JSON:", err);
		}
	}
}

process.stdin.on("data", (chunk: Buffer | string) => {
	const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
	processStdinChunks(buf);
});

process.stdin.on("end", () => {
	log("Native Messaging stdin closed; shutting down.");
	shutdown(0);
});

process.stdin.on("close", () => {
	shutdown(0);
});

// ---------------------------------------------------------------------------
// Security & HTTP / WebSocket Server
// ---------------------------------------------------------------------------

function checkAuth(req: Request): Response | null {
	if (req.headers.has("origin")) {
		return Response.json({ error: "Origin header is not allowed on localhost relay." }, { status: 403 });
	}
	const auth = req.headers.get("authorization") ?? "";
	if (!auth.startsWith("Bearer ")) {
		return Response.json({ error: "Missing Bearer authorization token." }, { status: 401 });
	}
	const candidate = Buffer.from(auth.slice(7), "utf8");
	if (candidate.length !== tokenBuf.length || !crypto.timingSafeEqual(candidate, tokenBuf)) {
		return Response.json({ error: "Invalid authorization token." }, { status: 401 });
	}
	return null;
}

function isPausedError(err: unknown): boolean {
	const msg = err instanceof Error ? err.message : String(err);
	return /paused/i.test(msg);
}

async function parseJsonBody(req: Request): Promise<Record<string, unknown>> {
	try {
		const body = await req.json();
		return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

async function handleWsAction(ws: ServerWebSocket<WsClientData>, raw: string): Promise<void> {
	let msg: Record<string, unknown>;
	try {
		msg = JSON.parse(raw) as Record<string, unknown>;
	} catch {
		wsSendSafe(ws, { id: null, error: "Malformed JSON message." });
		return;
	}

	const id = msg.id ?? null;
	const action = typeof msg.action === "string" ? msg.action : "";
	const params = msg.params && typeof msg.params === "object" ? (msg.params as Record<string, unknown>) : {};
	const { clientId, claimedTabIds } = ws.data;

	try {
		switch (action) {
			case "openTab": {
				const result = (await extRequest("openTab", { ...params, clientId })) as Record<string, unknown>;
				const tabId = Number(result?.tabId);
				if (Number.isFinite(tabId)) claimedTabIds.add(tabId);
				wsSendSafe(ws, { id, result });
				return;
			}
			case "claimTab": {
				const result = (await extRequest("claimTab", { ...params, clientId })) as Record<string, unknown>;
				const tabId = Number(result?.tabId ?? params.tabId);
				if (Number.isFinite(tabId)) claimedTabIds.add(tabId);
				wsSendSafe(ws, { id, result });
				return;
			}
			case "releaseTab": {
				const tabId = Number(params.tabId);
				if (Number.isFinite(tabId)) claimedTabIds.delete(tabId);
				const result = await extRequest("releaseTab", {
					tabId,
					clientId,
					...(typeof params.keepGroup === "boolean" ? { keepGroup: params.keepGroup } : {}),
				});
				wsSendSafe(ws, { id, result });
				return;
			}
			case "releaseAll": {
				claimedTabIds.clear();
				const result = await extRequest("releaseClient", {
					clientId,
					...(typeof params.keepGroup === "boolean" ? { keepGroup: params.keepGroup } : {}),
				});
				wsSendSafe(ws, { id, result });
				return;
			}
			case "cdp": {
				const tabId = Number(params.tabId);
				const method = typeof params.method === "string" ? params.method : "";
				if (!Number.isFinite(tabId) || !method) {
					throw new Error("cdp requires numeric tabId and non-empty method.");
				}
				const result = await extRequest("cdp", {
					tabId,
					method,
					params: params.params ?? {},
					clientId,
				});
				claimedTabIds.add(tabId);
				wsSendSafe(ws, { id, result });
				return;
			}
			case "activateTab":
			case "closeTab":
			case "listTabs":
			case "groupTabs": {
				const result = await extRequest(action, params);
				if (action === "closeTab") {
					const tabId = Number(params.tabId);
					if (Number.isFinite(tabId)) claimedTabIds.delete(tabId);
				}
				wsSendSafe(ws, { id, result });
				return;
			}
			default: {
				wsSendSafe(ws, { id, error: `Unsupported WebSocket action: ${action}` });
			}
		}
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		wsSendSafe(ws, { id, error: message });
	}
}

const server = Bun.serve<WsClientData>({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(req, srv) {
		const authErr = checkAuth(req);
		if (authErr) return authErr;

		const url = new URL(req.url);

		if (url.pathname === "/ws") {
			const upgraded = srv.upgrade(req, {
				data: {
					clientId: crypto.randomUUID(),
					claimedTabIds: new Set<number>(),
				},
			});
			if (!upgraded) {
				return Response.json({ error: "WebSocket upgrade failed." }, { status: 400 });
			}
			return undefined;
		}

		if (req.method === "GET" && url.pathname === "/status") {
			return Response.json({
				ok: true,
				version: VERSION,
				pid: process.pid,
				port: srv.port,
				extensionConnected,
				paused,
				attachedCount,
				browser: browserInfo,
				profileId,
				profileName,
			});
		}

		if (req.method === "GET" && url.pathname === "/tabs") {
			if (paused) {
				return Response.json(
					{ error: "Chrome Agent Pilot is paused in the Chrome extension popup." },
					{ status: 423 },
				);
			}
			try {
				const result = (await extRequest("listTabs", {})) as Record<string, unknown>;
				return Response.json({ paused: false, ...(result ?? {}) });
			} catch (err) {
				const status = isPausedError(err) ? 423 : 502;
				return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status });
			}
		}

		if (req.method === "POST" && url.pathname === "/tabs/activate") {
			const body = await parseJsonBody(req);
			try {
				const result = await extRequest("activateTab", { tabId: Number(body.tabId) });
				return Response.json(result);
			} catch (err) {
				const status = isPausedError(err) ? 423 : 502;
				return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status });
			}
		}

		if (req.method === "POST" && url.pathname === "/tabs/close") {
			const body = await parseJsonBody(req);
			try {
				const result = await extRequest("closeTab", { tabId: Number(body.tabId) });
				return Response.json(result);
			} catch (err) {
				const status = isPausedError(err) ? 423 : 502;
				return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status });
			}
		}

		if (req.method === "POST" && url.pathname === "/tabs/detach-all") {
			try {
				const result = await extRequest("detachAll", {});
				return Response.json(result);
			} catch (err) {
				return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
			}
		}

		if (req.method === "POST" && url.pathname === "/tabs/group") {
			const body = await parseJsonBody(req);
			try {
				const result = await extRequest("groupTabs", body);
				return Response.json(result);
			} catch (err) {
				const status = isPausedError(err) ? 423 : 502;
				return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status });
			}
		}

		return Response.json({ error: "Not found" }, { status: 404 });
	},
	websocket: {
		open(ws) {
			wsClients.set(ws.data.clientId, ws);
		},
		message(ws, message) {
			const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
			void handleWsAction(ws, raw);
		},
		close(ws) {
			const { clientId, claimedTabIds } = ws.data;
			wsClients.delete(clientId);
			if (claimedTabIds.size > 0) {
				claimedTabIds.clear();
				if (extensionConnected && !shuttingDown) {
					void extRequest("releaseClient", { clientId }).catch((err) => {
						log("Failed releasing disconnected client tabs:", err);
					});
				}
			}
		},
	},
});

// ---------------------------------------------------------------------------
// Endpoint Registration & Clean Lifecycle
// ---------------------------------------------------------------------------

function getEndpointsDir(): string {
	return (
		process.env.CHROME_AGENT_PILOT_ENDPOINTS_DIR?.trim() ||
		path.join(os.homedir(), ".chrome-agent-pilot", "endpoints")
	);
}

function scheduleEndpointWrite(): Promise<void> {
	endpointWriteChain = endpointWriteChain.then(() => writeEndpointFile(), () => writeEndpointFile());
	return endpointWriteChain;
}

async function writeEndpointFile(): Promise<void> {
	if (shuttingDown) return;
	const dir = getEndpointsDir();
	await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
	try {
		await fsp.chmod(dir, 0o700);
	} catch {}

	const target = path.join(dir, `${process.pid}-${server.port}.json`);
	const tmp = `${target}.${crypto.randomBytes(4).toString("hex")}.tmp`;
	const payload = JSON.stringify(
		{
			pid: process.pid,
			port: server.port,
			token: bearerToken,
			version: VERSION,
			profileId,
			profileName,
			startedAt,
		},
		null,
		2,
	);
	const isFirst = endpointFilePath === null;
	await fsp.writeFile(tmp, payload, { mode: 0o600 });
	await fsp.rename(tmp, target);
	try {
		await fsp.chmod(target, 0o600);
	} catch {}
	endpointFilePath = target;
	if (isFirst) {
		log(`Relay listening on 127.0.0.1:${server.port}; endpoint file ${target}`);
	}
}

function removeEndpointFileSync(): void {
	if (!endpointFilePath) return;
	try {
		fs.unlinkSync(endpointFilePath);
	} catch {}
	endpointFilePath = null;
}

function shutdown(code = 0): void {
	if (shuttingDown) return;
	shuttingDown = true;
	rejectAllPendingExtReqs("Chrome Agent Pilot relay shut down.");
	for (const ws of wsClients.values()) {
		try {
			ws.close(1001, "Relay shutting down");
		} catch {}
	}
	wsClients.clear();
	try {
		server.stop(true);
	} catch {}
	removeEndpointFileSync();
	process.exit(code);
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
process.on("exit", () => removeEndpointFileSync());

await writeEndpointFile();

try {
	sendToExtension({
		type: "hostReady",
		port: server.port,
		pid: process.pid,
		version: VERSION,
	});
} catch (err) {
	log("Failed sending hostReady:", err);
}

process.stdin.resume();
