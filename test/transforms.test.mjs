import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyLabelOperations,
  bucketFromStatusCategoryName,
  buildSearchParams,
  mapStatusCategory,
  normalizeStatusCategories,
  normalizeUsers,
  parsePageParam,
  pickUserMatch,
  rewriteAttachmentUrls,
  rewriteJqlStatusCategory,
  rewriteUpdateBody,
  statusNamesByBucket,
  stringifyIds,
  transformBoardConfiguration,
  transformCreateFieldsMeta,
  transformIssueTypesMeta,
  transformJiraJson,
  transformKindFor,
} from '../jira-proxy.mjs';

/* ---------------------------------------------------------------- */
/* Sample Veqsio 1.6.1 payloads (shapes read from the source)        */
/* ---------------------------------------------------------------- */

const veqsioIssue = {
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
    assignee: { id: 3, displayName: 'Admin', avatarUrl: null },
    reporter: { id: 1, displayName: 'Administrator', avatarUrl: null },
    project: { id: 2, key: 'TEST', name: 'Test' },
    labels: ['a', 'b'],
    created: '2026-12-17T10:00:00.000Z',
    updated: '2026-12-17T10:00:00.000Z',
    parent: null,
    subtasks: [{ id: 5, key: 'TEST-2', summary: 'sub', status: { id: 2 } }],
  },
};

const veqsioTransitions = {
  transitions: [
    {
      id: 1,
      name: 'Start Progress',
      to: { id: 2, name: 'In Progress', statusCategory: { key: 'in_progress', normalizedKey: 'in_progress', name: 'In Progress' } },
      hasScreen: false,
      fields: {},
      screenFields: [],
      requiresResolution: false,
      requiresComment: false,
      requiresInput: false,
      requiredFields: [],
    },
    {
      id: 4,
      name: 'Resolve',
      to: { id: 3, name: 'Resolved', statusCategory: { key: 'done', normalizedKey: 'done', name: 'Done' } },
      fields: { resolution: { required: true, name: 'Resolution', schema: { type: 'array', items: 'resolution' } } },
    },
  ],
};

const veqsioProjects = [
  { id: 2, key: 'TEST', name: 'Orca Verification', description: null, lead: { id: 1 }, avatarUrls: {}, projectCategory: null, archived: false, archivedAt: null },
  { id: 3, key: 'ABC', name: 'ABC', description: null, lead: { id: 1 }, avatarUrls: {}, projectCategory: null, archived: false, archivedAt: null },
];

const veqsioComments = {
  startAt: 0,
  maxResults: 1,
  total: 1,
  isLast: true,
  comments: [
    {
      id: '5',
      self: '/rest/api/2/issue/TEST-1/comment/5',
      author: { id: 1, displayName: 'Administrator', avatarUrl: null, isAgent: false },
      body: 'hi',
      internal: false,
      parentId: null,
      reactions: [],
      created: '2026-12-17T10:00:00.000Z',
      updated: '2026-12-17T10:00:00.000Z',
    },
  ],
};

const veqsioCreatemeta = {
  expand: 'projects',
  projects: [
    {
      id: '2',
      key: 'TEST',
      name: 'Orca Verification',
      issuetypes: [
        {
          id: '1',
          name: 'Bug',
          description: 'A bug',
          subtask: false,
          fields: {
            project: { required: true, name: 'Project', key: 'project' },
            issuetype: { required: true, name: 'Issue Type', key: 'issuetype', allowedValues: [{ id: '1', name: 'Bug' }] },
            summary: { required: true, name: 'Summary', key: 'summary', schema: { type: 'string' } },
            priority: { required: false, name: 'Priority', key: 'priority', allowedValues: [{ id: 1, name: 'Highest' }, { id: 2, name: 'High' }] },
            customfield_7: { required: false, name: 'Food', key: 'customfield_7', allowedValues: [{ id: 11, value: 'Pizza', color: null }] },
          },
        },
        { id: '2', name: 'Task', description: null, subtask: false, fields: { summary: { required: true, name: 'Summary', key: 'summary', schema: { type: 'string' } } } },
        { id: '3', name: 'Sub-task', description: null, subtask: true, fields: { parent: { required: true, name: 'Parent', key: 'parent', schema: { type: 'issuelink' } } } },
      ],
    },
  ],
};

