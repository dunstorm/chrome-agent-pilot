import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { startGateway } from "../gateway/server.ts";
import { createChromeAgentPilotCore, discoverLiveRelays } from "../mcp/core.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const RELAY_PATH = path.join(ROOT, "relay", "native-host.ts");
const MCP_PATH = path.join(ROOT, "mcp", "chrome-agent-pilot-mcp.ts");

function encodeNativeFrame(msg: unknown): Uint8Array {
	const json = Buffer.from(JSON.stringify(msg), "utf8");
	const header = Buffer.allocUnsafe(4);
	header.writeUInt32LE(json.byteLength, 0);
	return Buffer.concat([header, json]);
}

class ProfileMockExtension {
	private buf: Buffer = Buffer.alloc(0);
	private nextTabId: number;
	readonly tabs = new Map<number, { tabId: number; windowId: number; title: string; url: string; attached: boolean }>();
	hostReady = false;
	private readyWaiters: Array<() => void> = [];

	constructor(
		readonly profileId: string,
		public profileName: string,
		initialTabId: number,
		private readonly stdinSink: { write(chunk: Uint8Array): number; end(): void },
	) {
		this.nextTabId = initialTabId + 1;
		this.tabs.set(initialTabId, {
			tabId: initialTabId,
			windowId: 1,
			title: `${profileName} Home`,
			url: `https://${profileName.toLowerCase()}.home/`,
			attached: false,
		});
	}

	send(msg: unknown): void {
		this.stdinSink.write(encodeNativeFrame(msg));
	}

