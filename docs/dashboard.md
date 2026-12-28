# Reading the dashboard

Open [Danube's live dashboard](https://danube.crispier.me/) to see published
checks for this repository. For a fictional workspace with simulated failures
and administrative controls, use the [local preview](../README.md#try-the-workspace)
instead.

## Find a run

1. On **Overview**, select **View run** to open the original check, or **All runs**
   to compare branch builds, pull requests and any reruns you can see.
   Filter the current page with **Main**, **Pull requests** or **Other branches**.
   Counts reflect this page only. A PR targeting `main` appears under **Pull
   requests**; the build after merging appears under **Main**. Reruns stay
   with the original source. Links and paging preserve the selected filter.
2. Select **Show jobs** to expand the stages. Look for a failed job before a
   blocked stage. A blocked job didn't run; it isn't a second test failure.
   **Reused** counts toward passed jobs but uses a successful result from
   an earlier run. It has no new attempt, logs or runtime on this run.
3. Open a run and select a job. **Status only** means this view doesn't include
   diagnostics. Where authorized, **Test report** and **Attempt logs** load on
   demand. Switching between them cancels the previous read. **Retry** after a
   read error repeats the request, not the build.
4. Press Escape to close the job inspector. Return to **All runs** or use
   browser Back to retrace your steps. The list remembers expansion and
   scroll position within the open dashboard.

A **rerun** has its own run number. A successful rerun can help diagnose a
transient failure, but it doesn't replace the original GitHub Check. The PR
and the commit merged into `main` also get independent checks, even when the
source trees are identical. See [Retry or start over?](operations.md#retry-or-start-over)
for the operator workflow.

## Compare performance

In **All runs**, open **Performance** to compare completed runs matching the
selected source on this page. The median wall time and slowest run use only
verified durations, including failed and cancelled runs when timed. Check the
coverage count as timings arrive: missing durations never count as zero.

**Jobs reused** counts jobs marked Reused out of all listed jobs in those
completed runs, including runs without timing data. This includes results
carried over from the parent of a rerun.

**Cache hit rate** divides hits by eligible jobs in those same runs. Eligible
jobs include hits, jobs that couldn't reuse a result because their inputs or
dependencies changed, and jobs with no selected source. For example, one hit,
one changed job and one job with no selected source give **33.3% · 1 of 3
eligible jobs**. Reruns, disabled caching, pending or skipped decisions and
jobs without a reported reason are excluded. If nothing qualifies, the rate
is unavailable, not zero. Neither measure estimates time saved or requires an
extra request.

Open a run and select a job to see its reason when available. A **cache hit**
can occur even if an upstream job ran again: its output matched. **No earlier
run was selected** doesn't mean there were no earlier runs; it only tells you
that none supplied results for reuse. It doesn't establish that a lookup ran.

## Start a build

With a build grant, open **Overview** or **View run** on a completed current
branch check. Verify the commit SHA beside the controls. **Run build** starts
a full rerun. To rebuild a specific job, choose an eligible job from the list
and press **Rebuild job**. Both actions submit immediately and create a separate
run. Follow **View new run** to watch it if you have history access; otherwise
the confirmation shows its run ID. Neither changes the original check.

If the branch changed, reload and verify the SHA again. If the reply was lost,
check **All runs** before submitting again. The dashboard never resubmits for you.
Guests, historical runs and accounts without a build grant have no build buttons.

## Why the times don't add up

| Time | What it measures |
| --- | --- |
| Run | Wall time from admission, including queueing, to completion or now for an active run. |
| Stage | From first assignment to the end of the last assigned or bound interval. Overlap counts once; gaps inside that span count too. |
| Job | Time assigned or bound to a worker across attempts. Excludes initial queueing and waits between retries. |

For example, if two jobs start together and take 30 and 45 seconds, their
stage takes 45 seconds, not 75. Stages can also overlap. Blocked jobs and
work reused from another run have no execution time on this run. Missing
or withheld timing data is not a zero-second result. The graph and links
remain usable while verified durations arrive.

## Who can see what?

Guest and signed-in readers use the same dashboard and links. A link selects
a result; it doesn't grant access. **All runs** means all runs available to
that reader, not the controller's entire database.

- **Guests** see only explicitly published, confirmed GitHub results. This
  excludes local runs, later reruns, logs, reports and artifacts. A new PR
  can have a GitHub Check without appearing in the public dashboard.
- **GitHub sign-in** is optional. Sign-in alone grants no build access. Choose
  **Sign in → Continue with GitHub**. Only a mapped account with an approved
  reader grant gets private access. Owner history is a separate grant and
  doesn't unlock historical reports or logs. Diagnostics require permission
  for the job on the followed original check.
- **Account and sessions** lets you sign out here or on all GitHub devices.
  If your session ends, sign in again to recover authorized views. A signing
  key is a separate login method, not a way to inherit GitHub permissions.

For operators: [configure GitHub login, remembered browsers, owner history
and anonymous publication](../backend/ingress/github-login.md). Public access
is off by default. **Remove publication before making a repository private**;
Danube doesn't monitor GitHub visibility changes.
