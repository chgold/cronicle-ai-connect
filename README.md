# Cronicle AI Connect (2.0.0)

Goldnat Servio sidecar for [Cronicle](https://github.com/jhuckaby/Cronicle) (scheduler that runs shell jobs). Read-only free core over its master-server API, OAuth 2 + PKCE through `servio-sidecar-kit`. **It never runs, aborts, enables, edits, creates or deletes an event or job.**

## Free core (15 read tools, `cronicle.*`)
Events (list, search, one), categories, plugins, running jobs, job status, job log (redacted tail), job history, event history, event run statistics, failed jobs, scheduler state, statistics. Every tool is `required_scope: read`.

## Safety
- Cronicle accepts every action with GET, so the sidecar sends only a fixed allow-list of READ actions.
- The Cronicle API key must be a key with NO privileges: a key that can run / edit / delete / abort is found with harmless probes (ids that do not exist; the privilege is checked first) and refused. Create-only / state-update keys cannot be probed safely - use a key without privileges.
- Cronicle's own category limits apply; privilege errors answer "not found". Operator hide-lists `CRONICLE_HIDDEN_CATEGORIES` / `CRONICLE_HIDDEN_EVENTS`.
- Shell scripts, job params and logs are redacted (URLs cut to host, token / password pairs blanked); web hooks are shown as host only, e-mail addresses only as a count. `get_master_state` (lists every event id) is never returned.
- Run / abort / enable / create / edit / delete (with user confirmation) belong to `cronicle-ai-connect-pro`.

## Run
```
CRONICLE_URL=http://127.0.0.1:3012 CRONICLE_API_KEY=<key with no privileges>
[CRONICLE_HIDDEN_CATEGORIES=a,b] [CRONICLE_HIDDEN_EVENTS=id1,title2]
SERVIO_PUBLIC_URL=https://... SERVIO_USERS_FILE=users.json node src/index.js   # 127.0.0.1:${PORT:-4255}
```
Tests: `npm test` (fake Cronicle). Live QA plan: `platforms/sidecar-instances/qa/plans/cronicle.js`.
