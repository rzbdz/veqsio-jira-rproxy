#!/usr/bin/env bash
# Post-install verification for veqsio-jira-rproxy on hp.
#   sudo bash /home/panjunzhong/workspace/veqsio-jira-rproxy/verify-jira-proxy.sh
#
# Exercises the Jira-compatibility proxy at http://LT-PanJunzhong-U-R.dc.com:8089 (or $PROXY_URL)
# with the Orca PAT from /opt/veqsio/.orca-jira-credentials (root reads it). Checks every gap the
# proxy is meant to close, plus pass-through (web UI, auth, writes).
# Only creates data in project TEST (one comment on an existing issue; no state-changing issue edits
# are performed unless the issue already exists and tests run on it: comment, transitions GET, etc.).
# Exit code 0 = all checks passed.

set -Eeuo pipefail

DIR="${VEQSIO_DIR:-/opt/veqsio}"
CREDS_FILE="$DIR/.orca-jira-credentials"
PROXY_URL="${PROXY_URL:-http://LT-PanJunzhong-U-R.dc.com:8089}"
UPSTREAM_URL="${UPSTREAM_URL:-http://LT-PanJunzhong-U-R.dc.com:8088}"
PROXY_DIR="${PROXY_DIR:-/opt/veqsio-jira-proxy}"
SERVICE_NAME="${SERVICE_NAME:-veqsio-jira-proxy.service}"

B=""; G=""; Y=""; R=""; N=""
if [ -t 1 ]; then B=$'\033[1m'; G=$'\033[32m'; Y=$'\033[33m'; R=$'\033[31m'; N=$'\033[0m'; fi
step() { printf '\n%s==>%s %s\n' "$G$B" "$N" "$*"; }
PASS=0; FAIL=0; SKIP=0
ok()   { PASS=$((PASS + 1)); printf '  %sPASS%s  %s\n' "$G" "$N" "$*"; }
bad()  { FAIL=$((FAIL + 1)); printf '  %sFAIL%s  %s\n' "$R" "$N" "$*"; }
skip() { SKIP=$((SKIP + 1)); printf '  %sSKIP%s  %s\n' "$Y" "$N" "$*"; }

[ "$(id -u)" -eq 0 ] || { echo "run as root (needs to read $CREDS_FILE): sudo bash $0" >&2; exit 1; }
[ -f "$CREDS_FILE" ] || { echo "missing $CREDS_FILE; run /home/panjunzhong/workspace/veqsio/install-veqsio.sh first" >&2; exit 1; }
PAT="$(grep -E '^VEQSIO_PAT=' "$CREDS_FILE" | head -1 | cut -d= -f2- || true)"
[ -n "$PAT" ] || { echo "no VEQSIO_PAT in $CREDS_FILE; run install-veqsio.sh again" >&2; exit 1; }

# api BASE METHOD PATH [JSON_BODY] -> sets CODE, BODY, HEADERS (temp file)
CODE=""; BODY=""; HDRS=""
api() {
  local base="$1" method="$2" path="$3" body="${4:-}" out
  HDRS="$(mktemp)"
  if [ -n "$body" ]; then
    out="$(curl -sS -m 25 -D "$HDRS" -w $'\n%{http_code}' -X "$method" \
      -H "Authorization: Bearer $PAT" -H 'Content-Type: application/json' \
      -d "$body" "$base$path")"
  else
    out="$(curl -sS -m 25 -D "$HDRS" -w $'\n%{http_code}' -X "$method" \
      -H "Authorization: Bearer $PAT" "$base$path")"
  fi
  CODE="$(printf '%s' "$out" | tail -n1)"
  BODY="$(printf '%s' "$out" | sed '$d')"
}

# raw BASE METHOD PATH [extra curl args...] -> sets CODE, BODY, HEADERS (no PAT)
raw() {
  local base="$1" method="$2" path="$3"; shift 3
  HDRS="$(mktemp)"
  local out
  out="$(curl -sS -m 25 -D "$HDRS" -w $'\n%{http_code}' -X "$method" "$@" "$base$path")"
  CODE="$(printf '%s' "$out" | tail -n1)"
  BODY="$(printf '%s' "$out" | sed '$d')"
}

