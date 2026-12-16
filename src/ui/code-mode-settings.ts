// Embedded in the same settings page and using its existing CSRF-protected action helper.
export const CODE_MODE_SETTINGS_SCRIPT = String.raw`function renderCodeModeTabs(s) {
  const requested = s.config?.effective?.codeMode === true;
  $("code-mode-approvals").hidden = !requested;
  const list = $("code-mode-tabs");
  list.replaceChildren();
  if (!requested) return;
  if (!s.codeMode) {
    list.textContent = s.config.restartRequired ? "Restart to apply the new setting." : "The local Code Mode runner is missing or invalid. Install a verified build for this platform.";
    return;
  }
  const tabs = s.status?.transport === "extension"
    ? (s.status.tabs || []).filter((tab) => tab.url.startsWith("https://"))
    : [];
  if (!tabs.length || !s.codeMode.recipient) {
    list.textContent = "Attach the current Chromium extension and refresh to choose an open HTTPS tab.";
    return;
  }
  const recipient = s.codeMode.recipient.id;
  const owner = document.createElement("p");
  owner.textContent = "Reads go only to the attaching MCP credential (fingerprint " + s.codeMode.recipient.label + ").";
  list.append(owner);
  for (const tab of tabs) {
    const label = document.createElement("span");
    const row = document.createElement("div");
    row.className = "profile-row";
    const url = new URL(tab.url);
    label.textContent = "#" + tab.tabId + " · " + url.host + url.pathname + " · " + (tab.title || "Untitled");
    const approved = s.codeMode.approvedTabs.some((item) => item.tabId === tab.tabId && item.url === tab.url);
    row.append(label);
    const target = { recipient, id: tab.tabId, url: tab.url };
    async function approve() {
      const { challenge } = await action({ action: "code-mode-prepare", ...target });
      if (!window.confirm("Allow MCP credential " + s.codeMode.recipient.label + " to read visible text from tab #" +
        tab.tabId + " at " + url.origin + url.pathname + " for up to 15 minutes? Only this document can be read.")) {
        await refresh();
        return;
      }
      await action({ action: "code-mode-approve", ...target, challenge });
      await refresh();
      notice("Approved the current document in tab #" + tab.tabId + ".");
    }
    if (approved) row.append(button("Revoke", async () => {
      await action({ action: "code-mode-revoke", ...target });
      await refresh();
      notice("Tab approval revoked.");
    }));
    row.append(button(approved ? "Reapprove current document" : "Allow text reads", approve));
    list.append(row);
  }
}`;
