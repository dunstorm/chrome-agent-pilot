/**
 * Chrome Agent Pilot — Shared Multi-Profile MCP Core
 *
 * Powers both the local stdio MCP server (`mcp/chrome-agent-pilot-mcp.ts`) and the
 * remote Streamable HTTP MCP gateway (`gateway/server.ts`).
 *
 * IMPORTANT: Never call console.log() here — stdout may be reserved for JSON-RPC 2.0.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

export const SERVER_INFO = {
	name: "chrome-agent-pilot",
	version: "1.0.0",
};

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26"]);
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const PROBE_TIMEOUT_MS = 2_000;
const RPC_TIMEOUT_MS = 30_000;
const MAX_RING_BUFFER = 200;

export interface ChromeAgentPilotCoreOptions {
	allowedProfiles?: string[];
	endpointsDir?: string;
	remoteUrl?: string;
	remoteToken?: string;
	idleTimeoutMs?: number;
}

export interface JsonRpcRequest {
	jsonrpc?: string;
	id?: string | number | null;
	method: string;
	params?: Record<string, unknown>;
}

interface EndpointFile {
	pid: number;
	port: number;
	token: string;
	version?: string;
	profileId?: string;
	profileName?: string;
	startedAt?: string;
}

export interface RelayInfo {
	relayKey: string;
	profile: string;
	profileName: string;
	profileId: string;
	baseUrl: string;
	wsUrl: string;
	token: string;
	port: number;
	pid?: number;
	startedAt?: string;
	extensionConnected: boolean;
	paused: boolean;
	attachedCount: number;
	browser: string;
}

interface ConsoleEntry {
	timestamp: string;
	level: string;
	text: string;
}

interface NetworkEntry {
	requestId: string;
	method: string;
	url: string;
	type?: string;
	status?: number;
	mimeType?: string;
	errorText?: string;
	timestamp: string;
}

interface PendingDialog {
	type: string;
	message: string;
	defaultPrompt?: string;
}

export type ToolContent =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string };

export interface ToolResult {
	content: ToolContent[];
	isError?: boolean;
}

function resolveIdleTimeoutMs(override?: number): number {
	if (typeof override === "number" && Number.isFinite(override) && override >= 0) {
		return override;
	}
	const raw = process.env.CHROME_AGENT_PILOT_IDLE_MS;
	if (raw === undefined || raw.trim() === "") return 120_000;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : 120_000;
}

function resolveEndpointsDir(override?: string): string {
	return (
		override?.trim() ||
		process.env.CHROME_AGENT_PILOT_ENDPOINTS_DIR?.trim() ||
		path.join(os.homedir(), ".chrome-agent-pilot", "endpoints")
	);
}

// ---------------------------------------------------------------------------
// Multi-Profile Relay Discovery (Local & Remote)
// ---------------------------------------------------------------------------

async function probeLocalRelay(file: EndpointFile): Promise<RelayInfo | null> {
	const baseUrl = `http://127.0.0.1:${file.port}`;
	try {
		const res = await fetch(`${baseUrl}/status`, {
			headers: { Authorization: `Bearer ${file.token}` },
			signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
		});
		if (!res.ok) return null;
		const data = (await res.json()) as Record<string, unknown>;
		if (!data?.ok) return null;

		const rawProfileName =
			typeof data.profileName === "string" && data.profileName.trim()
				? data.profileName.trim()
				: typeof file.profileName === "string" && file.profileName.trim()
					? file.profileName.trim()
					: "Default";
		const profileId =
			typeof data.profileId === "string" && data.profileId.trim()
				? data.profileId.trim()
				: typeof file.profileId === "string"
					? file.profileId.trim()
					: "";

		return {
			relayKey: profileId || baseUrl,
			profile: rawProfileName,
			profileName: rawProfileName,
			profileId,
			baseUrl,
			wsUrl: `ws://127.0.0.1:${file.port}/ws`,
			token: file.token,
			port: file.port,
			pid: file.pid,
			startedAt: file.startedAt,
			extensionConnected: Boolean(data.extensionConnected),
			paused: Boolean(data.paused),
			attachedCount: typeof data.attachedCount === "number" ? data.attachedCount : 0,
			browser: typeof data.browser === "string" ? data.browser : "",
		};
	} catch {
		return null;
	}
}

async function discoverRemoteRelays(remoteUrl: string, remoteToken: string): Promise<RelayInfo[]> {
	const normalized = remoteUrl.trim().replace(/\/+$/, "");
	const res = await fetch(`${normalized}/relay/profiles`, {
		headers: { Authorization: `Bearer ${remoteToken}` },
		signal: AbortSignal.timeout(PROBE_TIMEOUT_MS + 3_000),
	});
	if (!res.ok) {
		const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
		throw new Error(
			typeof body.error === "string"
				? body.error
				: `Remote gateway returned HTTP ${res.status} on /relay/profiles`,
		);
	}
	const body = (await res.json()) as { profiles?: Array<Record<string, unknown>> };
	const list = Array.isArray(body.profiles) ? body.profiles : [];
	const wsBase = normalized.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");

	return list.map((p) => {
		const profile = String(p.profile || p.profileName || "Default");
		const profileName = String(p.profileName || profile);
		const profileId = typeof p.profileId === "string" ? p.profileId : "";
		const encodedProfile = encodeURIComponent(profile);
		return {
			relayKey: profileId || profile,
			profile,
			profileName,
			profileId,
			baseUrl: `${normalized}/relay/p/${encodedProfile}`,
			wsUrl: `${wsBase}/relay/p/${encodedProfile}/ws`,
			token: remoteToken,
			port: 0,
			extensionConnected: true,
			paused: Boolean(p.paused),
			attachedCount: typeof p.attachedCount === "number" ? p.attachedCount : 0,
			browser: typeof p.browser === "string" ? p.browser : "",
		};
	});
}

function disambiguateProfileNames(relays: RelayInfo[]): RelayInfo[] {
	relays.sort((a, b) => {
		const ta = a.startedAt || "";
		const tb = b.startedAt || "";
		if (ta !== tb) return ta.localeCompare(tb);
		if (a.profileId !== b.profileId) return a.profileId.localeCompare(b.profileId);
		return a.port - b.port;
	});

	const seen = new Map<string, number>();
	return relays.map((r) => {
		const key = r.profileName.toLowerCase();
		const count = (seen.get(key) ?? 0) + 1;
		seen.set(key, count);
		const disambiguated = count === 1 ? r.profileName : `${r.profileName}-${count}`;
		return { ...r, profile: disambiguated };
	});
}

function filterAllowedProfiles(relays: RelayInfo[], allowedProfiles?: string[]): RelayInfo[] {
	if (!allowedProfiles || allowedProfiles.length === 0) return relays;
	const allowed = new Set(allowedProfiles.map((p) => p.trim().toLowerCase()).filter(Boolean));
	if (allowed.size === 0) return relays;
	return relays.filter(
		(r) =>
			allowed.has(r.profile.toLowerCase()) ||
			allowed.has(r.profileName.toLowerCase()) ||
			(r.profileId !== "" && allowed.has(r.profileId.toLowerCase())),
	);
}

export async function discoverLiveRelays(options: ChromeAgentPilotCoreOptions = {}): Promise<RelayInfo[]> {
	const remoteUrl = (options.remoteUrl ?? process.env.CHROME_AGENT_PILOT_REMOTE_URL)?.trim();
	const remoteToken = (options.remoteToken ?? process.env.CHROME_AGENT_PILOT_REMOTE_TOKEN)?.trim();
	if (remoteUrl) {
		if (!remoteToken) {
			throw new Error("CHROME_AGENT_PILOT_REMOTE_TOKEN is required when CHROME_AGENT_PILOT_REMOTE_URL is set.");
		}
		const remote = await discoverRemoteRelays(remoteUrl, remoteToken);
		return filterAllowedProfiles(remote, options.allowedProfiles);
	}

	const explicitUrl = process.env.CHROME_AGENT_PILOT_RELAY_URL?.trim();
	const explicitToken = process.env.CHROME_AGENT_PILOT_RELAY_TOKEN?.trim();
	if (explicitUrl && explicitToken) {
		const u = new URL(explicitUrl);
		const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
		const info = await probeLocalRelay({ pid: process.pid, port, token: explicitToken });
		return info ? filterAllowedProfiles([info], options.allowedProfiles) : [];
	}

	const dir = resolveEndpointsDir(options.endpointsDir);
	let names: string[];
	try {
		names = await fs.readdir(dir);
	} catch {
		return [];
	}

	const candidates: EndpointFile[] = [];
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const fullPath = path.join(dir, name);
		try {
			const raw = await fs.readFile(fullPath, "utf8");
			const parsed = JSON.parse(raw) as EndpointFile;
			if (
				typeof parsed.pid !== "number" ||
				typeof parsed.port !== "number" ||
				typeof parsed.token !== "string" ||
				!parsed.token
			) {
				continue;
			}
			process.kill(parsed.pid, 0);
			candidates.push(parsed);
		} catch {
			// Stale or unreadable endpoint file.
		}
	}

	const probed = await Promise.all(candidates.map((file) => probeLocalRelay(file)));
	const live = probed.filter((r): r is RelayInfo => r !== null);
	const disambiguated = disambiguateProfileNames(live);
	return filterAllowedProfiles(disambiguated, options.allowedProfiles);
}

// ---------------------------------------------------------------------------
// Per-Tab Session State & Single-Profile RelayConnection
// ---------------------------------------------------------------------------

class TabState {
	readonly consoleLogs: ConsoleEntry[] = [];
	readonly networkMap = new Map<string, NetworkEntry>();
	pendingDialog: PendingDialog | null = null;
	private idleTimer: ReturnType<typeof setTimeout> | null = null;
	private loadWaiters = new Set<() => void>();

	constructor(
		readonly tabId: number,
		private readonly idleTimeoutMs: number,
		private readonly onIdle: (tabId: number) => void,
	) {
		this.touch();
	}

	touch(): void {
		if (this.idleTimer) clearTimeout(this.idleTimer);
		if (this.idleTimeoutMs > 0) {
			this.idleTimer = setTimeout(() => {
				console.error(`[chrome-agent-pilot-mcp] Releasing idle tab ${this.tabId}`);
				this.onIdle(this.tabId);
			}, this.idleTimeoutMs);
			this.idleTimer.unref?.();
		}
	}

	waitForLoadEvent(timeoutMs: number): Promise<void> {
		return new Promise((resolve) => {
			let done = false;
			const finish = () => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				this.loadWaiters.delete(finish);
				resolve();
			};
			const timer = setTimeout(finish, timeoutMs);
			this.loadWaiters.add(finish);
		});
	}

	handleCdpEvent(method: string, params: Record<string, unknown>): void {
		if (method === "Page.loadEventFired") {
			for (const fn of this.loadWaiters) fn();
			return;
		}
		if (method === "Page.javascriptDialogOpening") {
			this.pendingDialog = {
				type: String(params.type ?? "alert"),
				message: String(params.message ?? ""),
				defaultPrompt: typeof params.defaultPrompt === "string" ? params.defaultPrompt : undefined,
			};
			return;
		}
		if (method === "Page.javascriptDialogClosed") {
			this.pendingDialog = null;
			return;
		}
		if (method === "Runtime.consoleAPICalled") {
			const args = Array.isArray(params.args) ? (params.args as Array<Record<string, unknown>>) : [];
			const text = args
				.map((a) => {
					if ("value" in a && a.value !== undefined) {
						return typeof a.value === "string" ? a.value : JSON.stringify(a.value);
					}
					if (typeof a.description === "string") return a.description;
					return `[${String(a.type ?? "unknown")}]`;
				})
				.join(" ");
			this.pushConsole({
				timestamp: new Date().toISOString(),
				level: String(params.type ?? "log"),
				text,
			});
			return;
		}
		if (method === "Log.entryAdded") {
			const entry = (params.entry as Record<string, unknown>) ?? {};
			this.pushConsole({
				timestamp: new Date().toISOString(),
				level: String(entry.level ?? "info"),
				text: String(entry.text ?? ""),
			});
			return;
		}
		if (method === "Network.requestWillBeSent") {
			const req = (params.request as Record<string, unknown>) ?? {};
			const requestId = String(params.requestId ?? "");
			if (!requestId) return;
			this.upsertNetwork(requestId, {
				method: String(req.method ?? "GET"),
				url: String(req.url ?? ""),
				type: typeof params.type === "string" ? params.type : undefined,
				timestamp: new Date().toISOString(),
			});
			return;
		}
		if (method === "Network.responseReceived") {
			const res = (params.response as Record<string, unknown>) ?? {};
			const requestId = String(params.requestId ?? "");
			if (!requestId) return;
			this.upsertNetwork(requestId, {
				url: typeof res.url === "string" ? res.url : undefined,
				status: typeof res.status === "number" ? res.status : undefined,
				mimeType: typeof res.mimeType === "string" ? res.mimeType : undefined,
				type: typeof params.type === "string" ? params.type : undefined,
			});
			return;
		}
		if (method === "Network.loadingFailed") {
			const requestId = String(params.requestId ?? "");
			if (!requestId) return;
			this.upsertNetwork(requestId, {
				errorText: typeof params.errorText === "string" ? params.errorText : "failed",
			});
		}
	}

	dispose(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
		for (const fn of this.loadWaiters) fn();
		this.loadWaiters.clear();
	}

	private pushConsole(entry: ConsoleEntry): void {
		this.consoleLogs.push(entry);
		if (this.consoleLogs.length > MAX_RING_BUFFER) {
			this.consoleLogs.splice(0, this.consoleLogs.length - MAX_RING_BUFFER);
		}
	}

	private upsertNetwork(requestId: string, patch: Partial<NetworkEntry>): void {
		const existing = this.networkMap.get(requestId);
		if (existing) {
			Object.assign(existing, patch);
			return;
		}
		if (this.networkMap.size >= MAX_RING_BUFFER) {
			const oldestKey = this.networkMap.keys().next().value;
			if (oldestKey !== undefined) this.networkMap.delete(oldestKey);
		}
		this.networkMap.set(requestId, {
			requestId,
			method: patch.method ?? "GET",
			url: patch.url ?? "",
			timestamp: patch.timestamp ?? new Date().toISOString(),
			...patch,
		});
	}
}

class RelayConnection {
	private ws: WebSocket | null = null;
	private connectingPromise: Promise<void> | null = null;
	private pending = new Map<
		string,
		{ resolve: (v: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
	>();
	readonly tabs = new Map<number, TabState>();
	private claimLocks = new Map<number, Promise<TabState>>();

	constructor(
		public relay: RelayInfo,
		private readonly idleTimeoutMs: number,
		private readonly onTabLost: (tabId: number) => void,
	) {}

	updateRelay(next: RelayInfo): boolean {
		const changedEndpoint = this.relay.baseUrl !== next.baseUrl || this.relay.token !== next.token;
		this.relay = next;
		return changedEndpoint;
	}

	private async ensureConnected(): Promise<void> {
		if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
		if (this.connectingPromise) return this.connectingPromise;

		this.connectingPromise = (async () => {
			if (this.relay.paused) {
				throw new Error(
					`Chrome Agent Pilot (${this.relay.profile}) is paused in the Chrome extension popup. Unpause it to resume automation.`,
				);
			}
			await new Promise<void>((resolve, reject) => {
				const ws = new WebSocket(this.relay.wsUrl, {
					headers: { Authorization: `Bearer ${this.relay.token}` },
				} as unknown as string[]);

				let settled = false;
				const timer = setTimeout(() => {
					if (settled) return;
					settled = true;
					try {
						ws.close();
					} catch {}
					reject(new Error(`Timed out connecting to Chrome Agent Pilot relay at ${this.relay.wsUrl}`));
				}, 5_000);

				ws.addEventListener("open", () => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					this.ws = ws;
					resolve();
				});

				ws.addEventListener("message", (ev) => {
					const raw = typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer);
					this.handleWsMessage(raw);
				});

				ws.addEventListener("error", () => {
					if (!settled) {
						settled = true;
						clearTimeout(timer);
						reject(new Error(`Failed connecting to Chrome Agent Pilot relay at ${this.relay.wsUrl}`));
						return;
					}
					this.handleDisconnect("WebSocket error");
				});

				ws.addEventListener("close", (ev) => {
					if (!settled) {
						settled = true;
						clearTimeout(timer);
						reject(new Error(`Chrome Agent Pilot relay closed connection (code=${ev.code})`));
						return;
					}
					this.handleDisconnect(`WebSocket closed (code=${ev.code})`);
				});
			});
		})();

		try {
			await this.connectingPromise;
		} finally {
			this.connectingPromise = null;
		}
	}

	private handleWsMessage(raw: string): void {
		let msg: Record<string, unknown>;
		try {
			msg = JSON.parse(raw) as Record<string, unknown>;
		} catch {
			return;
		}

		if (typeof msg.id === "string") {
			const entry = this.pending.get(msg.id);
			if (!entry) return;
			this.pending.delete(msg.id);
			clearTimeout(entry.timer);
			if (msg.error) {
				entry.reject(new Error(String(msg.error)));
			} else {
				entry.resolve(msg.result);
			}
			return;
		}

		const type = typeof msg.type === "string" ? msg.type : "";
		if (type === "cdpEvent") {
			const tabId = Number(msg.tabId);
			const tab = this.tabs.get(tabId);
			if (tab && typeof msg.method === "string") {
				tab.handleCdpEvent(msg.method, (msg.params as Record<string, unknown>) ?? {});
			}
			return;
		}
		if (type === "tabDetached" || type === "tabClosed") {
			const tabId = Number(msg.tabId);
			const tab = this.tabs.get(tabId);
			if (tab) {
				this.tabs.delete(tabId);
				tab.dispose();
			}
			if (type === "tabClosed") this.onTabLost(tabId);
			return;
		}
		if (type === "pausedChanged") {
			this.relay.paused = Boolean(msg.paused);
			if (this.relay.paused) {
				for (const tab of this.tabs.values()) tab.dispose();
				this.tabs.clear();
			}
			return;
		}
		if (type === "profileUpdated") {
			if (typeof msg.profileName === "string" && msg.profileName.trim()) {
				this.relay.profileName = msg.profileName.trim();
			}
		}
	}

	private handleDisconnect(reason: string): void {
		this.ws = null;
		for (const [, entry] of this.pending) {
			clearTimeout(entry.timer);
			entry.reject(new Error(`Chrome Agent Pilot relay disconnected: ${reason}`));
		}
		this.pending.clear();
		for (const tab of this.tabs.values()) {
			tab.dispose();
		}
		this.tabs.clear();
	}

	async request<T = Record<string, unknown>>(
		action: string,
		params: Record<string, unknown> = {},
		timeoutMs = RPC_TIMEOUT_MS,
	): Promise<T> {
		await this.ensureConnected();
		const ws = this.ws;
		if (!ws || ws.readyState !== WebSocket.OPEN) {
			throw new Error("Chrome Agent Pilot relay WebSocket is not open.");
		}
		const id = crypto.randomUUID();
		return await new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`Relay action "${action}" timed out after ${timeoutMs}ms.`));
			}, timeoutMs);
			this.pending.set(id, {
				resolve: (v) => resolve(v as T),
				reject,
				timer,
			});
			try {
				ws.send(JSON.stringify({ id, action, params }));
			} catch (err) {
				this.pending.delete(id);
				clearTimeout(timer);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	async httpGet<T = Record<string, unknown>>(pathname: string): Promise<T> {
		const res = await fetch(`${this.relay.baseUrl}${pathname}`, {
			headers: { Authorization: `Bearer ${this.relay.token}` },
			signal: AbortSignal.timeout(PROBE_TIMEOUT_MS + 3_000),
		});
		const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
		if (!res.ok) {
			throw new Error(typeof body.error === "string" ? body.error : `Relay HTTP ${res.status} on ${pathname}`);
		}
		return body as T;
	}

	async httpPost<T = Record<string, unknown>>(pathname: string, payload: Record<string, unknown>): Promise<T> {
		const res = await fetch(`${this.relay.baseUrl}${pathname}`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${this.relay.token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(PROBE_TIMEOUT_MS + 5_000),
		});
		const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
		if (!res.ok) {
			throw new Error(typeof body.error === "string" ? body.error : `Relay HTTP ${res.status} on ${pathname}`);
		}
		return body as T;
	}

	async cdp(
		tabId: number,
		method: string,
		params: Record<string, unknown> = {},
		timeoutMs = RPC_TIMEOUT_MS,
	): Promise<Record<string, unknown>> {
		const tab = this.tabs.get(tabId);
		tab?.touch();
		return await this.request<Record<string, unknown>>("cdp", { tabId, method, params }, timeoutMs);
	}

	private async enableDomains(tabId: number): Promise<void> {
		await this.cdp(tabId, "Page.enable");
		await this.cdp(tabId, "Runtime.enable");
		await Promise.allSettled([
			this.cdp(tabId, "Network.enable"),
			this.cdp(tabId, "Log.enable"),
			// Background tabs are "hidden": Chrome drops synthetic input to them and pauses
			// requestAnimationFrame, so clicks/keys silently no-op and SPAs never re-render.
			// Focus emulation makes the page behave as visible + focused without activating
			// the tab, so the user's foreground tab is left alone.
			this.cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }),
		]);
	}

	private getOrCreateTabState(tabId: number): TabState {
		let state = this.tabs.get(tabId);
		if (!state) {
			state = new TabState(tabId, this.idleTimeoutMs, (id) => {
				void this.releaseTabs([id]);
			});
			this.tabs.set(tabId, state);
		}
		state.touch();
		return state;
	}

	async ensureTab(tabId: number): Promise<TabState> {
		const existing = this.tabs.get(tabId);
		if (existing && this.ws?.readyState === WebSocket.OPEN) {
			existing.touch();
			return existing;
		}
		const pending = this.claimLocks.get(tabId);
		if (pending) return await pending;

		const promise = (async () => {
			await this.request("claimTab", { tabId });
			const state = this.getOrCreateTabState(tabId);
			await this.enableDomains(tabId);
			return state;
		})();

		this.claimLocks.set(tabId, promise);
		try {
			return await promise;
		} finally {
			if (this.claimLocks.get(tabId) === promise) {
				this.claimLocks.delete(tabId);
			}
		}
	}

	async openTab(opts: {
		url?: string;
		background?: boolean;
		windowId?: number;
		groupName?: string;
		groupColor?: string;
		waitMs?: number;
	}): Promise<{
		state: TabState;
		title: string;
		url: string;
		groupId: number | null;
		groupName: string | null;
		groupColor: string | null;
	}> {
		const created = await this.request<{
			tabId: number;
			title?: string;
			url?: string;
			groupId?: number | null;
			groupName?: string | null;
			groupColor?: string | null;
		}>("openTab", {
			url: opts.url ?? "about:blank",
			background: opts.background ?? true,
			...(opts.windowId !== undefined ? { windowId: opts.windowId } : {}),
			...(opts.groupName !== undefined ? { groupName: opts.groupName } : {}),
			...(opts.groupColor !== undefined ? { groupColor: opts.groupColor } : {}),
		});
		const tabId = Number(created.tabId);
		const state = this.getOrCreateTabState(tabId);
		await this.enableDomains(tabId);
		const targetUrl = opts.url?.trim() || "about:blank";
		if (targetUrl !== "about:blank") {
			await waitForReadyState(this, tabId, opts.waitMs ?? 8_000, true);
		}
		const info = await getPageInfo(this, tabId);
		return {
			state,
			title: info.title,
			url: info.url,
			groupId: typeof created.groupId === "number" ? created.groupId : null,
			groupName: typeof created.groupName === "string" ? created.groupName : null,
			groupColor: typeof created.groupColor === "string" ? created.groupColor : null,
		};
	}

	async releaseTabs(tabIds?: number[], keepGroup?: boolean): Promise<number[]> {
		if (!tabIds || tabIds.length === 0) {
			const allIds = [...this.tabs.keys()];
			for (const tab of this.tabs.values()) tab.dispose();
			this.tabs.clear();
			if (this.ws?.readyState === WebSocket.OPEN) {
				try {
					await this.request("releaseAll", {
						...(keepGroup !== undefined ? { keepGroup } : {}),
					});
				} catch {}
			}
			return allIds;
		}

		const released: number[] = [];
		await Promise.all(
			tabIds.map(async (tabId) => {
				const tab = this.tabs.get(tabId);
				if (tab) {
					this.tabs.delete(tabId);
					tab.dispose();
				}
				if (this.ws?.readyState === WebSocket.OPEN) {
					try {
						await this.request("releaseTab", {
							tabId,
							...(keepGroup !== undefined ? { keepGroup } : {}),
						});
					} catch {}
				}
				released.push(tabId);
			}),
		);
		return released;
	}

	async closeTabs(tabIds: number[]): Promise<number[]> {
		const closed: number[] = [];
		await Promise.all(
			tabIds.map(async (tabId) => {
				const tab = this.tabs.get(tabId);
				if (tab) {
					this.tabs.delete(tabId);
					tab.dispose();
				}
				this.onTabLost(tabId);
				await this.request("closeTab", { tabId });
				closed.push(tabId);
			}),
		);
		return closed;
	}

	close(): void {
		for (const tab of this.tabs.values()) tab.dispose();
		this.tabs.clear();
		for (const [, entry] of this.pending) {
			clearTimeout(entry.timer);
			entry.reject(new Error("MCP server shutting down"));
		}
		this.pending.clear();
		if (this.ws) {
			try {
				this.ws.close();
			} catch {}
			this.ws = null;
		}
	}
}

// ---------------------------------------------------------------------------
// Multi-Profile Connection Manager
// ---------------------------------------------------------------------------

class ProfileManager {
	readonly connections = new Map<string, RelayConnection>();
	readonly tabOwners = new Map<number, string>();
	private readonly idleTimeoutMs: number;

	constructor(private readonly options: ChromeAgentPilotCoreOptions) {
		this.idleTimeoutMs = resolveIdleTimeoutMs(options.idleTimeoutMs);
	}

	getOrCreateConnection(relay: RelayInfo): RelayConnection {
		const existing = this.connections.get(relay.relayKey);
		if (existing) {
			if (existing.updateRelay(relay)) {
				existing.close();
				const fresh = new RelayConnection(relay, this.idleTimeoutMs, (tabId) => {
					this.tabOwners.delete(tabId);
				});
				this.connections.set(relay.relayKey, fresh);
				return fresh;
			}
			return existing;
		}
		const conn = new RelayConnection(relay, this.idleTimeoutMs, (tabId) => {
			this.tabOwners.delete(tabId);
		});
		this.connections.set(relay.relayKey, conn);
		return conn;
	}

	async getConnectedRelays(): Promise<RelayInfo[]> {
		const relays = await discoverLiveRelays(this.options);
		if (relays.length === 0) {
			throw new Error(
				"No live Chrome Agent Pilot relay found. Make sure Chrome is running with the Chrome Agent Pilot extension enabled and connected.",
			);
		}
		const connected = relays.filter((r) => r.extensionConnected);
		if (connected.length === 0) {
			throw new Error(
				"Chrome Agent Pilot relay is running, but no Chrome extension is connected yet. Check the Chrome Agent Pilot extension popup in Chrome.",
			);
		}
		return connected;
	}

	async resolveRelayByProfile(profile?: string): Promise<RelayInfo> {
		const connected = await this.getConnectedRelays();
		if (profile && profile.trim()) {
			const needle = profile.trim().toLowerCase();
			const match =
				connected.find((r) => r.profile.toLowerCase() === needle) ??
				connected.find((r) => r.profileName.toLowerCase() === needle) ??
				connected.find((r) => r.profileId.toLowerCase() === needle);
			if (!match) {
				const names = connected.map((r) => `"${r.profile}"`).join(", ");
				throw new Error(`Chrome profile "${profile}" not found. Available profiles: ${names}`);
			}
			return match;
		}
		return connected.find((r) => !r.paused) ?? connected[0];
	}

	async resolveConnectionByProfile(profile?: string): Promise<RelayConnection> {
		const relay = await this.resolveRelayByProfile(profile);
		return this.getOrCreateConnection(relay);
	}

	async resolveConnectionForTab(tabId: number, profile?: string): Promise<RelayConnection> {
		if (profile && profile.trim()) {
			const conn = await this.resolveConnectionByProfile(profile);
			this.tabOwners.set(tabId, conn.relay.relayKey);
			return conn;
		}

		const connected = await this.getConnectedRelays();
		const cachedOwner = this.tabOwners.get(tabId);
		if (cachedOwner) {
			const ownerRelay = connected.find((r) => r.relayKey === cachedOwner);
			if (ownerRelay) {
				return this.getOrCreateConnection(ownerRelay);
			}
			this.tabOwners.delete(tabId);
		}

		// Discover tab ownership across all live profiles in parallel
		let matchedConn: RelayConnection | null = null;
		await Promise.allSettled(
			connected.map(async (relay) => {
				if (relay.paused) return;
				const conn = this.getOrCreateConnection(relay);
				const res = await conn.httpGet<{ tabs?: Array<Record<string, unknown>> }>("/tabs");
				const tabs = Array.isArray(res.tabs) ? res.tabs : [];
				for (const t of tabs) {
					const tid = Number(t.tabId);
					if (Number.isFinite(tid)) {
						this.tabOwners.set(tid, relay.relayKey);
						if (tid === tabId && !matchedConn) {
							matchedConn = conn;
						}
					}
				}
			}),
		);

		if (matchedConn) return matchedConn;
		throw new Error(
			`Tab ${tabId} was not found in any active Chrome profile. Call list_tabs to refresh tab IDs.`,
		);
	}

	close(): void {
		for (const conn of this.connections.values()) {
			conn.close();
		}
		this.connections.clear();
		this.tabOwners.clear();
	}
}

// ---------------------------------------------------------------------------
// Page & Input Helpers
// ---------------------------------------------------------------------------

async function evalValue<T = unknown>(conn: RelayConnection, tabId: number, expression: string): Promise<T> {
	const res = await conn.cdp(tabId, "Runtime.evaluate", {
		expression,
		awaitPromise: true,
		returnByValue: true,
	});
	const details = res.exceptionDetails as Record<string, unknown> | undefined;
	if (details) {
		const ex = (details.exception as Record<string, unknown>) ?? {};
		const text =
			typeof ex.description === "string"
				? ex.description
				: typeof details.text === "string"
					? details.text
					: "JavaScript evaluation failed";
		throw new Error(text);
	}
	const result = (res.result as Record<string, unknown>) ?? {};
	return result.value as T;
}

async function waitForReadyState(
	conn: RelayConnection,
	tabId: number,
	timeoutMs: number,
	waitForNonBlank = false,
): Promise<void> {
	const deadline = Date.now() + Math.max(200, timeoutMs);
	while (Date.now() < deadline) {
		try {
			const page = await evalValue<{ state: string; href: string }>(
				conn,
				tabId,
				`({ state: document.readyState, href: location.href })`,
			);
			if (page && page.state === "complete" && (!waitForNonBlank || (page.href && page.href !== "about:blank"))) {
				return;
			}
		} catch {
			// Mid-navigation; retry shortly.
		}
		await Bun.sleep(150);
	}
}

async function getPageInfo(conn: RelayConnection, tabId: number): Promise<{ title: string; url: string }> {
	const info = await evalValue<{ title: string; url: string }>(
		conn,
		tabId,
		`({ title: document.title || "", url: location.href || "" })`,
	);
	return info ?? { title: "", url: "" };
}

interface ResolvedTargetPoint {
	x: number;
	y: number;
	tag: string;
	isContentEditable: boolean;
}

async function resolveElementCenter(
	conn: RelayConnection,
	tabId: number,
	ref?: string,
	selector?: string,
): Promise<ResolvedTargetPoint> {
	const expr = `(() => {
		const ref = ${JSON.stringify(ref ?? null)};
		const sel = ${JSON.stringify(selector ?? null)};
		let el = null;
		if (ref) {
			const key = ref.startsWith("@") ? ref : "@" + ref;
			el = window.__chromeAgentPilotRefs?.get(key) ?? null;
			if (!el || !el.isConnected) {
				return { error: "Ref " + key + " is missing or stale. Run snapshot again." };
			}
		} else if (sel) {
			el = document.querySelector(sel);
			if (!el) return { error: "No element matches selector: " + sel };
		} else {
			return { error: "Provide either ref, selector, or coordinates." };
		}
		el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
		const rect = el.getBoundingClientRect();
		if (rect.width <= 0 || rect.height <= 0) {
			return { error: "Target element has zero size or is hidden." };
		}
		return {
			x: rect.left + rect.width / 2,
			y: rect.top + rect.height / 2,
			tag: el.tagName.toLowerCase(),
			isContentEditable: Boolean(el.isContentEditable),
		};
	})()`;

	const res = await evalValue<ResolvedTargetPoint & { error?: string }>(conn, tabId, expr);
	if (res?.error) throw new Error(res.error);
	return res;
}

const KEY_DEFS: Record<string, { key: string; code: string; vk: number; text?: string }> = {
	Enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
	Escape: { key: "Escape", code: "Escape", vk: 27 },
	Tab: { key: "Tab", code: "Tab", vk: 9 },
	Backspace: { key: "Backspace", code: "Backspace", vk: 8 },
	Delete: { key: "Delete", code: "Delete", vk: 46 },
	Space: { key: " ", code: "Space", vk: 32, text: " " },
	" ": { key: " ", code: "Space", vk: 32, text: " " },
	ArrowUp: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
	ArrowDown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
	ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
	ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
	Home: { key: "Home", code: "Home", vk: 36 },
	End: { key: "End", code: "End", vk: 35 },
	PageUp: { key: "PageUp", code: "PageUp", vk: 33 },
	PageDown: { key: "PageDown", code: "PageDown", vk: 34 },
};

function modifierBitmask(modifiers?: string[]): number {
	if (!modifiers?.length) return 0;
	let mask = 0;
	for (const mod of modifiers) {
		switch (mod.toLowerCase()) {
			case "alt":
			case "option":
				mask |= 1;
				break;
			case "ctrl":
			case "control":
				mask |= 2;
				break;
			case "meta":
			case "cmd":
			case "command":
				mask |= 4;
				break;
			case "shift":
				mask |= 8;
				break;
		}
	}
	return mask;
}

function keyDefinition(rawKey: string): { key: string; code: string; vk: number; text?: string } {
	if (KEY_DEFS[rawKey]) return KEY_DEFS[rawKey];
	if (rawKey.length === 1) {
		const upper = rawKey.toUpperCase();
		const charCode = upper.charCodeAt(0);
		const isLetter = charCode >= 65 && charCode <= 90;
		const isDigit = charCode >= 48 && charCode <= 57;
		return {
			key: rawKey,
			code: isLetter ? `Key${upper}` : isDigit ? `Digit${upper}` : rawKey,
			vk: charCode,
			text: rawKey,
		};
	}
	return { key: rawKey, code: rawKey, vk: 0 };
}

/** Whether the *browser* (not this server, which may be remote) runs on macOS. */
function isMacBrowser(conn: RelayConnection): boolean {
	return /Macintosh|Mac OS X/.test(conn.relay.browser ?? "");
}

