import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const RELAY_PATH = path.join(ROOT, "relay", "native-host.ts");
const MCP_PATH = path.join(ROOT, "mcp", "chrome-agent-pilot-mcp.ts");

function encodeNativeFrame(msg: unknown): Uint8Array {
	const json = Buffer.from(JSON.stringify(msg), "utf8");
	const header = Buffer.allocUnsafe(4);
	header.writeUInt32LE(json.byteLength, 0);
	return Buffer.concat([header, json]);
}

class MockChromeExtension {
	private buf: Buffer = Buffer.alloc(0);
	private nextTabId = 100;
	private nextGroupId = 500;
	readonly groups = new Map<
		number,
		{ groupId: number; windowId: number; title: string; color: string; collapsed: boolean }
	>();
	readonly tabs = new Map<
		number,
		{
			tabId: number;
			windowId: number;
			active: boolean;
			title: string;
			url: string;
			attached: boolean;
			claims: Set<string>;
			createdByPilot: boolean;
			originalGroupId: number;
			groupId: number | null;
			inPilotGroup: boolean;
			dialog: string | null;
			hidden?: boolean;
		}
	>();
	paused = false;
	readonly receivedActions: Array<{ action: string; params: Record<string, unknown> }> = [];
	hostReady: { port: number; pid: number } | null = null;
	private hostReadyWaiters: Array<(info: { port: number; pid: number }) => void> = [];

	constructor(private readonly stdinSink: { write(chunk: Uint8Array): number; end(): void }) {
		// Pre-populate one existing ungrouped user tab
		this.tabs.set(1, {
			tabId: 1,
			windowId: 1,
			active: true,
			title: "Existing User Tab",
			url: "https://example.org/",
			attached: false,
			claims: new Set(),
			createdByPilot: false,
			originalGroupId: -1,
			groupId: null,
			inPilotGroup: false,
			dialog: null,
		});
	}

	private ensureNamedGroup(windowId: number, title: string, color = "cyan", collapsed?: boolean) {
		for (const g of this.groups.values()) {
			if (g.windowId === windowId && g.title.toLowerCase() === title.toLowerCase()) {
				if (color) g.color = color;
				if (typeof collapsed === "boolean") g.collapsed = collapsed;
				return g;
			}
		}
		const groupId = this.nextGroupId++;
		const created = { groupId, windowId, title, color, collapsed: Boolean(collapsed) };
		this.groups.set(groupId, created);
		return created;
	}

	send(msg: unknown): void {
		this.stdinSink.write(encodeNativeFrame(msg));
	}

