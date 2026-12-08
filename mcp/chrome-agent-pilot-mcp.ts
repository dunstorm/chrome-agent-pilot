#!/usr/bin/env bun
/**
 * Chrome Agent Pilot — Stdio MCP Server Entrypoint
 *
 * Thin JSON-RPC 2.0 stdio transport wrapping `createChromeAgentPilotCore`.
 * IMPORTANT: Never call console.log() here — stdout is strictly reserved for JSON-RPC 2.0.
 */

import { createChromeAgentPilotCore, type JsonRpcRequest } from "./core.ts";

const core = createChromeAgentPilotCore();

function writeRpc(payload: Record<string, unknown>): void {
	process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function processLine(line: string): Promise<void> {
	let parsed: JsonRpcRequest;
	try {
		parsed = JSON.parse(line) as JsonRpcRequest;
	} catch (err) {
		console.error("[chrome-agent-pilot-mcp] Malformed JSON-RPC line:", err);
		return;
	}
	const reply = await core.handleRpcMessage(parsed);
	if (reply) writeRpc(reply);
}

function shutdown(exitCode = 0): void {
	core.close();
	process.exit(exitCode);
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

let stdinBuffer = "";
process.stdin.setEncoding("utf8");

process.stdin.on("data", (chunk: string) => {
	stdinBuffer += chunk;
	let nlIdx: number;
	while ((nlIdx = stdinBuffer.indexOf("\n")) !== -1) {
		const line = stdinBuffer.slice(0, nlIdx).trim();
		stdinBuffer = stdinBuffer.slice(nlIdx + 1);
		if (!line) continue;
		void processLine(line);
	}
});

process.stdin.on("end", () => {
	setTimeout(() => shutdown(0), 50);
});

process.stdin.resume();
