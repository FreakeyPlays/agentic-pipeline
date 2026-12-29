# Development approach

Two decisions shape how we work on this repository.

## We use trunk-based development

`main` is the trunk and our only long-lived branch.

- Branch from the current `main`, and keep branches short-lived and small.
- Merge back into `main` through a pull request. Do not merge feature branches into each other.
- Bring `main` into an open branch often, so conflicts stay small.
- Split large features into steps that can each be merged on their own. Keep unfinished
  parts switched off until they are ready, as `enabled` does in
  [`healing.json`](../.github/healing.json).

## We build on one pipeline

There is one base pipeline, [`ci.yml`](../.github/workflows/ci.yml). It runs on every pull
request to `main`. We extend it step by step instead of building separate pipelines next to it.

- Add a new capability as a step or job in `ci.yml`.
- Reuse what is already there: the CI report, the scripts in `.github/scripts` and the
  agent setup in `.github/pi`.
- Keep the existing checks and self-healing working when you add something.

The two decisions support each other. Every change goes through the same pipeline on its way
to `main`, and every improvement to the pipeline reaches all later pull requests once it is
merged.

The [README](../README.md) describes what the pipeline does today and how to configure it.
