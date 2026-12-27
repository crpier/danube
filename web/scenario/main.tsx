// Share a palette preview without overwriting the viewer's saved preference.
const query = new URLSearchParams(location.search)
if (query.get("controls") === "1") document.documentElement.dataset.scenarioControls = ""
const preview = query.get("theme")
if (preview === "blood" || preview === "dark" || preview === "light") {
  document.documentElement.dataset.previewTheme = preview
  query.delete("theme")
}
if (query.has("controls") || document.documentElement.dataset.previewTheme) {
  query.delete("controls")
  history.replaceState(history.state, "", location.pathname + (query.size ? `?${query}` : "") + location.hash)
}
// Separate entry points: no ordinary session, activity or run reads on isolated hosts.
if (location.pathname === "/setup" || location.pathname === "/recovery") {
  void import("./setup-entry")
} else {
  void import("./workspace-entry")
}