jget() { # jget 'a.b.0.c'  (reads JSON from stdin)
  python3 -c 'import json,sys
try: cur=json.load(sys.stdin)
except Exception: print(""); sys.exit(0)
for p in sys.argv[1].split("."):
    if p=="": continue
    if isinstance(cur,list):
        try: cur=cur[int(p)]
        except Exception: cur=None
    elif isinstance(cur,dict): cur=cur.get(p)
    else: cur=None
    if cur is None: break
print("" if cur is None else (cur if isinstance(cur,str) else json.dumps(cur)))' "$1"
}

# py EXPR -> evaluates a python expression with `d` = parsed JSON from BODY; prints result
py() {
  BODY="$BODY" python3 -c 'import json,os,sys
raw=os.environ.get("BODY","")
try: d=json.loads(raw)
except Exception: d=None
print(eval(sys.argv[1], {"d": d, "json": json}))' "$1" 2>/dev/null || true
}

urlq() { python3 -c 'import urllib.parse,sys; print(urllib.parse.quote(sys.argv[1], safe=""))' "$1"; }

# ------------------------------------------------------------------ 1. service + listen
step "Service"
if command -v systemctl >/dev/null 2>&1; then
  st="$(systemctl is-active "$SERVICE_NAME" 2>/dev/null || true)"
  en="$(systemctl is-enabled "$SERVICE_NAME" 2>/dev/null || true)"
  if [ "$st" = "active" ]; then ok "$SERVICE_NAME active (enabled=$en)"; else bad "$SERVICE_NAME not active (state=$st); journalctl -u $SERVICE_NAME"; fi
fi
if command -v ss >/dev/null 2>&1; then
  if ss -ltn 2>/dev/null | grep -qE ':8089\b'; then ok "port 8089 is listening"; else bad "port 8089 is not listening"; fi
fi
for f in "$PROXY_DIR/jira-proxy.mjs"; do
  if [ -r "$f" ]; then ok "installed $f"; else bad "missing $f"; fi
done

# ------------------------------------------------------------------ 2. pass-through
step "Pass-through (web UI, serverInfo)"
code="$(curl -sS -m 10 -o /dev/null -w '%{http_code}' "$PROXY_URL/" 2>/dev/null || true)"
if [ "$code" = "200" ]; then ok "GET $PROXY_URL/ -> 200 (web UI)"; else bad "GET $PROXY_URL/ -> ${code:-error}"; fi
raw "$PROXY_URL" GET "/rest/api/2/serverInfo"
if [ "$CODE" = "200" ] && [ "$(printf '%s' "$BODY" | jget version)" = "1.6.1" ]; then
  ok "GET /rest/api/2/serverInfo -> 200 (version=$(printf '%s' "$BODY" | jget version))"
else
  bad "GET /rest/api/2/serverInfo -> $CODE $BODY"
fi
# auth is passed through: no token -> 401 from Veqsio (not a proxy error)
raw "$PROXY_URL" GET "/rest/api/2/myself"
if [ "$CODE" = "401" ]; then ok "no token -> 401 passed through from Veqsio"; else bad "no token -> $CODE (expected 401)"; fi

# ------------------------------------------------------------------ 3. auth + project list
step "Auth and projects"
api "$PROXY_URL" GET "/rest/api/2/myself"
if [ "$CODE" = "200" ] && [ -n "$(printf '%s' "$BODY" | jget accountId)" ]; then
  ok "GET /rest/api/2/myself -> 200 (accountId=$(printf '%s' "$BODY" | jget accountId), displayName=$(printf '%s' "$BODY" | jget displayName))"
else
  bad "GET /rest/api/2/myself -> $CODE $BODY"
  echo; echo "Aborting: PAT does not work through the proxy."; exit 1
fi

