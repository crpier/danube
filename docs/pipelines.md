# Pipeline inputs and outputs

Put the default definition in `danube/pipelines/check.blood`. A task declares
which inputs it needs. The person running the check separately grants access.
Review both the path list and actual contents, including untracked files in
granted directories. If the preview changes, inspect it again.

| When you need… | Use | Example |
| --- | --- | --- |
| A version or other small value | A typed stdout dependency | [Read a version](../backend/checks/repository/danube/pipelines/check.blood) |
| A binary or archive | An artifact mounted from an earlier task | [Package the compiled UI](../danube/pipelines/danube.blood) |
| A check on later commits | An activated definition with explicit inputs | [Branch validation](../backend/README.md#validate-a-branch-with-an-activated-definition) |

A successful producer makes its output available to consumers. A failed
producer blocks dependent jobs, but independent checks can still finish.
Output meant only for logs is not a value for a dependent task. Use an artifact
when the next job must consume exact bytes.

[Run a repository pipeline](../backend/README.md#run-a-pipeline-from-a-repository) ·
[Files and artifacts](../backend/README.md#workspace-files-and-binary-artifacts)