const veqsioStatuses = [
  { id: '1', name: 'Open', description: '', statusCategory: { id: 1, key: 'to_do', colorName: '#667085' } },
  { id: '2', name: 'In Progress', description: '', statusCategory: { id: 2, key: 'in_progress', colorName: '#2D54D8' } },
  { id: '3', name: 'Resolved', description: '', statusCategory: { id: 3, key: 'done', colorName: '#16A06A' } },
  { id: '4', name: 'Closed', description: '', statusCategory: { id: 4, key: 'done', colorName: '#16A06A' } },
  { id: '5', name: 'Reopened', description: '', statusCategory: { id: 5, key: 'to_do', colorName: '#FFAB00' } },
  { id: '6', name: 'Parked', description: '', statusCategory: { id: 6, key: 'backlog', colorName: '#8993A4' } },
  { id: '7', name: 'Wont Do', description: '', statusCategory: { id: 7, key: 'cancelled', colorName: '#B42318' } },
];

const veqsioUsers = [
  { self: '/rest/api/2/user?username=admin', key: 'admin', name: 'Administrator', emailAddress: 'admin@example.com', avatarUrls: {}, active: true, timeZone: 'UTC', id: 1, isAgent: false },
  { self: '/rest/api/2/user?username=alice', key: 'alice', name: 'Alice', emailAddress: 'alice@example.com', avatarUrls: {}, active: true, timeZone: 'UTC', id: 4, isAgent: false },
];

/* ---------------------------------------------------------------- */
/* statusCategory mapping                                            */
/* ---------------------------------------------------------------- */

test('mapStatusCategory maps Veqsio categories to Jira keys/names', () => {
  assert.deepEqual(mapStatusCategory('to_do'), { key: 'new', name: 'To Do' });
  assert.deepEqual(mapStatusCategory('backlog'), { key: 'new', name: 'To Do' });
  assert.deepEqual(mapStatusCategory('in_progress'), { key: 'indeterminate', name: 'In Progress' });
  assert.deepEqual(mapStatusCategory('done'), { key: 'done', name: 'Done' });
  assert.deepEqual(mapStatusCategory('cancelled'), { key: 'done', name: 'Done' });
  assert.deepEqual(mapStatusCategory(''), { key: 'new', name: 'To Do' });
  assert.deepEqual(mapStatusCategory(undefined), { key: 'new', name: 'To Do' });
  assert.deepEqual(mapStatusCategory('weird-value'), { key: 'indeterminate', name: 'In Progress' });
});

test('bucketFromStatusCategoryName accepts Jira and Veqsio spellings', () => {
  assert.equal(bucketFromStatusCategoryName('To Do'), 'new');
  assert.equal(bucketFromStatusCategoryName('done'), 'done');
  assert.equal(bucketFromStatusCategoryName('In Progress'), 'indeterminate');
  assert.equal(bucketFromStatusCategoryName('new'), 'new');
  assert.equal(bucketFromStatusCategoryName('indeterminate'), 'indeterminate');
  assert.equal(bucketFromStatusCategoryName('nope'), null);
});

/* ---------------------------------------------------------------- */
/* stringifyIds                                                      */
/* ---------------------------------------------------------------- */

test('stringifyIds converts numeric ids recursively without mutating input', () => {
  const input = { id: 7, fields: { issuetype: { id: 1 }, status: { id: 2 }, labels: ['x'], parent: { id: 3, key: 'A-1' } }, list: [{ id: 9 }, { id: '10' }, { id: null }] };
  const copy = JSON.parse(JSON.stringify(input));
  const out = stringifyIds(input);
  assert.deepEqual(input, copy, 'input must not be mutated');
  assert.equal(out.id, '7');
  assert.equal(out.fields.issuetype.id, '1');
  assert.equal(out.fields.status.id, '2');
  assert.equal(out.fields.parent.id, '3');
  assert.deepEqual(out.list, [{ id: '9' }, { id: '10' }, { id: null }]);
  assert.deepEqual(out.fields.labels, ['x']);
});

