// Share a palette preview without overwriting the viewer's saved preference.
const preview = new URLSearchParams(location.search).get("theme")
if (preview === "blood" || preview === "dark" || preview === "light") {
  document.documentElement.dataset.previewTheme = preview
  history.replaceState(history.state, "", location.pathname + location.hash)
}
// Separate entry points: no ordinary session, activity or run reads on isolated hosts.
if (location.pathname === "/setup" || location.pathname === "/recovery") {
  void import("./setup-entry")
} else {
  void import("./workspace-entry")
}
