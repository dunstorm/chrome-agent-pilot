const NATIVE_HOST_NAME = "com.chromeagentpilot.relay";
const VERSION = "1.0.0";
const KEEPALIVE_ALARM = "chrome-agent-pilot-keepalive";
const PAUSE_STORAGE_KEY = "paused";
const PROFILE_NAME_KEY = "profileName";
const PROFILE_ID_KEY = "profileId";
const PAUSED_ERROR =
	"Chrome Agent Pilot is paused in the Chrome extension popup. Unpause it to resume automation.";

const VALID_GROUP_COLORS = new Set([
	"grey",
	"blue",
	"red",
	"yellow",
	"green",
	"pink",
	"purple",
	"cyan",
	"orange",
]);
const AUTO_PALETTE = ["cyan", "blue", "purple", "green", "orange", "pink", "yellow", "red"];

let port = null;
let hostConnected = false;
let hostPort = null;
let hostPid = null;
let lastError = null;
let paused = false;
let profileId = "";
let profileName = "Default";
let reconnectAttempt = 0;
let reconnectTimer = null;

/**
 * @type {Map<number, {
 *   tabId: number,
 *   windowId: number,
 *   claims: Set<string>,
 *   attachedAt: number,
 *   title: string,
 *   url: string,
 *   createdByPilot: boolean,
 *   originalGroupId: number,
 *   assignedGroupId: number | null,
 *   groupName: string | null,
 *   groupColor: string | null
 * }>}
 */
const attachedTabs = new Map();
/** @type {Map<number, Promise<any>>} */
const attachingLocks = new Map();
/** @type {Map<string, { groupId: number, name: string, color: string, windowId: number }>} */
const managedGroups = new Map();
/** @type {Set<number>} */
const managedGroupIds = new Set();
/** @type {Set<number>} */
const pilotCreatedTabs = new Set();
/** @type {Map<number, Promise<void>>} */
const groupLocks = new Map();

const initPromise = (async () => {
	try {
		const stored = await chrome.storage.local.get([
			PAUSE_STORAGE_KEY,
			PROFILE_NAME_KEY,
			PROFILE_ID_KEY,
		]);
		paused = Boolean(stored?.[PAUSE_STORAGE_KEY]);
		const rawName = typeof stored?.[PROFILE_NAME_KEY] === "string" ? stored[PROFILE_NAME_KEY].trim() : "";
		profileName = rawName ? rawName.slice(0, 32) : "Default";
		const rawId = typeof stored?.[PROFILE_ID_KEY] === "string" ? stored[PROFILE_ID_KEY].trim() : "";
		if (rawId) {
			profileId = rawId;
		} else {
			profileId = crypto.randomUUID();
			await chrome.storage.local.set({ [PROFILE_ID_KEY]: profileId });
		}
	} catch {
		paused = false;
		profileName = "Default";
		if (!profileId) profileId = crypto.randomUUID();
	}
	updateBadge();
	ensureKeepaliveAlarm();
	connectNative();
})();

function ensureKeepaliveAlarm() {
	try {
		chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
	} catch {}
}

function normalizeColor(color) {
	if (typeof color !== "string") return null;
	const c = color.trim().toLowerCase();
	return VALID_GROUP_COLORS.has(c) ? c : null;
}