// On macOS, Cmd-shortcuts sent via CDP fire keydown but do not run the native editing
// command, so Cmd+A doesn't select all, Cmd+C doesn't copy, etc. Pass them explicitly.
const MAC_EDIT_COMMANDS: Record<string, string> = { a: "selectAll", c: "copy", x: "cut", v: "paste", z: "undo" };

function macEditCommand(key: string, mask: number): string | undefined {
	if ((mask & 4) === 0 || (mask & (1 | 2)) !== 0) return undefined; // Meta, without Alt/Ctrl
	const k = key.toLowerCase();
	if (k === "z" && (mask & 8) !== 0) return "redo";
	if ((mask & 8) !== 0) return undefined;
	return MAC_EDIT_COMMANDS[k];
}

async function dispatchKey(
	conn: RelayConnection,
	tabId: number,
	rawKey: string,
	modifiers?: string[],
): Promise<void> {
	const def = keyDefinition(rawKey);
	const mask = modifierBitmask(modifiers);
	const hasCommandMod = (mask & (1 | 2 | 4)) !== 0;
	const editCommand = isMacBrowser(conn) ? macEditCommand(def.key, mask) : undefined;

	await conn.cdp(tabId, "Input.dispatchKeyEvent", {
		type: "rawKeyDown",
		key: def.key,
		code: def.code,
		windowsVirtualKeyCode: def.vk,
		nativeVirtualKeyCode: def.vk,
		modifiers: mask,
		...(def.text && !hasCommandMod ? { text: def.text, unmodifiedText: def.text } : {}),
		...(editCommand ? { commands: [editCommand] } : {}),
	});

	if (def.text && !hasCommandMod && def.key !== "Enter") {
		await conn.cdp(tabId, "Input.dispatchKeyEvent", {
			type: "char",
			text: def.text,
			unmodifiedText: def.text,
			key: def.key,
			code: def.code,
			windowsVirtualKeyCode: def.vk,
			modifiers: mask,
		});
	}

	await conn.cdp(tabId, "Input.dispatchKeyEvent", {
		type: "keyUp",
		key: def.key,
		code: def.code,
		windowsVirtualKeyCode: def.vk,
		nativeVirtualKeyCode: def.vk,
		modifiers: mask,
	});
}