	waitReady(): Promise<void> {
		if (this.hostReady) return Promise.resolve();
		return new Promise((resolve, reject) => {
			const t = setTimeout(() => reject(new Error("Timed out waiting for hostReady")), 5_000);
			this.readyWaiters.push(() => {
				clearTimeout(t);
				resolve();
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
			this.hostReady = true;
			this.send({
				type: "hello",
				version: "1.0.0",
				paused: false,
				profileId: this.profileId,
				profileName: this.profileName,
				browser: "MockChrome/130",
				attachedCount: 0,
			});
			for (const w of this.readyWaiters) w();
			this.readyWaiters = [];
			return;
		}
		if (msg.type !== "request") return;

		const reqId = String(msg.reqId);
		const action = String(msg.action);
		const params = (msg.params as Record<string, unknown>) ?? {};

		try {
			const result = this.dispatch(action, params);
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

	private dispatch(action: string, params: Record<string, unknown>): unknown {
		switch (action) {
			case "listTabs":
				return {
					tabs: [...this.tabs.values()].map((t) => ({
						tabId: t.tabId,
						windowId: t.windowId,
						active: true,
						title: t.title,
						url: t.url,
						attached: t.attached,
						groupId: null,
						groupTitle: null,
						groupColor: null,
						inPilotGroup: false,
					})),
					groups: [],
				};
			case "openTab": {
				const tabId = this.nextTabId++;
				const url = typeof params.url === "string" ? params.url : "about:blank";
				this.tabs.set(tabId, {
					tabId,
					windowId: 1,
					title: `${this.profileName}: ${url}`,
					url,
					attached: true,
				});
				return {
					tabId,
					windowId: 1,
					sessionId: String(tabId),
					title: `${this.profileName}: ${url}`,
					url,
					groupId: 901,
					groupName: params.groupName || "Pilot",
					groupColor: params.groupColor || "cyan",
				};
			}
			case "claimTab": {
				const tabId = Number(params.tabId);
				const tab = this.tabs.get(tabId);
				if (!tab) throw new Error(`Tab ${tabId} not found in ${this.profileName}`);
				tab.attached = true;
				return { tabId, windowId: 1, sessionId: String(tabId), title: tab.title, url: tab.url };
			}
			case "releaseTab": {
				const tabId = Number(params.tabId);
				const tab = this.tabs.get(tabId);
				if (tab) tab.attached = false;
				return { detached: true, tabId };
			}
			case "releaseClient": {
				for (const t of this.tabs.values()) t.attached = false;
				return { released: [] };
			}
			case "cdp": {
				const tabId = Number(params.tabId);
				const method = String(params.method);
				const cdpParams = (params.params as Record<string, unknown>) ?? {};
				const tab = this.tabs.get(tabId);
				if (!tab) throw new Error(`Tab ${tabId} not found in ${this.profileName}`);
				if (method === "Runtime.evaluate") {
					const expr = String(cdpParams.expression ?? "");
					if (expr.includes("document.readyState")) {
						return { result: { value: { state: "complete", href: tab.url } } };
					}
					if (expr.includes("({ title: document.title")) {
						return { result: { value: { title: tab.title, url: tab.url } } };
					}
					if (expr.includes("WHOAMI")) {
						return { result: { value: { profile: this.profileName, tabId, url: tab.url } } };
					}
					return { result: { value: `${this.profileName}:${tabId}` } };
				}
				return {};
			}
			default:
				return {};
		}
	}
}

async function spawnProfileRelay(endpointsDir: string, profileId: string, profileName: string, initialTabId: number) {
	const proc = Bun.spawn([process.execPath, "run", RELAY_PATH], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...process.env,
			CHROME_AGENT_PILOT_ENDPOINTS_DIR: endpointsDir,
		},
	});

	const ext = new ProfileMockExtension(profileId, profileName, initialTabId, proc.stdin);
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

	await ext.waitReady();
	await Bun.sleep(60);
	return { proc, ext };
}

const cleanupDirs: string[] = [];
const cleanupProcs: Array<ReturnType<typeof Bun.spawn>> = [];
const cleanupClosers: Array<() => void> = [];

afterEach(async () => {
	for (const fn of cleanupClosers.splice(0)) {
		try {
			fn();
		} catch {}
	}
	for (const p of cleanupProcs.splice(0)) {
		try {
			p.kill();
		} catch {}
	}
	for (const d of cleanupDirs.splice(0)) {
		await fs.rm(d, { recursive: true, force: true });
	}
});

describe("Multi-profile & Remote Gateway", () => {
	test("handles multiple named profiles, duplicate disambiguation, live rename, and cross-profile MCP routing", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cp-multiprofile-"));
		cleanupDirs.push(tmpDir);

		const r1 = await spawnProfileRelay(tmpDir, "uuid-work", "Work", 1000);
		const r2 = await spawnProfileRelay(tmpDir, "uuid-personal", "Personal", 2000);
		const r3 = await spawnProfileRelay(tmpDir, "uuid-dup-a", "Default", 3000);
		const r4 = await spawnProfileRelay(tmpDir, "uuid-dup-b", "Default", 4000);
		cleanupProcs.push(r1.proc, r2.proc, r3.proc, r4.proc);

		const discovered = await discoverLiveRelays({ endpointsDir: tmpDir });
		expect(discovered.length).toBe(4);
		const names = discovered.map((r) => r.profile).sort();
		expect(names).toEqual(["Default", "Default-2", "Personal", "Work"]);

		// Test live profile rename
		r4.ext.send({ type: "profileUpdated", profileId: "uuid-dup-b", profileName: "Staging" });
		await Bun.sleep(60);
		const afterRename = await discoverLiveRelays({ endpointsDir: tmpDir });
		expect(afterRename.map((r) => r.profile).sort()).toEqual(["Default", "Personal", "Staging", "Work"]);

		// Test multi-profile MCP core routing
		const core = createChromeAgentPilotCore({ endpointsDir: tmpDir });
		cleanupClosers.push(() => core.close());

		const profilesRes = JSON.parse((await core.handleToolCall("list_profiles", {})).content[0].text!);
		expect(profilesRes.count).toBe(4);

		const [openWork, openPersonal] = await Promise.all([
			core.handleToolCall("open_tab", { profile: "Work", url: "https://work.test", groupName: "Tickets" }),
			core.handleToolCall("open_tab", { profile: "Personal", url: "https://personal.test", groupName: "Bank" }),
		]);
		const workTab = JSON.parse(openWork.content[0].text!);
		const personalTab = JSON.parse(openPersonal.content[0].text!);
		expect(workTab.profile).toBe("Work");
		expect(personalTab.profile).toBe("Personal");

		// Automatic tabId -> profile routing without specifying profile
		const [evalWork, evalPersonal] = await Promise.all([
			core.handleToolCall("evaluate", { tabId: workTab.tabId, expression: "WHOAMI" }),
			core.handleToolCall("evaluate", { tabId: personalTab.tabId, expression: "WHOAMI" }),
		]);
		expect(JSON.parse(evalWork.content[0].text!).profile).toBe("Work");
		expect(JSON.parse(evalPersonal.content[0].text!).profile).toBe("Personal");

		const listed = JSON.parse((await core.handleToolCall("list_tabs", {})).content[0].text!);
		expect(listed.tabs.some((t: any) => t.profile === "Work" && t.tabId === workTab.tabId)).toBe(true);
		expect(listed.tabs.some((t: any) => t.profile === "Personal" && t.tabId === personalTab.tabId)).toBe(true);
	});

	test("gateway isolates allowedProfiles over Streamable HTTP MCP and Remote Relay Proxy", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cp-gateway-"));
		cleanupDirs.push(tmpDir);

		const work = await spawnProfileRelay(tmpDir, "uuid-work", "Work", 1000);
		const personal = await spawnProfileRelay(tmpDir, "uuid-personal", "Personal", 2000);
		cleanupProcs.push(work.proc, personal.proc);

		const gw = await startGateway({
			port: 0,
			allowedProfiles: ["Work"],
			endpointsDir: tmpDir,
		});
		cleanupClosers.push(() => gw.stop());

		// 1. Auth enforcement
		const unauth = await fetch(`${gw.url}/mcp`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		});
		expect(unauth.status).toBe(401);

		const health = await fetch(`${gw.url}/health`);
		expect(health.status).toBe(200);

		// 2. Streamable HTTP MCP (/mcp)
		const initRes = await fetch(`${gw.url}/mcp`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${gw.token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: { protocolVersion: "2024-11-05", capabilities: {} },
			}),
		});
		expect(initRes.status).toBe(200);
		const sessionId = initRes.headers.get("mcp-session-id")!;
		expect(sessionId).toBeTruthy();

		const notifRes = await fetch(`${gw.url}/mcp`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${gw.token}`,
				"Content-Type": "application/json",
				"Mcp-Session-Id": sessionId,
			},
			body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
		});
		expect(notifRes.status).toBe(202);

		const callHttpMcp = async (id: number, name: string, args: Record<string, unknown> = {}) => {
			const res = await fetch(`${gw.url}/mcp`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${gw.token}`,
					"Content-Type": "application/json",
					"Mcp-Session-Id": sessionId,
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id,
					method: "tools/call",
					params: { name, arguments: args },
				}),
			});
			expect(res.status).toBe(200);
			return (await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
		};

		const profilesCall = await callHttpMcp(2, "list_profiles");
		const profilesJson = JSON.parse(profilesCall.result.content[0].text);
		expect(profilesJson.count).toBe(1);
		expect(profilesJson.profiles[0].profile).toBe("Work");

		// Personal profile is completely hidden/blocked
		const blockedPersonal = await callHttpMcp(3, "open_tab", { profile: "Personal", url: "https://evil.test" });
		expect(blockedPersonal.result.isError).toBe(true);
		expect(blockedPersonal.result.content[0].text).toContain("not found");

		// Drive Work over Streamable HTTP MCP
		const openedWork = await callHttpMcp(4, "open_tab", { profile: "Work", url: "https://remote-work.test" });
		const openedWorkJson = JSON.parse(openedWork.result.content[0].text);
		expect(openedWorkJson.profile).toBe("Work");

		const evalRes = await callHttpMcp(5, "evaluate", { tabId: openedWorkJson.tabId, expression: "WHOAMI" });
		expect(JSON.parse(evalRes.result.content[0].text).profile).toBe("Work");

		// DELETE /mcp closes session and releases Work tab
		const delRes = await fetch(`${gw.url}/mcp`, {
			method: "DELETE",
			headers: {
				Authorization: `Bearer ${gw.token}`,
				"Mcp-Session-Id": sessionId,
			},
		});
		expect(delRes.status).toBe(204);
		await Bun.sleep(60);
		expect(work.ext.tabs.get(Number(openedWorkJson.tabId))?.attached).toBe(false);

		// 3. Remote Relay Proxy mode using real mcp/chrome-agent-pilot-mcp.ts pointed at gateway
		const personalDirectRes = await fetch(`${gw.url}/relay/p/Personal/status`, {
			headers: { Authorization: `Bearer ${gw.token}` },
		});
		expect(personalDirectRes.status).toBe(404);

		const mcpProc = Bun.spawn([process.execPath, "run", MCP_PATH], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			env: {
				...process.env,
				CHROME_AGENT_PILOT_REMOTE_URL: gw.url,
				CHROME_AGENT_PILOT_REMOTE_TOKEN: gw.token,
			},
		});
		cleanupProcs.push(mcpProc);

		const rpcPending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
		let stdoutBuf = "";
		const dec = new TextDecoder();
		(async () => {
			const reader = mcpProc.stdout.getReader();
			try {
				while (true) {
					const { done, value } = await reader.read();
					if (done) break;
					stdoutBuf += dec.decode(value, { stream: true });
					let idx: number;
					while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
						const line = stdoutBuf.slice(0, idx).trim();
						stdoutBuf = stdoutBuf.slice(idx + 1);
						if (!line) continue;
						const msg = JSON.parse(line);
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

		let seq = 1;
		const callRemoteStdio = (method: string, params: Record<string, unknown> = {}) =>
			new Promise<any>((resolve, reject) => {
				const id = seq++;
				rpcPending.set(id, { resolve, reject });
				mcpProc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
			});

		await callRemoteStdio("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
		const rProfiles = await callRemoteStdio("tools/call", { name: "list_profiles", arguments: {} });
		const rProfilesJson = JSON.parse(rProfiles.result.content[0].text);
		expect(rProfilesJson.count).toBe(1);
		expect(rProfilesJson.profiles[0].profile).toBe("Work");

		const rOpen = await callRemoteStdio("tools/call", {
			name: "open_tab",
			arguments: { url: "https://via-proxy.test", groupName: "Remote" },
		});
		const rOpenJson = JSON.parse(rOpen.result.content[0].text);
		expect(rOpenJson.profile).toBe("Work");

		const rEval = await callRemoteStdio("tools/call", {
			name: "evaluate",
			arguments: { tabId: rOpenJson.tabId, expression: "WHOAMI" },
		});
		expect(JSON.parse(rEval.result.content[0].text).profile).toBe("Work");

		mcpProc.stdin.end();
		await mcpProc.exited;
	});
});
