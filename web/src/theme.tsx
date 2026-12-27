import { createSignal } from "solid-js"
import { Icon } from "./ui"

const next = { Light: "Dark", Dark: "Blood", Blood: "Light" } as const
type Theme = keyof typeof next
const key = "danube.theme"
function initial(): Theme {
  const preview = document.documentElement.dataset.previewTheme
  for (const name of Object.keys(next) as Theme[]) if (name.toLowerCase() === preview) return name
  try {
    const saved = localStorage.getItem(key)
    if (saved === "Dark" || saved === "Blood") return saved
  } catch {
    /* Storage is optional. */
  }
  return "Light"
}
function apply(theme: Theme) {
  document.documentElement.classList.toggle("night", theme === "Dark")
  document.documentElement.classList.toggle("blood", theme === "Blood")
  return theme
}
const [theme, setTheme] = createSignal(apply(initial()))

export function ThemeButton() {
  const description = () => `${theme()} theme · Switch to ${next[theme()]}`
  return (
    <button
      class="plain theme-switch"
      aria-label="Toggle theme"
      aria-description={description()}
      title={description()}
      onClick={() => {
        const value = next[theme()]
        setTheme(apply(value))
        try {
          localStorage.setItem(key, value)
        } catch {
          /* Retain the in-memory choice. */
        }
      }}
    >
      <Icon name={theme() === "Light" ? "moon" : theme() === "Dark" ? "drop" : "sun"} />
    </button>
  )
}
export { theme }
