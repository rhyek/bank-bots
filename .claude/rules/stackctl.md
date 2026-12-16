<!-- stackctl rules v0.13.0 sha256:7d6ec102c4095d0f52c3b3c1b583632461c98c012eb418f0cca56467f3c20f46 — managed by stackctl init; do not edit -->

# stackctl

This repo's local dev stack is run by stackctl: its dev services, their Docker Compose
infrastructure (database, cache, mail catcher), `.env` loading, logs and test sessions.

Before you start, stop, restart or check a service here, find its URL or port, run its tests,
read its logs, run a command with its environment, add a step that runs when a service or the
stack starts or stops, touch the database or run `docker compose`, read
`node_modules/stackctl/docs/llms.txt` and the page it names for the task.
