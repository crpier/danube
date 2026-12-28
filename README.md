<p align="center"><img src="docs/assets/danube.png" width="84" alt=""></p>
<h1 align="center">Danube</h1>
<p align="center"><strong>Self-hosted CI/CD with pipelines written in Blood.</strong></p>
<p align="center">
  <a href="https://danube.crispier.me/">Live dashboard</a> ·
  <a href="#try-the-workspace">Local preview</a> ·
  <a href="docs/installation.md">Run a check</a> ·
  <a href="danube/README.md">Build Danube</a> ·
  <a href="ROADMAP.md">Roadmap</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/dark.webp">
  <img src="docs/assets/light.webp" width="100%" alt="Danube’s public run history showing main and pull request checks, stage outcomes and durations">
</picture>

*Danube’s own CI runs. [Explore the live history](https://danube.crispier.me/#runs/self).*

When a build fails, you can retry it with the original inputs or push a fix and
start a new run. Danube keeps both histories, including the logs, test reports
and artifacts for each attempt.

**Development preview · Linux x86-64 · [MIT](LICENSE).** Run reviewed code on
trusted workers. Danube isn't ready for untrusted pull requests or protected
production deployments. See [security boundaries](SECURITY.md).

## Watch Danube build itself

[Open the live dashboard](https://danube.crispier.me/) and choose **All runs**
→ **Show jobs**. No account is needed to compare published checks. The
[dashboard guide](docs/dashboard.md) explains what the times mean and why
some runs, reports and logs are private.

Danube [polls GitHub](danube/README.md#automatic-same-repository-checks) for
same-repository pull requests, reports the original result as a GitHub Check
and independently builds the merged commit on `main`. A passing check does
not deploy the build.

## Try the workspace

With Node.js 24.12+ and npm, run this from the repository root:

```sh
cd web
npm ci
npm run dev
```

Open the URL Vite prints. Visit `/orgs/o1/runs/r184` to investigate the failed
web build in the example project. The preview uses fictional data and never starts a job.
For a real check, [build a Python wheel and retry a failed test](docs/installation.md).

## Write a pipeline

A pipeline is a [Blood](https://blood-lang.org/) program. It can read a completed
job's output and use it to decide what to run next. In this example, the first
job reads a version from a file. The second job gets that value without needing
access to the file or a checkout.

```blood
namespace pipeline

pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let version = ci.Task {
        id: "version", label: "Read version", input: "version",
        script: r#"printf '%s' "$1" | grep -Ex '[0-9]+\.[0-9]+\.[0-9]+'"#,
    }
    plan.stages.push(ci.Stage { label: "Read", tasks: [version.clone()] })
    let value = std.text.trim(ci.value(mut plan, ci.stdout(version))?)
    let build = ci.Task {
        id: "build", label: "Build $value", dependencies: ci.inputs([ci.stdout(version)]),
        script: r#"printf 'Building %s' "$2""#,
    }
    plan.stages.push(ci.Stage { label: "Build", tasks: [build] })
}
```

[Example repository](backend/checks/repository/) · [Pipeline guide](docs/pipelines.md)

## How Danube builds itself

Danube's [nine-job pipeline](danube/pipelines/danube.blood) runs on a Linux
worker without KVM. The browser tests exercise the compiled frontend. Packaging
uses those same assets and the four executables produced by the build jobs.
A fresh job then checks the archive, starts the controller and verifies that it
recovers after a restart. The verified archive is byte-for-byte identical to
the candidate.

[Run the self-build](danube/README.md) · [Inspect the verification script](backend/ci/smoke.mjs)

## Documentation

| Goal | Guide |
| --- | --- |
| Read a run graph or investigate a failure | [Dashboard](docs/dashboard.md) |
| Configure GitHub login or public results | [Dashboard access](backend/ingress/github-login.md) |
| Prepare a development installation | [Installation](docs/installation.md) |
| Understand what survives a restart | [Architecture](docs/architecture.md) |
| Choose a local or SSH worker | [Workers](docs/workers.md) |
| Inspect failures, retry and restore state | [Operations](docs/operations.md) |
| Connect the SolidJS client | [Web client](web/README.md) |

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT license](LICENSE) · [IM Fell font license](web/src/fonts/IM-Fell-DW-Pica-LICENSE.txt)