/**
 * Input sent to a hidden page is silently dropped by Chrome. Focus emulation (set on attach)
 * normally prevents that; if the page still reports hidden (e.g. emulation unsupported),
 * retry once, then fail loudly instead of reporting a click/keypress that never happened.
 */
async function assertTabInteractable(conn: RelayConnection, tabId: number): Promise<void> {
	const visibility = () => evalValue<string>(conn, tabId, "document.visibilityState");
	if ((await visibility()) !== "hidden") return;
	await conn.cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
	if ((await visibility()) !== "hidden") return;
	throw new Error(
		`Tab ${tabId} is hidden and Chrome is not delivering input to it. Call activate_tab first, then retry.`,
	);
}

async function dispatchClickAt(
	conn: RelayConnection,
	tabId: number,
	x: number,
	y: number,
	button: "left" | "right" | "middle" = "left",
	clickCount = 1,
): Promise<void> {
	await conn.cdp(tabId, "Input.dispatchMouseEvent", {
		type: "mouseMoved",
		x,
		y,
		button: "none",
	});
	for (let i = 1; i <= clickCount; i++) {
		await conn.cdp(tabId, "Input.dispatchMouseEvent", {
			type: "mousePressed",
			x,
			y,
			button,
			clickCount: i,
		});
		await conn.cdp(tabId, "Input.dispatchMouseEvent", {
			type: "mouseReleased",
			x,
			y,
			button,
			clickCount: i,
		});
	}
}

