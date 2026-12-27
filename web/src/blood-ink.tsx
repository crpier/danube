import { riverWake, type Wake, type Point } from "./ink-wake"
import { createEffect, createSignal, onSettled, Show } from "solid-js"
import { theme } from "./theme"
import { inkScene } from "./ink-3d"
import { paintInk } from "./ink-flow"

// Keep a manual pause across route changes, without saving it to the browser.
const motion = matchMedia("(prefers-reduced-motion: reduce), (forced-colors: active)")
const [still, setStill] = createSignal(motion.matches)
let paused = false
type Artwork = "current" | "delta" | "confluence" | "overview" | "quiet"
function Liquid(p: { ribbon: boolean; braid?: number; art?: Artwork }) {
  let canvas!: HTMLCanvasElement, backup!: HTMLCanvasElement
  let sync = () => {}
  let repaint = () => {}
  let braid = p.braid ?? 0
  let target = braid
  createEffect(
    () => p.braid ?? 0,
    (value) => {
      target = value
      if (stopped) {
        braid = target
        repaint()
      }
    },
  )
  let stopped = still()
  createEffect(still, (value) => {
    stopped = value
    document.documentElement.classList.toggle("ink-still", value)
    sync()
  })
  onSettled(() => {
    let scene: ReturnType<typeof inkScene>
    const primary = canvas
    function initialize(fallback = false) {
      try {
        scene = fallback ? undefined : inkScene(primary, p.ribbon)
      } catch {
        scene = undefined
      }
      canvas = scene ? primary : backup
      primary.hidden = !scene
      backup.hidden = !!scene
      primary.className = scene ? "blood-ink" : "ink-backup"
      backup.className = scene ? "ink-backup" : "blood-ink"
      canvas.dataset.renderer = scene ? "webgl2" : "canvas2d"
    }
    initialize()
    let frame = 0,
      last = 0,
      elapsed = 0,
      visible = false,
      width = 0
    const surface = canvas.parentElement!
    let wake: Wake | undefined
    let pointer: Point | undefined
    let shore: Path2D | undefined
    let separate = true
    let ended = false
    function leave() {
      // A quick tap can end before the next frame. Keep the final point,
      // but never draw a bridge across a control or a gap in the shore.
      ended = true
    }
    function pulse(event: PointerEvent) {
      if (stopped || !visible || !width || !(event.target instanceof Element)) return
      if (
        event.target.closest(
          "a,button,input,textarea,select,label,summary,[role=button],.panel,.attention,.milestones,.delivery-alert",
        )
      )
        return leave()
      const bounds = canvas.getBoundingClientRect()
      const x = (event.clientX - bounds.left) / bounds.width,
        y = (event.clientY - bounds.top) / bounds.height
      if (!(x >= 0 && x < 1 && y >= 0 && y < 1)) return leave()
      if (p.ribbon && (x < 0.27 || (surface.querySelector(".admin") && y > 0.68))) return leave()
      const point = { x: x * width, y: y * 300 }
      const inside = scene
        ? scene.covers(point.x, point.y, width, elapsed, braid)
        : shore && backup.getContext("2d")?.isPointInPath(shore, x * backup.width, y * backup.height)
      if (!inside) return leave()
      if (ended) separate = true
      ended = false
      pointer = point
    }
    function pressure(dt: number) {
      if (pointer) wake ??= riverWake(width, p.ribbon)
      wake?.advance(dt, pointer, separate)
      if (pointer) separate = ended
      pointer = undefined
      if (!wake?.active) wake = undefined
    }
    // Place the reflection before revealing it. Only subsequent motion has
    // inertia; on exit it fades in place instead of drifting back to center.
    let wet: HTMLElement | null = null
    let pending = 0,
      lastMove = 0,
      x = 0,
      y = 0,
      targetX = 0,
      targetY = 0
    function dry() {
      cancelAnimationFrame(pending)
      pending = 0
      wet?.removeAttribute("data-reflection")
      wet = null
    }
    function position() {
      wet?.style.setProperty("--ink-x", `${Math.round(x)}px`)
      wet?.style.setProperty("--ink-y", `${Math.round(y)}px`)
    }
    function follow(now: number) {
      pending = 0
      if (!wet || stopped) return
      const blend = 1 - Math.exp(-Math.max(0, now - lastMove) / 83)
      lastMove = now
      x += (targetX - x) * blend
      y += (targetY - y) * blend
      const moving = Math.hypot(targetX - x, targetY - y) > 0.5
      if (moving) pending = requestAnimationFrame(follow)
      else {
        x = targetX
        y = targetY
      }
      position()
    }
    function trail(event: PointerEvent) {
      if (stopped || event.pointerType === "touch" || !(event.target instanceof Element)) return dry()
      const next = event.target.closest<HTMLElement>(
        ".panel,.metrics article,.wait-row,.attention,.receipt-list a,.admin-cards a,.review-facts,.versions,.milestones,.observations",
      )
      if (!next) return dry()
      const box = next.getBoundingClientRect()
      targetX = event.clientX - box.left
      targetY = event.clientY - box.top
      if (next !== wet) {
        dry()
        wet = next
        x = targetX
        y = targetY
        position()
        wet.setAttribute("data-reflection", "")
      } else if (!pending) {
        lastMove = performance.now()
        pending = requestAnimationFrame(follow)
      }
    }
    if (p.ribbon) {
      surface.addEventListener("pointermove", trail)
      surface.addEventListener("pointerleave", dry)
    }
    surface.addEventListener("pointermove", pulse)
    surface.addEventListener("pointerdown", pulse)
    surface.addEventListener("pointerleave", leave)
    function draw() {
      if (scene) scene.draw(width, elapsed, wake, braid)
      else {
        const ctx = backup.getContext("2d")
        if (ctx) {
          ctx.setTransform(backup.width / width, 0, 0, backup.height / 300, 0, 0)
          shore = paintInk(ctx, width, elapsed, wake, p.ribbon, braid)
        }
      }
    }
    repaint = () => {
      if (width) draw()
    }
    // On slow renderers trade resolution, not continuity, for frame time.
    let slow = 0
    function tick(now: number) {
      if (!last || now - last >= 1000 / (wake || pointer ? 60 : 30) - 1) {
        if (last) {
          if (scene && now - last > 55 && canvas.height > 185) {
            if (++slow >= 10) {
              const scale = Math.max(0.78, 180 / canvas.height)
              canvas.width = Math.round(canvas.width * scale)
              canvas.height = Math.round(canvas.height * scale)
              slow = 0
            }
          } else slow = Math.max(0, slow - 1)
          const dt = Math.min(0.08, (now - last) / 1000)
          elapsed += dt
          pressure(dt)
        }
        braid += (target - braid) * 0.105
        last = now
        draw()
      }
      frame = requestAnimationFrame(tick)
    }
    sync = () => {
      cancelAnimationFrame(frame)
      last = 0
      if (stopped || document.hidden) dry()
      pointer = undefined
      leave()
      if (visible && width && !document.hidden && !stopped) frame = requestAnimationFrame(tick)
    }
    const resize = new ResizeObserver(([entry]) => {
      if (!entry) return
      const { width: w, height: h } = entry.contentRect
      if (!w || !h) return
      const scale = Math.min(2, devicePixelRatio, 2400 / w, 900 / h)
      canvas.width = Math.round(w * scale)
      canvas.height = Math.round(h * scale)
      if (width !== (300 * w) / h) wake = undefined
      width = (300 * w) / h

      draw()
      sync()
    })
    function lost(event: Event) {
      event.preventDefault()
      viewport.unobserve(canvas)
      resize.unobserve(canvas)
      initialize(true)
      resize.observe(canvas)
      viewport.observe(canvas)
    }
    function restored() {
      viewport.unobserve(canvas)
      resize.unobserve(canvas)
      initialize()
      resize.observe(canvas)
      viewport.observe(canvas)
    }
    primary.addEventListener("webglcontextlost", lost)
    primary.addEventListener("webglcontextrestored", restored)
    const viewport = new IntersectionObserver(([entry]) => {
      visible = !!entry?.isIntersecting
      sync()
    })
    const preference = () => {
      setStill(paused || motion.matches)
    }
    if (motion.matches) setStill(true)
    motion.addEventListener("change", preference)
    document.addEventListener("visibilitychange", sync)
    resize.observe(canvas)
    viewport.observe(canvas)
    return () => {
      dry()
      surface.removeEventListener("pointerleave", leave)
      surface.removeEventListener("pointermove", trail)
      surface.removeEventListener("pointerleave", dry)
      surface.removeEventListener("pointermove", pulse)
      surface.removeEventListener("pointerdown", pulse)
      document.documentElement.classList.remove("ink-still")
      primary.removeEventListener("webglcontextlost", lost)
      primary.removeEventListener("webglcontextrestored", restored)
      scene?.dispose()
      resize.disconnect()
      viewport.disconnect()
      cancelAnimationFrame(frame)
      motion.removeEventListener("change", preference)
      document.removeEventListener("visibilitychange", sync)
    }
  })
  return (
    <>
      <canvas
        class="blood-ink"
        data-ribbon={p.ribbon ? "yes" : undefined}
        data-art={p.art}
        ref={canvas}
        aria-hidden="true"
      />
      <canvas
        class="ink-backup"
        data-ribbon={p.ribbon ? "yes" : undefined}
        data-art={p.art}
        hidden
        ref={backup}
        aria-hidden="true"
      />
    </>
  )
}
export function InkMotion() {
  const label = () => (still() ? "Play ink animation" : "Pause ink animation")
  return (
    <Show when={theme() === "Blood"}>
      <button
        class="ink-motion"
        title={label()}
        aria-label={label()}
        onClick={() => {
          paused = !still()
          setStill(paused)
        }}
      >
        <svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true">
          <path d={still() ? "M4 2L14 8 4 14Z" : "M3 2h3v12H3zM10 2h3v12h-3z"} />
        </svg>
      </button>
    </Show>
  )
}
export function PageInk(p: { path?: string }) {
  const art = (): Artwork => {
    const path = p.path ?? ""
    if (path === "/") return "overview"
    if (path.includes("/pipelines/")) return "delta"
    if (path.includes("/approvals")) return "confluence"
    if (path.includes("/releases")) return "current"
    return "quiet"
  }
  return (
    <Show when={theme() === "Blood"}>
      <Liquid ribbon={true} art={art()} braid={art() === "delta" ? 1 : art() === "confluence" ? -1 : 0} />
    </Show>
  )
}
export function BloodInk() {
  return (
    <Show when={theme() === "Blood"}>
      <Liquid ribbon={false} />
      <InkMotion />
    </Show>
  )
}
