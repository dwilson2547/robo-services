---
title: Bump one service's helm image tag by its section, not by the tag string
date: 2026-12-14
tags: helm,deploy,gotcha
---

helm/robo-services/values.yaml gives every service the same tag string format, and deploy commits that bump one service's tag by sed-ing the tag value retag every service sharing it — done twice in one session (2026-12-12 wheels, 2026-12-13 laps), both caught before ArgoCD synced because the deployments' images were checked directly. Bump by section instead: python over values.yaml finding the owning section (the last top-level key above the tag line) and rewriting only that one, then diff the values change before committing. The registry's Dockerfile also differs from the other services: its build context is services/registry/ (the UI build needs it), not the repo root.
