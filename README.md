# veqsio-jira-rproxy

A tiny, dependency-free Node.js reverse proxy that sits in front of **Veqsio v1.6.1** on `hp` and
makes Orca's native Jira integration work with it. It listens on **0.0.0.0:8089** and forwards
everything to Veqsio at `http://127.0.0.1:8088`.

Veqsio is Jira-compatible for most calls, but a handful of Jira REST endpoints Orca calls are
implemented differently (or not at all). The proxy adapts only those; web UI, static assets, auth,
request bodies, writes, streaming/SSE and WebSocket (`/ws`) pass through untouched.

```
Orca (Jira site http://LT-PanJunzhong-U-R.dc.com:8089)
        |
        v
veqsio-jira-rproxy :8089  ──►  http://127.0.0.1:8088  (Veqsio nginx -> api / web)
```

## What it fixes

Every item was checked against Veqsio 1.6.1's source (`/opt/veqsio/packages/api/src`) and the
parser code of the running Orca server (`orcad-server.js`).

| # | Orca calls | Veqsio 1.6.1 today | Proxy does |
| --- | --- | --- | --- |
| 1 | `POST /rest/api/2/search` `{jql, maxResults, fields, startAt}` | 404 (only `GET` exists) | forwards as `GET /rest/api/2/search?jql=...&startAt=...&maxResults=...&fields=a,b`, returns the response with ids as strings + `statusCategory` |
| 2 | `GET /rest/api/2/search?jql=...` | works, numeric ids, `status.category` not `statusCategory` | ids stringified, `statusCategory: {key,name}` added from `category` (`to_do`/`backlog`→`new`/`To Do`, `in_progress`→`indeterminate`/`In Progress`, `done`/`cancelled`→`done`/`Done`) |
| 3 | `GET /rest/api/2/project` | works, numeric `id` (Orca discards non-string ids → "Project is required") | ids stringified |
| 4 | `GET /rest/api/2/issue/createmeta/{project}/issuetypes` | 404 | synthesized from `GET /rest/api/2/issue/createmeta?projectKeys=...&expand=projects.issuetypes`; returns `{issueTypes:[...], values:[...], total, startAt, maxResults, isLast}` (Orca's `listIssueTypes` reads `issueTypes`/`values`; a bare array would be ignored) |
| 5 | `GET /rest/api/2/issue/createmeta/{project}/issuetypes/{type}` | 404 | synthesized from `...&expand=projects.issuetypes.fields`; returns `{fields:[{key,name,required,schema,allowedValues}], values:[...], total, ...}` |
| 6 | `GET /rest/api/2/issue/{key}` | works, numeric ids, `status.category` | ids stringified, `fields.status.statusCategory` added, users get `name`/`accountId`/`avatarUrls`, transitions/subtasks ids stringified |
| 7 | `GET /rest/api/2/issue/{key}/transitions?expand=transitions.fields` | works, numeric ids; `to.statusCategory.key` is `in_progress`/`to_do`/`done` | numeric ids stringified under `transitions[].id`, `to.id`, `to.statusCategory.id`; `to.statusCategory` normalized to Jira key/name (`new`/`indeterminate`/`done`) |
| 8 | `GET /rest/api/2/issue/{key}/comment` + `POST comment` | works, numeric author id and no `name`/`accountId` on author | comment/author ids stringified, author gets `name`/`accountId`/`avatarUrls`; POST body untouched, response transformed the same |
| 9 | `GET /browse/{KEY}` (Orca builds issue web URLs this way) | 404 (VeQsio serves `/issues/{KEY}`) | `302 Location: /issues/{KEY}` |
| 10 | `PUT /rest/api/2/issue/{key}` with `update.labels:[{add},{remove}]` (Orca label add/rm) | Veqsio ignores `update.labels` | proxy reads current labels, applies add/remove, sends `fields.labels:[...]`; other fields (`summary`, `priority:{id}`, ...) pass through |
| 11 | `PUT /rest/api/2/issue/{key}/assignee` `{name: accountId}` (Orca assignee set/clear) | 404 (no such route) | resolves the user via `GET /rest/api/2/user/search?query=...` (or `user?username=`) to a numeric id, then `PUT /rest/api/2/issue/{key}` `{fields:{assignee:{id:"<id>"}}}`; `name:null` clears; unknown user → 404 JSON |
| 12 | `GET /rest/api/2/user/assignable/search?username=...` | 404 | rewritten to `GET /rest/api/2/user/search?query=...`, user objects mapped (`accountId`, `displayName`) |
| 13 | `GET /rest/api/2/user/search` | works; Orca also reads `accountId`/`displayName` | adds `accountId` (= `key`), `displayName` (= `name`), stringifies `id` (same for `/myself`) |
| 14 | `GET /rest/agile/1.0/board?projectKeyOrId=KEY` | ignores `projectKeyOrId` → returns all boards | resolves `projectKeyOrId` to `projectId` (via project list when a key), adds `isLast` |
| 15 | `GET /rest/agile/1.0/board/{id}/configuration` (project status order) | 404 | synthesized from `GET /rest/api/2/board/{id}` columns → `{columnConfig:{columns:[{name,statuses:[{id}]}]}}` (empty columns if the project has no board yet) |
| 16 | `GET /rest/api/2/attachment/content/{id}` | 404 (VeQsio has `/rest/api/2/attachment/{id}` → 302) | rewritten to `/rest/api/2/attachment/{id}`; a 302 to VeQsio's own mock-storage URL is returned with a proxy-relative `Location` |
| 17 | Attachment URLs in issue/comments; `GET /rest/api/2/issue/{key}?fields=...attachment...` | Veqsio never returns `fields.attachment` | `fields.attachment` is filled from `GET /rest/api/2/issue/{key}/attachments`; attachment list ids stringified and `content`/`thumbnail` pointed at `/rest/api/2/attachment/content/{id}` |
| 18 | `orca jira list --filter assigned\|reported\|all\|done` builds JQL `statusCategory != Done` / `statusCategory = Done` | Veqsio JQL has no `statusCategory` field (400 "Unknown field") | rewritten to `status in (...)` / `status not in (...)` from Veqsio's `/rest/api/2/status` groups (`currentUser()` is supported by Veqsio JQL as-is) |
| 19 | Response transforms for `myself`, `priority`, `status`, `issuetype`, `resolution`, `field`, `filter/favourite` | ids mostly already strings; user shape | `id` fields stringified, user objects mapped; unknown paths pass through |

Everything else (web UI HTML/assets, `/rest/auth/*`, `POST /rest/api/2/issue`, `POST comment`,
`POST transitions`, `POST /rest/api/2/issue/{key}/attachments` upload, SSE responses, `/ws` WebSocket
upgrades, arbitrary `/rest/...` paths) is forwarded byte-for-byte. `POST /rest/api/2/issue`,
`POST .../comment`, `POST .../transitions` and `POST .../attachments` responses are transformed
(ids/user mapping, attachment URLs) so Orca sees the same shapes as after a GET.

### Known limits / remaining gaps

- **CORS/CSRF**: requests carrying a session cookie with an `Origin` for port 8089 are not rewritten;
  Orca uses `Authorization: Bearer <PAT>`, which Veqsio exempts from CSRF checks. Browser logins to
  `:8089` work for the Veqsio web UI, but its own `BASE_URL` is `:8088`, so absolute links/signed URLs
  may still point at `:8088`.
- **Attachments**: Veqsio 1.6.1 does not expose attachments in issue payloads; the proxy fills
  `fields.attachment` only when Orca asks for it with `?fields=...attachment...` (Orca's `jira issue`
  and comment media loader do). `GET .../attachments` list works.
- **JQL**: only `statusCategory =/!= <value>` is rewritten. Other Jira-only JQL functions not supported
  by Veqsio (e.g. `sprint in openSprints()` if no sprint exists, `membersOf()`, `linkedIssues()` exists)
  are still rejected by Veqsio and surfaced as errors.
- **Assignee clear** maps to `fields.assignee: null` (Veqsio accepts it). **Priority clear** passes
  `fields.priority: null` through; Veqsio's `extractId(null)` leaves priority unchanged, so clearing a
  priority is a no-op upstream (setting a priority with a string id works).
- **Board configuration**: a project created by Veqsio's API without a template has no board rows, so
  `board?projectKeyOrId=...` returns `values: []` and the proxy's configuration fallback returns empty
  columns. Orca then falls back to its own status order.
- `GET /rest/api/2/issue/{key}/transitions?expand=transitions.fields` is forwarded unchanged; Veqsio
  returns `fields` as objects keyed by field name, which Orca parses (its `G2i` reads `key`/`fieldId`/`id`).
- WebSocket upgrades are tunnelled (verified; half-open close is propagated). No rewrite of
  `Location`/`Origin` on non-proxied absolute URLs is done.

## Layout

```
jira-proxy.mjs              the proxy (plain ESM, node:http/https/zlib only; server + pure transforms)
test/transforms.test.mjs    unit tests for every transform (sample Veqsio payloads)
test/proxy.integration.test.mjs  HTTP integration tests against a mock Veqsio upstream
install-jira-proxy.sh       root install: /opt/veqsio-jira-proxy + systemd unit, port 8089
verify-jira-proxy.sh        root smoke test through the public host name (uses PAT from /opt/veqsio)
package.json                npm test -> node --test (no dependencies)
```

## Requirements

- Node.js >= 22 (hp has v24.13.0 at `/home/panjunzhong/.nvm/versions/node/v24.13.0/bin/node`).
- A running Veqsio stack on `http://127.0.0.1:8088` (`/home/panjunzhong/workspace/veqsio/install-veqsio.sh`).
- Root for install/verify (systemd unit; reads `/opt/veqsio/.orca-jira-credentials`).

No npm dependencies are installed or needed.

## Install

```sh
sudo bash /home/panjunzhong/workspace/veqsio-jira-rproxy/install-jira-proxy.sh
```

What it does (idempotent — safe to re-run after editing the source):

1. Copies `jira-proxy.mjs` to `/opt/veqsio-jira-proxy/jira-proxy.mjs` (root:root, 0755) and runs
   `node --check`.
2. Writes `/etc/systemd/system/veqsio-jira-proxy.service`:

   ```ini
   [Unit]
   Description=Veqsio Jira compatibility reverse proxy (port 8089 -> http://127.0.0.1:8088)
   After=network-online.target docker.service
   Wants=network-online.target

   [Service]
   Type=simple
   WorkingDirectory=/opt/veqsio-jira-proxy
   Environment=PROXY_HOST=0.0.0.0
   Environment=PROXY_PORT=8089
   Environment=UPSTREAM=http://127.0.0.1:8088
   ExecStart=/home/panjunzhong/.nvm/versions/node/v24.13.0/bin/node /opt/veqsio-jira-proxy/jira-proxy.mjs
   Restart=always
   RestartSec=3
   KillSignal=SIGTERM

   [Install]
   WantedBy=multi-user.target
   ```

3. `systemctl daemon-reload`, `enable`, `restart`, then waits for
   `GET http://127.0.0.1:8089/rest/api/2/serverInfo` → 200.
4. If `ufw` is active, allows `8089/tcp`.
5. Logs go to the journal: `journalctl -u veqsio-jira-proxy -f`.

Overrides (environment): `PROXY_DIR` (default `/opt/veqsio-jira-proxy`), `PROXY_PORT` (8089),
`PROXY_HOST` (0.0.0.0), `UPSTREAM` (`http://127.0.0.1:8088`), `NODE_BIN`, `SERVICE_NAME`.

Run in the foreground for debugging without root:

```sh
PROXY_PORT=18089 PROXY_LOG=debug node /home/panjunzhong/workspace/veqsio-jira-rproxy/jira-proxy.mjs
```

## Verify

```sh
sudo bash /home/panjunzhong/workspace/veqsio-jira-rproxy/verify-jira-proxy.sh
```

It checks, through `http://LT-PanJunzhong-U-R.dc.com:8089` (override `PROXY_URL` / `UPSTREAM_URL`):

- `veqsio-jira-proxy.service` active and port 8089 listening.
- `GET /` → 200, `GET /rest/api/2/serverInfo` → 200, no-token request → 401 passed through.
- `GET /rest/api/2/myself` with the PAT → 200 with `accountId`/`displayName`.
- `GET /rest/api/2/project` → 200 with string ids; project `TEST` exists (run
  `verify-veqsio.sh` first if not).
- `POST /rest/api/2/search {"jql":"project = TEST","maxResults":5,"fields":["summary","status"]}` →
  200 with `issues` array, string ids and `statusCategory`; `GET /rest/api/2/search?jql=...`;
  the `assignee = currentUser() AND statusCategory != Done` JQL used by `jira list --filter assigned`.
- `GET /rest/api/2/issue/createmeta/TEST/issuetypes` → 200 with string ids; `.../issuetypes/{id}` → 200
  with a `fields` array including `summary`.
- `GET /rest/api/2/issue/TEST-n` → string ids + `fields.status.statusCategory`;
  `GET .../transitions` → string `id`, `to.id`, `to.statusCategory.key`; `GET .../comment` → string
  ids + author mapping; `POST .../comment` → 201; `POST .../transitions` → 200 (write bodies pass
  through unchanged).
- `GET /rest/api/2/user/search`, `GET /rest/api/2/user/assignable/search` → 200 with user mapping.
- `PUT /rest/api/2/issue/TEST-n` with `update.labels` add (and remove) → 200 and the label is applied.
- `PUT /rest/api/2/issue/TEST-n/assignee {"name":"admin"}` → 200 and assignee set (cleared again if
  it was empty).
- `GET /browse/TEST-1` → 302 `/issues/TEST-1`; following gives 200.
- `GET /rest/agile/1.0/board?projectKeyOrId=TEST` → 200; `.../board/{id}/configuration` → 200.
- `GET /rest/api/2/attachment/content/1` → 302/404 passed through from `/rest/api/2/attachment/1`.

Exit code 0 = all checks passed. It only touches project `TEST` (one issue, one comment, a temporary
label that is removed again). Run `verify-veqsio.sh` first if the project or an issue is missing.

Unit and integration tests (no network, no token, run as any user):

```sh
cd /home/panjunzhong/workspace/veqsio-jira-rproxy
npm test          # node --test  (49 tests)
```

## Point Orca at the proxy

Orca Settings → Jira: change the site URL of the Veqsio site from
`http://LT-PanJunzhong-U-R.dc.com:8088` to

```
http://LT-PanJunzhong-U-R.dc.com:8089
```

Keep the same auth type (`server`) and the same Personal Access Token (the PAT from
`/opt/veqsio/.orca-jira-credentials`, `VEQSIO_PAT`). The token is passed through unchanged, so it does
not need to be recreated. After switching, the Jira issue web links Orca builds
(`http://LT-PanJunzhong-U-R.dc.com:8089/browse/TEST-1`) redirect to `/issues/TEST-1` on the proxy.

## Uninstall

```sh
sudo systemctl disable --now veqsio-jira-proxy.service
sudo rm -f /etc/systemd/system/veqsio-jira-proxy.service
sudo systemctl daemon-reload
sudo rm -rf /opt/veqsio-jira-proxy
# if you added it:
sudo ufw delete allow 8089/tcp
```

Then point Orca's Jira site back to `http://LT-PanJunzhong-U-R.dc.com:8088` (the Veqsio stack itself
is untouched by the proxy).

## Configuration (environment variables)

| Variable | Default | Meaning |
| --- | --- | --- |
| `PROXY_HOST` | `0.0.0.0` | listen address |
| `PROXY_PORT` | `8089` | listen port |
| `UPSTREAM` | `http://127.0.0.1:8088` | Veqsio upstream base URL |
| `PROXY_LOG` | (unset) | `debug` logs one line per request |
| `PROXY_MAX_SEARCH_BODY` | `4194304` | max bytes of a `POST /rest/api/2/search` body |

The proxy has no state, no credentials, and stores nothing on disk; it only reads the request's
`Authorization` header and forwards it.

## License

MIT — see [LICENSE](LICENSE).
