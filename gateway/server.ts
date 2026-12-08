/**
 * Chrome Agent Pilot — Authenticated Local Gateway
 *
 * Exposes selected local Chrome Agent Pilot profiles over loopback (`127.0.0.1`)
 * behind a dedicated revocable Bearer token with two compatible protocols:
 *   1. Streamable HTTP MCP at `POST /mcp` (zero server-side install)
 *   2. Remote Relay Proxy at `/relay/profiles` and `/relay/p/:profile/*`
 */

import * as crypto from "node:crypto";
import type { ServerWebSocket } from "bun";
import {
	createChromeAgentPilotCore,
	discoverLiveRelays,
	type JsonRpcRequest,
	type RelayInfo,
} from "../mcp/core.ts";

export interface GatewayOptions {
	port?: number;
	token?: string;
	allowedProfiles?: string[];
	endpointsDir?: string;
	ttlMs?: number;
	onStop?: () => void;
}

export interface GatewayHandle {
	port: number;
	url: string;
	token: string;
	allowedProfiles: string[];
	stop: () => void;
}

interface ProxyWsData {
	relay: RelayInfo;
	upstream: WebSocket | null;
	pendingFrames: Array<string | Uint8Array>;
	closed: boolean;
}

export async function startGateway(options: GatewayOptions = {}): Promise<GatewayHandle> {
	const token = options.token?.trim() || crypto.randomBytes(32).toString("hex");
	const tokenBuf = Buffer.from(token, "utf8");
	const allowedProfiles = (options.allowedProfiles ?? []).map((p) => p.trim()).filter(Boolean);
	const endpointsDir = options.endpointsDir;

	const sessions = new Map<string, ReturnType<typeof createChromeAgentPilotCore>>();
	let defaultCore: ReturnType<typeof createChromeAgentPilotCore> | null = null;
	let stopped = false;
	let ttlTimer: ReturnType<typeof setTimeout> | null = null;

	function getDefaultCore() {
		if (!defaultCore) {
			defaultCore = createChromeAgentPilotCore({ allowedProfiles, endpointsDir });
		}
		return defaultCore;
	}

	function checkAuth(req: Request): Response | null {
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

	async function listAllowedRelays(): Promise<RelayInfo[]> {
		const relays = await discoverLiveRelays({ allowedProfiles, endpointsDir });
		return relays.filter((r) => r.extensionConnected);
	}

	async function resolveAllowedProfile(rawKey: string): Promise<RelayInfo | null> {
		let decoded = rawKey;
		try {
			decoded = decodeURIComponent(rawKey);
		} catch {}
		const needle = decoded.trim().toLowerCase();
		if (!needle) return null;
		const relays = await listAllowedRelays();
		return (
			relays.find((r) => r.profile.toLowerCase() === needle) ??
			relays.find((r) => r.profileName.toLowerCase() === needle) ??
			relays.find((r) => r.profileId.toLowerCase() === needle) ??
			null
		);
	}

	async function handleMcpPost(req: Request): Promise<Response> {
		let body: unknown;
		try {
			body = await req.json();
		} catch {
			return Response.json(
				{ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
				{ status: 400 },
			);
		}

		const sessionIdHeader = req.headers.get("mcp-session-id")?.trim() || "";

		const processOne = async (
			msg: JsonRpcRequest,
		): Promise<{ reply: Record<string, unknown> | null; newSessionId?: string; status?: number }> => {
			if (msg.method === "initialize") {
				const core = createChromeAgentPilotCore({ allowedProfiles, endpointsDir });
				const sid = crypto.randomUUID();
				sessions.set(sid, core);
				const reply = await core.handleRpcMessage(msg);
				return { reply, newSessionId: sid };
			}

			const hasId = "id" in msg && msg.id !== undefined;
			if (!hasId) {
				return { reply: null };
			}

			let core = sessionIdHeader ? sessions.get(sessionIdHeader) : undefined;
			if (sessionIdHeader && !core) {
				return {
					status: 404,
					reply: {
						jsonrpc: "2.0",
						id: msg.id ?? null,
						error: { code: -32001, message: "Unknown Mcp-Session-Id" },
					},
				};
			}
			if (!core) core = getDefaultCore();

			const reply = await core.handleRpcMessage(msg);
			return { reply };
		};

		if (Array.isArray(body)) {
			const results = await Promise.all(body.map((item) => processOne(item as JsonRpcRequest)));
			const replies = results.map((r) => r.reply).filter((r): r is Record<string, unknown> => r !== null);
			const newSid = results.find((r) => r.newSessionId)?.newSessionId;
			if (replies.length === 0) {
				return new Response(null, { status: 202 });
			}
			return Response.json(replies, {
				status: 200,
				headers: newSid ? { "Mcp-Session-Id": newSid } : undefined,
			});
		}

		if (!body || typeof body !== "object") {
			return Response.json(
				{ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
				{ status: 400 },
			);
		}

		const outcome = await processOne(body as JsonRpcRequest);
		if (outcome.reply === null) {
			return new Response(null, { status: 202 });
		}
		return Response.json(outcome.reply, {
			status: outcome.status ?? 200,
			headers: outcome.newSessionId ? { "Mcp-Session-Id": outcome.newSessionId } : undefined,
		});
	}

	const server = Bun.serve<ProxyWsData>({
		hostname: "127.0.0.1",
		port: options.port ?? 18792,
		async fetch(req, srv) {
			const url = new URL(req.url);

			if (req.method === "GET" && url.pathname === "/health") {
				return Response.json({ ok: true, version: "1.0.0" });
			}

			const authErr = checkAuth(req);
			if (authErr) return authErr;

			// -----------------------------------------------------------------
			// Streamable HTTP MCP Endpoint
			// -----------------------------------------------------------------
			if (url.pathname === "/mcp") {
				if (req.method === "POST") {
					return await handleMcpPost(req);
				}
				if (req.method === "DELETE") {
					const sid = req.headers.get("mcp-session-id")?.trim();
					if (sid && sessions.has(sid)) {
						sessions.get(sid)?.close();
						sessions.delete(sid);
					}
					return new Response(null, { status: 204 });
				}
				return Response.json(
					{ error: "Use POST /mcp for Streamable HTTP MCP requests." },
					{ status: 405 },
				);
			}

			// -----------------------------------------------------------------
			// Remote Relay Proxy Endpoints
			// -----------------------------------------------------------------
			if (req.method === "GET" && url.pathname === "/relay/profiles") {
				const relays = await listAllowedRelays();
				return Response.json({
					profiles: relays.map((r) => ({
						profile: r.profile,
						profileName: r.profileName,
						profileId: r.profileId,
						extensionConnected: r.extensionConnected,
						paused: r.paused,
						attachedCount: r.attachedCount,
						browser: r.browser,
					})),
				});
			}

			const wsMatch = /^\/relay\/p\/([^/]+)\/ws$/.exec(url.pathname);
			if (wsMatch) {
				const relay = await resolveAllowedProfile(wsMatch[1]);
				if (!relay) {
					return Response.json({ error: "Profile not found or not exposed by gateway." }, { status: 404 });
				}
				const upgraded = srv.upgrade(req, {
					data: {
						relay,
						upstream: null,
						pendingFrames: [],
						closed: false,
					},
				});
				if (!upgraded) {
					return Response.json({ error: "WebSocket upgrade failed." }, { status: 400 });
				}
				return undefined;
			}

			const httpMatch = /^\/relay\/p\/([^/]+)(\/(?:status|tabs(?:\/(?:group|activate|close))?))$/.exec(
				url.pathname,
			);
			if (httpMatch) {
				const relay = await resolveAllowedProfile(httpMatch[1]);
				if (!relay) {
					return Response.json({ error: "Profile not found or not exposed by gateway." }, { status: 404 });
				}
				const subPath = httpMatch[2];
				try {
					const hasBody = req.method !== "GET" && req.method !== "HEAD";
					const bodyText = hasBody ? await req.text() : undefined;
					const upstreamRes = await fetch(`${relay.baseUrl}${subPath}`, {
						method: req.method,
						headers: {
							Authorization: `Bearer ${relay.token}`,
							...(hasBody ? { "Content-Type": "application/json" } : {}),
						},
						...(hasBody ? { body: bodyText } : {}),
						signal: AbortSignal.timeout(10_000),
					});
					const text = await upstreamRes.text();
					return new Response(text, {
						status: upstreamRes.status,
						headers: { "Content-Type": upstreamRes.headers.get("content-type") || "application/json" },
					});
				} catch (err) {
					return Response.json(
						{ error: err instanceof Error ? err.message : String(err) },
						{ status: 502 },
					);
				}
			}

			return Response.json({ error: "Not found" }, { status: 404 });
		},
		websocket: {
			open(ws: ServerWebSocket<ProxyWsData>) {
				const { relay } = ws.data;
				const upstream = new WebSocket(relay.wsUrl, {
					headers: { Authorization: `Bearer ${relay.token}` },
				} as unknown as string[]);
				ws.data.upstream = upstream;

				upstream.addEventListener("open", () => {
					if (ws.data.closed) {
						try {
							upstream.close();
						} catch {}
						return;
					}
					for (const frame of ws.data.pendingFrames.splice(0)) {
						try {
							upstream.send(frame);
						} catch {}
					}
				});

				upstream.addEventListener("message", (ev) => {
					if (ws.data.closed) return;
					try {
						ws.send(ev.data as string | Uint8Array);
					} catch {}
				});

				upstream.addEventListener("close", (ev) => {
					if (!ws.data.closed) {
						ws.data.closed = true;
						try {
							ws.close(ev.code >= 1000 && ev.code <= 4999 ? ev.code : 1000, ev.reason || "");
						} catch {}
					}
				});

				upstream.addEventListener("error", () => {
					if (!ws.data.closed) {
						ws.data.closed = true;
						try {
							ws.close(1011, "Upstream relay error");
						} catch {}
					}
				});
			},
			message(ws: ServerWebSocket<ProxyWsData>, message) {
				const frame = typeof message === "string" ? message : new Uint8Array(message);
				const upstream = ws.data.upstream;
				if (upstream && upstream.readyState === WebSocket.OPEN) {
					upstream.send(frame);
				} else if (!ws.data.closed) {
					ws.data.pendingFrames.push(frame);
				}
			},
			close(ws: ServerWebSocket<ProxyWsData>) {
				ws.data.closed = true;
				ws.data.pendingFrames.length = 0;
				const upstream = ws.data.upstream;
				ws.data.upstream = null;
				if (upstream) {
					try {
						upstream.close();
					} catch {}
				}
			},
		},
	});

	function stop(): void {
		if (stopped) return;
		stopped = true;
		if (ttlTimer) {
			clearTimeout(ttlTimer);
			ttlTimer = null;
		}
		for (const core of sessions.values()) {
			core.close();
		}
		sessions.clear();
		if (defaultCore) {
			defaultCore.close();
			defaultCore = null;
		}
		try {
			server.stop(true);
		} catch {}
		options.onStop?.();
	}

	if (options.ttlMs && options.ttlMs > 0) {
		ttlTimer = setTimeout(() => {
			console.error(`[chrome-agent-pilot-gateway] TTL expired (${options.ttlMs}ms); stopping gateway.`);
			stop();
		}, options.ttlMs);
		ttlTimer.unref?.();
	}

	return {
		port: server.port,
		url: `http://127.0.0.1:${server.port}`,
		token,
		allowedProfiles,
		stop,
	};
}
