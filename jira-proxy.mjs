#!/usr/bin/env node
/**
 * veqsio-jira-rproxy — a small Jira-compatibility reverse proxy in front of Veqsio (v1.6.1).
 *
 * Listens on 0.0.0.0:8089 by default and forwards everything to Veqsio upstream http://127.0.0.1:8088.
 * Only the Jira REST calls that Orca's native Jira integration makes (and that Veqsio 1.6.1 implements
 * differently or not at all) are adapted; web UI, assets, auth, write bodies, streaming/SSE and
 * WebSocket upgrades pass through untouched.
 *
 * Adaptations:
 *   - POST /rest/api/2/search                          -> GET /rest/api/2/search?jql&startAt&maxResults&fields
 *   - GET/POST /rest/api/2/search                      -> string ids + statusCategory in issues
 *   - GET  /rest/api/2/project[/{key}]                 -> string ids
 *   - GET  /rest/api/2/issue/{key}                     -> string ids, status.statusCategory, user name/accountId,
 *                                                         fields.attachment when requested via ?fields=...attachment...
 *   - GET  /rest/api/2/issue/{key}/transitions         -> string ids, to.statusCategory
 *   - GET  /rest/api/2/issue/{key}/comment[/{id}]      -> string ids, author name/accountId
 *   - GET  /rest/api/2/issue/createmeta/{project}/issuetypes[/{type}]
 *                                                      -> synthesized from Veqsio's classic createmeta
 *   - GET  /rest/api/2/user/search                     -> adds accountId/displayName, string ids
 *   - GET  /rest/api/2/user/assignable/search          -> rewritten to Veqsio /rest/api/2/user/search
 *   - PUT  /rest/api/2/issue/{key}                     -> update.labels [{add},{remove}] applied via fields.labels
 *   - PUT  /rest/api/2/issue/{key}/assignee            -> translated to PUT issue fields.assignee (user search + id)
 *   - GET  /rest/agile/1.0/board?projectKeyOrId=KEY    -> projectKeyOrId resolved to projectId
 *   - GET  /rest/agile/1.0/board/{id}/configuration    -> synthesized from Veqsio /rest/api/2/board/{id}
 *   - GET  /rest/api/2/attachment/content/{id}         -> rewritten to Veqsio /rest/api/2/attachment/{id}
 *                                                         (302 Location rewritten to a relative path)
 *   - GET  /rest/api/2/issue/{key}/attachments         -> content/thumbnail URLs rewritten to proxy paths
 *   - JQL  statusCategory = X / != X                   -> status in (...) / status not in (...) built from /status
 *   - GET  /browse/{KEY}                               -> 302 /issues/{KEY}
 *
 * Configuration (environment):
 *   UPSTREAM   default http://127.0.0.1:8088
 *   PROXY_HOST default 0.0.0.0
 *   PROXY_PORT default 8089
 *   PROXY_LOG  "debug" for one line per request (default: errors and startup only)
 *
 * No dependencies beyond Node.js built-ins (node:http, node:https, node:zlib, node:url).
 */

import http from 'node:http';
import https from 'node:https';
import * as zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';

/* ------------------------------------------------------------------ */
/*  Pure transforms (exported for unit tests)                          */
/* ------------------------------------------------------------------ */

/**
 * Map a status category spelling to Jira's classic statusCategory key/name.
 * Veqsio: to_do | in_progress | done | backlog | cancelled (and Jira spellings new/indeterminate).
 * Jira:   new/"To Do" | indeterminate/"In Progress" | done/"Done".
 */
export function mapStatusCategory(raw) {
  const c = String(raw ?? '').toLowerCase().trim().replace(/[\s-]+/g, '_');
  if (c === 'done' || c === 'complete' || c === 'completed' || c === 'cancelled' || c === 'canceled') {
    return { key: 'done', name: 'Done' };
  }
  if (c === 'backlog' || c === 'to_do' || c === 'todo' || c === 'new' || c === 'unstarted' || c === '') {
    return { key: 'new', name: 'To Do' };
  }
  return { key: 'indeterminate', name: 'In Progress' };
}

/** Bucket used when rewriting JQL statusCategory predicates (new | indeterminate | done | null). */
export function bucketFromStatusCategoryName(raw) {
  const c = String(raw ?? '').toLowerCase().trim().replace(/[\s-]+/g, '_');
  if (c === 'done' || c === 'complete' || c === 'completed' || c === 'cancelled' || c === 'canceled') return 'done';
  if (c === 'new' || c === 'todo' || c === 'to_do' || c === 'backlog' || c === 'unstarted') return 'new';
  if (c === 'indeterminate' || c === 'in_progress' || c === 'started') return 'indeterminate';
  return null;
}

/**
 * Recursively convert every numeric `id` property to a string (Jira returns ids as strings;
 * Veqsio returns numbers). Returns a new value, does not mutate the input.
 */
export function stringifyIds(value) {
  if (Array.isArray(value)) return value.map(stringifyIds);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'id' && typeof v === 'number' && Number.isFinite(v)) {
        out[k] = String(v);
      } else {
        out[k] = stringifyIds(v);
      }
    }
    return out;
  }
  return value;
}

/**
 * Add/normalise Jira `statusCategory: {key, name}` on status-like objects:
 *  - `{id, name, category: 'to_do', ...}` (Veqsio issue fields.status) -> adds statusCategory
 *  - `{statusCategory: {key: 'in_progress', normalizedKey: ...}}` (Veqsio transitions[].to) -> normalised
 * Returns a new value, does not mutate the input.
 */
export function normalizeStatusCategories(value) {
  if (Array.isArray(value)) return value.map(normalizeStatusCategories);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = normalizeStatusCategories(v);
  if (out.statusCategory && typeof out.statusCategory === 'object' && !Array.isArray(out.statusCategory)) {
    const sc = out.statusCategory;
    const raw =
      (typeof sc.key === 'string' && sc.key) ||
      (typeof sc.normalizedKey === 'string' && sc.normalizedKey) ||
      (typeof out.category === 'string' && out.category) ||
      '';
    const mapped = mapStatusCategory(raw);
    out.statusCategory = { ...sc, key: mapped.key, name: mapped.name };
  } else if (typeof out.category === 'string' && out.id !== undefined && out.name !== undefined) {
    const mapped = mapStatusCategory(out.category);
    out.statusCategory = { key: mapped.key, name: mapped.name };
  }
  return out;
}

/**
 * Normalise user-like objects for Orca's Jira parser, which reads
 * accountId (else name/key), displayName, emailAddress, avatarUrls:
 *  - Veqsio /user/search, /myself: {key: username, name: displayName, id} -> adds displayName + accountId
 *  - embedded users (issue assignee/reporter, comment author): {id, displayName, avatarUrl}
 *    -> adds name (= displayName), accountId (= id string), avatarUrls
 */