function hashColorForName(name) {
	let h = 2166136261;
	for (let i = 0; i < name.length; i++) {
		h ^= name.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return AUTO_PALETTE[Math.abs(h) % AUTO_PALETTE.length];
}

function inferGroupFromUrl(rawUrl) {
	if (!rawUrl || rawUrl === "about:blank") {
		return { name: "Pilot", color: "cyan" };
	}
	let host = "";
	try {
		host = new URL(rawUrl).hostname.toLowerCase();
	} catch {
		return { name: "Pilot", color: "cyan" };
	}

	if (
		host === "localhost" ||
		host === "127.0.0.1" ||
		host === "[::1]" ||
		host === "0.0.0.0" ||
		host.endsWith(".local")
	) {
		return { name: "Local Dev", color: "orange" };
	}
	if (
		host === "github.com" ||
		host.endsWith(".github.com") ||
		host === "gitlab.com" ||
		host === "bitbucket.org" ||
		host === "codepen.io" ||
		host === "stackblitz.com"
	) {
		return { name: "Code", color: "purple" };
	}
	if (
		host === "arxiv.org" ||
		host.endsWith(".arxiv.org") ||
		host === "huggingface.co" ||
		host.endsWith(".huggingface.co") ||
		host.startsWith("scholar.google.") ||
		host === "semanticscholar.org" ||
		host === "openreview.net"
	) {
		return { name: "Research", color: "blue" };
	}
	if (
		host === "news.ycombinator.com" ||
		host === "techcrunch.com" ||
		host.endsWith(".techcrunch.com") ||
		host === "theverge.com" ||
		host.endsWith(".theverge.com") ||
		host === "simonwillison.net" ||
		host === "reuters.com" ||
		host.endsWith(".reuters.com") ||
		host === "bloomberg.com" ||
		host.endsWith(".bloomberg.com")
	) {
		return { name: "News", color: "cyan" };
	}
	if (
		host === "youtube.com" ||
		host.endsWith(".youtube.com") ||
		host === "youtu.be" ||
		host === "vimeo.com" ||
		host === "twitch.tv" ||
		host === "open.spotify.com"
	) {
		return { name: "Media", color: "red" };
	}
	if (
		host.startsWith("docs.") ||
		host === "developer.mozilla.org" ||
		host === "react.dev" ||
		host === "bun.sh" ||
		host === "nodejs.org" ||
		host.endsWith(".python.org") ||
		host === "typescriptlang.org"
	) {
		return { name: "Docs", color: "blue" };
	}
	if (
		host === "mail.google.com" ||
		host === "calendar.google.com" ||
		host === "drive.google.com" ||
		host === "docs.google.com" ||
		host === "notion.so" ||
		host.endsWith(".notion.so") ||
		host === "slack.com" ||
		host.endsWith(".slack.com") ||
		host === "linear.app" ||
		host === "figma.com"
	) {
		return { name: "Workspace", color: "green" };
	}
	if (
		host.includes("amazon.") ||
		host.includes("flipkart.") ||
		host.includes("ebay.")
	) {
		return { name: "Shopping", color: "yellow" };
	}

	return { name: "Pilot", color: "cyan" };
}

function resolveGroupSpec(opts, rawUrl) {
	const rawName = typeof opts?.groupName === "string" ? opts.groupName.trim() : "";
	const explicitColor = normalizeColor(opts?.groupColor);
	if (rawName) {
		const name = rawName.slice(0, 40);
		return {
			name,
			color: explicitColor || hashColorForName(name),
			explicitColor,
		};
	}
	const inferred = inferGroupFromUrl(rawUrl);
	return {
		name: inferred.name,
		color: explicitColor || inferred.color,
		explicitColor,
	};
}

function groupCacheKey(windowId, name) {
	return `${windowId}:${name.toLowerCase()}`;
}

function updateBadge() {
	try {
		if (paused) {
			chrome.action.setBadgeText({ text: "OFF" });
			chrome.action.setBadgeBackgroundColor({ color: "#d97706" });
			return;
		}
		if (!hostConnected) {
			chrome.action.setBadgeText({ text: "!" });
			chrome.action.setBadgeBackgroundColor({ color: "#dc2626" });
			return;
		}
		const count = attachedTabs.size;
		chrome.action.setBadgeText({ text: count > 0 ? String(count) : "" });
		if (count > 0) {
			chrome.action.setBadgeBackgroundColor({ color: "#0891b2" });
		}
	} catch {}
}

function postToHost(msg) {
	if (!port) return false;
	try {
		port.postMessage(msg);
		return true;
	} catch (err) {
		lastError = err instanceof Error ? err.message : String(err);
		return false;
	}
}

function scheduleReconnect() {
	if (reconnectTimer) return;
	const delayMs = Math.min(15_000, 1_000 * Math.pow(2, reconnectAttempt));
	reconnectAttempt = Math.min(reconnectAttempt + 1, 5);
	reconnectTimer = setTimeout(() => {
		reconnectTimer = null;
		connectNative();
	}, delayMs);
}

function connectNative() {
	if (port) return;
	if (reconnectTimer) {
		clearTimeout(reconnectTimer);
		reconnectTimer = null;
	}
	try {
		const nextPort = chrome.runtime.connectNative(NATIVE_HOST_NAME);
		port = nextPort;
		hostConnected = true;
		lastError = null;
		reconnectAttempt = 0;

		nextPort.onMessage.addListener((msg) => {
			void handleHostMessage(msg);
		});

		nextPort.onDisconnect.addListener(() => {
			const disconnectErr = chrome.runtime.lastError?.message;
			if (port === nextPort) {
				port = null;
				hostConnected = false;
				hostPort = null;
				hostPid = null;
				if (disconnectErr) lastError = disconnectErr;
				updateBadge();
				scheduleReconnect();
			}
		});

		postToHost({
			type: "hello",
			version: VERSION,
			paused,
			profileId,
			profileName,
			browser: navigator.userAgent,
			attachedCount: attachedTabs.size,
		});
		updateBadge();
	} catch (err) {
		port = null;
		hostConnected = false;
		lastError = err instanceof Error ? err.message : String(err);
		updateBadge();
		scheduleReconnect();
	}
}

function withWindowGroupLock(windowId, fn) {
	const prev = groupLocks.get(windowId) || Promise.resolve();
	const next = prev.then(fn, fn);
	const tracked = next.finally(() => {
		if (groupLocks.get(windowId) === tracked) {
			groupLocks.delete(windowId);
		}
	});
	groupLocks.set(windowId, tracked);
	return next;
}

async function assignTabsToNamedGroup(tabIds, windowId, spec, collapsed = undefined) {
	if (!Number.isFinite(windowId) || tabIds.length === 0) return null;
	return await withWindowGroupLock(windowId, async () => {
		const key = groupCacheKey(windowId, spec.name);
		let gid;
		let existingGroup = null;

		const cached = managedGroups.get(key);
		if (cached) {
			try {
				const g = await chrome.tabGroups.get(cached.groupId);
				if (g && g.windowId === windowId) {
					gid = g.id;
					existingGroup = g;
				}
			} catch {
				managedGroups.delete(key);
				managedGroupIds.delete(cached.groupId);
			}
		}

		if (gid === undefined) {
			try {
				const matches = await chrome.tabGroups.query({ windowId, title: spec.name });
				if (Array.isArray(matches) && matches.length > 0) {
					gid = matches[0].id;
					existingGroup = matches[0];
				}
			} catch {}
		}

		let finalColor = spec.color;
		if (gid !== undefined) {
			try {
				await chrome.tabs.group({ groupId: gid, tabIds });
				const updateProps = {};
				if (spec.explicitColor && existingGroup?.color !== spec.explicitColor) {
					updateProps.color = spec.explicitColor;
					finalColor = spec.explicitColor;
				} else if (existingGroup?.color) {
					finalColor = existingGroup.color;
				}
				if (typeof collapsed === "boolean") {
					updateProps.collapsed = collapsed;
				}
				if (Object.keys(updateProps).length > 0) {
					await chrome.tabGroups.update(gid, updateProps);
				}
			} catch {
				gid = undefined;
			}
		}

		if (gid === undefined) {
			gid = await chrome.tabs.group({
				tabIds,
				createProperties: { windowId },
			});
			const updateProps = { title: spec.name, color: spec.color };
			if (typeof collapsed === "boolean") {
				updateProps.collapsed = collapsed;
			}
			try {
				await chrome.tabGroups.update(gid, updateProps);
			} catch {}
			finalColor = spec.color;
		}

		managedGroups.set(key, { groupId: gid, name: spec.name, color: finalColor, windowId });
		managedGroupIds.add(gid);
		return { groupId: gid, name: spec.name, color: finalColor, windowId };
	});
}

async function ungroupIfMatches(tabId, expectedGroupId) {
	if (expectedGroupId === null || expectedGroupId === undefined) return;
	let tab;
	try {
		tab = await chrome.tabs.get(tabId);
	} catch {
		return;
	}
	if (tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE && tab.groupId === expectedGroupId) {
		try {
			await chrome.tabs.ungroup(tabId);
		} catch {}
	}
}

async function claimTab(tabId, clientId, opts = {}) {
	if (paused) throw new Error(PAUSED_ERROR);
	const numericTabId = Number(tabId);
	if (!Number.isFinite(numericTabId)) {
		throw new Error(`Invalid tabId: ${tabId}`);
	}

	const existing = attachedTabs.get(numericTabId);
	if (existing) {
		if (clientId) existing.claims.add(String(clientId));
		try {
			const tab = await chrome.tabs.get(numericTabId);
			existing.windowId = tab.windowId;
			existing.title = tab.title || existing.title;
			existing.url = tab.url || existing.url;
			if (opts.groupName) {
				const spec = resolveGroupSpec(opts, existing.url);
				const grp = await assignTabsToNamedGroup([numericTabId], tab.windowId, spec);
				if (grp) {
					existing.assignedGroupId = grp.groupId;
					existing.groupName = grp.name;
					existing.groupColor = grp.color;
				}
			}
		} catch {}
		updateBadge();
		return {
			tabId: existing.tabId,
			windowId: existing.windowId,
			sessionId: String(existing.tabId),
			title: existing.title,
			url: existing.url,
			groupId: existing.assignedGroupId,
			groupName: existing.groupName,
			groupColor: existing.groupColor,
		};
	}

	const pendingAttach = attachingLocks.get(numericTabId);
	if (pendingAttach) {
		const res = await pendingAttach;
		const entry = attachedTabs.get(numericTabId);
		if (entry && clientId) entry.claims.add(String(clientId));
		return res;
	}

	const attachPromise = (async () => {
		const tab = await chrome.tabs.get(numericTabId);
		const originalGroupId =
			typeof tab.groupId === "number" ? tab.groupId : chrome.tabGroups.TAB_GROUP_ID_NONE;
		const createdByPilot = Boolean(opts.createdByPilot || pilotCreatedTabs.has(numericTabId));

		try {
			await chrome.debugger.attach({ tabId: numericTabId }, "1.3");
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (/another debugger/i.test(msg)) {
				throw new Error(
					`Another debugger (such as Chrome DevTools) is already attached to tab ${numericTabId}. Close DevTools on that tab and try again.`,
				);
			}
			throw err;
		}

		let assignedGroupId = null;
		let groupName = null;
		let groupColor = null;

		const hasExistingUserGroup =
			!createdByPilot && originalGroupId !== chrome.tabGroups.TAB_GROUP_ID_NONE && !opts.groupName;

		if (hasExistingUserGroup) {
			try {
				const existingGroup = await chrome.tabGroups.get(originalGroupId);
				assignedGroupId = originalGroupId;
				groupName = existingGroup?.title || null;
				groupColor = existingGroup?.color || null;
			} catch {}
		} else {
			const spec = resolveGroupSpec(opts, opts.intendedUrl || tab.url || "");
			try {
				const grp = await assignTabsToNamedGroup([numericTabId], tab.windowId, spec);
				if (grp) {
					assignedGroupId = grp.groupId;
					groupName = grp.name;
					groupColor = grp.color;
				}
			} catch {}
		}

		const claims = new Set();
		if (clientId) claims.add(String(clientId));
		const entry = {
			tabId: numericTabId,
			windowId: tab.windowId,
			claims,
			attachedAt: Date.now(),
			title: tab.title || "",
			url: tab.url || "",
			createdByPilot,
			originalGroupId,
			assignedGroupId,
			groupName,
			groupColor,
		};
		attachedTabs.set(numericTabId, entry);

		updateBadge();
		postToHost({ type: "stateUpdate", paused, attachedCount: attachedTabs.size });

		return {
			tabId: numericTabId,
			windowId: tab.windowId,
			sessionId: String(numericTabId),
			title: entry.title,
			url: entry.url,
			groupId: entry.assignedGroupId,
			groupName: entry.groupName,
			groupColor: entry.groupColor,
		};
	})();

	attachingLocks.set(numericTabId, attachPromise);
	try {
		return await attachPromise;
	} finally {
		if (attachingLocks.get(numericTabId) === attachPromise) {
			attachingLocks.delete(numericTabId);
		}
	}
}

async function openTab(params, clientId) {
	if (paused) throw new Error(PAUSED_ERROR);
	const url = typeof params?.url === "string" && params.url.trim() ? params.url.trim() : "about:blank";
	const active = params?.background === false;
	const createOpts = { url, active };
	if (params?.windowId !== undefined && Number.isFinite(Number(params.windowId))) {
		createOpts.windowId = Number(params.windowId);
	}
	const tab = await chrome.tabs.create(createOpts);
	if (tab.id === undefined) {
		throw new Error("chrome.tabs.create did not return a tab ID.");
	}
	pilotCreatedTabs.add(tab.id);
	return await claimTab(tab.id, clientId, {
		createdByPilot: true,
		groupName: params?.groupName,
		groupColor: params?.groupColor,
		intendedUrl: url,
	});
}

async function releaseTab(tabId, clientId, force = false, reason = null, opts = {}) {
	const numericTabId = Number(tabId);
	const entry = attachedTabs.get(numericTabId);
	if (!entry) {
		if (force && opts.keepGroup === false) {
			try {
				const t = await chrome.tabs.get(numericTabId);
				if (managedGroupIds.has(t.groupId)) {
					await chrome.tabs.ungroup(numericTabId);
				}
			} catch {}
		}
		return { detached: false, tabId: numericTabId };
	}

	if (!force && clientId) {
		entry.claims.delete(String(clientId));
		if (entry.claims.size > 0) {
			return { detached: false, tabId: numericTabId, remainingClaims: entry.claims.size };
		}
	}

	attachedTabs.delete(numericTabId);
	try {
		await chrome.debugger.detach({ tabId: numericTabId });
	} catch {}

	// Option A: keep group by default for Pilot-created tabs; ungroup pre-existing ungrouped tabs
	const shouldKeepGroup = typeof opts.keepGroup === "boolean" ? opts.keepGroup : entry.createdByPilot;
	if (
		!shouldKeepGroup &&
		entry.originalGroupId === chrome.tabGroups.TAB_GROUP_ID_NONE &&
		entry.assignedGroupId !== null
	) {
		await ungroupIfMatches(numericTabId, entry.assignedGroupId);
	}

	updateBadge();
	postToHost({
		type: "tabDetached",
		tabId: numericTabId,
		reason: reason || (force ? "user" : "released"),
		attachedCount: attachedTabs.size,
	});
	return { detached: true, tabId: numericTabId, keptGroup: shouldKeepGroup };
}

async function releaseClient(clientId, opts = {}) {
	const sid = String(clientId || "");
	if (!sid) return { released: [] };
	const targets = [];
	for (const [tabId, entry] of attachedTabs.entries()) {
		if (entry.claims.has(sid)) {
			targets.push(tabId);
		}
	}
	const results = await Promise.allSettled(
		targets.map((tabId) => releaseTab(tabId, sid, false, null, opts)),
	);
	return {
		released: targets.filter((_, idx) => results[idx]?.status === "fulfilled"),
	};
}

async function detachAllTabs(reason = "user") {
	const targets = [...attachedTabs.keys()];
	await Promise.allSettled(targets.map((tabId) => releaseTab(tabId, null, true, reason, {})));
	updateBadge();
	return { detachedCount: targets.length, tabIds: targets };
}

async function listTabs() {
	if (paused) throw new Error(PAUSED_ERROR);
	const [tabs, allGroups] = await Promise.all([
		chrome.tabs.query({}),
		chrome.tabGroups.query({}).catch(() => []),
	]);

	const groupById = new Map();
	const tabCountByGroup = new Map();
	for (const g of allGroups) {
		groupById.set(g.id, g);
		tabCountByGroup.set(g.id, 0);
	}
	for (const t of tabs) {
		if (typeof t.groupId === "number" && t.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
			tabCountByGroup.set(t.groupId, (tabCountByGroup.get(t.groupId) || 0) + 1);
		}
	}

	return {
		tabs: tabs
			.filter((t) => t.id !== undefined)
			.map((t) => {
				const gid =
					typeof t.groupId === "number" && t.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE
						? t.groupId
						: null;
				const g = gid !== null ? groupById.get(gid) : null;
				return {
					tabId: t.id,
					windowId: t.windowId,
					active: Boolean(t.active),
					title: t.title || "",
					url: t.url || "",
					attached: attachedTabs.has(t.id),
					groupId: gid,
					groupTitle: g?.title || null,
					groupColor: g?.color || null,
					inPilotGroup: gid !== null && managedGroupIds.has(gid),
				};
			}),
		groups: allGroups.map((g) => ({
			groupId: g.id,
			windowId: g.windowId,
			title: g.title || "",
			color: g.color || "grey",
			collapsed: Boolean(g.collapsed),
			tabCount: tabCountByGroup.get(g.id) || 0,
		})),
	};
}

async function groupTabs(params) {
	if (paused) throw new Error(PAUSED_ERROR);
	const rawIds = Array.isArray(params?.tabIds) ? params.tabIds : [];
	const numericIds = [...new Set(rawIds.map(Number).filter((n) => Number.isFinite(n)))];
	if (numericIds.length === 0) {
		throw new Error("groupTabs requires a non-empty tabIds array.");
	}

	if (params?.ungroup === true) {
		await chrome.tabs.ungroup(numericIds);
		for (const id of numericIds) {
			const entry = attachedTabs.get(id);
			if (entry) {
				entry.assignedGroupId = null;
				entry.groupName = null;
				entry.groupColor = null;
			}
		}
		return { ungrouped: numericIds };
	}

	const tabObjs = await Promise.all(numericIds.map((id) => chrome.tabs.get(id)));
	const byWindow = new Map();
	for (const t of tabObjs) {
		if (!byWindow.has(t.windowId)) byWindow.set(t.windowId, []);
		byWindow.get(t.windowId).push(t);
	}

	const collapsed = typeof params?.collapsed === "boolean" ? params.collapsed : undefined;
	const groups = [];

	for (const [windowId, winTabs] of byWindow.entries()) {
		const spec = resolveGroupSpec(params, winTabs[0]?.url || "");
		const winTabIds = winTabs.map((t) => t.id);
		const grp = await assignTabsToNamedGroup(winTabIds, windowId, spec, collapsed);
		if (grp) {
			groups.push({ ...grp, tabIds: winTabIds });
			for (const id of winTabIds) {
				const entry = attachedTabs.get(id);
				if (entry) {
					entry.assignedGroupId = grp.groupId;
					entry.groupName = grp.name;
					entry.groupColor = grp.color;
				}
			}
		}
	}

	return { groups };
}

async function activateTab(tabId) {
	if (paused) throw new Error(PAUSED_ERROR);
	const numericTabId = Number(tabId);
	const tab = await chrome.tabs.update(numericTabId, { active: true });
	if (tab?.windowId !== undefined) {
		try {
			await chrome.windows.update(tab.windowId, { focused: true });
		} catch {}
	}
	return { tabId: numericTabId, activated: true };
}

async function closeTab(tabId) {
	if (paused) throw new Error(PAUSED_ERROR);
	const numericTabId = Number(tabId);
	attachedTabs.delete(numericTabId);
	pilotCreatedTabs.delete(numericTabId);
	try {
		await chrome.debugger.detach({ tabId: numericTabId });
	} catch {}
	await chrome.tabs.remove(numericTabId);
	updateBadge();
	postToHost({ type: "stateUpdate", paused, attachedCount: attachedTabs.size });
	return { tabId: numericTabId, closed: true };
}

async function runCdp(params) {
	if (paused) throw new Error(PAUSED_ERROR);
	const numericTabId = Number(params?.tabId);
	const method = typeof params?.method === "string" ? params.method : "";
	const clientId = typeof params?.clientId === "string" ? params.clientId : undefined;
	if (!Number.isFinite(numericTabId) || !method) {
		throw new Error("cdp requires tabId and method.");
	}
	if (!attachedTabs.has(numericTabId)) {
		await claimTab(numericTabId, clientId);
	} else if (clientId) {
		attachedTabs.get(numericTabId)?.claims.add(clientId);
	}
	const cdpParams =
		params?.params && typeof params.params === "object" ? params.params : {};
	return await chrome.debugger.sendCommand({ tabId: numericTabId }, method, cdpParams);
}

async function setPaused(nextPaused) {
	paused = Boolean(nextPaused);
	await chrome.storage.local.set({ [PAUSE_STORAGE_KEY]: paused });
	if (paused) {
		await detachAllTabs("paused");
	}
	updateBadge();
	postToHost({
		type: "pausedChanged",
		paused,
		attachedCount: attachedTabs.size,
	});
	return getPopupState();
}

async function setProfileName(rawName) {
	const cleaned = typeof rawName === "string" ? rawName.trim().slice(0, 32) : "";
	profileName = cleaned || "Default";
	await chrome.storage.local.set({ [PROFILE_NAME_KEY]: profileName });
	postToHost({
		type: "profileUpdated",
		profileId,
		profileName,
	});
	return getPopupState();
}

function getPopupState() {
	return {
		hostConnected,
		hostPort,
		hostPid,
		paused,
		profileId,
		profileName,
		lastError,
		attachedTabs: [...attachedTabs.values()]
			.sort((a, b) => a.attachedAt - b.attachedAt)
			.map((t) => ({
				tabId: t.tabId,
				windowId: t.windowId,
				title: t.title || "(untitled)",
				url: t.url || "",
				groupName: t.groupName || null,
				groupColor: t.groupColor || null,
				claimCount: t.claims.size,
				attachedAt: t.attachedAt,
			})),
	};
}

async function dispatchHostAction(action, params) {
	switch (action) {
		case "listTabs":
			return await listTabs();
		case "openTab":
			return await openTab(params, params?.clientId);
		case "claimTab":
			return await claimTab(params?.tabId, params?.clientId, {
				groupName: params?.groupName,
				groupColor: params?.groupColor,
			});
		case "releaseTab":
			return await releaseTab(params?.tabId, params?.clientId, false, null, {
				keepGroup: params?.keepGroup,
			});
		case "releaseClient":
			return await releaseClient(params?.clientId, { keepGroup: params?.keepGroup });
		case "detachAll":
			return await detachAllTabs("relay");
		case "groupTabs":
			return await groupTabs(params);
		case "activateTab":
			return await activateTab(params?.tabId);
		case "closeTab":
			return await closeTab(params?.tabId);
		case "cdp":
			return await runCdp(params);
		default:
			throw new Error(`Unsupported extension action: ${action}`);
	}
}

async function handleHostMessage(msg) {
	await initPromise;
	if (!msg || typeof msg !== "object") return;

	if (msg.type === "hostReady") {
		hostConnected = true;
		hostPort = typeof msg.port === "number" ? msg.port : null;
		hostPid = typeof msg.pid === "number" ? msg.pid : null;
		updateBadge();
		return;
	}

	if (msg.type === "request") {
		const reqId = msg.reqId;
		const action = msg.action;
		const params = msg.params && typeof msg.params === "object" ? msg.params : {};
		try {
			const result = await dispatchHostAction(action, params);
			postToHost({ type: "response", reqId, ok: true, result: result ?? {} });
		} catch (err) {
			postToHost({
				type: "response",
				reqId,
				ok: false,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}
}

// ---------------------------------------------------------------------------
// Chrome Event Listeners
// ---------------------------------------------------------------------------

chrome.debugger.onEvent.addListener((source, method, params) => {
	if (source.tabId === undefined) return;
	postToHost({
		type: "cdpEvent",
		tabId: source.tabId,
		method,
		params: params ?? {},
	});
});

chrome.debugger.onDetach.addListener((source, reason) => {
	if (source.tabId === undefined) return;
	const tabId = source.tabId;
	const entry = attachedTabs.get(tabId);
	attachedTabs.delete(tabId);
	if (entry && !entry.createdByPilot && entry.originalGroupId === chrome.tabGroups.TAB_GROUP_ID_NONE) {
		void ungroupIfMatches(tabId, entry.assignedGroupId);
	}
	updateBadge();
	if (entry) {
		postToHost({
			type: "tabDetached",
			tabId,
			reason: reason || "detached",
			attachedCount: attachedTabs.size,
		});
	}
});

chrome.tabs.onRemoved.addListener((tabId) => {
	pilotCreatedTabs.delete(tabId);
	const existed = attachedTabs.delete(tabId);
	updateBadge();
	if (existed) {
		postToHost({
			type: "tabClosed",
			tabId,
			attachedCount: attachedTabs.size,
		});
	}
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
	const entry = attachedTabs.get(tabId);
	if (!entry) return;
	if (typeof changeInfo.title === "string") entry.title = changeInfo.title;
	else if (typeof tab?.title === "string") entry.title = tab.title;
	if (typeof changeInfo.url === "string") entry.url = changeInfo.url;
	else if (typeof tab?.url === "string") entry.url = tab.url;
	if (typeof tab?.windowId === "number") entry.windowId = tab.windowId;
});

chrome.alarms.onAlarm.addListener((alarm) => {
	if (alarm.name !== KEEPALIVE_ALARM) return;
	if (!port) {
		connectNative();
	} else {
		postToHost({ type: "pong" });
	}
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
	(async () => {
		await initPromise;
		switch (msg?.type) {
			case "getPopupState":
				return getPopupState();
			case "setPaused":
				return await setPaused(msg.paused);
			case "setProfileName":
				return await setProfileName(msg.profileName);
			case "detachTab":
				await releaseTab(msg.tabId, null, true, "user", {});
				return getPopupState();
			case "detachAll":
				await detachAllTabs("user");
				return getPopupState();
			case "focusTab": {
				const tab = await chrome.tabs.update(Number(msg.tabId), { active: true });
				if (tab?.windowId !== undefined) {
					await chrome.windows.update(tab.windowId, { focused: true });
				}
				return { ok: true };
			}
			case "reconnect":
				if (port) {
					try {
						port.disconnect();
					} catch {}
					port = null;
				}
				hostConnected = false;
				connectNative();
				await new Promise((r) => setTimeout(r, 150));
				return getPopupState();
			default:
				throw new Error(`Unknown popup action: ${msg?.type}`);
		}
	})()
		.then((res) => sendResponse({ ok: true, data: res }))
		.catch((err) =>
			sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }),
		);
	return true;
});
