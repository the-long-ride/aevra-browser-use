// Embedded in the same settings page and using its existing CSRF-protected action helper.
export const CODE_MODE_SETTINGS_SCRIPT = String.raw`function renderCodeModeTabs(s) {
  $("code-mode-approvals").hidden = !s.codeMode;
  const list = $("code-mode-tabs");
  list.replaceChildren();
  if (!s.codeMode) return;
  const tabs = s.status?.transport === "extension"
    ? (s.status.tabs || []).filter((tab) => tab.url.startsWith("https://"))
    : [];
  if (!tabs.length) {
    list.textContent = "Attach the current Chromium extension and refresh to choose an open HTTPS tab.";
    return;
  }
  for (const tab of tabs) {
    const label = document.createElement("span");
    const row = document.createElement("div");
    row.className = "profile-row";
    const url = new URL(tab.url);
    label.textContent = "#" + tab.tabId + " · " + url.host + url.pathname + " · " + (tab.title || "Untitled");
    const approved = s.codeMode.approvedTabs.some((item) => item.tabId === tab.tabId && item.url === tab.url);
    row.append(label);
    row.append(button(approved ? "Revoke" : "Allow text reads", async () => {
      const change = approved ? "code-mode-revoke" : "code-mode-approve";
      await action({ action: change, id: tab.tabId, url: tab.url });
      await refresh();
      notice(approved ? "Tab approval revoked." : "Approved tab #" + tab.tabId + " for 15 minutes or until it changes.");
    }));
    if (approved) row.append(button("Reapprove current document", async () => {
      await action({ action: "code-mode-approve", id: tab.tabId, url: tab.url });
      await refresh();
      notice("Approved the current document in tab #" + tab.tabId + ".");
    }));
    list.append(row);
  }
}`;
