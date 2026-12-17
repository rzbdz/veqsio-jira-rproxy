import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { createProxyServer } from '../jira-proxy.mjs';

/* ---------------------------------------------------------------- */
/* Mock Veqsio upstream (same shapes as the real 1.6.1 API)          */
/* ---------------------------------------------------------------- */

function startMockUpstream() {
  const calls = [];
  let issueLabels = ['old', 'keep'];
  let issueAssigneeId = null;

  const issue = () => ({
    id: 1,
    key: 'TEST-1',
    self: '/rest/api/2/issue/TEST-1',
    fields: {
      summary: 'hello',
      description: 'desc',
      status: { id: 1, name: 'Open', category: 'to_do', color: '#505F79' },
      issuetype: { id: 1, name: 'Bug', iconUrl: null, subtask: false },
      priority: { id: 2, name: 'High', color: '#FF5630' },
      resolution: null,
      assignee: issueAssigneeId ? { id: issueAssigneeId, displayName: 'Alice', avatarUrl: null } : null,
      reporter: { id: 1, displayName: 'Administrator', avatarUrl: null },
      project: { id: 2, key: 'TEST', name: 'Test' },
      labels: issueLabels,
      created: '2026-12-17T10:00:00.000Z',
      updated: '2026-12-17T10:00:00.000Z',
      parent: null,
      subtasks: [],
    },
  });

  const createmeta = {
    expand: 'projects',
    projects: [
      {
        id: '2',
        key: 'TEST',
        name: 'Test',
        issuetypes: [
          {
            id: '1',
            name: 'Bug',
            description: 'A bug',
            subtask: false,
            fields: {
              summary: { required: true, name: 'Summary', key: 'summary', schema: { type: 'string' } },
              priority: { required: false, name: 'Priority', key: 'priority', allowedValues: [{ id: 1, name: 'Highest' }] },
            },
          },
          { id: '2', name: 'Task', description: null, subtask: false, fields: {} },
        ],
      },
    ],
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url, 'http://upstream.local');
      calls.push({ method: req.method, path: url.pathname, search: url.search, body: raw, headers: req.headers });

      const json = (status, obj, headers = {}) => {
        const b = Buffer.from(JSON.stringify(obj));
        res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(b.length), ...headers });
        res.end(b);
      };

      // auth passthrough marker: echo whether a bearer token arrived
      const auth = req.headers.authorization || '';

      if (url.pathname === '/' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html>Veqsio</html>');
        return;
      }
      if (url.pathname === '/rest/api/2/serverInfo') return json(200, { version: '1.6.1', baseUrl: 'http://upstream:8088' });
      if (url.pathname === '/rest/api/2/myself') {
        if (auth !== 'Bearer testpat') return json(401, { errorMessages: ['Unauthorized'] });
        return json(200, { self: '/rest/api/2/user?username=admin', key: 'admin', name: 'Administrator', emailAddress: 'a@b.c', avatarUrls: {}, active: true, timeZone: 'UTC', id: 1 });
      }
      if (url.pathname === '/rest/api/2/status') {
        return json(200, [
          { id: '1', name: 'Open', statusCategory: { id: 1, key: 'to_do' } },
          { id: '2', name: 'In Progress', statusCategory: { id: 2, key: 'in_progress' } },
          { id: '3', name: 'Resolved', statusCategory: { id: 3, key: 'done' } },
          { id: '4', name: 'Closed', statusCategory: { id: 4, key: 'done' } },
        ]);
      }
      if (url.pathname === '/rest/api/2/search') {
        if (req.method !== 'GET') return json(404, { errorMessages: ['Resource not found'] });
        if (auth !== 'Bearer testpat') return json(401, { errorMessages: ['Unauthorized'] });
        // emulate Veqsio JQL: rejects statusCategory / unknown fields
        const jql = url.searchParams.get('jql') || '';
        if (/statuscategory/i.test(jql)) return json(400, { errorMessages: ['Unknown field: statusCategory'] });
        if (/__reject__/.test(jql)) return json(400, { errorMessages: ['Bad JQL'] });
        const max = Number(url.searchParams.get('maxResults') || 50);
        const issues = max === 0 ? [] : [issue()];
        const body = Buffer.from(JSON.stringify({ expand: 'names,schema', startAt: Number(url.searchParams.get('startAt') || 0), maxResults: max, total: issues.length, issues }));
        // gzip to verify transform decodes encoded responses
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
        res.end(gzipSync(body));
        return;
      }
      if (url.pathname === '/rest/api/2/project' && req.method === 'GET') {
        return json(200, [
          { id: 2, key: 'TEST', name: 'Test', description: null, lead: { id: 1 }, avatarUrls: {}, projectCategory: null, archived: false, archivedAt: null },
          { id: 3, key: 'ABC', name: 'ABC', description: null, lead: { id: 1 }, avatarUrls: {}, projectCategory: null, archived: false, archivedAt: null },
        ]);
      }
      if (/^\/rest\/api\/2\/issue\/createmeta$/.test(url.pathname)) {
        return json(200, createmeta);
      }
      if (/^\/rest\/api\/2\/issue\/[^/]+\/transitions$/.test(url.pathname) && req.method === 'GET') {
        return json(200, {
          transitions: [
            { id: 1, name: 'Start Progress', to: { id: 2, name: 'In Progress', statusCategory: { key: 'in_progress', normalizedKey: 'in_progress', name: 'In Progress' } }, fields: {} },
          ],
        });
      }
      if (/^\/rest\/api\/2\/issue\/[^/]+\/transitions$/.test(url.pathname) && req.method === 'POST') {
        return json(200, {});
      }
      if (/^\/rest\/api\/2\/issue\/[^/]+\/comment$/.test(url.pathname) && req.method === 'GET') {
        return json(200, {
          startAt: 0,
          maxResults: 1,
          total: 1,
          isLast: true,
          comments: [
            { id: '5', self: '/rest/api/2/issue/TEST-1/comment/5', author: { id: 1, displayName: 'Administrator', avatarUrl: null, isAgent: false }, body: 'hi', internal: false, parentId: null, reactions: [], created: '2026-12-17T10:00:00.000Z', updated: '2026-12-17T10:00:00.000Z' },
          ],
        });
      }
      if (/^\/rest\/api\/2\/issue\/[^/]+\/comment$/.test(url.pathname) && req.method === 'POST') {
        return json(201, { id: '9', self: '/rest/api/2/issue/TEST-1/comment/9', author: { id: 1, displayName: 'Administrator', avatarUrl: null, isAgent: false }, body: JSON.parse(raw || '{}').body, created: '2026-12-17T10:00:00.000Z' });
      }
      if (/^\/rest\/api\/2\/issue\/[^/]+\/attachments$/.test(url.pathname)) {
        return json(200, [{ id: '7', self: '/rest/api/2/attachment/7', filename: 'a.png', author: { id: 1 }, created: '2026-12-17T10:00:00.000Z', size: 10, mimeType: 'image/png', content: 'http://LT-PanJunzhong-U-R.dc.com:8088/mock-storage/x.png?exp=1&sig=2', thumbnail: 'http://LT-PanJunzhong-U-R.dc.com:8088/mock-storage/x-thumb.png?exp=1&sig=3' }]);
      }
      if (/^\/rest\/api\/2\/issue\/[^/]+\/assignee$/.test(url.pathname)) {
        return json(404, { errorMessages: ['Resource not found'] });
      }
      if (/^\/rest\/api\/2\/issue\/[^/]+$/.test(url.pathname) && req.method === 'GET') {
        if (url.pathname.endsWith('/TEST-404')) return json(404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'] });
        return json(200, issue());
      }
      if (/^\/rest\/api\/2\/issue\/[^/]+$/.test(url.pathname) && req.method === 'PUT') {
        if (auth !== 'Bearer testpat') return json(401, { errorMessages: ['Unauthorized'] });
        const body = JSON.parse(raw || '{}');
        const f = body.fields || {};
        if (f.labels !== undefined) issueLabels = f.labels;
        if (f.assignee !== undefined) {
          if (f.assignee === null) issueAssigneeId = null;
          else if (typeof f.assignee?.id === 'string' && /^\d+$/.test(f.assignee.id)) issueAssigneeId = Number(f.assignee.id);
          else return json(400, { errorMessages: ['Invalid assignee'] });
        }
        return json(200, issue());
      }
      if (url.pathname === '/rest/api/2/user/search') {
        return json(200, [
          { self: '/rest/api/2/user?username=admin', key: 'admin', name: 'Administrator', emailAddress: 'a@b.c', avatarUrls: {}, active: true, timeZone: 'UTC', id: 1, isAgent: false },
          { self: '/rest/api/2/user?username=alice', key: 'alice', name: 'Alice', emailAddress: 'alice@b.c', avatarUrls: {}, active: true, timeZone: 'UTC', id: 4, isAgent: false },
        ]);
      }
      if (url.pathname === '/rest/api/2/user/assignable/search') {
        return json(404, { errorMessages: ['Resource not found'] });
      }
      if (url.pathname === '/rest/api/2/user') {
        if (url.searchParams.get('username') === 'alice') return json(200, { self: '/rest/api/2/user?username=alice', key: 'alice', name: 'Alice', emailAddress: 'alice@b.c', avatarUrls: {}, active: true, timeZone: 'UTC', id: 4 });
        return json(404, { errorMessages: ['User not found'] });
      }
      if (url.pathname === '/rest/agile/1.0/board') {
        return json(200, { startAt: 0, maxResults: 1, total: 1, values: [{ id: 1, name: 'TEST board', type: 'kanban', projectId: 2 }] });
      }
      if (url.pathname === '/rest/api/2/board/1') {
        return json(200, { id: '1', name: 'TEST board', type: 'kanban', projectId: 2, columns: [{ id: '11', name: 'In Progress', statusId: 2, min: 0, max: 5, sortOrder: 2 }, { id: '10', name: 'To Do', statusId: 1, min: null, max: null, sortOrder: 1 }] });
      }
      if (/^\/rest\/agile\/1\.0\/board\/[^/]+\/configuration$/.test(url.pathname)) {
        return json(404, { errorMessages: ['Resource not found'] });
      }
      if (url.pathname === '/rest/api/2/attachment/7') {
        res.writeHead(302, { location: 'http://LT-PanJunzhong-U-R.dc.com:8088/mock-storage/x.png?exp=1&sig=2' });
        res.end();
        return;
      }
      if (/^\/rest\/api\/2\/attachment\/\d+$/.test(url.pathname)) {
        return json(404, { errorMessages: ['Attachment not found'] });
      }
      if (url.pathname === '/mock-storage/x.png') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end('PNGDATA');
        return;
      }
      if (url.pathname === '/issues/TEST-1') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html>issue page</html>');
        return;
      }
      if (url.pathname === '/rest/auth/1/session') {
        return json(200, { session: { name: 'x' } });
      }
      json(404, { errorMessages: ['Resource not found'] });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, calls, setLabels: (l) => (issueLabels = l), getLabels: () => issueLabels }));
  });
}

