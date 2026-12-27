import { key } from "./contracts"

export type Selection = {
  job: string
  attempt: string
  section: "details" | "tests" | "logs"
  record?: string
  service?: string
}

// Keep the run mounted while a child changes, including when a resource ID
// happens to equal a literal route segment such as "jobs".
export const runPath = (path: string) => path.replace(/^(\/orgs\/[^/]+\/runs\/[^/]+)\/jobs\/.*$/, "$1")

export function selection(path: string): Selection | undefined {
  const suffix = path.slice(runPath(path).length)
  const match =
    /^\/jobs\/([^/]+)\/attempts\/([^/]+)(?:\/(?:services\/([^/]+)\/)?(tests|logs)(?:\/([^/]+))?)?$/.exec(
      suffix,
    )
  if (!match) return
  const [, job, attempt, service, section, record] = match
  if (
    !job ||
    !attempt ||
    ![job, attempt, service, record].every((v) => v === undefined || key.safeParse(v).success)
  )
    return
  if (service && section !== "logs") return
  if (!section) return { job, attempt, section: "details" }
  if (section === "tests" || section === "logs") return { job, attempt, section, record, service }
}
