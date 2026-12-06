import assert from 'node:assert/strict';
import { planOneStatusPerColumn, verifyOneStatusPerColumn, privateColumnsPayload, boardColumnSignature, currentPrivateColumns, applyOneStatusPerColumn } from './jira-columns.mjs';
import { client } from './jira.mjs';
import { requestWithAccountPool } from './jira-account-pool.mjs';
const statuses = [
  { id: '1', name: 'To Do', statusCategory: { key: 'new' } },
  { id: '2', name: 'Working', statusCategory: { key: 'indeterminate' } },
  { id: '3', name: 'Closed', statusCategory: { key: 'done' } },
  { id: '4', name: 'Done', statusCategory: { key: 'done' } },
];
const config = { id: 5, name: 'Nailly Scrum', type: 'scrum', columnConfig: { columns: [
  { name: 'To Do', statuses: [{ id: '1' }, { id: '2' }] },
  { name: 'Done', statuses: [{ id: '3' }, { id: '4' }] },
] } };
const plan = planOneStatusPerColumn(config, statuses);
const naillyOrder = planOneStatusPerColumn(config, [
  { id: '10', name: 'To Do', statusCategory: { key: 'new' } },
  { id: '11', name: 'In Progress', statusCategory: { key: 'indeterminate' } },
  { id: '12', name: 'BA Question', statusCategory: { key: 'new' } },
  { id: '13', name: 'Product Work', statusCategory: { key: 'new' } },
  { id: '14', name: 'Planned', statusCategory: { key: 'new' } },
  { id: '15', name: 'Pre Work', statusCategory: { key: 'indeterminate' } },
  { id: '16', name: 'Working', statusCategory: { key: 'indeterminate' } },
  { id: '17', name: 'Coding', statusCategory: { key: 'indeterminate' } },
  { id: '18', name: 'Pre Code', statusCategory: { key: 'indeterminate' } },
  { id: '19', name: 'QC', statusCategory: { key: 'indeterminate' } },
  { id: '20', name: 'In Review', statusCategory: { key: 'indeterminate' } },
  { id: '21', name: 'Blocked', statusCategory: { key: 'indeterminate' } },
  { id: '22', name: 'Reopened', statusCategory: { key: 'indeterminate' } },
  { id: '23', name: 'Closed', statusCategory: { key: 'done' } },
  { id: '24', name: 'Done', statusCategory: { key: 'done' } },
]);
assert.deepEqual(naillyOrder.desired.map((s) => s.name), [
  'To Do', 'In Progress', 'BA Question', 'Product Work', 'Planned', 'Pre Work', 'Working',
  'Coding', 'Pre Code', 'QC', 'In Review', 'Blocked', 'Reopened', 'Closed', 'Done',
]);
assert.equal(plan.desired.length, 4);
assert.deepEqual(plan.desired.map((s) => s.name), ['To Do', 'Working', 'Closed', 'Done']);
assert.equal(plan.changes.statuses_to_move.length, 2);
assert.equal(plan.changes.order_change_required, true);
assert.deepEqual(plan.category_counts, { new: 1, indeterminate: 1, done: 2, unknown: 0 });
assert.equal(verifyOneStatusPerColumn(config, statuses).ok, false);
const good = { ...config, columnConfig: { columns: plan.desired.map((s) => ({ name: s.name, statuses: [{ id: s.status_ids[0] }] })) } };
assert.equal(verifyOneStatusPerColumn(good, statuses).ok, true);
const privatePayload = privateColumnsPayload({ estimation: { type: 'field', field: { fieldId: 'customfield_1' } } }, 5, plan.desired);
assert.equal(privatePayload.rapidViewId, 5);
assert.equal(privatePayload.currentStatisticsField.id, 'none_', 'GreenHopper statistics selector is independent of board estimation');
assert.deepEqual(privatePayload.mappedColumns.map((c) => c.mappedStatuses), [[{ id: '1' }], [{ id: '2' }], [{ id: '3' }], [{ id: '4' }]]);
assert.equal(boardColumnSignature(config), boardColumnSignature({ ...config, columnConfig: { columns: currentPrivateColumns(config).map((c) => ({ name: c.name, statuses: c.status_ids.map((id) => ({ id })) })) } }));
const configFromPayload = (payload) => ({ ...config, estimation: config.estimation, columnConfig: { columns: payload.mappedColumns.map((c) => ({ name: c.name, statuses: c.mappedStatuses })) } });
let appliedConfig = config;
const applied = await applyOneStatusPerColumn({
  config, statuses, boardId: 5, backupPath: '/tmp/board-backup.json',
  writeConfig: async (payload) => { appliedConfig = configFromPayload(payload); },
  readConfig: async () => appliedConfig,
});
assert.equal(applied.applied, true);
assert.equal(verifyOneStatusPerColumn(appliedConfig, statuses).ok, true);
let rollbackConfig = config; let writeCount = 0;
await assert.rejects(applyOneStatusPerColumn({
  config, statuses, boardId: 5, backupPath: '/tmp/board-backup.json',
  writeConfig: async (payload) => { writeCount++; rollbackConfig = configFromPayload(writeCount === 1 ? { ...payload, mappedColumns: [{ name: 'wrong', mappedStatuses: [] }] } : payload); },
  readConfig: async () => rollbackConfig,
}), /previous board mapping was restored/);
assert.equal(writeCount, 2);
const tried = [];
const value = await requestWithAccountPool({
  site: 'jira.example.com',
  accounts: [
    { account: 'wrong', active: true, resources: [{ url: 'https://jira.example.com' }] },
    { account: 'right', resources: [{ url: 'https://jira.example.com/' }] },
    { account: 'other-site', resources: [{ url: 'https://other.example.com' }] },
  ],
  requestForAccount: async (account) => async () => {
    tried.push(account);
    if (account === 'wrong') throw new Error('Jira GET -> 401: scope does not match');
    return 'ok';
  },
  fallbackRequest: async () => 'fallback',
  method: 'GET', path: '/board',
});
assert.equal(value, 'ok');
assert.deepEqual(tried, ['wrong', 'right']);
const legacyValue = await requestWithAccountPool({
  site: 'jira.example.com',
  accounts: [
    { account: 'oauth', active: true, resources: [{ url: 'https://jira.example.com' }] },
    { account: 'legacy API token', legacy: true, resources: [{ url: 'jira.example.com' }] },
  ],
  requestForAccount: async (account, item) => async () => {
    if (!item.legacy) throw new Error('Jira GET -> 401: scope does not match');
    return account;
  },
  fallbackRequest: async () => 'fallback', method: 'GET', path: '/board',
});
assert.equal(legacyValue, 'legacy API token');
await assert.rejects(requestWithAccountPool({
  site: 'https://jira.example.com',
  accounts: [{ account: 'a' }, { account: 'b' }],
  requestForAccount: async () => async () => { throw new Error('Jira GET -> 401: scope does not match'); },
  fallbackRequest: async () => 'fallback', method: 'GET', path: '/board',
}), /Jira GET -> 401: scope does not match/);
const failedJiraClient = client({ site: 'https://jira.example.com', email: 'test@example.com' }, async () => ({
  ok: false, status: 401, json: async () => ({ code: 401, message: 'Unauthorized; scope does not match' }),
}), 'token');
await assert.rejects(failedJiraClient('GET', '@agile/board/4/configuration'), /Unauthorized; scope does not match/);
let privateRequest;
const oauthClient = client({ agile: 'https://api.atlassian.com/ex/jira/cloud/rest/agile/1.0', jira: 'https://api.atlassian.com/ex/jira/cloud/rest/api/3', auth: () => 'Bearer test' }, async (url, init) => {
  privateRequest = { url, method: init.method, body: JSON.parse(init.body) };
  return { ok: true, status: 200, json: async () => ({ ok: true }) };
});
await oauthClient('PUT', '@greenhopper/rapidviewconfig/columns', privatePayload);
assert.equal(privateRequest.url, 'https://api.atlassian.com/ex/jira/cloud/rest/greenhopper/1.0/rapidviewconfig/columns');
assert.equal(privateRequest.method, 'PUT');
assert.equal(privateRequest.body.rapidViewId, 5);
console.log('jira_columns_test: preview, categories, mapping, and readback verification pass');