export function normalizeUsers(value) {
  if (Array.isArray(value)) return value.map(normalizeUsers);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = normalizeUsers(v);
  // Veqsio /user/search and /myself: {self: '/rest/api/2/user?...', key: username, name: displayName, emailAddress, active, id}
  // (projects also have key/name/id, so require a user-only marker).
  const userLike =
    typeof out.emailAddress === 'string' ||
    typeof out.active === 'boolean' ||
    typeof out.isAgent === 'boolean' ||
    (typeof out.self === 'string' && out.self.startsWith('/rest/api/2/user')) ||
    (typeof out.timeZone === 'string' && typeof out.name === 'string');
  if (userLike && typeof out.key === 'string' && typeof out.name === 'string' && typeof out.displayName !== 'string' && out.id !== undefined) {
    out.displayName = out.name;
  }
  if (typeof out.displayName === 'string' && out.id !== undefined) {
    if (out.name === undefined) out.name = out.displayName;
    if (out.accountId === undefined) out.accountId = typeof out.key === 'string' && out.key ? out.key : String(out.id);
  }
  if (typeof out.avatarUrl === 'string' && out.avatarUrl && out.avatarUrls === undefined) {
    out.avatarUrls = { '48x48': out.avatarUrl };
  }
  return out;
}

/** Apply all Jira compatibility transforms (string ids + statusCategory + user fields). */
export function transformJiraJson(data) {
  return normalizeUsers(normalizeStatusCategories(stringifyIds(data)));
}

/** Parse a non-negative integer query parameter with bounds. */
export function parsePageParam(value, def, min, max) {
  if (value === undefined || value === null || value === '') return def;
  const n = Number(value);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/**
 * Build the GET query for Veqsio's /rest/api/2/search from a Jira POST /search JSON body plus
 * any query string the POST carried. Arrays (fields, expand) are comma-joined; nested objects
 * are skipped; scalar values are forwarded as strings.
 */
export function buildSearchParams(existingSearchParams, body) {
  const params = new URLSearchParams(existingSearchParams ?? undefined);
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    for (const [k, v] of Object.entries(body)) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) {
        if (v.length === 0) continue;
        params.set(k, v.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(','));
      } else if (typeof v === 'object') {
        continue;
      } else if (typeof v === 'boolean') {
        params.set(k, v ? 'true' : 'false');
      } else {
        params.set(k, String(v));
      }
    }
  }
  return params;
}

/** Group a Veqsio /rest/api/2/status list into status names by Jira bucket (new/indeterminate/done). */
export function statusNamesByBucket(statuses) {
  const buckets = { new: [], indeterminate: [], done: [] };
  for (const s of Array.isArray(statuses) ? statuses : []) {
    const name = s?.name;
    if (typeof name !== 'string' || !name) continue;
    const raw =
      (typeof s?.statusCategory?.key === 'string' && s.statusCategory.key) ||
      (typeof s?.category === 'string' && s.category) ||
      (typeof s?.statusCategory?.name === 'string' && s.statusCategory.name) ||
      '';
    const bucket = bucketFromStatusCategoryName(raw);
    if (bucket && !buckets[bucket].includes(name)) buckets[bucket].push(name);
  }
  return buckets;
}

/**
 * Veqsio's JQL has no `statusCategory` field (it throws "Unknown field: statusCategory").
 * Rewrite `statusCategory = Done` / `statusCategory != Done` (and To Do / In Progress / new /
 * indeterminate) into `status in (...)` / `status not in (...)` using the status names grouped from
 * Veqsio's /rest/api/2/status. Returns the JQL unchanged when it does not mention statusCategory.
 */
export function rewriteJqlStatusCategory(jql, statuses) {
  if (typeof jql !== 'string' || !/statuscategory/i.test(jql)) return jql;
  const buckets = statusNamesByBucket(statuses);
  return jql.replace(
    /\bstatusCategory\s*(=|!=)\s*(?:"([^"]*)"|(In\s+Progress|To\s+Do|[A-Za-z_][A-Za-z0-9_]*))/gi,
    (match, op, quoted, word) => {
      const value = quoted !== undefined ? quoted : word;
      const bucket = bucketFromStatusCategoryName(value);
      if (!bucket) return match;
      const names = buckets[bucket] ?? [];
      const list = names.length ? names.map((n) => `"${n.replace(/"/g, "'")}"`).join(', ') : '"__no_status__"';
      return op === '=' ? `status in (${list})` : `status not in (${list})`;
    },
  );
}

function findMetaProject(meta, project) {
  const projects = Array.isArray(meta?.projects) ? meta.projects : [];
  const wanted = String(project);
  const lower = wanted.toLowerCase();
  return (
    projects.find((p) => String(p?.key ?? '').toLowerCase() === lower) ||
    projects.find((p) => String(p?.id ?? '') === wanted) ||
    null
  );
}

/**
 * Shape Veqsio's classic createmeta (`{projects:[{key, issuetypes:[...]}]}`) as the per-project
 * endpoint Orca calls: `GET /rest/api/2/issue/createmeta/{project}/issuetypes`.
 * Orca's listIssueTypes reads `body.issueTypes` or `body.values` and paginates by total/isLast,
 * so both keys are returned with the same array.
 */
export function transformIssueTypesMeta(meta, project, startAt = 0, maxResults = 50) {
  const p = findMetaProject(meta, project);
  const types = Array.isArray(p?.issuetypes) ? p.issuetypes : [];
  const all = types.map((t) => {
    const out = { id: String(t?.id), name: t?.name ?? 'Issue' };
    if (t?.description !== undefined && t.description !== null) out.description = t.description;
    if (t?.iconUrl) out.iconUrl = t.iconUrl;
    out.subtask = typeof t?.subtask === 'boolean' ? t.subtask : false;
    return out;
  });
  const page = all.slice(startAt, startAt + maxResults);
  return {
    maxResults,
    startAt,
    total: all.length,
    isLast: startAt + page.length >= all.length,
    issueTypes: page,
    values: page,
  };
}

/**
 * Shape Veqsio's classic createmeta fields map as the per-type endpoint Orca calls:
 * `GET /rest/api/2/issue/createmeta/{project}/issuetypes/{type}`.
 * Veqsio gives `issuetypes[].fields` as `{key: {required, name, key, schema, allowedValues}}`;
 * Orca's cbh() accepts an array under `fields` (or `values`) of field objects carrying `key`.
 * Returns null when the project or issue type does not exist.
 */
