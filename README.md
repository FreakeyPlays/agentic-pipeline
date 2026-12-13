# Agentic Pipeline

Currently we migrated the existing Pipelines from MailDev to a minimal pipeline that runs our defined actions.
This includes:

- Audit
- Format
- Lint
- Typecheck
- Build
- Test

Additionally we defined a folder structure. GitHub Workflows already have a prefined palce to live. We build on top of that and added the folder `scripts` and `agents` inside the `.github/` folder. There we can define scripts and agents that we need in the pipeline.

> [!NOTE]
> We decided to use `pnpm audit` for now instead of OSV Scanner sicne we only use npm packages and no other environments.

## Automatic repairs

The [healing configuration](.github/agents/healing.json) on the PR base commit
controls the workflow. Store the SAIA key as the `LLM_API_KEY` secret in the
`ci-healer` environment. When `enabled` is true, the workflow automatically
commits verified repairs to the PR branch. Set `enabled` to `false` to disable healing.

With `autoFix` enabled (the default), a lint or formatting failure first triggers
ESLint or Prettier on eligible PR files. A verified automatic fix uses zero Pi
attempts. Set `autoFix` to `false` for agent-only runs. The Self-Healing Report records
the setting, Pi attempts and model calls. The check duration sums captured
command times and excludes runner setup.

Pi edits the PR checkout directly. It can read application TypeScript sources
and edit only eligible files changed by the PR. The workflow skips Pi if the
checkout contains a project-local `.pi` directory. The healing job installs
dependencies once and checks formatting, lint, types, build and tests after
each candidate. The publish job validates the diff again on a fresh checkout.

Only use this setup with trusted collaborators and dependencies. Project commands
receive a limited environment without the model key, but they share the runner
with Pi. The write token stays in the separate publish job.

Create an expiring fine-grained personal access token for
this repository with **Contents: Read and write**. The account must be able to
push to the PR branch. Store the token as the `HEAL_TOKEN` secret in the
`ci-apply` environment. Restrict access to this
environment to trusted workflows and contributors.

The publish step uses the PAT only for verified changes on the expected PR
head. Normal PR CI runs again on the resulting commit. Its commit message
records the parent SHA so the second run reports success or escalates without
starting a new repair. A missing or rejected token fails publication.

### Inspecting a repair

Open **Heal → Diagnose and verify** in the Actions run for the failing commit.
Lines beginning with `[healing]` show progress while Pi runs.

The PR conversation has two separate bot comments. **CI Report** tracks the
latest checks. **Self-Healing Report** appears when a repair result is published
and shows the latest repair, its source commit, verified files and timing.
Expand the sections for local checks, diagnosis, agent activity and token usage.
The follow-up CI run updates the repair status in place and links to verification.
The original healing run and its artifacts stay linked. A regular push leaves the
last repair visible until another repair result replaces it.

Download the `healing-<attempt>` artifact within seven days. It contains the
`healing.json` repair result (including replacement file contents) and
`agent-trace.json` with UTC events, repair status and timings. Attempt zero
indicates automatic fixes or setup. `agentMs` measures Pi sessions including
tools, `verificationMs` sums project checks and `durationMs` includes setup.
Model timings measure observed Pi events, so they include client overhead.
The trace omits prompts, raw model and tool output, private reasoning and
patch contents. The diagnosis is a short model-provided explanation.

Configure `logging` in the base branch's [healing configuration](.github/agents/healing.json).
The default `detailed` level records individual events. Use `summary` for
session boundaries and aggregate metrics. Set `toolCalls` or `tokenUsage`
to false to omit those data, or `verification` to false to omit individual
check events. These settings do not disable checks or change the repair budget.

With `apiErrors` enabled, a reported HTTP 401 or 403 maps to `AUTH_ERROR`,
429 to `RATE_LIMIT`, 408 or 504 to `TIMEOUT` and other provider failures to
`API_ERROR`. HTTP codes are recorded only when Pi exposes them. Disabling
`apiErrors` groups provider failures under `API_ERROR` without the code.
A successful healing result means the candidate passed local checks. The
subsequent CI run determines the final `self-healed` status.