/* ---------------------------------------------------------------- */
/* statusCategory normalisation                                      */
/* ---------------------------------------------------------------- */

test('normalizeStatusCategories adds statusCategory to issue status and normalises transition.to', () => {
  const issue = normalizeStatusCategories({
    id: '1',
    fields: { status: { id: '1', name: 'Open', category: 'to_do', color: '#505F79' }, priority: { id: '2', name: 'High' } },
  });
  assert.deepEqual(issue.fields.status.statusCategory, { key: 'new', name: 'To Do' });
  assert.equal(issue.fields.status.category, 'to_do', 'VeQsio category is kept');
  assert.equal(issue.fields.priority.statusCategory, undefined, 'non-status objects are untouched');

  const trans = normalizeStatusCategories(veqsioTransitions);
  assert.equal(trans.transitions[0].to.statusCategory.key, 'indeterminate');
  assert.equal(trans.transitions[0].to.statusCategory.name, 'In Progress');
  assert.equal(trans.transitions[0].to.statusCategory.normalizedKey, 'in_progress');
  assert.equal(trans.transitions[1].to.statusCategory.key, 'done');
  assert.equal(trans.transitions[1].to.statusCategory.name, 'Done');
});

/* ---------------------------------------------------------------- */
/* transformJiraJson end-to-end on sample payloads                   */
/* ---------------------------------------------------------------- */

test('transformJiraJson on GET /rest/api/2/issue/TEST-1', () => {
  const out = transformJiraJson(veqsioIssue);
  assert.equal(out.id, '1');
  assert.equal(out.fields.status.id, '1');
  assert.deepEqual(out.fields.status.statusCategory, { key: 'new', name: 'To Do' });
  assert.equal(out.fields.issuetype.id, '1');
  assert.equal(out.fields.priority.id, '2');
  assert.equal(out.fields.project.id, '2');
  assert.equal(out.fields.assignee.id, '3');
  assert.equal(out.fields.assignee.name, 'Admin');
  assert.equal(out.fields.assignee.accountId, '3');
  assert.equal(out.fields.assignee.avatarUrls, undefined, 'null avatarUrl is not turned into a URL object');
  assert.equal(out.fields.reporter.id, '1');
  assert.equal(out.fields.reporter.name, 'Administrator');
  assert.equal(out.fields.subtasks[0].id, '5');
  assert.equal(out.fields.subtasks[0].status.id, '2');
});

test('transformJiraJson on GET /rest/api/2/issue/TEST-1/transitions', () => {
  const out = transformJiraJson(veqsioTransitions);
  assert.equal(out.transitions[0].id, '1');
  assert.equal(out.transitions[0].to.id, '2');
  assert.equal(out.transitions[0].to.statusCategory.key, 'indeterminate');
  assert.deepEqual(out.transitions[0].to.statusCategory, { key: 'indeterminate', name: 'In Progress', normalizedKey: 'in_progress' });
  assert.equal(out.transitions[1].id, '4');
  assert.equal(out.transitions[1].to.id, '3');
  assert.deepEqual(out.transitions[1].to.statusCategory, { key: 'done', name: 'Done', normalizedKey: 'done' });
});

test('transformJiraJson on GET /rest/api/2/project', () => {
  const out = transformJiraJson(veqsioProjects);
  assert.equal(out[0].id, '2');
  assert.equal(out[0].key, 'TEST');
  assert.equal(out[1].id, '3');
});

test('transformJiraJson on GET /rest/api/2/search', () => {
  const search = { expand: 'names,schema', startAt: 0, maxResults: 5, total: 1, issues: [veqsioIssue] };
  const out = transformJiraJson(search);
  assert.equal(out.issues[0].id, '1');
  assert.equal(out.issues[0].fields.status.statusCategory.key, 'new');
  assert.equal(out.issues[0].fields.issuetype.id, '1');
  assert.equal(out.total, 1);
});

