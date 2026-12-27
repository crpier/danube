import { render } from "@solidjs/web"
import { PublicBoard } from "./public-board"
import { App } from "./app"
import { httpSource } from "./http"

const root = document.getElementById("root")!
// Discard the whole viewer, including open dialogs, across a back/forward
// cache transition. The restored document must repeat session establishment.
function mount() {
  const source = httpSource()
  if (location.pathname === "/public") return render(() => <PublicBoard source={source} />, root)
  return render(() => <App source={source} />, root)
}
let dispose: (() => void) | undefined = mount()
function suspend() {
  if (!dispose) return
  dispose()
  dispose = undefined
  root.replaceChildren()
}
function restore() {
  dispose ??= mount()
}
document.addEventListener("freeze", suspend)
document.addEventListener("resume", restore)
window.addEventListener("pagehide", suspend)
window.addEventListener("pageshow", (e) => {
  if (e.persisted) restore()
})