	waitForHostReady(timeoutMs = 5_000): Promise<{ port: number; pid: number }> {
		if (this.hostReady) return Promise.resolve(this.hostReady);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("Timed out waiting for hostReady")), timeoutMs);
			this.hostReadyWaiters.push((info) => {
				clearTimeout(timer);
				resolve(info);
			});
		});
	}

	feedStdout(chunk: Uint8Array): void {
		const b = Buffer.from(chunk);
		this.buf = this.buf.length === 0 ? b : Buffer.concat([this.buf, b]);
		while (this.buf.length >= 4) {
			const len = this.buf.readUInt32LE(0);
			if (this.buf.length < 4 + len) break;
			const json = this.buf.subarray(4, 4 + len).toString("utf8");
			this.buf = this.buf.subarray(4 + len);
			const msg = JSON.parse(json) as Record<string, unknown>;
			void this.handleHostMessage(msg);
		}
	}

	private async handleHostMessage(msg: Record<string, unknown>): Promise<void> {
		if (msg.type === "hostReady") {
			this.hostReady = { port: Number(msg.port), pid: Number(msg.pid) };
			for (const w of this.hostReadyWaiters) w(this.hostReady);
			this.hostReadyWaiters = [];
			this.send({
				type: "hello",
				version: "1.0.0",
				paused: this.paused,
				browser: "MockChrome/130",
				attachedCount: this.attachedCount(),
			});
			return;
		}
		if (msg.type !== "request") return;

		const reqId = String(msg.reqId);
		const action = String(msg.action);
		const params = (msg.params as Record<string, unknown>) ?? {};
		this.receivedActions.push({ action, params });

		try {
			const result = await this.dispatch(action, params);
			this.send({ type: "response", reqId, ok: true, result });
		} catch (err) {
			this.send({
				type: "response",
				reqId,
				ok: false,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	private attachedCount(): number {
		let count = 0;
		for (const t of this.tabs.values()) if (t.attached) count++;
		return count;
	}

	private async dispatch(action: string, params: Record<string, unknown>): Promise<unknown> {
		if (
			this.paused &&
			["listTabs", "openTab", "claimTab", "cdp", "activateTab", "closeTab", "groupTabs"].includes(action)
		) {
			throw new Error("Chrome Agent Pilot is paused in the Chrome extension popup. Unpause it to resume automation.");
		}

		switch (action) {
			case "listTabs": {
				const counts = new Map<number, number>();
				for (const t of this.tabs.values()) {
					if (t.groupId !== null) counts.set(t.groupId, (counts.get(t.groupId) || 0) + 1);
				}
				return {
					tabs: [...this.tabs.values()].map((t) => {
						const g = t.groupId !== null ? this.groups.get(t.groupId) : null;
						return {
							tabId: t.tabId,
							windowId: t.windowId,
							active: t.active,
							title: t.title,
							url: t.url,
							attached: t.attached,
							groupId: t.groupId,
							groupTitle: g?.title ?? null,
							groupColor: g?.color ?? null,
							inPilotGroup: t.inPilotGroup,
						};
					}),
					groups: [...this.groups.values()]
						.filter((g) => (counts.get(g.groupId) || 0) > 0)
						.map((g) => ({ ...g, tabCount: counts.get(g.groupId) || 0 })),
				};
			}
			case "openTab": {
				const tabId = this.nextTabId++;
				const url = typeof params.url === "string" ? params.url : "about:blank";
				const clientId = String(params.clientId ?? "");
				const groupName = typeof params.groupName === "string" && params.groupName.trim() ? params.groupName.trim() : "Pilot";
				const groupColor = typeof params.groupColor === "string" && params.groupColor.trim() ? params.groupColor.trim() : "cyan";
				const grp = this.ensureNamedGroup(1, groupName, groupColor);
				const claims = new Set<string>();
				if (clientId) claims.add(clientId);
				this.tabs.set(tabId, {
					tabId,
					windowId: 1,
					active: params.background === false,
					title: `Page for ${url}`,
					url,
					attached: true,
					claims,
					createdByPilot: true,
					originalGroupId: -1,
					groupId: grp.groupId,
					inPilotGroup: true,
					dialog: null,
				});
				return {
					tabId,
					windowId: 1,
					sessionId: String(tabId),
					title: `Page for ${url}`,
					url,
					groupId: grp.groupId,
					groupName: grp.title,
					groupColor: grp.color,
				};
			}
			case "claimTab": {
				const tabId = Number(params.tabId);
				const tab = this.tabs.get(tabId);
				if (!tab) throw new Error(`Tab ${tabId} not found`);
				if (!tab.attached) {
					tab.originalGroupId = tab.groupId ?? -1;
				}
				tab.attached = true;
				if (tab.groupId === null || params.groupName) {
					const groupName = typeof params.groupName === "string" && params.groupName.trim() ? params.groupName.trim() : "Pilot";
					const groupColor = typeof params.groupColor === "string" && params.groupColor.trim() ? params.groupColor.trim() : "cyan";
					const grp = this.ensureNamedGroup(tab.windowId, groupName, groupColor);
					tab.groupId = grp.groupId;
					tab.inPilotGroup = true;
				}
				if (params.clientId) tab.claims.add(String(params.clientId));
				const g = tab.groupId !== null ? this.groups.get(tab.groupId) : null;
				return {
					tabId,
					windowId: tab.windowId,
					sessionId: String(tabId),
					title: tab.title,
					url: tab.url,
					groupId: tab.groupId,
					groupName: g?.title ?? null,
					groupColor: g?.color ?? null,
				};
			}
			case "releaseTab": {
				const tabId = Number(params.tabId);
				const tab = this.tabs.get(tabId);
				if (!tab) return { detached: false, tabId };
				if (params.clientId) tab.claims.delete(String(params.clientId));
				if (tab.claims.size > 0) return { detached: false, tabId, remainingClaims: tab.claims.size };
				tab.attached = false;
				const keepGroup = typeof params.keepGroup === "boolean" ? params.keepGroup : tab.createdByPilot;
				if (!keepGroup && tab.originalGroupId === -1) {
					tab.groupId = null;
					tab.inPilotGroup = false;
				}
				return { detached: true, tabId, keptGroup: keepGroup };
			}
			case "releaseClient": {
				const clientId = String(params.clientId ?? "");
				const released: number[] = [];
				for (const tab of this.tabs.values()) {
					if (tab.claims.delete(clientId) && tab.claims.size === 0) {
						tab.attached = false;
						const keepGroup = typeof params.keepGroup === "boolean" ? params.keepGroup : tab.createdByPilot;
						if (!keepGroup && tab.originalGroupId === -1) {
							tab.groupId = null;
							tab.inPilotGroup = false;
						}
						released.push(tab.tabId);
					}
				}
				return { released };
			}
			case "groupTabs": {
				const ids = Array.isArray(params.tabIds) ? params.tabIds.map(Number) : [];
				if (params.ungroup === true) {
					for (const id of ids) {
						const tab = this.tabs.get(id);
						if (tab) {
							tab.groupId = null;
							tab.inPilotGroup = false;
						}
					}
					return { ungrouped: ids };
				}
				const groupName = typeof params.groupName === "string" && params.groupName.trim() ? params.groupName.trim() : "Pilot";
				const groupColor = typeof params.groupColor === "string" && params.groupColor.trim() ? params.groupColor.trim() : "cyan";
				const collapsed = typeof params.collapsed === "boolean" ? params.collapsed : undefined;
				const grp = this.ensureNamedGroup(1, groupName, groupColor, collapsed);
				for (const id of ids) {
					const tab = this.tabs.get(id);
					if (tab) {
						tab.groupId = grp.groupId;
						tab.inPilotGroup = true;
					}
				}
				return {
					groups: [{ groupId: grp.groupId, name: grp.title, color: grp.color, windowId: grp.windowId, tabIds: ids }],
				};
			}
			case "detachAll": {
				for (const tab of this.tabs.values()) {
					tab.attached = false;
					tab.inPilotGroup = false;
					tab.claims.clear();
				}
				return { detachedCount: this.tabs.size };
			}
			case "activateTab": {
				const tabId = Number(params.tabId);
				const tab = this.tabs.get(tabId);
				if (!tab) throw new Error(`Tab ${tabId} not found`);
				for (const t of this.tabs.values()) t.active = t.tabId === tabId;
				return { tabId, activated: true };
			}
			case "closeTab": {
				const tabId = Number(params.tabId);
				this.tabs.delete(tabId);
				return { tabId, closed: true };
			}
			case "cdp": {
				const tabId = Number(params.tabId);
				const method = String(params.method);
				const cdpParams = (params.params as Record<string, unknown>) ?? {};
				const tab = this.tabs.get(tabId);
				if (!tab) throw new Error(`Tab ${tabId} not found`);
				if (!tab.attached) {
					tab.attached = true;
					tab.inPilotGroup = true;
				}
				if (params.clientId) tab.claims.add(String(params.clientId));

				if (method === "Page.navigate") {
					tab.url = String(cdpParams.url ?? tab.url);
					tab.title = `Navigated: ${tab.url}`;
					setTimeout(() => {
						this.send({ type: "cdpEvent", tabId, method: "Page.loadEventFired", params: {} });
					}, 15);
					return { frameId: "main" };
				}
				if (method === "Page.captureScreenshot") {
					// 1x1 transparent PNG in base64
					const pngB64 =
						"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
					return { data: pngB64 };
				}
				if (method === "Runtime.evaluate") {
					const expr = String(cdpParams.expression ?? "");
					if (expr.trim() === "document.visibilityState") {
						return { result: { value: tab.hidden ? "hidden" : "visible" } };
					}
					if (expr.includes("matched: ok")) {
						return { result: { value: { matched: true, url: tab.url, title: tab.title } } };
					}
					if (expr.includes("__chromeAgentPilotRefs = refs")) {
						return {
							result: {
								value: {
									title: tab.title,
									url: tab.url,
									elements: [`@1 <button> "Submit-${tabId}"`, `@2 <input> "Email" (type=text)`],
									text: `Body for tab ${tabId} at ${tab.url}`,
									truncated: false,
								},
							},
						};
					}
					if (expr.trim().startsWith("({ state: document.readyState")) {
						return { result: { value: { state: "complete", href: tab.url } } };
					}
					if (expr.trim().startsWith("({ title: document.title")) {
						return { result: { value: { title: tab.title, url: tab.url } } };
					}
					if (expr.includes("scrollIntoView") && expr.includes("getBoundingClientRect")) {
						return { result: { value: { x: 120, y: 240, tag: "button", isContentEditable: false } } };
					}
					if (expr.includes("el.focus()")) {
						return { result: { value: undefined } };
					}
					if (expr.includes("ECHO_TAB")) {
						return { result: { value: { tabId, url: tab.url } } };
					}
					return { result: { value: `eval:${tabId}:${expr.slice(0, 32)}` } };
				}
				return {};
			}
			default:
				throw new Error(`Unknown action ${action}`);
		}
	}
}

async function startRelayHarness(endpointsDir: string) {
	const proc = Bun.spawn([process.execPath, "run", RELAY_PATH], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...process.env,
			CHROME_AGENT_PILOT_ENDPOINTS_DIR: endpointsDir,
		},
	});

	const ext = new MockChromeExtension(proc.stdin);

	(async () => {
		const reader = proc.stdout.getReader();
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value) ext.feedStdout(value);
			}
		} catch {}
	})();

	const ready = await ext.waitForHostReady();
	await Bun.sleep(50);
	const files = await fs.readdir(endpointsDir);
	const epFile = files.find((f) => f.endsWith(".json"));
	if (!epFile) throw new Error("Endpoint file was not created");
	const epFullPath = path.join(endpointsDir, epFile);
	const epData = JSON.parse(await fs.readFile(epFullPath, "utf8")) as {
		pid: number;
		port: number;
		token: string;
	};
	return { proc, ext, ready, epFullPath, epData };
}