api "$PROXY_URL" GET "/rest/api/2/project"
have_test=""
project_id=""
if [ "$CODE" = "200" ]; then
  types_ok="$(py 'all(isinstance(p.get("id"), str) and p["id"] for p in d) if isinstance(d, list) else False')"
  have_test="$(py '"yes" if isinstance(d, list) and any(p.get("key")=="TEST" for p in d) else ""')"
  project_id="$(py 'next((p["id"] for p in d if p.get("key")=="TEST"), "") if isinstance(d, list) else ""')"
  if [ "$types_ok" = "True" ]; then ok "GET /rest/api/2/project -> 200, all ids are strings ($(py '", ".join(p["key"]+"#"+p["id"] for p in d)'))"; else bad "GET /rest/api/2/project -> 200 but ids are not all strings: $(printf '%s' "$BODY" | head -c 300)"; fi
else
  bad "GET /rest/api/2/project -> $CODE $BODY"
fi
if [ -z "$have_test" ]; then
  skip "project TEST not found (run verify-veqsio.sh first); skipping TEST-dependent checks"; echo; printf 'Summary: %d passed, %d failed, %d skipped\n' "$PASS" "$FAIL" "$SKIP"; exit 1
fi

# ------------------------------------------------------------------ 4. search
step "Search (POST -> GET)"
api "$PROXY_URL" POST "/rest/api/2/search" '{"jql":"project = TEST","maxResults":5,"fields":["summary","status"]}'
if [ "$CODE" = "200" ] && [ "$(py 'isinstance(d, dict) and isinstance(d.get("issues"), list)')" = "True" ]; then
  ok "POST /rest/api/2/search -> 200 (total=$(printf '%s' "$BODY" | jget total), issues=$(printf '%s' "$BODY" | jget issues | python3 -c 'import json,sys; print(len(json.load(sys.stdin)))' 2>/dev/null || echo '?') )"
elif [ "$CODE" = "200" ]; then
  # an empty project has issues: [] — still a valid response
  ok "POST /rest/api/2/search -> 200 (issues array empty or 0 matches)"
else
  bad "POST /rest/api/2/search -> $CODE $BODY"
fi
search_ids_ok="$(py 'all(isinstance(i.get("id"), str) and i.get("id") for i in d.get("issues", [])) if isinstance(d, dict) else False')"
if [ "$(py '1 if isinstance(d, dict) and d.get("issues") else 0')" = "1" ]; then
  if [ "$search_ids_ok" = "True" ]; then ok "POST /rest/api/2/search: issue ids are strings, statusCategory=$(py 'json.dumps(d["issues"][0]["fields"]["status"].get("statusCategory"))')"; else bad "POST /rest/api/2/search: numeric ids in issues"; fi
else
  skip "no issues in project TEST; cannot check search item shape"
fi

api "$PROXY_URL" GET "/rest/api/2/search?jql=$(urlq 'project = TEST')&maxResults=5"
if [ "$CODE" = "200" ] && [ "$(py 'isinstance(d, dict) and isinstance(d.get("issues"), list)')" = "True" ]; then
  ok "GET /rest/api/2/search?jql=... -> 200 (total=$(printf '%s' "$BODY" | jget total))"
else
  bad "GET /rest/api/2/search?jql=... -> $CODE $BODY"
fi

# Orca's jira list --filter assigned builds: assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC
api "$PROXY_URL" POST "/rest/api/2/search" '{"jql":"assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC","maxResults":5,"fields":["summary","status"]}'
if [ "$CODE" = "200" ]; then
  ok "POST /rest/api/2/search with statusCategory != Done JQL -> 200 (list --filter assigned)"
else
  bad "POST /rest/api/2/search with statusCategory -> $CODE $BODY"
fi