test('transformJiraJson on comment list and comment create', () => {
  const list = transformJiraJson(veqsioComments);
  assert.equal(list.comments[0].id, '5');
  assert.equal(list.comments[0].author.id, '1');
  assert.equal(list.comments[0].author.name, 'Administrator');
  assert.equal(list.comments[0].author.displayName, 'Administrator');
  assert.equal(list.comments[0].author.accountId, '1');
  assert.equal(list.isLast, true);

  const created = transformJiraJson({
    id: '9',
    self: '/rest/api/2/issue/TEST-1/comment/9',
    author: { id: 1, displayName: 'Administrator', avatarUrl: null, isAgent: false },
    body: 'x',
    created: '2026-12-17T10:00:00.000Z',
  });
  assert.equal(created.id, '9');
  assert.equal(created.author.accountId, '1');
});

test('transformJiraJson on user search, myself, priority, field, filter/favourite', () => {
  const users = transformJiraJson(veqsioUsers);
  assert.equal(users[0].id, '1');
  assert.equal(users[0].accountId, 'admin');
  assert.equal(users[0].displayName, 'Administrator');
  assert.equal(users[1].accountId, 'alice');
  assert.equal(users[1].displayName, 'Alice');

  const me = transformJiraJson({ self: '/rest/api/2/user?username=admin', key: 'admin', name: 'Administrator', emailAddress: 'a@b.c', avatarUrls: {}, active: true, timeZone: 'UTC', id: 1 });
  assert.equal(me.id, '1');
  assert.equal(me.accountId, 'admin');
  assert.equal(me.displayName, 'Administrator');

  const priorities = transformJiraJson([{ id: 1, name: 'Highest', description: null, iconUrl: null, statusColor: '#FF5630' }]);
  assert.equal(priorities[0].id, '1');

  // projects must NOT be mistaken for users (they have key/name/id but no user markers)
  const projects = transformJiraJson(veqsioProjects);
  assert.equal(projects[0].displayName, undefined);
  assert.equal(projects[0].accountId, undefined);
});

test('normalizeUsers leaves partial embedded users usable', () => {
  const out = normalizeUsers({ id: 8, displayName: 'Bob' });
  assert.equal(out.id, 8); // stringifyIds is applied separately by transformJiraJson
  assert.equal(out.name, 'Bob');
  assert.equal(out.accountId, '8');
});

/* ---------------------------------------------------------------- */
/* Search query building                                             */
/* ---------------------------------------------------------------- */

test('buildSearchParams turns a Jira POST /search body into Veqsio GET query params', () => {
  const p = buildSearchParams(new URLSearchParams(''), {
    jql: 'project = TEST ORDER BY created DESC',
    maxResults: 5,
    startAt: 10,
    fields: ['summary', 'status'],
    validateQuery: true,
    expand: ['names', 'schema'],
    unknownObject: { a: 1 },
  });
  assert.equal(p.get('jql'), 'project = TEST ORDER BY created DESC');
  assert.equal(p.get('maxResults'), '5');
  assert.equal(p.get('startAt'), '10');
  assert.equal(p.get('fields'), 'summary,status');
  assert.equal(p.get('validateQuery'), 'true');
  assert.equal(p.get('expand'), 'names,schema');
  assert.equal(p.get('unknownObject'), null);
});

test('buildSearchParams keeps existing query params and handles missing/empty body', () => {
  const p = buildSearchParams(new URLSearchParams('jql=project%3DTEST&maxResults=2'), {});
  assert.equal(p.get('jql'), 'project=TEST');
  assert.equal(p.get('maxResults'), '2');

  const q = buildSearchParams(new URLSearchParams(''), { jql: '', fields: [] });
  assert.equal(q.get('jql'), '');
  assert.equal(q.get('fields'), null);

  const r = buildSearchParams(new URLSearchParams(''), null);
  assert.equal(r.toString(), '');
});

/* ---------------------------------------------------------------- */
/* createmeta synthesis                                              */
/* ---------------------------------------------------------------- */

