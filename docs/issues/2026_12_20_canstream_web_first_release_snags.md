# Issue: the CANStream website's first push could not build, and its chart was on before its image existed

**Date:** 2026-12-20
**Service:** services/canstream_web, helm/robo-services (`canstreamWeb`)
**Severity:** Low. Found before the release, and nothing users had was affected. But either snag would
have recurred on the next new service.

---

## 1. `src/lib` was never committed

### Symptom

The website built and passed its tests in the working tree. A fresh clone of the pushed commit had no
`services/canstream_web/src/lib/` (units, summary, track, moments, format), so the build failed.
`git status` had shown nothing wrong, because ignored files don't show as untracked.

### Root cause

The repo root's `.gitignore` has `lib/` (Python packaging output), which matches a directory named `lib`
at any depth. That includes a TypeScript source folder.

### Fix

`services/canstream_web/.gitignore` re-includes it with `!src/lib/`, with a comment saying why
(fab47f7). New files under it show up as untracked again.

### How to catch it

- `git check-ignore -v <path>` names the rule that hides a path.
- The release rule already covers this. Build from a clean clone of the pushed commit, never from the
  working tree. Do it once before the first release too, not only for the release itself.

## 2. Argo deployed the chart with `image.tag: TBD`

### Symptom

The step-1 commit (88c34e2) added the site's Deployment, Service and public Ingress to
`helm/robo-services` with `canstreamWeb.enabled: true` and the tag left as `TBD`. Argo auto-syncs the
app, so it created them within minutes. The pod sat in ImagePullBackOff for about 4 minutes, and the
public ingress pointed at it.

### Root cause

`robo-services` syncs `main` automatically, with prune and self-heal. A chart change on `main` is a
deploy. Nothing separates "the chart is written" from "the service is released".

### Fix

7cb112d set `enabled: false` until the first image was pushed. Argo pruned the objects and the app went
back to Synced/Healthy. The release (3a17eca) set the real tag and enabled it in the same commit.

⚠ Not checked: whether an alert fired for the 4 minutes of ImagePullBackOff.

### Rule

In this repo, a new service's chart block goes in with `enabled: false`. It is switched on in the same
commit that sets its first real image tag, after that image is pushed.
