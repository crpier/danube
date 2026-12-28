// Synthetic signed workspace. Test processes only.
const validator = { registration: "ci", activation: "a".repeat(64) }
const subject = { ...validator, commit: "b".repeat(40) }
const run = "test-run"
const latest = {
  subject,
  run,
  state: "failed",
  source: "c".repeat(64),
  definition: "d".repeat(40),
  revision: 3,
}
const jobs = ["build", "test"].map((job) => ({
  access: "inspection",
  status: {
    job,
    run,
    attempt: job + "-1",
    previous: null,
    state: "finished",
    outcome: job === "build" ? "succeeded" : "failed",
  },
}))
const pull = { registration: "pr-1-" + "e".repeat(64), activation: "e".repeat(64) }
const context = {
  tracked: true,
  pipeline: "project",
  title: "Merge pull request #1 from example/ci-improvements",
  repository: "example/project",
  revision: 3,
  pulls: [{ validator: pull, number: 1 }],
  started: "2026-12-27T13:42:00.000000001Z",
  finished: "2026-12-27T13:58:24Z",
}
const graph = {
  context,
  branch: "main",
  stages: [
    { label: "Build", nodes: [{ id: "build", needs: [] }] },
    { label: "Verify", nodes: [{ id: "test", needs: ["build"] }] },
  ],
}
const past = (number, id, pr = 0, retry = false) => ({
  number,
  started: context.started,
  finished: context.finished,
  retry,
  branch: "main",
  pull: pr,
  tip: { ...latest, run: id, subject: pr ? { ...pull, commit: "d".repeat(40) } : subject },
  jobs: jobs.map((j) => ({ status: { ...j.status, run: id }, access: "status" })),
  graph: { branch: "main", stages: graph.stages },
})
const history = {
  items: [past(21, "retry", 0, true), past(20, run), past(19, "review", 1), past(18, "review-old", 1)],
  before: 18,
}
const session = {
  signedView: "branches",
  inspectLatest: true,
  follow: [validator],
  installationId: "installation",
  generation: "initial",
  actorId: "dev",
  clientId: "client",
  organizations: [{ id: "example", name: "example" }],
  requirements: [],
  resources: [],
}
export { validator, subject, run, latest, jobs, graph, context, past, history, session }