const cleanupDirs: string[] = [];
const cleanupProcs: Array<ReturnType<typeof Bun.spawn>> = [];

afterEach(async () => {
	for (const p of cleanupProcs.splice(0)) {
		try {
			p.kill();
		} catch {}
	}
	for (const d of cleanupDirs.splice(0)) {
		await fs.rm(d, { recursive: true, force: true });
	}
});

describe("Chrome Agent Pilot relay & MCP integration", () => {
	test("relay auth, Origin rejection, concurrent multi-tab CDP, ref-counted claims, pause, and cleanup", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cp-test-relay-"));
		cleanupDirs.push(tmpDir);

		const { proc, ext, epFullPath, epData } = await startRelayHarness(tmpDir);
		cleanupProcs.push(proc);

		// 1. Check endpoint file permissions (0600) and 64-char hex token
		const st = await fs.stat(epFullPath);
		expect(st.mode & 0o777).toBe(0o600);
		expect(epData.token).toMatch(/^[0-9a-f]{64}$/);

		const baseUrl = `http://127.0.0.1:${epData.port}`;

		// 2. Auth & Origin security checks
		const unauth = await fetch(`${baseUrl}/status`);
		expect(unauth.status).toBe(401);

		const badOrigin = await fetch(`${baseUrl}/status`, {
			headers: {
				Authorization: `Bearer ${epData.token}`,
				Origin: "https://evil.example",
			},
		});
		expect(badOrigin.status).toBe(403);

		const authed = await fetch(`${baseUrl}/status`, {
			headers: { Authorization: `Bearer ${epData.token}` },
		});
		expect(authed.status).toBe(200);
		const statusJson = (await authed.json()) as Record<string, unknown>;
		expect(statusJson.extensionConnected).toBe(true);
		expect(statusJson.paused).toBe(false);

		// 3. Read-only /tabs leaves tab 1 unattached
		const tabsRes = await fetch(`${baseUrl}/tabs`, {
			headers: { Authorization: `Bearer ${epData.token}` },
		});
		expect(tabsRes.status).toBe(200);
		const tabsJson = (await tabsRes.json()) as { tabs: Array<{ tabId: number; attached: boolean }> };
		expect(tabsJson.tabs[0].attached).toBe(false);

		// 4. Connect two WebSocket clients for concurrent multi-tab & ref-counted tests
		const wsUrl = `ws://127.0.0.1:${epData.port}/ws`;
		const connectWs = () =>
			new Promise<{
				ws: WebSocket;
				events: Array<Record<string, unknown>>;
				rpc: (action: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
			}>((resolve, reject) => {
				const ws = new WebSocket(wsUrl, {
					headers: { Authorization: `Bearer ${epData.token}` },
				} as unknown as string[]);
				const pending = new Map<string, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
				const events: Array<Record<string, unknown>> = [];
				let seq = 1;
				ws.addEventListener("open", () => {
					resolve({
						ws,
						events,
						rpc: (action, params = {}) =>
							new Promise((res, rej) => {
								const id = `r-${seq++}`;
								pending.set(id, { resolve: res, reject: rej });
								ws.send(JSON.stringify({ id, action, params }));
							}),
					});
				});
				ws.addEventListener("message", (ev) => {
					const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
					if (typeof msg.id === "string") {
						const p = pending.get(msg.id);
						if (!p) return;
						pending.delete(msg.id);
						if (msg.error) p.reject(new Error(String(msg.error)));
						else p.resolve((msg.result as Record<string, unknown>) ?? {});
					} else {
						events.push(msg);
					}
				});
				ws.addEventListener("error", () => reject(new Error("WS error")));
			});

		const c1 = await connectWs();
		const c2 = await connectWs();

		// Open 3 tabs concurrently via c1
		const opened = await Promise.all([
			c1.rpc("openTab", { url: "https://one.test" }),
			c1.rpc("openTab", { url: "https://two.test" }),
			c1.rpc("openTab", { url: "https://three.test" }),
		]);
		const ids = opened.map((o) => Number(o.tabId));
		expect(ids.length).toBe(3);
		expect(new Set(ids).size).toBe(3);

		// Drive all 3 tabs concurrently
		const evalResults = await Promise.all(
			ids.map((tabId) =>
				c1.rpc("cdp", {
					tabId,
					method: "Runtime.evaluate",
					params: { expression: "ECHO_TAB" },
				}),
			),
		);
		expect(evalResults.map((r: any) => r.result.value.tabId)).toEqual(ids);

		// c2 claims tab 1, then c1 also claims tab 1 (ref-counted shared tab)
		await c2.rpc("claimTab", { tabId: 1 });
		await c1.rpc("claimTab", { tabId: 1 });
		expect(ext.tabs.get(1)?.attached).toBe(true);

		// Event routing: cdpEvent for ids[0] goes only to c1, not c2
		ext.send({ type: "cdpEvent", tabId: ids[0], method: "Custom.ping", params: { n: 1 } });
		// Event for tab 1 goes to both c1 and c2
		ext.send({ type: "cdpEvent", tabId: 1, method: "Custom.shared", params: { n: 2 } });
		await Bun.sleep(40);
		expect(c1.events.some((e) => e.tabId === ids[0] && e.method === "Custom.ping")).toBe(true);
		expect(c2.events.some((e) => e.tabId === ids[0])).toBe(false);
		expect(c1.events.some((e) => e.tabId === 1 && e.method === "Custom.shared")).toBe(true);
		expect(c2.events.some((e) => e.tabId === 1 && e.method === "Custom.shared")).toBe(true);

		// Close c1 -> ids[0..2] detach, but tab 1 stays attached because c2 still claims it!
		c1.ws.close();
		await Bun.sleep(60);
		expect(ext.tabs.get(ids[0])?.attached).toBe(false);
		expect(ext.tabs.get(1)?.attached).toBe(true);

		// Close c2 -> tab 1 now detaches too
		c2.ws.close();
		await Bun.sleep(60);
		expect(ext.tabs.get(1)?.attached).toBe(false);

		// 5. Pause behavior
		ext.paused = true;
		ext.send({ type: "pausedChanged", paused: true, attachedCount: 0 });
		await Bun.sleep(40);
		const pausedTabsRes = await fetch(`${baseUrl}/tabs`, {
			headers: { Authorization: `Bearer ${epData.token}` },
		});
		expect(pausedTabsRes.status).toBe(423);

		// 6. Endpoint file cleanup when stdin closes
		proc.stdin.end();
		await proc.exited;
		await expect(fs.stat(epFullPath)).rejects.toThrow();
	});

	test("MCP server initializes, lists 19 tools, supports named tab groups + Option A release", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cp-test-mcp-"));
		cleanupDirs.push(tmpDir);

		const { proc: relayProc, ext } = await startRelayHarness(tmpDir);
		cleanupProcs.push(relayProc);

		const mcpProc = Bun.spawn([process.execPath, "run", MCP_PATH], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			env: {
				...process.env,
				CHROME_AGENT_PILOT_ENDPOINTS_DIR: tmpDir,
			},
		});
		cleanupProcs.push(mcpProc);

		const rpcPending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
		let stdoutBuf = "";
		const decoder = new TextDecoder();

		(async () => {
			const reader = mcpProc.stdout.getReader();
			try {
				while (true) {
					const { done, value } = await reader.read();
					if (done) break;
					stdoutBuf += decoder.decode(value, { stream: true });
					let idx: number;
					while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
						const line = stdoutBuf.slice(0, idx).trim();
						stdoutBuf = stdoutBuf.slice(idx + 1);
						if (!line) continue;
						const msg = JSON.parse(line) as Record<string, unknown>;
						if (typeof msg.id === "number") {
							const p = rpcPending.get(msg.id);
							if (p) {
								rpcPending.delete(msg.id);
								if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
								else p.resolve(msg);
							}
						}
					}
				}
			} catch {}
		})();

		let nextId = 1;
		const callRpc = (method: string, params?: Record<string, unknown>) =>
			new Promise<Record<string, unknown>>((resolve, reject) => {
				const id = nextId++;
				rpcPending.set(id, { resolve, reject });
				mcpProc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
			});

		const callTool = async (name: string, args: Record<string, unknown> = {}) => {
			const res = await callRpc("tools/call", { name, arguments: args });
			const result = res.result as { content: Array<{ type: string; text?: string }>; isError?: boolean };
			expect(result.isError).not.toBe(true);
			return result;
		};

		const initRes = await callRpc("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
		expect((initRes.result as Record<string, unknown>).serverInfo).toEqual({
			name: "chrome-agent-pilot",
			version: "1.0.0",
		});

		const toolsRes = await callRpc("tools/list", {});
		const tools = (toolsRes.result as { tools: Array<{ name: string }> }).tools;
		expect(tools.length).toBe(19);
		expect(tools.some((t) => t.name === "list_profiles")).toBe(true);
		expect(tools.some((t) => t.name === "group_tabs")).toBe(true);

		const listed = await callTool("list_tabs");
		const listPayload = JSON.parse(listed.content[0].text!);
		expect(listPayload.count).toBe(1);
		expect(Array.isArray(listPayload.groups)).toBe(true);

		// Parallel open_tab with intelligent named tab groups
		const [openA1, openA2, openB] = await Promise.all([
			callTool("open_tab", { url: "https://alpha.example", groupName: "AI News", groupColor: "cyan" }),
			callTool("open_tab", { url: "https://alpha2.example", groupName: "AI News", groupColor: "cyan" }),
			callTool("open_tab", { url: "https://beta.example", groupName: "Docs", groupColor: "purple" }),
		]);
		const tabA1Json = JSON.parse(openA1.content[0].text!);
		const tabA2Json = JSON.parse(openA2.content[0].text!);
		const tabBJson = JSON.parse(openB.content[0].text!);
		const tabA = tabA1Json.tabId;
		const tabA2 = tabA2Json.tabId;
		const tabB = tabBJson.tabId;
		expect(tabA1Json.groupName).toBe("AI News");
		expect(tabA1Json.groupId).toBe(tabA2Json.groupId);
		expect(tabBJson.groupName).toBe("Docs");
		expect(tabBJson.groupId).not.toBe(tabA1Json.groupId);

		// Parallel snapshot + evaluate + wait_for + screenshot
		const [snapA, snapB, evalA, waitB, shotA] = await Promise.all([
			callTool("snapshot", { tabId: tabA }),
			callTool("snapshot", { tabId: tabB }),
			callTool("evaluate", { tabId: tabA, expression: "ECHO_TAB" }),
			callTool("wait_for", { tabId: tabB, selector: "#ready" }),
			callTool("screenshot", { tabId: tabA }),
		]);
		expect(JSON.parse(snapA.content[0].text!).elements.length).toBe(2);
		expect(JSON.parse(snapB.content[0].text!).tabId).toBe(tabB);
		expect(JSON.parse(evalA.content[0].text!).url).toBe("https://alpha.example");
		expect(JSON.parse(waitB.content[0].text!).matched).toBe(true);
		expect(shotA.content[0].type).toBe("image");

		await callTool("click", { tabId: tabA, ref: "@1" });
		await callTool("fill", { tabId: tabA, ref: "@2", text: "hello@example.com", submit: true });

		// Attaching enables focus emulation so background tabs receive input and keep rendering.
		expect(
			ext.receivedActions.some(
				(a) =>
					a.action === "cdp" &&
					String(a.params.tabId) === tabA &&
					a.params.method === "Emulation.setFocusEmulationEnabled",
			),
		).toBe(true);

		// A tab that still reports hidden must fail loudly instead of faking a click/keypress.
		ext.tabs.get(Number(tabA))!.hidden = true;
		for (const [name, args] of [
			["click", { tabId: tabA, ref: "@1" }],
			["press_key", { tabId: tabA, key: "k", modifiers: ["Meta"] }],
			["fill", { tabId: tabA, ref: "@2", text: "x" }],
		] as const) {
			const res = await callRpc("tools/call", { name, arguments: args });
			const result = res.result as { content: Array<{ text?: string }>; isError?: boolean };
			expect(result.isError).toBe(true);
			expect(result.content[0].text).toContain("is hidden");
		}
		ext.tabs.get(Number(tabA))!.hidden = false;

		// group_tabs organizes pre-existing user tab 1 without attaching debugger
		const groupedUser = await callTool("group_tabs", {
			tabId: "1",
			groupName: "Reading",
			groupColor: "green",
			collapsed: true,
		});
		expect(JSON.parse(groupedUser.content[0].text!).groups[0].name).toBe("Reading");
		expect(ext.tabs.get(1)?.attached).toBe(false);
		expect(ext.tabs.get(1)?.groupId).not.toBeNull();

		// Ungroup tab 1 cleanly via group_tabs
		await callTool("group_tabs", { tabId: "1", ungroup: true });
		expect(ext.tabs.get(1)?.groupId).toBeNull();

		// Option A release_tab:
		// 1) Pilot-created tabA keeps its named group by default
		await callTool("release_tab", { tabId: tabA });
		expect(ext.tabs.get(Number(tabA))?.attached).toBe(false);
		expect(ext.tabs.get(Number(tabA))?.groupId).toBe(tabA1Json.groupId);

		// 2) Pilot-created tabA2 ungroups when keepGroup: false
		await callTool("release_tab", { tabId: tabA2, keepGroup: false });
		expect(ext.tabs.get(Number(tabA2))?.attached).toBe(false);
		expect(ext.tabs.get(Number(tabA2))?.groupId).toBeNull();

		// 3) Pre-existing ungrouped user tab 1 attaches -> then releases ungrouped by default
		await callTool("evaluate", { tabId: "1", expression: "ECHO_TAB" });
		expect(ext.tabs.get(1)?.attached).toBe(true);
		expect(ext.tabs.get(1)?.groupId).not.toBeNull();
		await callTool("release_tab", { tabId: "1" });
		expect(ext.tabs.get(1)?.attached).toBe(false);
		expect(ext.tabs.get(1)?.groupId).toBeNull();

		// 4) Pre-existing user tab 1 with keepGroup: true retains its group on release
		await callTool("evaluate", { tabId: "1", expression: "ECHO_TAB" });
		await callTool("release_tab", { tabId: "1", keepGroup: true });
		expect(ext.tabs.get(1)?.attached).toBe(false);
		expect(ext.tabs.get(1)?.groupId).not.toBeNull();

		const rel = await callTool("release_tab", {});
		expect(JSON.parse(rel.content[0].text!).released).toContain(tabB);

		mcpProc.stdin.end();
		await mcpProc.exited;
		relayProc.stdin.end();
		await relayProc.exited;
	});
});