// ---------------------------------------------------------------------------
// Argument Parsing Helpers
// ---------------------------------------------------------------------------

function textResult(data: unknown): ToolResult {
	const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
	return { content: [{ type: "text", text }] };
}

function parseTabId(v: unknown, name = "tabId"): number {
	if (typeof v === "number" && Number.isFinite(v)) return v;
	if (typeof v === "string" && v.trim() !== "") {
		const n = Number(v.trim());
		if (Number.isFinite(n)) return n;
	}
	throw new Error(`Parameter "${name}" must be a valid tabId (number or numeric string).`);
}

function parseOptionalTabIds(args: Record<string, unknown>): number[] | undefined {
	const list: number[] = [];
	if (args.tabId !== undefined && args.tabId !== null && String(args.tabId).trim() !== "") {
		list.push(parseTabId(args.tabId, "tabId"));
	}
	if (Array.isArray(args.tabIds)) {
		for (const item of args.tabIds) {
			list.push(parseTabId(item, "tabIds[]"));
		}
	}
	return list.length > 0 ? [...new Set(list)] : undefined;
}

function asString(v: unknown, name: string): string {
	if (typeof v !== "string" || !v.trim()) {
		throw new Error(`Parameter "${name}" must be a non-empty string.`);
	}
	return v;
}

