# Issue: ArgoCD showed Synced while the registry ran two commits behind

**Date:** 2026-12-13
**Service:** infra/argocd → robo-services
**Severity:** Low-Medium — a deploy can lag silently; ⚠ unverified cause

---

## Symptom

The registry deploy `20261213-laps-v1` was pushed and its image published, but ~5 minutes
later the deployment still ran `20261212-wheels-v1` while `kubectl -n argocd get application
robo-services` reported **Synced Healthy** at `repo=main`. Earlier deploys the same day
(laps of minutes before) synced within ~90 s of the push. A hard refresh forced the sync
immediately:

```bash
kubectl -n argocd annotate application robo-services argocd.argoproj.io/refresh=hard --overwrite
```

Within a minute the rollout happened on its own.

## Root cause

⚠ Unverified. The stale "Synced" against a newer `main` means the application status had not
been reconciled with the repo since before the push — the poll/webhook that normally triggers
it did not fire (or fired for the earlier commits only). Whether the GitHub webhook into
ArgoCD dropped an event, or the repo-connection poll interval is long enough to make a
5-minute lag normal, has not been checked.

## What to check next time it happens

- The application's actual revision: `argocd app get robo-services` (or the
  `.status.sync.revisions` / operationState fields) rather than the Synced/Healthy summary —
  "Synced" describes the last reconciled revision, not the repo's head.
- The ArgoCD server logs around the push time for webhook deliveries.
- Whether other applications lagged the same way at the same time (a webhook-wide drop vs an
  app-level miss).

## Practical rule until then

After a deploy push, confirm the *pod's image* changed — not the ArgoCD status — before
assuming the deploy landed. The rollout checks in this session's deploys always did, which is
why the lag was caught in minutes instead of whenever the next sync happened.