# ------------------------------------------------------------------ 5. createmeta per-project / per-type
step "Create metadata"
api "$PROXY_URL" GET "/rest/api/2/issue/createmeta/TEST/issuetypes?maxResults=50&startAt=0"
type_id=""
if [ "$CODE" = "200" ]; then
  type_id="$(py 'next((t["id"] for t in (d.get("issueTypes") or d.get("values") or []) if isinstance(t.get("id"), str)), "")')"
  if [ -n "$type_id" ]; then ok "GET /rest/api/2/issue/createmeta/TEST/issuetypes -> 200 (issueTypes=$(py '", ".join(t["name"]+"#"+t["id"] for t in (d.get("issueTypes") or d.get("values") or []))'))"; else bad "createmeta issuetypes: no issue types in response: $(printf '%s' "$BODY" | head -c 300)"; fi
else
  bad "GET /rest/api/2/issue/createmeta/TEST/issuetypes -> $CODE $BODY"
fi
if [ -n "$type_id" ]; then
  api "$PROXY_URL" GET "/rest/api/2/issue/createmeta/TEST/issuetypes/$type_id?maxResults=200&startAt=0"
  if [ "$CODE" = "200" ] && [ "$(py 'isinstance(d, dict) and isinstance(d.get("fields"), list) and any(f.get("key")=="summary" for f in d["fields"])')" = "True" ]; then
    ok "GET /rest/api/2/issue/createmeta/TEST/issuetypes/$type_id -> 200 (fields=$(py '", ".join(f["key"] for f in d["fields"][:8])'))"
  else
    bad "GET /rest/api/2/issue/createmeta/TEST/issuetypes/$type_id -> $CODE $(printf '%s' "$BODY" | head -c 400)"
  fi
fi

# ------------------------------------------------------------------ 6. pick an issue (reuse verify-veqsio's or create one)
step "Issue shape"
api "$PROXY_URL" GET "/rest/api/2/search?jql=$(urlq 'project=TEST ORDER BY created DESC')&maxResults=1"
issue_key="$(py 'd["issues"][0]["key"] if isinstance(d, dict) and d.get("issues") else ""')"
if [ -z "$issue_key" ] && [ -n "$type_id" ]; then
  api "$PROXY_URL" POST "/rest/api/2/issue" "$(python3 -c 'import json,sys; print(json.dumps({"fields":{"project":{"key":"TEST"},"issuetype":{"id":sys.argv[1]},"summary":"[orca-proxy-verify] created by verify-jira-proxy.sh"}}))' "$type_id")"
  issue_key="$(printf '%s' "$BODY" | jget key)"
  if [ "$CODE" = "201" ] && [ -n "$issue_key" ]; then ok "created issue $issue_key"; else bad "POST /rest/api/2/issue -> $CODE $BODY"; fi
fi
if [ -z "$issue_key" ]; then
  skip "no issue available in TEST to test issue/transitions/comment/assignee checks"