test('transformIssueTypesMeta returns a page Orca reads via issueTypes/values', () => {
  const out = transformIssueTypesMeta(veqsioCreatemeta, 'TEST', 0, 50);
  assert.equal(out.total, 3);
  assert.equal(out.isLast, true);
  assert.deepEqual(out.issueTypes.map((t) => t.id), ['1', '2', '3']);
  assert.deepEqual(out.values, out.issueTypes);
  assert.equal(out.issueTypes[0].name, 'Bug');
  assert.equal(out.issueTypes[0].description, 'A bug');
  assert.equal(out.issueTypes[2].subtask, true);
  // no fields map leaks into the list response
  assert.equal(out.issueTypes[0].fields, undefined);
});

test('transformIssueTypesMeta paginates and tolerates unknown projects', () => {
  const page = transformIssueTypesMeta(veqsioCreatemeta, 'test', 1, 1);
  assert.equal(page.total, 3);
  assert.equal(page.startAt, 1);
  assert.equal(page.maxResults, 1);
  assert.equal(page.isLast, false);
  assert.deepEqual(page.issueTypes.map((t) => t.id), ['2']);

  const last = transformIssueTypesMeta(veqsioCreatemeta, 'TEST', 2, 1);
  assert.equal(last.isLast, true);
  assert.deepEqual(last.issueTypes.map((t) => t.id), ['3']);

  const none = transformIssueTypesMeta(veqsioCreatemeta, 'NOPE');
  assert.deepEqual(none.issueTypes, []);
  assert.equal(none.total, 0);
  assert.equal(none.isLast, true);
});

test('transformCreateFieldsMeta returns an array of field objects with string ids', () => {
  const out = transformCreateFieldsMeta(veqsioCreatemeta, 'TEST', '1', 0, 200);
  assert.ok(out);
  assert.equal(out.total, 5);
  const byKey = Object.fromEntries(out.fields.map((f) => [f.key, f]));
  assert.deepEqual(Object.keys(byKey).sort(), ['customfield_7', 'issuetype', 'priority', 'project', 'summary']);
  assert.equal(byKey.summary.required, true);
  assert.deepEqual(byKey.summary.schema, { type: 'string' });
  assert.deepEqual(byKey.priority.allowedValues, [{ id: '1', name: 'Highest' }, { id: '2', name: 'High' }]);
  assert.deepEqual(byKey.customfield_7.allowedValues, [{ id: '11', value: 'Pizza', color: null }]);
  assert.deepEqual(out.values, out.fields);
});

test('transformCreateFieldsMeta handles type by name, unknown type/project, and pagination', () => {
  const byName = transformCreateFieldsMeta(veqsioCreatemeta, 'TEST', 'Task');
  assert.ok(byName);
  assert.deepEqual(byName.fields.map((f) => f.key), ['summary']);

  assert.equal(transformCreateFieldsMeta(veqsioCreatemeta, 'TEST', '999'), null);
  assert.equal(transformCreateFieldsMeta(veqsioCreatemeta, 'NOPE', '1'), null);

  const paged = transformCreateFieldsMeta(veqsioCreatemeta, 'TEST', '1', 1, 2);
  assert.equal(paged.startAt, 1);
  assert.equal(paged.maxResults, 2);
  assert.equal(paged.isLast, false);
  assert.equal(paged.fields.length, 2);

  const none = transformCreateFieldsMeta({ projects: [{ key: 'X', issuetypes: [{ id: '1', name: 'A' }] }] }, 'X', '1');
  assert.deepEqual(none.fields, []);
  assert.equal(none.total, 0);
});

/* ---------------------------------------------------------------- */
/* Labels / update rewrite                                           */
/* ---------------------------------------------------------------- */