function asOptString(v: unknown): string | undefined {
	return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

function asOptRawString(v: unknown): string | undefined {
	return typeof v === "string" && v.length > 0 ? v : undefined;
}

function asOptNumber(v: unknown): number | undefined {
	return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function asOptBoolean(v: unknown): boolean | undefined {
	return typeof v === "boolean" ? v : undefined;
}

const TAB_ID_SCHEMA = {
	oneOf: [{ type: "string" }, { type: "number" }],
	description: "Numeric Chrome tabId (string or number) from list_tabs or open_tab.",
};

const PROFILE_SCHEMA = {
	type: "string",
	description: "Optional Chrome profile name (e.g. 'Work', 'Personal') or profileId from list_profiles.",
};

const GROUP_COLORS = ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"] as const;

// ---------------------------------------------------------------------------
// Tool Definitions (19 tools)
// ---------------------------------------------------------------------------

export const TOOLS = [
	{
		name: "list_profiles",
		description:
			"List all connected Chrome profiles (name, profileId, paused state, attached count). Read-only.",
		inputSchema: { type: "object", properties: {} },
	},
	{
		name: "list_tabs",
		description:
			"List open Chrome tabs and existing tab groups across connected Chrome profiles (or one named profile). Read-only: does not attach Chrome's debugger.",
		inputSchema: {
			type: "object",
			properties: {
				profile: PROFILE_SCHEMA,
			},
		},
	},
	{
		name: "open_tab",
		description:
			"Open a new Chrome tab in the target profile, place it in an intelligent named tab group, and attach to it. Supports parallel calls.",
		inputSchema: {
			type: "object",
			properties: {
				url: { type: "string", description: "URL to open (default: about:blank)." },
				background: { type: "boolean", description: "Open in background without stealing focus (default: true)." },
				windowId: { type: "number", description: "Optional Chrome windowId to open the tab in." },
				profile: PROFILE_SCHEMA,
				groupName: {
					type: "string",
					description: "Short task-specific tab group label (e.g. 'AI News', 'Docs', 'Local Dev'). Auto-inferred from URL if omitted.",
				},
				groupColor: {
					type: "string",
					enum: [...GROUP_COLORS],
					description: "Optional Chrome tab group color.",
				},
				waitMs: { type: "number", description: "Max ms to wait for initial load (default: 8000)." },
			},
		},
	},
	{
		name: "navigate",
		description: "Navigate a Chrome tab (goto URL, back, forward, or reload).",
		inputSchema: {
			type: "object",
			required: ["tabId"],
			properties: {
				tabId: TAB_ID_SCHEMA,
				profile: PROFILE_SCHEMA,
				url: { type: "string", description: "Destination URL (required for action=goto)." },
				action: {
					type: "string",
					enum: ["goto", "back", "forward", "reload"],
					description: "Navigation action (default: goto).",
				},
				timeoutMs: { type: "number", description: "Load wait timeout in ms (default: 15000)." },
			},
		},
	},
	{
		name: "activate_tab",
		description: "Bring a Chrome tab to the foreground without requiring debugger attachment.",
		inputSchema: {
			type: "object",
			required: ["tabId"],
			properties: {
				tabId: TAB_ID_SCHEMA,
				profile: PROFILE_SCHEMA,
			},
		},
	},
	{
		name: "close_tab",
		description: "Close one or more Chrome tabs and release their debugger attachments.",
		inputSchema: {
			type: "object",
			properties: {
				tabId: TAB_ID_SCHEMA,
				tabIds: {
					type: "array",
					items: { oneOf: [{ type: "string" }, { type: "number" }] },
					description: "Optional list of tabIds to close concurrently.",
				},
				profile: PROFILE_SCHEMA,
			},
		},
	},
	{
		name: "release_tab",
		description:
			"Detach debugger from specified tab(s) (or all claimed tabs if omitted), removing Chrome's debugging infobar. Keeps named groups on Pilot-created tabs by default and ungroups pre-existing ungrouped tabs (override with keepGroup).",
		inputSchema: {
			type: "object",
			properties: {
				tabId: TAB_ID_SCHEMA,
				tabIds: {
					type: "array",
					items: { oneOf: [{ type: "string" }, { type: "number" }] },
					description: "Optional list of tabIds to release concurrently.",
				},
				profile: PROFILE_SCHEMA,
				keepGroup: {
					type: "boolean",
					description: "Optional override: true keeps the tab group on release, false ungroups it.",
				},
			},
		},
	},
	{
		name: "group_tabs",
		description:
			"Organize, rename, recolor, collapse/expand, or ungroup Chrome tabs into named tab groups without attaching Chrome's debugger.",
		inputSchema: {
			type: "object",
			properties: {
				tabId: TAB_ID_SCHEMA,
				tabIds: {
					type: "array",
					items: { oneOf: [{ type: "string" }, { type: "number" }] },
					description: "Tab IDs to group or ungroup.",
				},
				profile: PROFILE_SCHEMA,
				groupName: {
					type: "string",
					description: "Name for the tab group (auto-inferred from tab URL if omitted).",
				},
				groupColor: {
					type: "string",
					enum: [...GROUP_COLORS],
					description: "Chrome tab group color.",
				},
				collapsed: {
					type: "boolean",
					description: "Collapse (true) or expand (false) the group.",
				},
				ungroup: {
					type: "boolean",
					description: "Set true to remove the specified tabs from their tab group.",
				},
			},
		},
	},
	{
		name: "snapshot",
		description:
			"Inspect a Chrome tab's title, URL, interactive element refs (@1, @2, ...), and visible page text.",
		inputSchema: {
			type: "object",
			required: ["tabId"],
			properties: {
				tabId: TAB_ID_SCHEMA,
				profile: PROFILE_SCHEMA,
				selector: { type: "string", description: "Optional CSS selector to scope the snapshot." },
				interactiveOnly: { type: "boolean", description: "Omit visible body text and return only interactive refs." },
				maxChars: { type: "number", description: "Max visible text characters to include (default: 12000)." },
			},
		},
	},
	{
		name: "screenshot",
		description: "Capture a screenshot of a Chrome tab as PNG or JPEG.",
		inputSchema: {
			type: "object",
			required: ["tabId"],
			properties: {
				tabId: TAB_ID_SCHEMA,
				profile: PROFILE_SCHEMA,
				fullPage: { type: "boolean", description: "Capture beyond the viewport (default: false)." },
				format: { type: "string", enum: ["png", "jpeg"], description: "Image format (default: png)." },
				quality: { type: "number", description: "JPEG quality 0-100." },
				filePath: { type: "string", description: "Optional file path to save the image bytes." },
			},
		},
	},
	{
		name: "click",
		description: "Click an element by snapshot @ref, CSS selector, or viewport coordinates (x, y).",
		inputSchema: {
			type: "object",
			required: ["tabId"],
			properties: {
				tabId: TAB_ID_SCHEMA,
				profile: PROFILE_SCHEMA,
				ref: { type: "string", description: "Element ref from snapshot, e.g. @1." },
				selector: { type: "string", description: "CSS selector." },
				x: { type: "number", description: "Viewport X coordinate." },
				y: { type: "number", description: "Viewport Y coordinate." },
				button: { type: "string", enum: ["left", "right", "middle"], description: "Mouse button (default: left)." },
				clickCount: { type: "number", description: "Click count (default: 1; use 2 for double-click)." },
			},
		},
	},
	{
		name: "fill",
		description: "Focus an input, textarea, or contenteditable element and insert text.",
		inputSchema: {
			type: "object",
			required: ["tabId", "text"],
			properties: {
				tabId: TAB_ID_SCHEMA,
				profile: PROFILE_SCHEMA,
				text: { type: "string", description: "Text to insert." },
				ref: { type: "string", description: "Element ref from snapshot, e.g. @3." },
				selector: { type: "string", description: "CSS selector." },
				clear: { type: "boolean", description: "Clear existing content before typing (default: true)." },
				submit: { type: "boolean", description: "Press Enter after inserting text (default: false)." },
			},
		},
	},
	{
		name: "press_key",
		description: "Send a keyboard key press with optional modifier keys.",
		inputSchema: {
			type: "object",
			required: ["tabId", "key"],
			properties: {
				tabId: TAB_ID_SCHEMA,
				profile: PROFILE_SCHEMA,
				key: { type: "string", description: "Key name (e.g. Enter, Escape, Tab, ArrowDown, a)." },
				modifiers: {
					type: "array",
					items: { type: "string" },
					description: "Optional modifiers: Alt, Ctrl, Meta, Shift.",
				},
			},
		},
	},
	{
		name: "scroll",
		description: "Scroll the page window or a specific scrollable container.",
		inputSchema: {
			type: "object",
			required: ["tabId"],
			properties: {
				tabId: TAB_ID_SCHEMA,
				profile: PROFILE_SCHEMA,
				direction: { type: "string", enum: ["down", "up", "left", "right"], description: "Scroll direction (default: down)." },
				amount: { type: "number", description: "Pixels to scroll (default: 600)." },
				to: { type: "string", enum: ["top", "bottom"], description: "Jump directly to top or bottom." },
				selector: { type: "string", description: "Optional CSS selector for a scrollable element." },
			},
		},
	},
	{
		name: "wait_for",
		description:
			"Wait for a selector, visible text, URL pattern, or page load state on a tab before continuing.",
		inputSchema: {
			type: "object",
			required: ["tabId"],
			properties: {
				tabId: TAB_ID_SCHEMA,
				profile: PROFILE_SCHEMA,
				selector: { type: "string", description: "CSS selector to wait for." },
				text: { type: "string", description: "Text substring to wait for in page text." },
				urlPattern: { type: "string", description: "Regex pattern to match against location.href." },
				state: {
					type: "string",
					enum: ["visible", "attached", "load"],
					description: "Condition mode (default: visible when selector given, else load).",
				},
				timeoutMs: { type: "number", description: "Max ms to wait (default: 10000)." },
			},
		},
	},
	{
		name: "evaluate",
		description: "Evaluate a JavaScript expression in the page context and return its serialized value.",
		inputSchema: {
			type: "object",
			required: ["tabId", "expression"],
			properties: {
				tabId: TAB_ID_SCHEMA,
				profile: PROFILE_SCHEMA,
				expression: { type: "string", description: "JavaScript expression to evaluate." },
			},
		},
	},
	{
		name: "console_messages",
		description: "Return captured console messages from a tab.",
		inputSchema: {
			type: "object",
			required: ["tabId"],
			properties: {
				tabId: TAB_ID_SCHEMA,
				profile: PROFILE_SCHEMA,
				pattern: { type: "string", description: "Optional regex filter (case-insensitive)." },
				limit: { type: "number", description: "Max entries to return (default: 50)." },
				clear: { type: "boolean", description: "Clear stored console messages after reading." },
			},
		},
	},
	{
		name: "network_requests",
		description: "Return captured network requests and responses from a tab.",
		inputSchema: {
			type: "object",
			required: ["tabId"],
			properties: {
				tabId: TAB_ID_SCHEMA,
				profile: PROFILE_SCHEMA,
				pattern: { type: "string", description: "Optional regex filter matching URL, method, or status." },
				limit: { type: "number", description: "Max entries to return (default: 50)." },
				clear: { type: "boolean", description: "Clear stored network requests after reading." },
			},
		},
	},
	{
		name: "handle_dialog",
		description: "Accept or dismiss a JavaScript alert/confirm/prompt dialog on a tab.",
		inputSchema: {
			type: "object",
			required: ["tabId", "accept"],
			properties: {
				tabId: TAB_ID_SCHEMA,
				profile: PROFILE_SCHEMA,
				accept: { type: "boolean", description: "True to accept/OK, false to dismiss/Cancel." },
				promptText: { type: "string", description: "Optional text to enter for prompt dialogs." },
			},
		},
	},
];

// ---------------------------------------------------------------------------
// Core Factory
// ---------------------------------------------------------------------------

export function createChromeAgentPilotCore(options: ChromeAgentPilotCoreOptions = {}) {
	const manager = new ProfileManager(options);

	async function handleToolCall(name: string, args: Record<string, unknown>): Promise<ToolResult> {
		switch (name) {
			case "list_profiles": {
				const relays = await manager.getConnectedRelays();
				return textResult({
					count: relays.length,
					profiles: relays.map((r) => ({
						profile: r.profile,
						profileName: r.profileName,
						profileId: r.profileId,
						port: r.port,
						paused: r.paused,
						attachedCount: r.attachedCount,
						browser: r.browser,
					})),
				});
			}

			case "list_tabs": {
				const requestedProfile = asOptString(args.profile);
				const relays = requestedProfile
					? [await manager.resolveRelayByProfile(requestedProfile)]
					: await manager.getConnectedRelays();

				const allTabs: Array<Record<string, unknown>> = [];
				const allGroups: Array<Record<string, unknown>> = [];
				const pausedProfiles: string[] = [];
				const errors: Array<{ profile: string; error: string }> = [];

				await Promise.all(
					relays.map(async (relay) => {
						if (relay.paused) {
							pausedProfiles.push(relay.profile);
							return;
						}
						const conn = manager.getOrCreateConnection(relay);
						try {
							const res = await conn.httpGet<{
								tabs?: Array<Record<string, unknown>>;
								groups?: Array<Record<string, unknown>>;
							}>("/tabs");
							const rawTabs = Array.isArray(res.tabs) ? res.tabs : [];
							for (const t of rawTabs) {
								const tid = Number(t.tabId);
								if (Number.isFinite(tid)) {
									manager.tabOwners.set(tid, relay.relayKey);
								}
								allTabs.push({
									...t,
									profile: relay.profile,
									tabId: String(t.tabId),
									claimedBySession: conn.tabs.has(tid),
								});
							}
							const rawGroups = Array.isArray(res.groups) ? res.groups : [];
							for (const g of rawGroups) {
								allGroups.push({ ...g, profile: relay.profile });
							}
						} catch (err) {
							const msg = err instanceof Error ? err.message : String(err);
							if (/paused/i.test(msg)) pausedProfiles.push(relay.profile);
							else errors.push({ profile: relay.profile, error: msg });
						}
					}),
				);

				if (allTabs.length === 0 && pausedProfiles.length === relays.length) {
					throw new Error(
						`Chrome Agent Pilot is paused in ${pausedProfiles.map((p) => `"${p}"`).join(", ")}. Unpause it in the Chrome extension popup.`,
					);
				}
				if (requestedProfile && errors.length > 0 && allTabs.length === 0) {
					throw new Error(errors[0].error);
				}

				return textResult({
					profiles: relays.map((r) => ({
						profile: r.profile,
						paused: r.paused || pausedProfiles.includes(r.profile),
					})),
					paused: pausedProfiles.length === relays.length,
					count: allTabs.length,
					tabs: allTabs,
					groups: allGroups,
					...(errors.length > 0 ? { errors } : {}),
				});
			}

			case "open_tab": {
				const conn = await manager.resolveConnectionByProfile(asOptString(args.profile));
				const opened = await conn.openTab({
					url: asOptRawString(args.url),
					background: asOptBoolean(args.background) ?? true,
					windowId: asOptNumber(args.windowId),
					groupName: asOptString(args.groupName),
					groupColor: asOptString(args.groupColor),
					waitMs: asOptNumber(args.waitMs),
				});
				manager.tabOwners.set(opened.state.tabId, conn.relay.relayKey);
				return textResult({
					profile: conn.relay.profile,
					tabId: String(opened.state.tabId),
					title: opened.title,
					url: opened.url,
					groupId: opened.groupId,
					groupName: opened.groupName,
					groupColor: opened.groupColor,
				});
			}

			case "navigate": {
				const tabId = parseTabId(args.tabId);
				const conn = await manager.resolveConnectionForTab(tabId, asOptString(args.profile));
				const action = asOptString(args.action) ?? "goto";
				const timeoutMs = asOptNumber(args.timeoutMs) ?? 15_000;
				const state = await conn.ensureTab(tabId);

				const loadWait = state.waitForLoadEvent(timeoutMs);
				if (action === "goto") {
					const url = asString(args.url, "url");
					const navRes = await conn.cdp(tabId, "Page.navigate", { url }, timeoutMs);
					if (typeof navRes.errorText === "string" && navRes.errorText) {
						throw new Error(`Navigation failed: ${navRes.errorText}`);
					}
				} else if (action === "reload") {
					await conn.cdp(tabId, "Page.reload", {}, timeoutMs);
				} else if (action === "back" || action === "forward") {
					const hist = await conn.cdp(tabId, "Page.getNavigationHistory");
					const currentIndex = typeof hist.currentIndex === "number" ? hist.currentIndex : 0;
					const entries = Array.isArray(hist.entries) ? (hist.entries as Array<{ id: number }>) : [];
					const nextIndex = action === "back" ? currentIndex - 1 : currentIndex + 1;
					const entry = entries[nextIndex];
					if (!entry) {
						throw new Error(`Cannot navigate ${action}: no history entry at index ${nextIndex}.`);
					}
					await conn.cdp(tabId, "Page.navigateToHistoryEntry", { entryId: entry.id }, timeoutMs);
				} else {
					throw new Error(`Unsupported navigation action: ${action}`);
				}

				await loadWait;
				await waitForReadyState(conn, tabId, Math.min(timeoutMs, 3_000));
				const info = await getPageInfo(conn, tabId);
				return textResult({ profile: conn.relay.profile, tabId: String(tabId), url: info.url, title: info.title });
			}

			case "activate_tab": {
				const tabId = parseTabId(args.tabId);
				const conn = await manager.resolveConnectionForTab(tabId, asOptString(args.profile));
				await conn.request("activateTab", { tabId });
				return textResult({ profile: conn.relay.profile, tabId: String(tabId), activated: true });
			}

			case "close_tab": {
				const ids = parseOptionalTabIds(args);
				if (!ids || ids.length === 0) {
					throw new Error("Provide tabId or tabIds to close.");
				}
				const profileArg = asOptString(args.profile);
				const byConn = new Map<RelayConnection, number[]>();
				for (const id of ids) {
					const conn = await manager.resolveConnectionForTab(id, profileArg);
					const list = byConn.get(conn) ?? [];
					list.push(id);
					byConn.set(conn, list);
				}
				const closed: string[] = [];
				await Promise.all(
					[...byConn.entries()].map(async ([conn, connIds]) => {
						const res = await conn.closeTabs(connIds);
						for (const id of res) closed.push(String(id));
					}),
				);
				return textResult({ closed });
			}

			case "release_tab": {
				const ids = parseOptionalTabIds(args);
				const profileArg = asOptString(args.profile);
				const keepGroup = asOptBoolean(args.keepGroup);

				if (!ids || ids.length === 0) {
					if (profileArg) {
						const conn = await manager.resolveConnectionByProfile(profileArg);
						const released = await conn.releaseTabs(undefined, keepGroup);
						return textResult({ profile: conn.relay.profile, released: released.map(String) });
					}
					const released: string[] = [];
					await Promise.all(
						[...manager.connections.values()].map(async (conn) => {
							const idsOut = await conn.releaseTabs(undefined, keepGroup);
							for (const id of idsOut) released.push(String(id));
						}),
					);
					return textResult({ released });
				}

				const byConn = new Map<RelayConnection, number[]>();
				for (const id of ids) {
					const conn = await manager.resolveConnectionForTab(id, profileArg);
					const list = byConn.get(conn) ?? [];
					list.push(id);
					byConn.set(conn, list);
				}
				const released: string[] = [];
				await Promise.all(
					[...byConn.entries()].map(async ([conn, connIds]) => {
						const idsOut = await conn.releaseTabs(connIds, keepGroup);
						for (const id of idsOut) released.push(String(id));
					}),
				);
				return textResult({ released });
			}

			case "group_tabs": {
				const ids = parseOptionalTabIds(args);
				if (!ids || ids.length === 0) {
					throw new Error("Provide tabId or tabIds to group/ungroup.");
				}
				const profileArg = asOptString(args.profile);
				const byConn = new Map<RelayConnection, number[]>();
				for (const id of ids) {
					const conn = await manager.resolveConnectionForTab(id, profileArg);
					const list = byConn.get(conn) ?? [];
					list.push(id);
					byConn.set(conn, list);
				}

				const allGroups: Array<Record<string, unknown>> = [];
				const allUngrouped: number[] = [];

				await Promise.all(
					[...byConn.entries()].map(async ([conn, connIds]) => {
						const result = await conn.httpPost<Record<string, unknown>>("/tabs/group", {
							tabIds: connIds,
							...(asOptString(args.groupName) ? { groupName: asOptString(args.groupName) } : {}),
							...(asOptString(args.groupColor) ? { groupColor: asOptString(args.groupColor) } : {}),
							...(asOptBoolean(args.collapsed) !== undefined ? { collapsed: asOptBoolean(args.collapsed) } : {}),
							...(asOptBoolean(args.ungroup) !== undefined ? { ungroup: asOptBoolean(args.ungroup) } : {}),
						});
						if (Array.isArray(result.groups)) {
							for (const g of result.groups) {
								allGroups.push({ ...(g as Record<string, unknown>), profile: conn.relay.profile });
							}
						}
						if (Array.isArray(result.ungrouped)) {
							for (const id of result.ungrouped) allUngrouped.push(Number(id));
						}
					}),
				);

				if (asOptBoolean(args.ungroup) === true) {
					return textResult({ ungrouped: allUngrouped });
				}
				return textResult({ groups: allGroups });
			}

			case "snapshot": {
				const tabId = parseTabId(args.tabId);
				const conn = await manager.resolveConnectionForTab(tabId, asOptString(args.profile));
				const selector = asOptRawString(args.selector);
				const interactiveOnly = asOptBoolean(args.interactiveOnly) ?? false;
				const maxChars = asOptNumber(args.maxChars) ?? 12_000;
				const state = await conn.ensureTab(tabId);

				const data = await evalValue<{
					error?: string;
					title: string;
					url: string;
					elements: string[];
					text?: string;
					truncated?: boolean;
				}>(
					conn,
					tabId,
					`(() => {
						const scopeSel = ${JSON.stringify(selector ?? null)};
						const interactiveOnly = ${JSON.stringify(interactiveOnly)};
						const maxChars = ${JSON.stringify(maxChars)};
						const root = scopeSel ? document.querySelector(scopeSel) : (document.body || document.documentElement);
						if (!root) return { error: "Selector not found: " + scopeSel, title: document.title || "", url: location.href, elements: [] };

						const isVisible = (el) => {
							const style = getComputedStyle(el);
							if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
							const rect = el.getBoundingClientRect();
							return rect.width > 0 && rect.height > 0;
						};

						const query = [
							"a[href]", "button", "input", "textarea", "select",
							"[role='button']", "[role='link']", "[role='textbox']", "[role='tab']",
							"[role='menuitem']", "[role='checkbox']", "[role='radio']", "[role='switch']",
							"[role='combobox']", "[contenteditable='true']", "[contenteditable='']",
							"[tabindex]:not([tabindex='-1'])"
						].join(",");

						const refs = new Map();
						window.__chromeAgentPilotRefs = refs;
						const elements = [];
						const seen = new Set();
						let idx = 1;

						for (const el of root.querySelectorAll(query)) {
							if (seen.has(el) || !isVisible(el)) continue;
							seen.add(el);
							const ref = "@" + (idx++);
							refs.set(ref, el);
							const tag = el.tagName.toLowerCase();
							const role = el.getAttribute("role");
							const label = (
								el.getAttribute("aria-label") ||
								el.getAttribute("title") ||
								el.getAttribute("placeholder") ||
								el.innerText ||
								el.textContent ||
								el.getAttribute("name") ||
								""
							).replace(/\\s+/g, " ").trim().slice(0, 120);
							const attrs = [];
							const type = el.getAttribute("type");
							if (type) attrs.push("type=" + type);
							if ("value" in el && typeof el.value === "string" && el.value.length > 0 && type !== "password") {
								attrs.push("value=" + JSON.stringify(el.value.slice(0, 80)));
							}
							const href = el.getAttribute("href");
							if (href) attrs.push("href=" + href.slice(0, 120));
							if (el.disabled) attrs.push("disabled");
							const kind = role && role !== tag ? tag + "[role=" + role + "]" : tag;
							const attrStr = attrs.length ? " (" + attrs.join(", ") + ")" : "";
							elements.push(ref + " <" + kind + "> " + JSON.stringify(label) + attrStr);
							if (idx > 250) break;
						}

						const out = {
							title: document.title || "",
							url: location.href || "",
							elements,
						};
						if (!interactiveOnly) {
							const rawText = (root.innerText || "").replace(/\\n{3,}/g, "\\n\\n").trim();
							out.truncated = rawText.length > maxChars;
							out.text = out.truncated ? rawText.slice(0, maxChars) + "\\n...[truncated]" : rawText;
						}
						return out;
					})()`,
				);

				if (data?.error) throw new Error(data.error);
				return textResult({
					profile: conn.relay.profile,
					tabId: String(tabId),
					title: data.title,
					url: data.url,
					...(state.pendingDialog ? { pendingDialog: state.pendingDialog } : {}),
					interactiveCount: data.elements.length,
					elements: data.elements,
					...(interactiveOnly ? {} : { text: data.text, truncated: data.truncated }),
				});
			}

			case "screenshot": {
				const tabId = parseTabId(args.tabId);
				const conn = await manager.resolveConnectionForTab(tabId, asOptString(args.profile));
				const fullPage = asOptBoolean(args.fullPage) ?? false;
				const format = asOptString(args.format) === "jpeg" ? "jpeg" : "png";
				const quality = asOptNumber(args.quality);
				const filePath = asOptRawString(args.filePath);
				await conn.ensureTab(tabId);

				const captureParams: Record<string, unknown> = { format };
				if (format === "jpeg" && quality !== undefined) captureParams.quality = quality;
				if (fullPage) captureParams.captureBeyondViewport = true;

				const res = await conn.cdp(tabId, "Page.captureScreenshot", captureParams);
				const data = res.data;
				if (typeof data !== "string" || !data) {
					throw new Error("Page.captureScreenshot returned empty image data.");
				}
				const buf = Buffer.from(data, "base64");
				if (filePath) {
					await fs.mkdir(path.dirname(filePath), { recursive: true });
					await fs.writeFile(filePath, buf);
				}
				return {
					content: [
						{
							type: "image",
							data,
							mimeType: format === "jpeg" ? "image/jpeg" : "image/png",
						},
						{
							type: "text",
							text: JSON.stringify({
								profile: conn.relay.profile,
								tabId: String(tabId),
								format,
								bytes: buf.byteLength,
								...(filePath ? { filePath } : {}),
							}),
						},
					],
				};
			}

			case "click": {
				const tabId = parseTabId(args.tabId);
				const conn = await manager.resolveConnectionForTab(tabId, asOptString(args.profile));
				const ref = asOptRawString(args.ref);
				const selector = asOptRawString(args.selector);
				const buttonArg = asOptString(args.button) ?? "left";
				const button = buttonArg === "right" || buttonArg === "middle" ? buttonArg : "left";
				const clickCount = asOptNumber(args.clickCount) ?? 1;
				await conn.ensureTab(tabId);
				await assertTabInteractable(conn, tabId);

				let x = asOptNumber(args.x);
				let y = asOptNumber(args.y);
				if (ref || selector) {
					const pt = await resolveElementCenter(conn, tabId, ref, selector);
					x = pt.x;
					y = pt.y;
				}
				if (x === undefined || y === undefined) {
					throw new Error("Provide ref, selector, or both x and y coordinates.");
				}
				await dispatchClickAt(conn, tabId, x, y, button, clickCount);
				return textResult({
					profile: conn.relay.profile,
					tabId: String(tabId),
					clicked: { x: Math.round(x), y: Math.round(y), button, clickCount },
				});
			}

			case "fill": {
				const tabId = parseTabId(args.tabId);
				const conn = await manager.resolveConnectionForTab(tabId, asOptString(args.profile));
				const text = typeof args.text === "string" ? args.text : asString(args.text, "text");
				const ref = asOptRawString(args.ref);
				const selector = asOptRawString(args.selector);
				const clear = asOptBoolean(args.clear) ?? true;
				const submit = asOptBoolean(args.submit) ?? false;
				await conn.ensureTab(tabId);

				if (!ref && !selector) {
					throw new Error("Provide ref or selector to identify the input element.");
				}
				await assertTabInteractable(conn, tabId);
				const pt = await resolveElementCenter(conn, tabId, ref, selector);
				await dispatchClickAt(conn, tabId, pt.x, pt.y, "left", 1);

				await evalValue(
					conn,
					tabId,
					`(() => {
						const ref = ${JSON.stringify(ref ?? null)};
						const sel = ${JSON.stringify(selector ?? null)};
						const el = ref
							? window.__chromeAgentPilotRefs?.get(ref.startsWith("@") ? ref : "@" + ref)
							: document.querySelector(sel);
						if (!el) return;
						el.focus();
						// Select existing content so insertText replaces it. Done in JS rather than
						// with a Cmd/Ctrl+A chord, which is platform-dependent and unreliable via CDP.
						if (!${clear ? "true" : "false"}) return;
						if (typeof el.select === "function" && "value" in el) {
							try { el.select(); } catch {}
						} else if (el.isContentEditable) {
							const range = document.createRange();
							range.selectNodeContents(el);
							const sel = window.getSelection();
							sel.removeAllRanges();
							sel.addRange(range);
						}
					})()`,
				);

				if (clear && text.length === 0) {
					// Nothing to insert: delete the selection with a real key so input events fire.
					await dispatchKey(conn, tabId, "Delete");
				}
				if (text.length > 0) {
					await conn.cdp(tabId, "Input.insertText", { text });
				}
				if (submit) {
					await dispatchKey(conn, tabId, "Enter");
				}
				return textResult({
					profile: conn.relay.profile,
					tabId: String(tabId),
					filled: true,
					length: text.length,
					submitted: submit,
				});
			}

			case "press_key": {
				const tabId = parseTabId(args.tabId);
				const conn = await manager.resolveConnectionForTab(tabId, asOptString(args.profile));
				const key = asString(args.key, "key");
				const modifiers = Array.isArray(args.modifiers)
					? args.modifiers.filter((m): m is string => typeof m === "string")
					: undefined;
				await conn.ensureTab(tabId);
				await assertTabInteractable(conn, tabId);
				await dispatchKey(conn, tabId, key, modifiers);
				return textResult({ profile: conn.relay.profile, tabId: String(tabId), key, modifiers: modifiers ?? [] });
			}

			case "scroll": {
				const tabId = parseTabId(args.tabId);
				const conn = await manager.resolveConnectionForTab(tabId, asOptString(args.profile));
				const direction = asOptString(args.direction) ?? "down";
				const amount = asOptNumber(args.amount) ?? 600;
				const to = asOptString(args.to);
				const selector = asOptRawString(args.selector);
				await conn.ensureTab(tabId);

				const pos = await evalValue<Record<string, unknown>>(
					conn,
					tabId,
					`(() => {
						const sel = ${JSON.stringify(selector ?? null)};
						const to = ${JSON.stringify(to ?? null)};
						const dir = ${JSON.stringify(direction)};
						const amt = ${JSON.stringify(amount)};
						const target = sel ? document.querySelector(sel) : null;
						if (sel && !target) return { error: "No element matches selector: " + sel };

						if (target) {
							if (to === "top") target.scrollTop = 0;
							else if (to === "bottom") target.scrollTop = target.scrollHeight;
							else if (dir === "down") target.scrollBy(0, amt);
							else if (dir === "up") target.scrollBy(0, -amt);
							else if (dir === "right") target.scrollBy(amt, 0);
							else if (dir === "left") target.scrollBy(-amt, 0);
							return {
								scrollTop: target.scrollTop,
								scrollLeft: target.scrollLeft,
								scrollHeight: target.scrollHeight,
								clientHeight: target.clientHeight,
							};
						}

						if (to === "top") window.scrollTo(0, 0);
						else if (to === "bottom") window.scrollTo(0, document.documentElement.scrollHeight);
						else if (dir === "down") window.scrollBy(0, amt);
						else if (dir === "up") window.scrollBy(0, -amt);
						else if (dir === "right") window.scrollBy(amt, 0);
						else if (dir === "left") window.scrollBy(-amt, 0);
						return {
							scrollX: window.scrollX,
							scrollY: window.scrollY,
							scrollHeight: document.documentElement.scrollHeight,
							innerHeight: window.innerHeight,
						};
					})()`,
				);
				if (pos?.error) throw new Error(String(pos.error));
				return textResult({ profile: conn.relay.profile, tabId: String(tabId), ...pos });
			}

			case "wait_for": {
				const tabId = parseTabId(args.tabId);
				const conn = await manager.resolveConnectionForTab(tabId, asOptString(args.profile));
				const selector = asOptRawString(args.selector);
				const text = asOptRawString(args.text);
				const urlPattern = asOptRawString(args.urlPattern);
				const state = asOptString(args.state) ?? (selector ? "visible" : "load");
				const timeoutMs = asOptNumber(args.timeoutMs) ?? 10_000;
				await conn.ensureTab(tabId);

				const deadline = Date.now() + Math.max(100, timeoutMs);
				while (Date.now() < deadline) {
					try {
						const check = await evalValue<{ matched: boolean; url: string; title: string }>(
							conn,
							tabId,
							`(() => {
								const sel = ${JSON.stringify(selector ?? null)};
								const txt = ${JSON.stringify(text ?? null)};
								const urlPat = ${JSON.stringify(urlPattern ?? null)};
								const mode = ${JSON.stringify(state)};

								let ok = true;
								if (mode === "load" && document.readyState !== "complete") ok = false;
								if (ok && sel) {
									const el = document.querySelector(sel);
									if (!el) ok = false;
									else if (mode === "visible") {
										const st = getComputedStyle(el);
										const r = el.getBoundingClientRect();
										if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0" || r.width <= 0 || r.height <= 0) {
											ok = false;
										}
									}
								}
								if (ok && txt) {
									const bodyText = document.body?.innerText || "";
									if (!bodyText.includes(txt)) ok = false;
								}
								if (ok && urlPat) {
									const re = new RegExp(urlPat);
									if (!re.test(location.href)) ok = false;
								}
								return { matched: ok, url: location.href || "", title: document.title || "" };
							})()`,
						);
						if (check?.matched) {
							return textResult({
								profile: conn.relay.profile,
								tabId: String(tabId),
								matched: true,
								url: check.url,
								title: check.title,
							});
						}
					} catch {
						// Mid-navigation; retry.
					}
					await Bun.sleep(150);
				}
				throw new Error(
					`wait_for timed out after ${timeoutMs}ms (selector=${selector ?? "-"}, text=${text ?? "-"}, urlPattern=${urlPattern ?? "-"}, state=${state}).`,
				);
			}

			case "evaluate": {
				const tabId = parseTabId(args.tabId);
				const conn = await manager.resolveConnectionForTab(tabId, asOptString(args.profile));
				const expression = asString(args.expression, "expression");
				await conn.ensureTab(tabId);
				const value = await evalValue(conn, tabId, expression);
				return textResult(value === undefined ? "undefined" : value);
			}

			case "console_messages": {
				const tabId = parseTabId(args.tabId);
				const conn = await manager.resolveConnectionForTab(tabId, asOptString(args.profile));
				const pattern = asOptRawString(args.pattern);
				const limit = asOptNumber(args.limit) ?? 50;
				const clear = asOptBoolean(args.clear) ?? false;
				const state = await conn.ensureTab(tabId);

				let items = state.consoleLogs;
				if (pattern) {
					const re = new RegExp(pattern, "i");
					items = items.filter((m) => re.test(m.text) || re.test(m.level));
				}
				const sliced = items.slice(-Math.max(1, limit));
				const total = items.length;
				if (clear) state.consoleLogs.length = 0;
				return textResult({ profile: conn.relay.profile, tabId: String(tabId), total, messages: sliced });
			}

			case "network_requests": {
				const tabId = parseTabId(args.tabId);
				const conn = await manager.resolveConnectionForTab(tabId, asOptString(args.profile));
				const pattern = asOptRawString(args.pattern);
				const limit = asOptNumber(args.limit) ?? 50;
				const clear = asOptBoolean(args.clear) ?? false;
				const state = await conn.ensureTab(tabId);

				let items = [...state.networkMap.values()];
				if (pattern) {
					const re = new RegExp(pattern, "i");
					items = items.filter(
						(r) => re.test(r.url) || re.test(r.method) || (r.status !== undefined && re.test(String(r.status))),
					);
				}
				const sliced = items.slice(-Math.max(1, limit));
				const total = items.length;
				if (clear) state.networkMap.clear();
				return textResult({ profile: conn.relay.profile, tabId: String(tabId), total, requests: sliced });
			}

			case "handle_dialog": {
				const tabId = parseTabId(args.tabId);
				const conn = await manager.resolveConnectionForTab(tabId, asOptString(args.profile));
				if (typeof args.accept !== "boolean") {
					throw new Error('Parameter "accept" must be a boolean.');
				}
				const promptText = asOptRawString(args.promptText);
				const state = await conn.ensureTab(tabId);

				await conn.cdp(tabId, "Page.handleJavaScriptDialog", {
					accept: args.accept,
					...(promptText !== undefined ? { promptText } : {}),
				});
				state.pendingDialog = null;
				return textResult({ profile: conn.relay.profile, tabId: String(tabId), handled: true, accept: args.accept });
			}

			default:
				throw new Error(`Unknown tool: ${name}`);
		}
	}

	async function handleRpcMessage(msg: JsonRpcRequest): Promise<Record<string, unknown> | null> {
		const hasId = "id" in msg && msg.id !== undefined;
		const id = hasId ? (msg.id ?? null) : null;
		if (!hasId) return null;

		try {
			switch (msg.method) {
				case "initialize": {
					const reqVersion = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "";
					const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(reqVersion)
						? reqVersion
						: DEFAULT_PROTOCOL_VERSION;
					return {
						jsonrpc: "2.0",
						id,
						result: {
							protocolVersion,
							capabilities: { tools: {} },
							serverInfo: SERVER_INFO,
						},
					};
				}
				case "ping": {
					return { jsonrpc: "2.0", id, result: {} };
				}
				case "tools/list": {
					return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
				}
				case "tools/call": {
					const params = msg.params ?? {};
					const name = typeof params.name === "string" ? params.name : "";
					const toolArgs =
						params.arguments && typeof params.arguments === "object"
							? (params.arguments as Record<string, unknown>)
							: {};
					try {
						const result = await handleToolCall(name, toolArgs);
						return { jsonrpc: "2.0", id, result };
					} catch (err) {
						const message = err instanceof Error ? err.message : String(err);
						return {
							jsonrpc: "2.0",
							id,
							result: {
								content: [{ type: "text", text: message }],
								isError: true,
							},
						};
					}
				}
				default: {
					return {
						jsonrpc: "2.0",
						id,
						error: { code: -32601, message: `Method not found: ${msg.method}` },
					};
				}
			}
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return {
				jsonrpc: "2.0",
				id,
				error: { code: -32603, message },
			};
		}
	}

	return {
		serverInfo: SERVER_INFO,
		tools: TOOLS,
		handleToolCall,
		handleRpcMessage,
		close: () => manager.close(),
	};
}