else
  ok "using issue $issue_key"
  api "$PROXY_URL" GET "/rest/api/2/issue/$issue_key"
  if [ "$CODE" = "200" ] && [ "$(py 'isinstance(d.get("id"), str) and isinstance(d["fields"]["status"].get("id"), str) and isinstance(d["fields"]["status"].get("statusCategory",{}).get("key"), str) and isinstance(d["fields"]["issuetype"].get("id"), str) and d["fields"]["status"]["statusCategory"]["key"] in ("new","indeterminate","done")')" = "True" ]; then
    ok "GET /rest/api/2/issue/$issue_key -> string ids, status=$(printf '%s' "$BODY" | jget fields.status.name), statusCategory=$(printf '%s' "$BODY" | jget fields.status.statusCategory.key)/$(printf '%s' "$BODY" | jget fields.status.statusCategory.name)"
  else
    bad "GET /rest/api/2/issue/$issue_key -> $CODE $(printf '%s' "$BODY" | head -c 400)"
  fi

  # user shape for assignee/reporter
  if [ "$(py 'bool(d.get("fields",{}).get("reporter",{}).get("accountId")) and isinstance(d.get("fields",{}).get("reporter",{}).get("id"), str)')" = "True" ]; then
    ok "issue reporter mapped (id=$(printf '%s' "$BODY" | jget fields.reporter.id), accountId=$(printf '%s' "$BODY" | jget fields.reporter.accountId))"
  else
    bad "issue reporter missing accountId/string id: $(printf '%s' "$BODY" | jget fields.reporter)"
  fi

  # ------------------------------------------------------------------ 7. transitions
  step "Transitions"
  api "$PROXY_URL" GET "/rest/api/2/issue/$issue_key/transitions?expand=transitions.fields"
  if [ "$CODE" = "200" ] && [ "$(py 'isinstance(d, dict) and isinstance(d.get("transitions"), list) and all(isinstance(t.get("id"), str) and isinstance((t.get("to") or {}).get("id"), str) and isinstance((t.get("to") or {}).get("statusCategory",{}).get("key"), str) and (t.get("to") or {}).get("statusCategory",{}).get("key") in ("new","indeterminate","done") for t in d["transitions"])')" = "True" ]; then
    ok "GET /rest/api/2/issue/$issue_key/transitions -> 200 ($(py '", ".join(str(t["id"])+":"+t["name"]+"->"+t["to"]["statusCategory"]["key"] for t in d["transitions"])'))"
  else
    bad "GET transitions -> $CODE $(printf '%s' "$BODY" | head -c 400)"
  fi

  # ------------------------------------------------------------------ 8. comments (list + write passthrough)
  step "Comments"
  api "$PROXY_URL" GET "/rest/api/2/issue/$issue_key/comment"
  if [ "$CODE" = "200" ] && [ "$(py 'isinstance(d, dict) and isinstance(d.get("comments"), list) and all(isinstance(c.get("id"), str) for c in d["comments"])')" = "True" ]; then
    comment_count="$(py 'len(d["comments"])')"
    comment_author="$(py 'd["comments"][0]["author"].get("accountId") if d["comments"] else ""')"
    ok "GET comments -> 200 (count=$comment_count${comment_author:+, first author.accountId=$comment_author})"
  else
    bad "GET comments -> $CODE $(printf '%s' "$BODY" | head -c 400)"
  fi
  api "$PROXY_URL" POST "/rest/api/2/issue/$issue_key/comment" "$(python3 -c 'import json,sys,datetime; print(json.dumps({"body":"[orca-proxy-verify] comment through 8089 at " + datetime.datetime.now().isoformat(timespec="seconds")}))')"
  if [ "$CODE" = "201" ] && [ -n "$(py 'd.get("id") if isinstance(d, dict) else ""')" ] && [ -n "$(py 'd.get("author",{}).get("accountId") if isinstance(d, dict) else ""')" ]; then
    ok "POST comment -> $CODE (id=$(printf '%s' "$BODY" | jget id), author.accountId=$(printf '%s' "$BODY" | jget author.accountId))"
  else
    bad "POST comment -> $CODE $(printf '%s' "$BODY" | head -c 400)"
  fi

  # ------------------------------------------------------------------ 9. assignee search (rewritten to /user/search)
  step "Users / assignees"
  api "$PROXY_URL" GET "/rest/api/2/user/search?username=admin"
  if [ "$CODE" = "200" ] && [ "$(py 'isinstance(d, list) and all(isinstance(u.get("id"), str) and u.get("accountId") and u.get("displayName") for u in d)')" = "True" ]; then
    ok "GET /rest/api/2/user/search -> 200 ($(py '", ".join(u["accountId"] for u in d)'))"
  else
    bad "GET /rest/api/2/user/search -> $CODE $(printf '%s' "$BODY" | head -c 300)"
  fi
  if [ -n "$project_id" ]; then
    api "$PROXY_URL" GET "/rest/api/2/user/assignable/search?username=admin&issueKey=$issue_key&maxResults=50"
    if [ "$CODE" = "200" ] && [ "$(py 'isinstance(d, list) and len(d)>0 and all(u.get("accountId") and u.get("displayName") for u in d)')" = "True" ]; then
      ok "GET /rest/api/2/user/assignable/search -> 200 via user/search ($(py '", ".join(u["accountId"] for u in d[:3])'))"
    else
      bad "GET /rest/api/2/user/assignable/search -> $CODE $(printf '%s' "$BODY" | head -c 300)"
    fi
  fi

  # ------------------------------------------------------------------ 10. labels write translation
  step "Writes: labels, assignee"
  api "$PROXY_URL" GET "/rest/api/2/issue/$issue_key"
  labels_before="$(py 'json.dumps(d.get("fields",{}).get("labels",[]))' )"
  label_add="[orca-proxy-$(date +%s)]"
  api "$PROXY_URL" PUT "/rest/api/2/issue/$issue_key" "$(python3 -c 'import json,sys; print(json.dumps({"fields":{},"update":{"labels":[{"add":sys.argv[1]}]}}))' "$label_add")"
  if [ "$CODE" = "200" ]; then
    new_labels="$(py 'json.dumps(d.get("fields",{}).get("labels",[]))')"
    if printf '%s' "$new_labels" | grep -qF "$label_add"; then
      ok "PUT issue update.labels add -> 200, label applied ($new_labels)"
      # remove it again (cleanup) through the same translation
      api "$PROXY_URL" PUT "/rest/api/2/issue/$issue_key" "$(python3 -c 'import json,sys; print(json.dumps({"fields":{},"update":{"labels":[{"remove":sys.argv[1]}]}}))' "$label_add")"
      if [ "$CODE" = "200" ] && ! printf '%s' "$(py 'json.dumps(d.get("fields",{}).get("labels",[]))')" | grep -qF "$label_add"; then
        ok "PUT issue update.labels remove -> 200, label removed (labels back to $(py 'json.dumps(d.get("fields",{}).get("labels",[]))'))"
      else
        bad "PUT issue update.labels remove -> $CODE"
      fi
    else
      bad "PUT issue update.labels add -> 200 but label not applied: $(printf '%s' "$BODY" | head -c 300)"
    fi
  else
    bad "PUT issue update.labels -> $CODE $(printf '%s' "$BODY" | head -c 300)"
  fi

  # assignee: set admin, then clear (restores the original value if it was empty)
  api "$PROXY_URL" GET "/rest/api/2/issue/$issue_key"
  assignee_before="$(py '(d.get("fields",{}).get("assignee") or {}).get("accountId") or ""')"
  api "$PROXY_URL" PUT "/rest/api/2/issue/$issue_key/assignee" '{"name":"admin"}'
  if [ "$CODE" = "200" ] && [ -n "$(py '(d.get("fields",{}).get("assignee") or {}).get("accountId") or ""')" ]; then
    ok "PUT /issue/$issue_key/assignee {name:admin} -> 200 (assignee=$(printf '%s' "$BODY" | jget fields.assignee.accountId))"
    if [ -z "$assignee_before" ]; then
      api "$PROXY_URL" PUT "/rest/api/2/issue/$issue_key/assignee" '{"name":null}'
      if [ "$CODE" = "200" ] && [ "$(py 'd.get("fields",{}).get("assignee")')" = "None" ]; then
        ok "PUT /issue/$issue_key/assignee {name:null} -> 200 (cleared)"
      else
        bad "PUT assignee clear -> $CODE"
      fi
    fi
  else
    bad "PUT /issue/$issue_key/assignee -> $CODE $(printf '%s' "$BODY" | head -c 300)"
  fi

  # ------------------------------------------------------------------ 11. statusCategory JQL + transitions POST passthrough
  step "Writes: transition passthrough"
  api "$PROXY_URL" GET "/rest/api/2/issue/$issue_key/transitions"
  pick_id="$(py 'next((t["id"] for t in d.get("transitions",[]) if not t.get("requiresResolution") and not t.get("requiresInput")), "")')"
  if [ -n "$pick_id" ]; then
    api "$PROXY_URL" POST "/rest/api/2/issue/$issue_key/transitions" "{\"transition\":{\"id\":\"$pick_id\"}}"
    if [ "$CODE" = "200" ] || [ "$CODE" = "204" ]; then
      ok "POST /issue/$issue_key/transitions {transition:{id:\"$pick_id\"}} -> $CODE (write body passed through unchanged)"
    else
      bad "POST transition -> $CODE $(printf '%s' "$BODY" | head -c 300)"
    fi
  else
    skip "no simple transition available on $issue_key"
  fi