test('applyLabelOperations applies add/remove in order without duplicates', () => {
  assert.deepEqual(applyLabelOperations(['a', 'b'], [{ add: 'c' }, { remove: 'a' }]), ['b', 'c']);
  assert.deepEqual(applyLabelOperations([], [{ add: 'x' }, { add: 'x' }]), ['x']);
  assert.deepEqual(applyLabelOperations(['a', 'b'], [{ remove: 'zzz' }]), ['a', 'b']);
  assert.deepEqual(applyLabelOperations(['a'], [{ add: 'b' }, { remove: 'b' }]), ['a']);
  assert.deepEqual(applyLabelOperations(null, [{ add: 'n' }]), ['n']);
  assert.deepEqual(applyLabelOperations(['a'], null), ['a']);
});

test('rewriteUpdateBody converts update.labels into fields.labels and keeps other fields', () => {
  const out = rewriteUpdateBody(
    { fields: { summary: 'new title' }, update: { labels: [{ add: 'urgent' }, { remove: 'old' }] } },
    ['old', 'keep'],
  );
  assert.deepEqual(out.fields, { summary: 'new title', labels: ['keep', 'urgent'] });
  assert.equal(out.update, undefined);
});

test('rewriteUpdateBody keeps other update operations and returns body untouched without label ops', () => {
  const withOther = rewriteUpdateBody({ update: { labels: [{ add: 'x' }], comment: [{ add: { body: 'hi' } }] } }, []);
  assert.deepEqual(withOther.fields, { labels: ['x'] });
  assert.deepEqual(withOther.update, { comment: [{ add: { body: 'hi' } }] });

  const plain = { fields: { summary: 's' } };
  assert.deepEqual(rewriteUpdateBody(plain, ['a']), plain);
});

/* ---------------------------------------------------------------- */
/* Assignee translation                                              */
/* ---------------------------------------------------------------- */

test('pickUserMatch finds users by username, id or display name', () => {
  assert.equal(pickUserMatch(veqsioUsers, 'alice').id, 4);
  assert.equal(pickUserMatch(veqsioUsers, '4').id, 4);
  assert.equal(pickUserMatch(veqsioUsers, 'Administrator').id, 1);
  assert.equal(pickUserMatch(veqsioUsers, 'admin').key, 'admin');
  assert.equal(pickUserMatch(veqsioUsers, 'nobody'), null);
  assert.equal(pickUserMatch(null, 'admin'), null);
});

/* ---------------------------------------------------------------- */
/* Agile board configuration                                         */
/* ---------------------------------------------------------------- */

test('transformBoardConfiguration turns Veqsio board columns into Jira columnConfig', () => {
  const board = {
    id: '1',
    name: 'TEST board',
    type: 'kanban',
    columns: [
      { id: '11', name: 'In Progress', statusId: 2, min: 0, max: 5, sortOrder: 2 },
      { id: '10', name: 'To Do', statusId: 1, min: null, max: null, sortOrder: 1 },
      { id: '12', name: 'Orphan', statusId: null, sortOrder: 3 },
    ],
  };
  const out = transformBoardConfiguration(board, '99');
  assert.equal(out.id, '1');
  assert.equal(out.name, 'TEST board');
  assert.equal(out.type, 'kanban');
  assert.deepEqual(out.columnConfig.columns, [
    { name: 'To Do', min: null, max: null, statuses: [{ id: '1' }] },
    { name: 'In Progress', min: 0, max: 5, statuses: [{ id: '2' }] },
    { name: 'Orphan', min: null, max: null, statuses: [] },
  ]);
  const empty = transformBoardConfiguration({}, '42');
  assert.equal(empty.id, '42');
  assert.deepEqual(empty.columnConfig.columns, []);
});

/* ---------------------------------------------------------------- */
/* Attachments                                                       */
/* ---------------------------------------------------------------- */

test('rewriteAttachmentUrls keeps content on the proxy origin and stringifies ids', () => {
  const out = rewriteAttachmentUrls([
    { id: '3', filename: 'a.png', content: 'http://LT-PanJunzhong-U-R.dc.com:8088/mock-storage/x?exp=1&sig=2', thumbnail: 'http://x/t' },
    { id: 4, filename: 'b.txt', content: 'https://s3.example/abc', thumbnail: null },
  ]);
  assert.deepEqual(out[0], { id: '3', filename: 'a.png', content: '/rest/api/2/attachment/content/3', thumbnail: '/rest/api/2/attachment/content/3' });
  assert.deepEqual(out[1], { id: '4', filename: 'b.txt', content: '/rest/api/2/attachment/content/4', thumbnail: null });
  assert.deepEqual(rewriteAttachmentUrls(null), []);
});