// gzipSync is imported at the top of this file.
async function startProxy(upstreamPort) {
  const proxy = createProxyServer({ upstream: `http://127.0.0.1:${upstreamPort}`, logErrors: () => {} });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  return { proxy, port: proxy.address().port };
}

function request(port, method, path, { headers = {}, body = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(raw);
        } catch {
          /* not json */
        }
        resolve({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/* ---------------------------------------------------------------- */
/* Tests                                                             */
/* ---------------------------------------------------------------- */

test('proxy integration: full Orca Jira flow against mock Veqsio', async (t) => {
  const up = await startMockUpstream();
  const { proxy, port } = await startProxy(up.port);
  t.after(() => {
    proxy.closeAllConnections?.();
    proxy.close();
    up.server.closeAllConnections?.();
    up.server.close();
  });

  const auth = { authorization: 'Bearer testpat' };

  await t.test('web UI passes through', async () => {
    const r = await request(port, 'GET', '/');
    assert.equal(r.status, 200);
    assert.equal(r.raw, '<html>Veqsio</html>');
  });

  await t.test('GET /browse/TEST-1 -> 302 /issues/TEST-1, /issues works', async () => {
    const r = await request(port, 'GET', '/browse/TEST-1');
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, '/issues/TEST-1');
    const r2 = await request(port, 'GET', '/issues/TEST-1');
    assert.equal(r2.status, 200);
  });

  await t.test('POST /rest/api/2/search -> GET with params, gzip decoded, ids + statusCategory', async () => {
    const r = await request(port, 'POST', '/rest/api/2/search', {
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ jql: 'project = TEST', maxResults: 5, fields: ['summary', 'status'], startAt: 0 }),
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.total, 1);
    assert.equal(r.json.issues[0].id, '1');
    assert.equal(r.json.issues[0].fields.status.statusCategory.key, 'new');
    assert.equal(r.json.issues[0].fields.issuetype.id, '1');
    assert.equal(r.headers['content-encoding'], undefined);
    const call = up.calls.filter((c) => c.path === '/rest/api/2/search').at(-1);
    assert.equal(call.method, 'GET');
    assert.equal(call.search, '?jql=project+%3D+TEST&maxResults=5&fields=summary%2Cstatus&startAt=0');
    assert.equal(call.headers.authorization, 'Bearer testpat');
  });

  await t.test('GET /rest/api/2/search (query) is transformed and JQL statusCategory rewritten', async () => {
    const r = await request(port, 'GET', '/rest/api/2/search?jql=statusCategory%20!%3D%20Done&maxResults=10', { headers: auth });
    assert.equal(r.status, 200);
    assert.equal(r.json.issues[0].id, '1');
    const call = up.calls.filter((c) => c.path === '/rest/api/2/search').at(-1);
    const decodedJql = new URLSearchParams(call.search).get('jql');
    assert.equal(decodedJql, 'status not in ("Resolved", "Closed")');
  });

  await t.test('POST /rest/api/2/search with statusCategory JQL rewritten; invalid JSON -> 400; bad JQL error relayed', async () => {
    const r = await request(port, 'POST', '/rest/api/2/search', {
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ jql: 'assignee = currentUser() AND statusCategory = Done ORDER BY updated DESC', maxResults: 5 }),
    });
    assert.equal(r.status, 200);
    const call = up.calls.filter((c) => c.path === '/rest/api/2/search').at(-1);
    assert.equal(new URLSearchParams(call.search).get('jql'), 'assignee = currentUser() AND status in ("Resolved", "Closed") ORDER BY updated DESC');

    const bad = await request(port, 'POST', '/rest/api/2/search', { headers: { ...auth, 'content-type': 'application/json' }, body: '{oops' });
    assert.equal(bad.status, 400);
    assert.ok(Array.isArray(bad.json.errorMessages));

    const err = await request(port, 'POST', '/rest/api/2/search', { headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ jql: '__reject__' }) });
    assert.equal(err.status, 400);
    assert.deepEqual(err.json, { errorMessages: ['Bad JQL'] });
  });

  await t.test('POST /rest/api/2/search missing jql still forwards', async () => {
    const r = await request(port, 'POST', '/rest/api/2/search', { headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ maxResults: 5 }) });
    assert.equal(r.status, 200);
    const call = up.calls.filter((c) => c.path === '/rest/api/2/search').at(-1);
    assert.equal(new URLSearchParams(call.search).get('maxResults'), '5');
  });

  await t.test('GET /rest/api/2/project -> string ids', async () => {
    const r = await request(port, 'GET', '/rest/api/2/project', { headers: auth });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.map((p) => p.id), ['2', '3']);
    assert.equal(r.json[0].key, 'TEST');
    assert.equal(r.json[0].displayName, undefined);
  });

  await t.test('createmeta issuetypes and per-type fields', async () => {
    const types = await request(port, 'GET', '/rest/api/2/issue/createmeta/TEST/issuetypes?maxResults=50&startAt=0', { headers: auth });
    assert.equal(types.status, 200);
    assert.equal(types.json.total, 2);
    assert.equal(types.json.isLast, true);
    assert.deepEqual(types.json.issueTypes.map((x) => x.id), ['1', '2']);
    assert.deepEqual(types.json.values, types.json.issueTypes);
    const call = up.calls.filter((c) => c.path === '/rest/api/2/issue/createmeta').at(-1);
    assert.equal(new URLSearchParams(call.search).get('projectKeys'), 'TEST');
    assert.equal(new URLSearchParams(call.search).get('expand'), 'projects.issuetypes');

    const fields = await request(port, 'GET', '/rest/api/2/issue/createmeta/TEST/issuetypes/1?maxResults=200&startAt=0', { headers: auth });
    assert.equal(fields.status, 200);
    assert.equal(fields.json.total, 2);
    const byKey = Object.fromEntries(fields.json.fields.map((f) => [f.key, f]));
    assert.equal(byKey.summary.required, true);
    assert.deepEqual(byKey.priority.allowedValues, [{ id: '1', name: 'Highest' }]);

    const missing = await request(port, 'GET', '/rest/api/2/issue/createmeta/TEST/issuetypes/99', { headers: auth });
    assert.equal(missing.status, 404);
    assert.ok(Array.isArray(missing.json.errorMessages));
  });

  await t.test('issue, transitions, comment list: string ids and statusCategory', async () => {
    const issue = await request(port, 'GET', '/rest/api/2/issue/TEST-1', { headers: auth });
    assert.equal(issue.status, 200);
    assert.equal(issue.json.id, '1');
    assert.equal(issue.json.fields.status.id, '1');
    assert.deepEqual(issue.json.fields.status.statusCategory, { key: 'new', name: 'To Do' });
    assert.equal(issue.json.fields.priority.id, '2');
    assert.equal(issue.json.fields.reporter.accountId, '1');
    assert.equal(issue.json.fields.reporter.name, 'Administrator');

    const tr = await request(port, 'GET', '/rest/api/2/issue/TEST-1/transitions?expand=transitions.fields', { headers: auth });
    assert.equal(tr.status, 200);
    assert.equal(tr.json.transitions[0].id, '1');
    assert.equal(tr.json.transitions[0].to.id, '2');
    assert.deepEqual(tr.json.transitions[0].to.statusCategory, { key: 'indeterminate', name: 'In Progress', normalizedKey: 'in_progress' });

    const cm = await request(port, 'GET', '/rest/api/2/issue/TEST-1/comment', { headers: auth });
    assert.equal(cm.status, 200);
    assert.equal(cm.json.comments[0].id, '5');
    assert.equal(cm.json.comments[0].author.accountId, '1');
    assert.equal(cm.json.comments[0].author.name, 'Administrator');

    const missing = await request(port, 'GET', '/rest/api/2/issue/TEST-404', { headers: auth });
    assert.equal(missing.status, 404);
    assert.deepEqual(missing.json, { errorMessages: ['Issue does not exist or you do not have permission to see it.'] });
  });

  await t.test('writes pass through: POST comment, POST transitions; response transformed', async () => {
    const cm = await request(port, 'POST', '/rest/api/2/issue/TEST-1/comment', {
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'hello comment' }),
    });
    assert.equal(cm.status, 201);
    assert.equal(cm.json.id, '9');
    assert.equal(cm.json.author.accountId, '1');
    const call = up.calls.filter((c) => c.method === 'POST' && c.path === '/rest/api/2/issue/TEST-1/comment').at(-1);
    assert.equal(JSON.parse(call.body).body, 'hello comment');

    const tr = await request(port, 'POST', '/rest/api/2/issue/TEST-1/transitions', {
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ transition: { id: '1' } }),
    });
    assert.equal(tr.status, 200);
    assert.deepEqual(tr.json, {});
    const tcall = up.calls.filter((c) => c.method === 'POST' && c.path === '/rest/api/2/issue/TEST-1/transitions').at(-1);
    assert.equal(JSON.parse(tcall.body).transition.id, '1');
  });

  await t.test('assignee search rewritten to user/search; user objects mapped', async () => {
    const r = await request(port, 'GET', '/rest/api/2/user/assignable/search?username=ali&issueKey=TEST-1&maxResults=50', { headers: auth });
    assert.equal(r.status, 200);
    assert.equal(r.json[0].accountId, 'admin');
    assert.equal(r.json[0].displayName, 'Administrator');
    assert.equal(r.json[1].id, '4');
    const call = up.calls.filter((c) => c.path === '/rest/api/2/user/search').at(-1);
    assert.equal(new URLSearchParams(call.search).get('query'), 'ali');
    assert.equal(new URLSearchParams(call.search).get('maxResults'), '50');
  });

  await t.test('PUT issue: label add/remove translated to fields.labels', async () => {
    up.setLabels(['old', 'keep']);
    const r = await request(port, 'PUT', '/rest/api/2/issue/TEST-1', {
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { summary: 's2' }, update: { labels: [{ add: 'urgent' }, { remove: 'old' }] } }),
    });
    assert.equal(r.status, 200);
    assert.deepEqual(up.getLabels(), ['keep', 'urgent']);
    assert.equal(r.json.id, '1');
    const call = up.calls.filter((c) => c.method === 'PUT' && c.path === '/rest/api/2/issue/TEST-1').at(-1);
    const sent = JSON.parse(call.body);
    assert.deepEqual(sent, { fields: { summary: 's2', labels: ['keep', 'urgent'] } });
  });

  await t.test('PUT issue with only fields passes through unchanged', async () => {
    const r = await request(port, 'PUT', '/rest/api/2/issue/TEST-1', {
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { priority: { id: '2' } } }),
    });
    assert.equal(r.status, 200);
    const call = up.calls.filter((c) => c.method === 'PUT' && c.path === '/rest/api/2/issue/TEST-1').at(-1);
    assert.deepEqual(JSON.parse(call.body), { fields: { priority: { id: '2' } } });
  });

  await t.test('PUT assignee translates to fields.assignee with resolved user id; null clears; unknown -> 404', async () => {
    let r = await request(port, 'PUT', '/rest/api/2/issue/TEST-1/assignee', {
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'alice' }),
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.fields.assignee.id, '4');
    assert.equal(r.json.fields.assignee.accountId, '4');

    r = await request(port, 'PUT', '/rest/api/2/issue/TEST-1/assignee', {
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'ghost' }),
    });
    assert.equal(r.status, 404);
    assert.ok(Array.isArray(r.json.errorMessages));

    r = await request(port, 'PUT', '/rest/api/2/issue/TEST-1/assignee', {
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ name: null }),
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.fields.assignee, null);
    const call = up.calls.filter((c) => c.method === 'PUT' && c.path === '/rest/api/2/issue/TEST-1').at(-1);
    assert.deepEqual(JSON.parse(call.body), { fields: { assignee: null } });
  });

  await t.test('agile board list resolves projectKeyOrId; configuration synthesized', async () => {
    const r = await request(port, 'GET', '/rest/agile/1.0/board?projectKeyOrId=TEST&maxResults=2', { headers: auth });
    assert.equal(r.status, 200);
    assert.equal(r.json.values[0].id, '1');
    assert.equal(r.json.isLast, true);
    const call = up.calls.filter((c) => c.path === '/rest/agile/1.0/board').at(-1);
    assert.equal(new URLSearchParams(call.search).get('projectId'), '2');
    assert.equal(new URLSearchParams(call.search).get('projectKeyOrId'), null);

    const cfg = await request(port, 'GET', '/rest/agile/1.0/board/1/configuration', { headers: auth });
    assert.equal(cfg.status, 200);
    assert.deepEqual(cfg.json.columnConfig.columns, [
      { name: 'To Do', min: null, max: null, statuses: [{ id: '1' }] },
      { name: 'In Progress', min: 0, max: 5, statuses: [{ id: '2' }] },
    ]);
  });

  await t.test('attachment content rewritten and 302 Location kept relative', async () => {
    // the mock returns 302 for id 7 (more specific route first in mock? ordered: generic redirect route after config)
    const r = await request(port, 'GET', '/rest/api/2/attachment/content/7', { headers: auth });
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, '/mock-storage/x.png?exp=1&sig=2');
    const call = up.calls.filter((c) => c.path.startsWith('/rest/api/2/attachment/')).at(-1);
    assert.equal(call.path, '/rest/api/2/attachment/7');

    const list = await request(port, 'GET', '/rest/api/2/issue/TEST-1/attachments', { headers: auth });
    assert.equal(list.status, 200);
    assert.equal(list.json[0].id, '7');
    assert.equal(list.json[0].content, '/rest/api/2/attachment/content/7');
    assert.equal(list.json[0].thumbnail, '/rest/api/2/attachment/content/7');
  });

  await t.test('issue ?fields=attachment... enriched with attachments', async () => {
    const r = await request(port, 'GET', '/rest/api/2/issue/TEST-1?fields=summary,attachment', { headers: auth });
    assert.equal(r.status, 200);
    assert.equal(r.json.id, '1');
    assert.equal(r.json.fields.attachment[0].id, '7');
    assert.equal(r.json.fields.attachment[0].content, '/rest/api/2/attachment/content/7');
  });

  await t.test('unhandled upstream 404s pass through unchanged; upstream down -> 502 JSON', async () => {
    const r = await request(port, 'GET', '/rest/api/2/nope');
    assert.equal(r.status, 404);
    assert.deepEqual(r.json, { errorMessages: ['Resource not found'] });

    const { proxy: deadProxy, port: deadPort } = await startProxy(1);
    try {
      const d = await request(deadPort, 'GET', '/rest/api/2/project');
      assert.equal(d.status, 502);
      assert.ok(d.json.errorMessages[0].includes('unavailable'));
    } finally {
      deadProxy.close();
    }
  });

  await t.test('auth header is passed through untouched', async () => {
    const r = await request(port, 'GET', '/rest/api/2/myself', { headers: auth });
    assert.equal(r.status, 200);
    assert.equal(r.json.accountId, 'admin');
    assert.equal(r.json.displayName, 'Administrator');
    const r2 = await request(port, 'GET', '/rest/api/2/myself', { headers: { authorization: 'Bearer wrong' } });
    assert.equal(r2.status, 401);
  });

  await t.test('websocket upgrade is proxied', async () => {
    // tiny upstream that accepts an upgrade
    const wsUp = http.createServer();
    wsUp.on('upgrade', (req, socket) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      socket.on('data', (d) => socket.write(Buffer.concat([Buffer.from('echo:'), d])));
    });
    await new Promise((resolve) => wsUp.listen(0, '127.0.0.1', resolve));
    const wsProxy = createProxyServer({ upstream: `http://127.0.0.1:${wsUp.address().port}`, logErrors: () => {} });
    await new Promise((resolve) => wsProxy.listen(0, '127.0.0.1', resolve));
    try {
      const reply = await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: wsProxy.address().port, path: '/ws', headers: { Connection: 'Upgrade', Upgrade: 'websocket' } });
        req.on('upgrade', (res, socket) => {
          socket.once('data', (d) => {
            socket.destroy();
            resolve({ status: res.statusCode, data: d.toString() });
          });
          socket.write('ping');
        });
        req.on('response', (res) => {
          res.resume();
          reject(new Error(`no upgrade: ${res.statusCode}`));
        });
        req.on('error', reject);
        req.end();
      });
      assert.equal(reply.status, 101);
      assert.equal(reply.data, 'echo:ping');
    } finally {
      wsProxy.closeAllConnections?.();
      wsProxy.close();
      wsUp.closeAllConnections?.();
      wsUp.close();
    }
  });
});
