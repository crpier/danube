import { Show } from "solid-js"
import { theme } from "./theme"

// Clip only the pigment, never the text, focus indicator or hit target.
export function InkMasks() {
  return (
    <Show when={theme() === "Blood"}>
      <svg aria-hidden="true" width="0" height="0" style="position:absolute;pointer-events:none">
        <defs>
          <clipPath id="ink-swipe" clipPathUnits="objectBoundingBox">
            <path
              transform="scale(.001 .01)"
              d="M4 54Q3 25 86 13C180 0 257 16 340 9S570 1 660 12Q720 16 892 5L856 11Q941 9 961 13L819 23Q1064 15 951 34L916 36L993 39Q917 43 893 52Q871 59 782 64L901 65Q789 81 661 80L729 84Q620 92 506 88C330 82 275 106 88 91Q16 84 4 54Z"
            />
            <ellipse cx=".937" cy=".56" rx=".013" ry=".039" />
            <ellipse cx=".975" cy=".5" rx=".005" ry=".02" />
            <ellipse cx=".826" cy=".81" rx=".007" ry=".024" />
          </clipPath>
        </defs>
      </svg>
    </Show>
  )
}