/* ---------------------------------------------------------------- */
/* JQL statusCategory rewrite                                        */
/* ---------------------------------------------------------------- */

test('statusNamesByBucket groups Veqsio statuses', () => {
  assert.deepEqual(statusNamesByBucket(veqsioStatuses), {
    new: ['Open', 'Reopened', 'Parked'],
    indeterminate: ['In Progress'],
    done: ['Resolved', 'Closed', 'Wont Do'],
  });
});

test('rewriteJqlStatusCategory rewrites = Done and != Done', () => {
  const done = rewriteJqlStatusCategory('assignee = currentUser() AND statusCategory = Done ORDER BY updated DESC', veqsioStatuses);
  assert.equal(done, 'assignee = currentUser() AND status in ("Resolved", "Closed", "Wont Do") ORDER BY updated DESC');

  const notDone = rewriteJqlStatusCategory('statusCategory != Done', veqsioStatuses);
  assert.equal(notDone, 'status not in ("Resolved", "Closed", "Wont Do")');

  const todo = rewriteJqlStatusCategory('project = TEST AND statusCategory = "To Do"', veqsioStatuses);
  assert.equal(todo, 'project = TEST AND status in ("Open", "Reopened", "Parked")');

  const inProg = rewriteJqlStatusCategory('statusCategory = In Progress', veqsioStatuses);
  assert.equal(inProg, 'status in ("In Progress")');

  const quoted = rewriteJqlStatusCategory('statusCategory = "In Progress"', veqsioStatuses);
  assert.equal(quoted, 'status in ("In Progress")');
});

test('rewriteJqlStatusCategory leaves other JQL untouched', () => {
  const jql = 'project = TEST AND status = Open AND summary ~ "statusCategory"';
  assert.equal(rewriteJqlStatusCategory(jql, veqsioStatuses), jql);
  assert.equal(rewriteJqlStatusCategory(null, veqsioStatuses), null);
  // unknown literal is left for Veqsio to reject
  assert.equal(rewriteJqlStatusCategory('statusCategory = Weird', veqsioStatuses), 'statusCategory = Weird');
});

/* ---------------------------------------------------------------- */
/* Misc                                                              */
/* ---------------------------------------------------------------- */

test('parsePageParam bounds values', () => {
  assert.equal(parsePageParam(undefined, 50, 0, 1000), 50);
  assert.equal(parsePageParam('', 50, 0, 1000), 50);
  assert.equal(parsePageParam('abc', 50, 0, 1000), 50);
  assert.equal(parsePageParam('-5', 0, 0, 100000), 0);
  assert.equal(parsePageParam('99999', 50, 0, 1000), 1000);
  assert.equal(parsePageParam('12', 50, 0, 1000), 12);
});

test('transformKindFor selects only the Jira JSON GET paths', () => {
  for (const p of [
    '/rest/api/2/search',
    '/rest/api/2/project',
    '/rest/api/2/project/TEST',
    '/rest/api/2/issue/TEST-1',
    '/rest/api/2/issue/TEST-1/transitions',
    '/rest/api/2/issue/TEST-1/comment',
    '/rest/api/2/issue/TEST-1/comment/5',
    '/rest/api/2/myself',
    '/rest/api/2/priority',
    '/rest/api/2/user/search',
  ]) {
    assert.equal(transformKindFor('GET', p), 'jira', p);
  }
  for (const p of ['/', '/browse/TEST-1', '/rest/api/2/issue/createmeta', '/ws', '/rest/auth/1/session', '/rest/api/2/attachment/1']) {
    assert.equal(transformKindFor('GET', p), null, p);
  }
  assert.equal(transformKindFor('POST', '/rest/api/2/issue'), null);
  assert.equal(transformKindFor('PUT', '/rest/api/2/issue/TEST-1'), null);
});