export function transformCreateFieldsMeta(meta, project, typeId, startAt = 0, maxResults = 200) {
  const p = findMetaProject(meta, project);
  if (!p) return null;
  const types = Array.isArray(p.issuetypes) ? p.issuetypes : [];
  const type = types.find((t) => String(t?.id) === String(typeId) || String(t?.name ?? '') === String(typeId));
  if (!type) return null;
  const fieldsMap = type.fields && typeof type.fields === 'object' && !Array.isArray(type.fields) ? type.fields : {};
  const all = Object.entries(fieldsMap).map(([mapKey, f]) => {
    const src = f && typeof f === 'object' ? f : {};
    const out = {
      key: typeof src.key === 'string' && src.key ? src.key : mapKey,
      name: typeof src.name === 'string' ? src.name : mapKey,
      required: src.required === true,
    };
    if (src.schema && typeof src.schema === 'object') out.schema = src.schema;
    if (Array.isArray(src.allowedValues)) out.allowedValues = src.allowedValues;
    if (src.defaultValue !== undefined) out.defaultValue = src.defaultValue;
    if (src.description !== undefined) out.description = src.description;
    return stringifyIds(out);
  });
  const page = all.slice(startAt, startAt + maxResults);
  return {
    maxResults,
    startAt,
    total: all.length,
    isLast: startAt + page.length >= all.length,
    fields: page,
    values: page,
  };
}

/**
 * Apply Jira-style label operations (`update.labels: [{add: 'x'}, {remove: 'y'}]`) to the issue's
 * current labels. Veqsio's PUT issue only understands `fields.labels` (array of strings).
 */
export function applyLabelOperations(currentLabels, ops) {
  let labels = [...new Set(Array.isArray(currentLabels) ? currentLabels.filter((x) => typeof x === 'string') : [])];
  for (const op of Array.isArray(ops) ? ops : []) {
    if (!op || typeof op !== 'object') continue;
    if (typeof op.add === 'string' && op.add && !labels.includes(op.add)) labels.push(op.add);
    if (typeof op.remove === 'string' && op.remove) labels = labels.filter((l) => l !== op.remove);
  }
  return labels;
}

/** Rewrite a Jira PUT issue body with `update.labels` into Veqsio's `fields.labels` form. */
export function rewriteUpdateBody(body, currentLabels) {
  const out = body && typeof body === 'object' && !Array.isArray(body) ? { ...body } : {};
  const update = out.update && typeof out.update === 'object' && !Array.isArray(out.update) ? { ...out.update } : null;
  if (update && Array.isArray(update.labels)) {
    const newLabels = applyLabelOperations(currentLabels, update.labels);
    delete update.labels;
    out.fields = { ...(out.fields && typeof out.fields === 'object' ? out.fields : {}), labels: newLabels };
    if (Object.keys(update).length === 0) delete out.update;
    else out.update = update;
  }
  return out;
}

/** Pick the user from a Veqsio /user/search result matching name / username / id / displayName. */
export function pickUserMatch(users, value) {
  if (!Array.isArray(users)) return null;
  const v = String(value);
  const exact = users.filter((u) => u && typeof u === 'object');
  return (
    exact.find((u) => u.key === v) ||
    exact.find((u) => u.username === v) ||
    exact.find((u) => u.id !== undefined && String(u.id) === v) ||
    exact.find((u) => u.name === v || u.displayName === v) ||
    null
  );
}

/** Rewrite Veqsio attachment objects so their content URLs stay on the proxy origin. */
export function rewriteAttachmentUrls(list) {
  return (Array.isArray(list) ? list : []).map((a) => {
    if (!a || typeof a !== 'object' || a.id === undefined) return a;
    const id = String(a.id);
    const out = { ...a, id, content: `/rest/api/2/attachment/content/${id}` };
    if (a.thumbnail !== undefined && a.thumbnail !== null) out.thumbnail = `/rest/api/2/attachment/content/${id}`;
    return out;
  });
}

/** Synthesize Jira's /rest/agile/1.0/board/{id}/configuration from Veqsio's /rest/api/2/board/{id}. */
export function transformBoardConfiguration(board, fallbackId) {
  const cols = Array.isArray(board?.columns)
    ? [...board.columns].sort((a, b) => (a?.sortOrder ?? 0) - (b?.sortOrder ?? 0))
    : [];
  return {
    id: String(board?.id ?? fallbackId),
    name: board?.name ?? '',
    type: board?.type ?? 'kanban',
    columnConfig: {
      columns: cols.map((c) => ({
        name: c?.name ?? '',
        min: c?.min ?? null,
        max: c?.max ?? null,
        statuses: c?.statusId !== undefined && c?.statusId !== null ? [{ id: String(c.statusId) }] : [],
      })),
    },
  };
}

/** Which GET paths get the JSON transform (string ids + statusCategory + users). */
export function transformKindFor(method, pathname) {
  if (method !== 'GET') return null;
  const p = String(pathname || '/').replace(/\/+$/, '') || '/';
  if (p === '/rest/api/2/issue/createmeta') return null;
  if (
    p === '/rest/api/2/search' ||
    p === '/rest/api/2/project' ||
    p === '/rest/api/2/myself' ||
    p === '/rest/api/2/priority' ||
    p === '/rest/api/2/status' ||
    p === '/rest/api/2/issuetype' ||
    p === '/rest/api/2/resolution' ||
    p === '/rest/api/2/field' ||
    p === '/rest/api/2/filter/favourite' ||
    p === '/rest/api/2/user/search'
  ) {
    return 'jira';
  }
  if (/^\/rest\/api\/2\/project\/[^/]+$/.test(p)) return 'jira';
  if (p === '/rest/api/2/issue') return 'jira';
  if (/^\/rest\/api\/2\/issue\/[^/]+$/.test(p)) return 'jira';
  if (/^\/rest\/api\/2\/issue\/[^/]+\/(transitions|comment)$/.test(p)) return 'jira';
  if (/^\/rest\/api\/2\/issue\/[^/]+\/comment\/[^/]+$/.test(p)) return 'jira';
  if (/^\/rest\/api\/2\/(status|issuetype|priority|resolution)\/[^/]+$/.test(p)) return 'jira';
  return null;
}

/* ------------------------------------------------------------------ */
/*  HTTP helpers                                                       */
/* ------------------------------------------------------------------ */

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function responseHeaders(upHeaders) {
  const out = {};
  for (const [k, v] of Object.entries(upHeaders ?? {})) {
    if (v === undefined) continue;
    if (HOP_BY_HOP.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

function forwardRequestHeaders(req, { dropBody = false, identityEncoding = false } = {}) {
  const out = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    const lk = k.toLowerCase();
    if (HOP_BY_HOP.has(lk)) continue;
    if (dropBody && (lk === 'content-length' || lk === 'content-type')) continue;
    if (identityEncoding && lk === 'accept-encoding') continue;
    out[k] = v;
  }
  if (identityEncoding) out['accept-encoding'] = 'identity';
  const remote = req.socket?.remoteAddress || '127.0.0.1';
  const prevXff = req.headers['x-forwarded-for'];
  out['x-forwarded-for'] = prevXff ? `${prevXff}, ${remote}` : remote;
  if (!out['x-forwarded-proto']) out['x-forwarded-proto'] = 'http';
  if (!out['x-forwarded-host'] && req.headers.host) out['x-forwarded-host'] = req.headers.host;
  return out;
}

function decodeBody(buf, encRaw) {
  const enc = String(encRaw || '').toLowerCase().trim();
  if (!enc || enc === 'identity') return buf;
  if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf);
  if (enc === 'deflate') {
    try {
      return zlib.inflateSync(buf);
    } catch {
      return zlib.inflateRawSync(buf);
    }
  }
  if (enc === 'br') return zlib.brotliDecompressSync(buf);
  throw new Error(`unsupported content-encoding: ${enc}`);
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    ...extraHeaders,
  });
  res.end(body);
}

function readRequestBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > limitBytes) {
        done = true;
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!done) resolve(Buffer.concat(chunks));
    });
    req.on('error', (e) => {
      if (!done) reject(e);
    });
    req.on('aborted', () => {
      if (!done) reject(new Error('Client aborted'));
    });
  });
}

async function readJsonObjectBody(req, limitBytes) {
  const raw = await readRequestBody(req, limitBytes);
  if (raw.length === 0) return { raw, body: {} };
  let body;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    throw Object.assign(new Error('Invalid JSON body'), { statusCode: 400 });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw Object.assign(new Error('JSON body must be an object'), { statusCode: 400 });
  }
  return { raw, body };
}

/* ------------------------------------------------------------------ */
/*  Proxy server                                                       */
/* ------------------------------------------------------------------ */

/**
 * Create the proxy http.Server.
 * @param {{upstream?: string, log?: (line: string) => void, logErrors?: (line: string) => void}} [opts]
 */
export function createProxyServer(opts = {}) {
  const upstreamUrl = new URL(opts.upstream ?? process.env.UPSTREAM ?? 'http://127.0.0.1:8088');
  const upstreamMod = upstreamUrl.protocol === 'https:' ? https : http;
  const upstreamBase = {
    protocol: upstreamUrl.protocol,
    hostname: upstreamUrl.hostname,
    port: upstreamUrl.port || (upstreamUrl.protocol === 'https:' ? 443 : 80),
  };
  const basePath = upstreamUrl.pathname.replace(/\/+$/, '');
  const upPath = (p) => `${basePath}${p}` || '/';
  const debugLog = opts.log ?? (process.env.PROXY_LOG === 'debug' ? (line) => console.log(line) : () => {});
  const errorLog = opts.logErrors ?? ((line) => console.error(line));
  const maxSearchBody = Number(process.env.PROXY_MAX_SEARCH_BODY) || 4 * 1024 * 1024;
  const maxJsonBody = 2 * 1024 * 1024;
  let statusCache = { at: 0, list: null };

  function upstreamRequest({ method, path, headers, body }) {
    return new Promise((resolve, reject) => {
      const upReq = upstreamMod.request({ ...upstreamBase, method, path: upPath(path), headers }, (upRes) => {
        const chunks = [];
        upRes.on('data', (c) => chunks.push(c));
        upRes.on('error', reject);
        upRes.on('end', () => {
          const raw = Buffer.concat(chunks);
          let decoded = raw;
          let decodedOk = true;
          try {
            decoded = decodeBody(raw, upRes.headers['content-encoding']);
          } catch {
            decodedOk = false;
          }
          resolve({
            status: upRes.statusCode || 502,
            statusMessage: upRes.statusMessage,
            headers: upRes.headers,
            raw,
            body: decoded,
            decodedOk,
          });
        });
      });
      upReq.on('error', reject);
      upReq.end(body && body.length ? body : undefined);
    });
  }

  function relayRaw(res, up) {
    const h = responseHeaders(up.headers);
    if (up.decodedOk) {
      delete h['content-encoding'];
      delete h['etag'];
      delete h['content-md5'];
      h['content-length'] = String(up.body.length);
    } else {
      h['content-length'] = String(up.raw.length);
    }
    res.writeHead(up.status, up.statusMessage, h);
    res.end(up.decodedOk ? up.body : up.raw);
  }

  async function sendTransformed(res, up, transform) {
    const ct = String(up.headers['content-type'] || '').toLowerCase();
    const jsonish = ct === '' || ct.includes('json');
    if (up.status < 200 || up.status >= 300 || !jsonish) {
      relayRaw(res, up);
      return;
    }
    let data;
    try {
      data = JSON.parse(up.body.toString('utf8'));
    } catch {
      relayRaw(res, up);
      return;
    }
    let out;
    try {
      out = await transform(data);
    } catch (e) {
      errorLog(`[jira-proxy] transform failed: ${e.message}`);
      relayRaw(res, up);
      return;
    }
    const buf = Buffer.from(JSON.stringify(out), 'utf8');
    const h = responseHeaders(up.headers);
    delete h['content-encoding'];
    delete h['content-length'];
    delete h['etag'];
    delete h['content-md5'];
    h['content-type'] = up.headers['content-type'] || 'application/json; charset=utf-8';
    h['content-length'] = String(buf.length);
    res.writeHead(up.status, up.statusMessage, h);
    res.end(buf);
  }

  /** Fetch a GET from upstream, transform a 2xx JSON response (or relay anything else). */
  async function proxyTransformed(req, res, { method = 'GET', upstreamPath, transform }) {
    const headers = forwardRequestHeaders(req, { dropBody: true, identityEncoding: true });
    let up;
    try {
      up = await upstreamRequest({ method, path: upstreamPath, headers });
    } catch (e) {
      errorLog(`[jira-proxy] upstream error for ${method} ${req.url}: ${e.message}`);
      sendJson(res, 502, { errorMessages: [`Veqsio upstream is unavailable: ${e.message}`] });
      return;
    }
    await sendTransformed(res, up, transform);
  }

  /** Send a buffered request body upstream, then relay/transform the response. */
  async function forwardBuffered(req, res, { method, upstreamPath, body, transform }) {
    const headers = forwardRequestHeaders(req, { dropBody: true, identityEncoding: true });
    const buf = body ? Buffer.from(body) : Buffer.alloc(0);
    if (buf.length > 0) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(buf.length);
    } else {
      headers['content-length'] = '0';
    }
    let up;
    try {
      up = await upstreamRequest({ method, path: upstreamPath, headers, body: buf });
    } catch (e) {
      errorLog(`[jira-proxy] upstream error for ${method} ${req.url}: ${e.message}`);
      sendJson(res, 502, { errorMessages: [`Veqsio upstream is unavailable: ${e.message}`] });
      return;
    }
    if (transform) await sendTransformed(res, up, transform);
    else relayRaw(res, up);
  }

  /** Stream a request/response straight through (SSE, HTML, assets, non-transformed APIs). */
  function streamPassThrough(req, res, { method, upstreamPath, forwardBody, transform }) {
    const headers = forwardRequestHeaders(req, { dropBody: !forwardBody });
    const upReq = upstreamMod.request({ ...upstreamBase, method, path: upPath(upstreamPath), headers }, (upRes) => {
      if (transform) {
        const status = upRes.statusCode || 502;
        const ct = String(upRes.headers['content-type'] || '').toLowerCase();
        if (status >= 200 && status < 300 && (ct === '' || ct.includes('json'))) {
          const chunks = [];
          upRes.on('data', (c) => chunks.push(c));
          upRes.on('error', (e) => {
            errorLog(`[jira-proxy] upstream response error for ${method} ${req.url}: ${e.message}`);
            res.destroy(e);
          });
          upRes.on('end', async () => {
            const raw = Buffer.concat(chunks);
            let up;
            try {
              up = { status, statusMessage: upRes.statusMessage, headers: upRes.headers, raw, body: decodeBody(raw, upRes.headers['content-encoding']), decodedOk: true };
            } catch {
              up = { status, statusMessage: upRes.statusMessage, headers: upRes.headers, raw, body: raw, decodedOk: false };
            }
            await sendTransformed(res, up, transform);
          });
          return;
        }
      }
      res.writeHead(upRes.statusCode || 502, upRes.statusMessage, responseHeaders(upRes.headers));
      upRes.pipe(res);
      upRes.on('error', (e) => {
        errorLog(`[jira-proxy] upstream response error for ${method} ${req.url}: ${e.message}`);
        res.destroy(e);
      });
    });
    upReq.on('error', (err) => {
      errorLog(`[jira-proxy] upstream error for ${method} ${req.url}: ${err.message}`);
      if (!res.headersSent) sendJson(res, 502, { errorMessages: [`Veqsio upstream is unavailable: ${err.message}`] });
      else res.destroy(err);
    });
    res.on('close', () => {
      if (!res.writableEnded) upReq.destroy();
    });
    if (forwardBody) {
      req.on('aborted', () => upReq.destroy());
      req.pipe(upReq);
    } else {
      req.resume();
      upReq.end();
    }
  }

  async function getUpstreamStatuses(req) {
    if (statusCache.list && Date.now() - statusCache.at < 60_000) return statusCache.list;
    try {
      const headers = forwardRequestHeaders(req, { dropBody: true, identityEncoding: true });
      const up = await upstreamRequest({ method: 'GET', path: '/rest/api/2/status', headers });
      if (up.status !== 200) return null;
      const list = JSON.parse(up.body.toString('utf8'));
      if (!Array.isArray(list)) return null;
      statusCache = { at: Date.now(), list };
      return list;
    } catch {
      return null;
    }
  }

  async function rewriteJqlIfNeeded(req, jql) {
    if (typeof jql !== 'string' || !/statuscategory/i.test(jql)) return jql;
    const statuses = await getUpstreamStatuses(req);
    return statuses ? rewriteJqlStatusCategory(jql, statuses) : jql;
  }

  async function handleSearchPost(req, res, url) {
    let body;
    try {
      ({ body } = await readJsonObjectBody(req, maxSearchBody));
    } catch (e) {
      sendJson(res, e.statusCode === 413 ? 413 : 400, { errorMessages: [e.message || 'Invalid request body'] });
      return;
    }
    const params = buildSearchParams(url.searchParams, body);
    const jql = params.get('jql');
    if (jql) {
      const rewritten = await rewriteJqlIfNeeded(req, jql);
      if (rewritten !== jql) params.set('jql', rewritten);
    }
    const qs = params.toString();
    const upstreamPath = `/rest/api/2/search${qs ? `?${qs}` : ''}`;
    debugLog(`[jira-proxy] POST /rest/api/2/search -> GET ${upstreamPath}`);
    await proxyTransformed(req, res, { method: 'GET', upstreamPath, transform: transformJiraJson });
  }

  async function handleSearchGet(req, res, url) {
    const params = new URLSearchParams(url.searchParams);
    const jql = params.get('jql');
    if (jql) {
      const rewritten = await rewriteJqlIfNeeded(req, jql);
      if (rewritten !== jql) params.set('jql', rewritten);
    }
    const qs = params.toString();
    await proxyTransformed(req, res, {
      method: 'GET',
      upstreamPath: `/rest/api/2/search${qs ? `?${qs}` : ''}`,
      transform: transformJiraJson,
    });
  }

  async function fetchCreatemeta(req, project, withFields) {
    const params = new URLSearchParams();
    if (/^\d+$/.test(project)) params.set('projectIds', project);
    else params.set('projectKeys', project);
    params.set('expand', withFields ? 'projects.issuetypes.fields' : 'projects.issuetypes');
    const headers = forwardRequestHeaders(req, { dropBody: true, identityEncoding: true });
    return upstreamRequest({ method: 'GET', path: `/rest/api/2/issue/createmeta?${params.toString()}`, headers });
  }

  async function handleIssueTypes(req, res, project, url) {
    let up;
    try {
      up = await fetchCreatemeta(req, project, false);
    } catch (e) {
      errorLog(`[jira-proxy] createmeta issuetypes failed for ${project}: ${e.message}`);
      sendJson(res, 502, { errorMessages: [`Veqsio upstream is unavailable: ${e.message}`] });
      return;
    }
    if (up.status < 200 || up.status >= 300) {
      relayRaw(res, up);
      return;
    }
    let meta;
    try {
      meta = JSON.parse(up.body.toString('utf8'));
    } catch {
      relayRaw(res, up);
      return;
    }
    const startAt = parsePageParam(url.searchParams.get('startAt'), 0, 0, 100000);
    const maxResults = parsePageParam(url.searchParams.get('maxResults'), 50, 0, 1000);
    sendJson(res, 200, transformIssueTypesMeta(meta, project, startAt, maxResults));
  }

  async function handleCreateFields(req, res, project, typeId, url) {
    let up;
    try {
      up = await fetchCreatemeta(req, project, true);
    } catch (e) {
      errorLog(`[jira-proxy] createmeta fields failed for ${project}/${typeId}: ${e.message}`);
      sendJson(res, 502, { errorMessages: [`Veqsio upstream is unavailable: ${e.message}`] });
      return;
    }
    if (up.status < 200 || up.status >= 300) {
      relayRaw(res, up);
      return;
    }
    let meta;
    try {
      meta = JSON.parse(up.body.toString('utf8'));
    } catch {
      relayRaw(res, up);
      return;
    }
    const startAt = parsePageParam(url.searchParams.get('startAt'), 0, 0, 100000);
    const maxResults = parsePageParam(url.searchParams.get('maxResults'), 200, 0, 1000);
    const out = transformCreateFieldsMeta(meta, project, typeId, startAt, maxResults);
    if (!out) {
      sendJson(res, 404, { errorMessages: [`Issue type ${typeId} not found in project ${project}`] });
      return;
    }
    sendJson(res, 200, out);
  }

  async function handleUpdateIssue(req, res, key) {
    let raw;
    try {
      raw = await readRequestBody(req, maxJsonBody);
    } catch (e) {
      sendJson(res, e.statusCode === 413 ? 413 : 400, { errorMessages: [e.message || 'Invalid request body'] });
      return;
    }
    let body = null;
    if (raw.length > 0) {
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        /* not JSON: forward as-is */
      }
    }
    let outBody = raw;
    if (
      body &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      body.update &&
      typeof body.update === 'object' &&
      Array.isArray(body.update.labels)
    ) {
      let currentLabels = [];
      try {
        const headers = forwardRequestHeaders(req, { dropBody: true, identityEncoding: true });
        const up = await upstreamRequest({ method: 'GET', path: `/rest/api/2/issue/${encodeURIComponent(key)}`, headers });
        if (up.status === 200) {
          const issue = JSON.parse(up.body.toString('utf8'));
          currentLabels = Array.isArray(issue?.fields?.labels) ? issue.fields.labels : [];
        }
      } catch (e) {
        errorLog(`[jira-proxy] could not read current labels of ${key}: ${e.message}`);
      }
      outBody = Buffer.from(JSON.stringify(rewriteUpdateBody(body, currentLabels)), 'utf8');
      debugLog(`[jira-proxy] PUT /rest/api/2/issue/${key} update.labels -> fields.labels ${JSON.stringify(applyLabelOperations(currentLabels, body.update.labels))}`);
    }
    await forwardBuffered(req, res, {
      method: 'PUT',
      upstreamPath: `/rest/api/2/issue/${encodeURIComponent(key)}`,
      body: outBody,
      transform: transformJiraJson,
    });
  }

  async function handleAssignee(req, res, key) {
    let body;
    try {
      ({ body } = await readJsonObjectBody(req, maxJsonBody));
    } catch (e) {
      sendJson(res, e.statusCode === 413 ? 413 : 400, { errorMessages: [e.message || 'Invalid request body'] });
      return;
    }
    const rawValue =
      body.name !== undefined
        ? body.name
        : body.username !== undefined
          ? body.username
          : body.accountId !== undefined
            ? body.accountId
            : body.id;
    const value = rawValue === undefined || rawValue === null ? '' : String(rawValue).trim();
    let assignee = null;
    if (value) {
      const headers = forwardRequestHeaders(req, { dropBody: true, identityEncoding: true });
      let users = null;
      try {
        const up = await upstreamRequest({
          method: 'GET',
          path: `/rest/api/2/user/search?query=${encodeURIComponent(value)}&maxResults=50`,
          headers,
        });
        if (up.status === 200) {
          const arr = JSON.parse(up.body.toString('utf8'));
          if (Array.isArray(arr)) users = arr;
        }
      } catch (e) {
        errorLog(`[jira-proxy] user lookup failed for ${value}: ${e.message}`);
      }
      let match = pickUserMatch(users, value);
      if (!match) {
        try {
          const up = await upstreamRequest({
            method: 'GET',
            path: `/rest/api/2/user?username=${encodeURIComponent(value)}`,
            headers,
          });
          if (up.status === 200) {
            const obj = JSON.parse(up.body.toString('utf8'));
            if (obj && typeof obj === 'object' && !Array.isArray(obj) && obj.id !== undefined) match = obj;
          }
        } catch {
          /* fall through */
        }
      }
      if (match) assignee = { id: String(match.id) };
      else if (/^\d+$/.test(value)) assignee = { id: value };
      else {
        sendJson(res, 404, { errorMessages: [`User not found: ${value}`] });
        return;
      }
    }
    const payload = Buffer.from(JSON.stringify({ fields: { assignee } }), 'utf8');
    debugLog(`[jira-proxy] PUT /rest/api/2/issue/${key}/assignee -> fields.assignee=${JSON.stringify(assignee)}`);
    await forwardBuffered(req, res, {
      method: 'PUT',
      upstreamPath: `/rest/api/2/issue/${encodeURIComponent(key)}`,
      body: payload,
      transform: transformJiraJson,
    });
  }

  async function handleBoardList(req, res, url) {
    const params = new URLSearchParams(url.searchParams);
    const keyOrId = params.get('projectKeyOrId');
    if (keyOrId !== null) {
      params.delete('projectKeyOrId');
      if (/^\d+$/.test(keyOrId)) {
        params.set('projectId', keyOrId);
      } else {
        try {
          const headers = forwardRequestHeaders(req, { dropBody: true, identityEncoding: true });
          const up = await upstreamRequest({ method: 'GET', path: '/rest/api/2/project', headers });
          if (up.status === 200) {
            const projects = JSON.parse(up.body.toString('utf8'));
            if (Array.isArray(projects)) {
              const hit = projects.find((p) => String(p?.key ?? '').toLowerCase() === keyOrId.toLowerCase());
              if (hit && hit.id !== undefined) params.set('projectId', String(hit.id));
            }
          }
        } catch (e) {
          errorLog(`[jira-proxy] board projectKeyOrId lookup failed: ${e.message}`);
        }
      }
    }
    const qs = params.toString();
    await proxyTransformed(req, res, {
      method: 'GET',
      upstreamPath: `/rest/agile/1.0/board${qs ? `?${qs}` : ''}`,
      transform: (data) => {
        const out = transformJiraJson(data);
        if (out && typeof out === 'object' && !Array.isArray(out) && out.isLast === undefined && Array.isArray(out.values)) {
          const startAt = Number(out.startAt ?? 0);
          const total = Number(out.total ?? out.values.length);
          out.isLast = startAt + out.values.length >= total;
        }
        return out;
      },
    });
  }

  async function handleBoardConfig(req, res, boardId) {
    const headers = forwardRequestHeaders(req, { dropBody: true, identityEncoding: true });
    let up;
    try {
      up = await upstreamRequest({ method: 'GET', path: `/rest/api/2/board/${encodeURIComponent(boardId)}`, headers });
    } catch (e) {
      errorLog(`[jira-proxy] board configuration lookup failed for ${boardId}: ${e.message}`);
      sendJson(res, 502, { errorMessages: [`Veqsio upstream is unavailable: ${e.message}`] });
      return;
    }
    if (up.status < 200 || up.status >= 300) {
      relayRaw(res, up);
      return;
    }
    let board;
    try {
      board = JSON.parse(up.body.toString('utf8'));
    } catch {
      relayRaw(res, up);
      return;
    }
    sendJson(res, 200, transformBoardConfiguration(board, boardId));
  }

  async function handleAttachmentContent(req, res, id) {
    const headers = forwardRequestHeaders(req, { dropBody: true, identityEncoding: true });
    let up;
    try {
      up = await upstreamRequest({ method: req.method, path: `/rest/api/2/attachment/${encodeURIComponent(id)}`, headers });
    } catch (e) {
      errorLog(`[jira-proxy] attachment lookup failed for ${id}: ${e.message}`);
      sendJson(res, 502, { errorMessages: [`Veqsio upstream is unavailable: ${e.message}`] });
      return;
    }
    if (up.status >= 300 && up.status < 400 && up.headers.location) {
      let loc = String(up.headers.location);
      try {
        const u = new URL(loc);
        // Veqsio's mock-storage signed URLs point at its own BASE_URL (…:8088); keep them on the proxy origin.
        // Signed S3 URLs (any other origin) must stay absolute.
        if (u.origin === upstreamUrl.origin || u.pathname.startsWith('/mock-storage/')) loc = u.pathname + u.search;
      } catch {
        /* keep relative Location as-is */
      }
      res.writeHead(up.status, { Location: loc, 'Content-Length': '0' });
      res.end();
      return;
    }
    relayRaw(res, up);
  }

  function attachmentsRequested(url) {
    const f = url.searchParams.get('fields');
    if (f === null || f === '') return false;
    const parts = f.split(',').map((x) => x.trim().toLowerCase());
    return parts.includes('attachment') || parts.includes('*');
  }

  async function handleIssueWithAttachments(req, res, issueKey, url) {
    const qs = url.search || '';
    await proxyTransformed(req, res, {
      method: 'GET',
      upstreamPath: `/rest/api/2/issue/${encodeURIComponent(issueKey)}${qs}`,
      transform: async (data) => {
        const out = transformJiraJson(data);
        try {
          const headers = forwardRequestHeaders(req, { dropBody: true, identityEncoding: true });
          const up = await upstreamRequest({
            method: 'GET',
            path: `/rest/api/2/issue/${encodeURIComponent(issueKey)}/attachments`,
            headers,
          });
          if (up.status === 200) {
            const list = JSON.parse(up.body.toString('utf8'));
            if (Array.isArray(list) && out && typeof out === 'object') {
              out.fields = out.fields && typeof out.fields === 'object' ? out.fields : {};
              out.fields.attachment = list.map((a) => {
                const id = String(a?.id);
                const t = transformJiraJson(a);
                return { ...t, id, content: `/rest/api/2/attachment/content/${id}`, thumbnail: `/rest/api/2/attachment/content/${id}` };
              });
            }
          }
        } catch (e) {
          errorLog(`[jira-proxy] attachment enrichment skipped for ${issueKey}: ${e.message}`);
        }
        return out;
      },
    });
  }

  async function handleRequest(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://jira-proxy.local');
    } catch {
      sendJson(res, 400, { errorMessages: ['Invalid request URL'] });
      return;
    }
    const pathname = url.pathname;
    const method = String(req.method || 'GET').toUpperCase();

    try {
      // 1. Orca builds issue web URLs as {siteUrl}/browse/KEY; Veqsio serves them at /issues/KEY.
      if (method === 'GET' || method === 'HEAD') {
        const m = /^\/browse\/([^/]+)\/?$/.exec(pathname);
        if (m) {
          res.writeHead(302, { Location: `/issues/${m[1]}${url.search}`, 'Content-Length': '0' });
          res.end();
          return;
        }
      }

      // 2. Search: POST /rest/api/2/search -> GET; GET with statusCategory JQL rewritten; both transformed.
      if (method === 'POST' && pathname === '/rest/api/2/search') {
        await handleSearchPost(req, res, url);
        return;
      }
      if (method === 'GET' && pathname === '/rest/api/2/search') {
        await handleSearchGet(req, res, url);
        return;
      }

      // 3. Jira per-project / per-type createmeta endpoints (Veqsio only has the classic createmeta).
      if (method === 'GET' || method === 'HEAD') {
        let m = /^\/rest\/api\/2\/issue\/createmeta\/([^/]+)\/issuetypes\/?$/.exec(pathname);
        if (m) {
          let project;
          try {
            project = decodeURIComponent(m[1]);
          } catch {
            sendJson(res, 400, { errorMessages: ['Invalid project key'] });
            return;
          }
          await handleIssueTypes(req, res, project, url);
          return;
        }
        m = /^\/rest\/api\/2\/issue\/createmeta\/([^/]+)\/issuetypes\/([^/]+)\/?$/.exec(pathname);
        if (m) {
          let project;
          let typeId;
          try {
            project = decodeURIComponent(m[1]);
            typeId = decodeURIComponent(m[2]);
          } catch {
            sendJson(res, 400, { errorMessages: ['Invalid issue type'] });
            return;
          }
          await handleCreateFields(req, res, project, typeId, url);
          return;
        }
      }

      // 4. Issue update: translate Jira update.labels into Veqsio fields.labels.
      if (method === 'PUT') {
        let m = /^\/rest\/api\/2\/issue\/([^/]+)\/?$/.exec(pathname);
        if (m) {
          let key;
          try {
            key = decodeURIComponent(m[1]);
          } catch {
            sendJson(res, 400, { errorMessages: ['Invalid issue key'] });
            return;
          }
          await handleUpdateIssue(req, res, key);
          return;
        }
        // 5. Assignee endpoint: Veqsio has none; translate to PUT issue fields.assignee.
        m = /^\/rest\/api\/2\/issue\/([^/]+)\/assignee\/?$/.exec(pathname);
        if (m) {
          let key;
          try {
            key = decodeURIComponent(m[1]);
          } catch {
            sendJson(res, 400, { errorMessages: ['Invalid issue key'] });
            return;
          }
          await handleAssignee(req, res, key);
          return;
        }
      }

      // 6. Orca calls Jira's assignable user search; Veqsio only has /rest/api/2/user/search.
      if (method === 'GET' && /^\/rest\/api\/2\/user\/assignable\/search\/?$/.test(pathname)) {
        const params = new URLSearchParams();
        const q = url.searchParams.get('username') ?? url.searchParams.get('query') ?? url.searchParams.get('accountId') ?? '';
        if (q) params.set('query', q);
        const maxResults = url.searchParams.get('maxResults');
        if (maxResults) params.set('maxResults', maxResults);
        const startAt = url.searchParams.get('startAt');
        if (startAt) params.set('startAt', startAt);
        const qs = params.toString();
        await proxyTransformed(req, res, {
          method: 'GET',
          upstreamPath: `/rest/api/2/user/search${qs ? `?${qs}` : ''}`,
          transform: transformJiraJson,
        });
        return;
      }

      // 7. Agile boards: projectKeyOrId -> projectId, and synthesized board configuration.
      if (method === 'GET' && /^\/rest\/agile\/1\.0\/board\/?$/.test(pathname)) {
        await handleBoardList(req, res, url);
        return;
      }
      if (method === 'GET') {
        let m = /^\/rest\/agile\/1\.0\/board\/([^/]+)\/configuration\/?$/.exec(pathname);
        if (m) {
          await handleBoardConfig(req, res, decodeURIComponent(m[1]));
          return;
        }
      }

      // 8. Attachment content: Veqsio serves /rest/api/2/attachment/{id} with a 302 to a signed URL.
      if (method === 'GET' || method === 'HEAD') {
        let m = /^\/rest\/api\/2\/attachment\/(?:content|thumbnail)\/([^/]+)\/?$/.exec(pathname);
        if (m) {
          await handleAttachmentContent(req, res, decodeURIComponent(m[1]));
          return;
        }
      }

      // 9. Issue attachment list + issue fetch with fields.attachment.
      if (method === 'GET') {
        let m = /^\/rest\/api\/2\/issue\/([^/]+)\/attachments\/?$/.exec(pathname);
        if (m) {
          const key = decodeURIComponent(m[1]);
          await proxyTransformed(req, res, {
            method: 'GET',
            upstreamPath: `/rest/api/2/issue/${encodeURIComponent(key)}/attachments${url.search}`,
            transform: (data) => rewriteAttachmentUrls(transformJiraJson(data)),
          });
          return;
        }
        m = /^\/rest\/api\/2\/issue\/([^/]+)\/?$/.exec(pathname);
        if (m && m[1] !== 'createmeta' && attachmentsRequested(url)) {
          await handleIssueWithAttachments(req, res, decodeURIComponent(m[1]), url);
          return;
        }
      }

      // 10. Everything else: pass through; GET responses on selected Jira JSON paths are transformed,
      //     and a few write responses (create issue/comment/transition/attachment) are adapted too.
      const transformKind = transformKindFor(method, pathname);
      debugLog(`[jira-proxy] ${method} ${req.url}${transformKind ? ` (transform: ${transformKind})` : ''}`);
      if (transformKind) {
        await proxyTransformed(req, res, { method: 'GET', upstreamPath: req.url || '/', transform: transformJiraJson });
      } else {
        let responseTransform = null;
        if (method === 'POST') {
          const p = pathname.replace(/\/+$/, '') || '/';
          if (
            p === '/rest/api/2/issue' ||
            /^\/rest\/api\/2\/issue\/[^/]+\/comment$/.test(p) ||
            /^\/rest\/api\/2\/issue\/[^/]+\/transitions$/.test(p)
          ) {
            responseTransform = transformJiraJson;
          } else if (/^\/rest\/api\/2\/issue\/[^/]+\/attachments$/.test(p)) {
            responseTransform = (data) => rewriteAttachmentUrls(transformJiraJson(data));
          }
        }
        streamPassThrough(req, res, {
          method,
          upstreamPath: req.url || '/',
          forwardBody: method !== 'GET' && method !== 'HEAD',
          transform: responseTransform,
        });
      }
    } catch (e) {
      errorLog(`[jira-proxy] handler error for ${method} ${req.url}: ${e.stack || e.message}`);
      if (!res.headersSent) sendJson(res, 500, { errorMessages: ['Proxy error'] });
      else res.destroy();
    }
  }

  /** WebSocket upgrade passthrough (Veqsio live updates use /ws). */
  const upgradedSockets = new Set();
  function handleUpgrade(req, clientSocket, head) {
    const headers = { ...req.headers };
    const remote = req.socket?.remoteAddress || '127.0.0.1';
    headers['x-forwarded-for'] = headers['x-forwarded-for'] ? `${headers['x-forwarded-for']}, ${remote}` : remote;
    if (!headers['x-forwarded-proto']) headers['x-forwarded-proto'] = 'http';
    if (!headers['x-forwarded-host'] && req.headers.host) headers['x-forwarded-host'] = req.headers.host;
    upgradedSockets.add(clientSocket);

    const upReq = upstreamMod.request({
      ...upstreamBase,
      method: req.method || 'GET',
      path: upPath(req.url || '/'),
      headers,
    });

    upReq.on('upgrade', (upRes, upSocket, upHead) => {
      upgradedSockets.add(upSocket);
      const closeBoth = () => {
        upgradedSockets.delete(upSocket);
        upgradedSockets.delete(clientSocket);
        clientSocket.destroy();
        upSocket.destroy();
      };
      let headStr = `HTTP/1.1 ${upRes.statusCode} ${upRes.statusMessage || ''}\r\n`;
      for (let i = 0; i < upRes.rawHeaders.length; i += 2) {
        headStr += `${upRes.rawHeaders[i]}: ${upRes.rawHeaders[i + 1]}\r\n`;
      }
      headStr += '\r\n';
      clientSocket.write(headStr);
      if (upHead && upHead.length) clientSocket.write(upHead);
      if (head && head.length) upSocket.write(head);
      upSocket.on('error', closeBoth);
      clientSocket.on('error', closeBoth);
      upSocket.on('end', closeBoth);
      clientSocket.on('end', closeBoth);
      upSocket.on('close', closeBoth);
      clientSocket.on('close', closeBoth);
      upSocket.pipe(clientSocket);
      clientSocket.pipe(upSocket);
    });

    upReq.on('response', (upRes) => {
      let headStr = `HTTP/1.1 ${upRes.statusCode} ${upRes.statusMessage || ''}\r\n`;
      for (let i = 0; i < upRes.rawHeaders.length; i += 2) {
        const lk = upRes.rawHeaders[i].toLowerCase();
        if (HOP_BY_HOP.has(lk)) continue;
        headStr += `${upRes.rawHeaders[i]}: ${upRes.rawHeaders[i + 1]}\r\n`;
      }
      headStr += '\r\n';
      clientSocket.write(headStr);
      upRes.pipe(clientSocket);
      upRes.on('end', () => clientSocket.end());
    });

    upReq.on('error', (err) => {
      errorLog(`[jira-proxy] upstream upgrade error for ${req.url}: ${err.message}`);
      try {
        clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      } catch {
        /* ignore */
      }
      clientSocket.destroy();
    });

    clientSocket.on('error', () => upReq.destroy());
    upReq.end();
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((e) => {
      errorLog(`[jira-proxy] unhandled error: ${e.stack || e.message}`);
      if (!res.headersSent) sendJson(res, 500, { errorMessages: ['Proxy error'] });
      else res.destroy();
    });
  });
  server.on('upgrade', handleUpgrade);
  server.on('close', () => {
    for (const s of upgradedSockets) {
      try {
        s.destroy();
      } catch {
        /* ignore */
      }
    }
    upgradedSockets.clear();
  });
  server.requestTimeout = 0; // long-lived responses (SSE, WebSocket)
  server.headersTimeout = 60000;
  server.keepAliveTimeout = 65000;
  return server;
}

/* ------------------------------------------------------------------ */
/*  Entry point                                                        */
/* ------------------------------------------------------------------ */

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const host = process.env.PROXY_HOST || '0.0.0.0';
  const port = Number(process.env.PROXY_PORT || 8089);
  const upstream = process.env.UPSTREAM || 'http://127.0.0.1:8088';
  const server = createProxyServer({ upstream });
  server.on('error', (err) => {
    console.error(`[jira-proxy] server error: ${err.message}`);
    process.exit(1);
  });
  server.listen(port, host, () => {
    console.log(`[jira-proxy] listening on http://${host}:${port} -> ${upstream}`);
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    server.closeIdleConnections?.();
    setTimeout(() => {
      server.closeAllConnections?.();
      process.exit(0);
    }, 2000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
