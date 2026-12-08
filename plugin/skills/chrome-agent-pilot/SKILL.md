---
name: chrome-agent-pilot
description: Use this skill whenever the user wants to control their real, logged-in Google Chrome browser via the Chrome Agent Pilot extension. Covers multi-profile discovery and targeting, read-only tab listing without attaching a debugger, intelligent named tab groups, concurrent multi-tab driving, DOM snapshots with @ref handles, waiting for dynamic UI, clicking/filling/scrolling, screenshots, console/network inspection, and clean debugger release.
---

# Chrome Agent Pilot

`chrome-agent-pilot` connects your AI coding agent directly to your real, logged-in Google Chrome browser (across one or multiple named Chrome profiles) through the self-contained **Chrome Agent Pilot** extension and a token-authenticated Native Messaging relay (`com.chromeagentpilot.relay`).

## Workflow Rules

1. **Discover profiles & tabs read-only first**:
   - Call `list_profiles` to see connected Chrome profiles (e.g. `"Work"`, `"Personal"`, `"Default"`) and whether any are paused.
   - Call `list_tabs` (optionally filtered with `profile`) first. It queries Chrome via `chrome.tabs` and `chrome.tabGroups` over HTTP without attaching `chrome.debugger`, so it never shows Chrome's debugging infobar or modifies tab groups.
   - Check the returned `groups` list and each tab's `profile`, `groupTitle`, and `groupColor`.
2. **Target the right profile & use intelligent named tab groups (`groupName` + `groupColor`)**:
   - When multiple Chrome profiles are running, pass `profile` (e.g. `"Work"`) to `open_tab` (and whenever disambiguating an existing tab). Once opened or listed, Chrome Agent Pilot automatically routes `tabId` calls to the owning profile.
   - Only attach to or mutate an existing user tab when the user explicitly asks to work with it (or clearly refers to an already-open site/tab).
   - Otherwise, open fresh tabs with `open_tab` (`background: true` by default) and pass a short, meaningful `groupName` (1–3 words) and fitting `groupColor` (`cyan`, `blue`, `green`, `purple`, `orange`, `red`, `yellow`, `pink`, `grey`) so parallel workflows stay visually organized — e.g., `"AI News"` (`cyan`), `"Docs"` (`purple`), `"Local Dev"` (`orange`), `"Research"` (`blue`), `"Shopping"` (`yellow`).
   - If you omit `groupName`, Chrome Agent Pilot auto-infers a sensible group from the URL (falling back to `"Pilot"`).
   - Use `group_tabs` to organize, rename, recolor, collapse/expand, or ungroup any tabs without attaching `chrome.debugger`.
3. **Drive multiple tabs concurrently when appropriate**:
   - Chrome Agent Pilot multiplexes independent CDP sessions across tabs and profiles. When comparing pages, researching multiple links, or performing parallel workflows, call `open_tab`, `navigate`, `wait_for`, `snapshot`, `evaluate`, or `screenshot` in parallel across distinct `tabId` values.
4. **Inspect with `snapshot` before acting, and use `wait_for` for dynamic pages**:
   - Call `snapshot` on `tabId` to read the page title, URL, visible text, and interactive element handles (`@1`, `@2`, ...).
   - Pass `@ref` (or CSS `selector`) to `click` and `fill`. If the DOM updates or a ref becomes stale, call `snapshot` again for fresh refs.
   - Use `wait_for` (`selector`, `text`, `urlPattern`, or `state`) after navigation or clicks that trigger async loading instead of guessing fixed delays.
   - Use `screenshot` whenever visual verification or layout inspection is needed.
5. **Clean up properly when done (Option A)**:
   - Close temporary tabs you created solely for intermediate scraping/lookup with `close_tab` (accepts `tabId` or `tabIds`).
   - When keeping tabs open for the user, call `release_tab` (`tabId`, `tabIds`, `profile`, or omit all to release everything) to detach `chrome.debugger` and remove Chrome's debugging infobar:
     - **Pilot-created tabs** keep their named tab group by default so your task tabs remain neatly organized (pass `keepGroup: false` to ungroup them).
     - **Pre-existing ungrouped user tabs** are automatically ungrouped on release (pass `keepGroup: true` to keep them grouped).
6. **Dialogs, CAPTCHAs, Pause state, and safety**:
   - **Never bypass CAPTCHAs or anti-bot checks**: stop and ask the user to complete them directly in Chrome.
   - **Destructive actions**: ask the user before clicking destructive buttons (e.g., Delete, Submit payment, Send) or submitting irreversible actions.
   - **JavaScript dialogs**: if `snapshot` reports a `pendingDialog`, ask the user before accepting/dismissing with `handle_dialog` (or let them dismiss it in Chrome).
   - **If Chrome Agent Pilot is paused**: tell the user that automation is currently paused in that profile's Chrome Agent Pilot extension popup and ask them to toggle **Pause Automation** off to resume.
   - **If no relay is found**: explain that Chrome must be running with the **Chrome Agent Pilot** extension loaded and enabled (`chrome://extensions`).