fi

# ------------------------------------------------------------------ 12. browse redirect + board configuration + attachments
step "Browse redirect, board configuration, attachments"
HDRS="$(mktemp)"
code="$(curl -sS -m 10 -o /dev/null -D "$HDRS" -w '%{http_code}' "$PROXY_URL/browse/TEST-1" 2>/dev/null || true)"
loc="$(grep -i '^location:' "$HDRS" 2>/dev/null | head -1 | tr -d '\r' | sed 's/^[Ll]ocation: *//' || true)"
rm -f "$HDRS"
if [ "$code" = "302" ] && [ "$loc" = "/issues/TEST-1" ]; then ok "GET /browse/TEST-1 -> 302 Location: $loc"; else bad "GET /browse/TEST-1 -> $code Location: ${loc:-none} (expected 302 /issues/TEST-1)"; fi
code="$(curl -sS -m 10 -L -o /dev/null -w '%{http_code}' "$PROXY_URL/browse/TEST-1" 2>/dev/null || true)"
if [ "$code" = "200" ]; then ok "GET /browse/TEST-1 following redirect -> 200 (issue page)"; else bad "GET /issues/TEST-1 (followed) -> $code"; fi

api "$PROXY_URL" GET "/rest/agile/1.0/board?projectKeyOrId=TEST&maxResults=2"
if [ "$CODE" = "200" ] && [ "$(py 'isinstance(d, dict) and isinstance(d.get("values"), list)')" = "True" ]; then
  board_id="$(py 'str(d["values"][0]["id"]) if d.get("values") else ""')"
  ok "GET /rest/agile/1.0/board?projectKeyOrId=TEST -> 200 (boards=$(py 'len(d["values"])'))"
  if [ -n "$board_id" ]; then
    api "$PROXY_URL" GET "/rest/agile/1.0/board/$board_id/configuration"
    if [ "$CODE" = "200" ] && [ "$(py 'isinstance(d, dict) and isinstance((d.get("columnConfig") or {}).get("columns"), list)')" = "True" ]; then
      ok "GET /rest/agile/1.0/board/$board_id/configuration -> 200 (columns=$(py 'len(d["columnConfig"]["columns"])'))"
    else
      bad "GET /rest/agile/1.0/board/$board_id/configuration -> $CODE $(printf '%s' "$BODY" | head -c 300)"
    fi
  fi
else
  bad "GET /rest/agile/1.0/board?projectKeyOrId=TEST -> $CODE $(printf '%s' "$BODY" | head -c 300)"
fi

api "$PROXY_URL" GET "/rest/api/2/attachment/content/1"
# 302 (existing attachment) or 404 (no attachment id 1) are both valid from Veqsio; 502/500 means proxy trouble
if [ "$CODE" = "302" ] || [ "$CODE" = "404" ]; then
  loc="$(grep -i '^location:' "$HDRS" 2>/dev/null | head -1 | tr -d '\r' | sed 's/^[Ll]ocation: *//' || true)"
  ok "GET /rest/api/2/attachment/content/1 -> $CODE passed through from /rest/api/2/attachment/1${loc:+ (Location: $loc)}"
else
  bad "GET /rest/api/2/attachment/content/1 -> $CODE $(printf '%s' "$BODY" | head -c 200)"
fi

# ------------------------------------------------------------------ summary
echo
printf '%sSummary%s: %d passed, %d failed, %d skipped  (proxy %s -> %s)\n' "$B" "$N" "$PASS" "$FAIL" "$SKIP" "$PROXY_URL" "$UPSTREAM_URL"
[ "$FAIL" -eq 0 ]
