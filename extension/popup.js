const statusPill = document.getElementById("status-pill");
const profileNameInput = document.getElementById("profile-name-input");
const saveProfileBtn = document.getElementById("save-profile-btn");
const pauseToggle = document.getElementById("pause-toggle");
const tabsHeading = document.getElementById("tabs-heading");
const detachAllBtn = document.getElementById("detach-all-btn");
const tabsList = document.getElementById("tabs-list");
const errorBanner = document.getElementById("error-banner");
const relayInfo = document.getElementById("relay-info");
const reconnectBtn = document.getElementById("reconnect-btn");

let profileDirty = false;
let savedFeedbackTimer = null;

function sendBg(type, payload = {}) {
	return new Promise((resolve, reject) => {
		chrome.runtime.sendMessage({ type, ...payload }, (res) => {
			const runtimeErr = chrome.runtime.lastError;
			if (runtimeErr) {
				reject(new Error(runtimeErr.message));
				return;
			}
			if (!res?.ok) {
				reject(new Error(res?.error || "Unknown extension error"));
				return;
			}
			resolve(res.data);
		});
	});
}

function render(state) {
	if (state.paused) {
		statusPill.textContent = "Paused";
		statusPill.className = "pill pill-paused";
	} else if (state.hostConnected) {
		statusPill.textContent = "Connected";
		statusPill.className = "pill pill-connected";
	} else {
		statusPill.textContent = "Disconnected";
		statusPill.className = "pill pill-disconnected";
	}

	pauseToggle.checked = Boolean(state.paused);
	if (document.activeElement !== profileNameInput && !profileDirty) {
		profileNameInput.value = state.profileName || "Default";
	}

	const tabs = Array.isArray(state.attachedTabs) ? state.attachedTabs : [];
	tabsHeading.textContent = `Active Tabs (${tabs.length})`;
	detachAllBtn.disabled = tabs.length === 0;

	tabsList.innerHTML = "";
	if (tabs.length === 0) {
		const empty = document.createElement("div");
		empty.className = "empty-state";
		empty.textContent = state.paused
			? "Automation is paused."
			: "No tabs currently attached.";
		tabsList.appendChild(empty);
	} else {
		for (const tab of tabs) {
			const row = document.createElement("div");
			row.className = "tab-row";

			const info = document.createElement("div");
			info.className = "tab-info";
			info.title = "Click to focus tab";
			info.addEventListener("click", () => {
				void sendBg("focusTab", { tabId: tab.tabId }).catch(showError);
			});

			const titleRow = document.createElement("div");
			titleRow.className = "tab-title-row";

			const titleEl = document.createElement("div");
			titleEl.className = "tab-title";
			titleEl.textContent = tab.title || `Tab ${tab.tabId}`;
			titleRow.appendChild(titleEl);

			if (tab.groupName) {
				const pill = document.createElement("span");
				const color = tab.groupColor || "cyan";
				pill.className = `group-pill group-${color}`;
				pill.textContent = tab.groupName;
				titleRow.appendChild(pill);
			}

			const urlEl = document.createElement("div");
			urlEl.className = "tab-url";
			urlEl.textContent = tab.url || `tabId=${tab.tabId}`;

			info.appendChild(titleRow);
			info.appendChild(urlEl);

			const detachBtn = document.createElement("button");
			detachBtn.className = "btn-detach";
			detachBtn.type = "button";
			detachBtn.textContent = "Detach";
			detachBtn.addEventListener("click", async () => {
				detachBtn.disabled = true;
				try {
					const next = await sendBg("detachTab", { tabId: tab.tabId });
					render(next);
				} catch (err) {
					showError(err);
				}
			});

			row.appendChild(info);
			row.appendChild(detachBtn);
			tabsList.appendChild(row);
		}
	}

	if (state.hostConnected && state.hostPort) {
		relayInfo.textContent = `127.0.0.1:${state.hostPort}`;
	} else if (state.hostConnected) {
		relayInfo.textContent = "Relay: connected";
	} else {
		relayInfo.textContent = "Relay: offline";
	}

	if (state.lastError && !state.hostConnected) {
		errorBanner.hidden = false;
		errorBanner.textContent = state.lastError;
	} else {
		errorBanner.hidden = true;
		errorBanner.textContent = "";
	}
}

function showError(err) {
	errorBanner.hidden = false;
	errorBanner.textContent = err instanceof Error ? err.message : String(err);
}

async function refresh() {
	try {
		const state = await sendBg("getPopupState");
		render(state);
	} catch (err) {
		showError(err);
	}
}

async function saveProfileName() {
	saveProfileBtn.disabled = true;
	try {
		const next = await sendBg("setProfileName", { profileName: profileNameInput.value });
		profileDirty = false;
		profileNameInput.value = next.profileName || "Default";
		saveProfileBtn.textContent = "Saved";
		if (savedFeedbackTimer) clearTimeout(savedFeedbackTimer);
		savedFeedbackTimer = setTimeout(() => {
			saveProfileBtn.textContent = "Save";
		}, 1_200);
		render(next);
	} catch (err) {
		showError(err);
	} finally {
		saveProfileBtn.disabled = false;
	}
}

profileNameInput.addEventListener("input", () => {
	profileDirty = true;
});

profileNameInput.addEventListener("keydown", (ev) => {
	if (ev.key === "Enter") {
		ev.preventDefault();
		void saveProfileName();
	}
});

saveProfileBtn.addEventListener("click", () => {
	void saveProfileName();
});

pauseToggle.addEventListener("change", async () => {
	try {
		const next = await sendBg("setPaused", { paused: pauseToggle.checked });
		render(next);
	} catch (err) {
		showError(err);
	}
});

detachAllBtn.addEventListener("click", async () => {
	detachAllBtn.disabled = true;
	try {
		const next = await sendBg("detachAll");
		render(next);
	} catch (err) {
		showError(err);
	}
});

reconnectBtn.addEventListener("click", async () => {
	reconnectBtn.disabled = true;
	try {
		const next = await sendBg("reconnect");
		render(next);
	} catch (err) {
		showError(err);
	} finally {
		reconnectBtn.disabled = false;
	}
});

void refresh();
const pollTimer = setInterval(() => {
	void refresh();
}, 1_500);
window.addEventListener("unload", () => clearInterval(pollTimer));
