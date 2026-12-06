import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planOneStatusPerColumn, verifyOneStatusPerColumn, planBoardLayout, verifyBoardLayout, privateColumnsPayload, boardColumnSignature, currentPrivateColumns, applyOneStatusPerColumn, applyBoardLayout } from './jira-columns.mjs';
import { client, main } from './jira.mjs';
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
const customLayout = {
  columns: [
    { name: 'Queue', statuses: [{ id: '1', expected_category: 'new' }] },
    { name: 'Active', statuses: [{ id: '2', expected_category: 'done' }] },
    { name: 'Complete', status_ids: ['4'] },
  ],
  hidden_status_ids: ['3'],
};
const customPlan = planBoardLayout(config, statuses, customLayout);
assert.deepEqual(customPlan.desired.map((c) => [c.name, c.status_ids]), [['Queue', ['1']], ['Active', ['2']], ['Complete', ['4']]]);
assert.deepEqual(customPlan.changes.statuses_to_hide.map((s) => [s.name, s.explicit]), [['Closed', true]]);
assert.equal(customPlan.changes.columns_to_create.length, 3);
assert.equal(customPlan.changes.columns_to_remove.length, 2);
assert.deepEqual(customPlan.changes.columns_to_rename, []);
assert.deepEqual(customPlan.changes.columns_to_reorder, { from: ['To Do', 'Done'], to: ['Queue', 'Active', 'Complete'] });
assert.equal(customPlan.changes.statuses_to_move.length, 4);

assert.equal(customPlan.layout_valid, true);
const byNameLayout = planBoardLayout(config, statuses, { columns: [{ name: 'Queue', statuses: ['To Do'] }], hidden_status_ids: ['Working', 'Closed', 'Done'] });
assert.equal(byNameLayout.layout_valid, true, 'unique status names are accepted in declarative layouts');
assert.deepEqual(byNameLayout.desired[0].status_ids, ['1']);

assert.deepEqual(customPlan.changes.category_mismatches.map((x) => [x.status, x.expected, x.actual]), [['Working', 'done', 'indeterminate']]);
const customGood = { ...config, columnConfig: { columns: [
  { name: 'Queue', statuses: [{ id: '1' }] }, { name: 'Active', statuses: [{ id: '2' }] }, { name: 'Complete', statuses: [{ id: '4' }] },
] } };
assert.equal(verifyBoardLayout(customGood, statuses, customLayout).columns_ok, true);
const renamePlan = planBoardLayout({ ...config, columnConfig: { columns: [{ name: 'Old Queue', statuses: [{ id: '1' }] }] } }, statuses, {
  columns: [{ name: 'Queue', status_ids: ['1'] }], hidden_status_ids: ['2', '3', '4'],
});
assert.deepEqual(renamePlan.changes.columns_to_rename, [{ from: 'Old Queue', to: 'Queue', status_ids: ['1'] }]);
assert.equal(renamePlan.changes.columns_to_create.length, 0);
assert.equal(renamePlan.changes.columns_to_remove.length, 0);

assert.equal(verifyBoardLayout(customGood, statuses, customLayout).category_mismatches.length, 1);
let unsafeWrites = 0;
await assert.rejects(applyBoardLayout({ config, statuses, boardId: 5, layout: customLayout.columns, backupPath: '/tmp/board-backup.json', writeConfig: async () => { unsafeWrites++; }, readConfig: async () => config }), /statuses unassigned/);
assert.equal(unsafeWrites, 0, 'apply refuses implicit hiding before making any write');
let rejectedWrites = 0;
await assert.rejects(applyBoardLayout({ config, statuses, boardId: 5, layout: customLayout, backupPath: '/tmp/board-backup.json', writeConfig: async () => { rejectedWrites++; throw new Error('Jira -> 500: rejected payload'); }, readConfig: async () => config }), /board mapping remained unchanged/);
assert.equal(rejectedWrites, 1, 'a rejected write is read back before attempting an unnecessary rollback');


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
const tempHome = mkdtempSync(join(tmpdir(), 'holding-jira-columns-'));
try {
  mkdirSync(join(tempHome, '.config/agents-holding'), { recursive: true });
  writeFileSync(join(tempHome, '.config/agents-holding/jira.json'), JSON.stringify({ site: 'https://example.atlassian.net', email: 'test@example.com' }));
  const layoutPath = join(tempHome, 'layout.json'); writeFileSync(layoutPath, JSON.stringify(customLayout));
  let liveConfig = config; let writes = 0; const cliCalls = [];
  const cliFetch = async (url, init = {}) => {
    cliCalls.push([url, init.method ?? 'GET']);
    if (url.includes('/rest/agile/1.0/board/5/configuration')) return { ok: true, status: 200, json: async () => liveConfig };
    if (url.includes('/rest/api/3/project/TEST/statuses')) return { ok: true, status: 200, json: async () => [{ statuses }] };
    if (url.includes('/rest/greenhopper/1.0/rapidviewconfig/columns') && init.method === 'PUT') {
      writes++; const payload = JSON.parse(init.body);
      liveConfig = { ...config, columnConfig: { columns: payload.mappedColumns.map((c) => ({ name: c.name, statuses: c.mappedStatuses })) } };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    throw new Error(`unexpected Jira request ${init.method ?? 'GET'} ${url}`);
  };
  const capture = [];
  await main(['columns', 'plan', '5', '--project', 'TEST', '--layout', layoutPath], { home: tempHome, token: 'test-token', fetchFn: cliFetch, out: (x) => capture.push(x) });
  assert.equal(JSON.parse(capture.at(-1)).layout_valid, true);
  await assert.rejects(main(['columns', 'apply', '5', '--project', 'TEST', '--layout', layoutPath], { home: tempHome, token: 'test-token', fetchFn: cliFetch, out: () => {} }), /rerun with --confirm/);
  assert.equal(writes, 0);
  const cliApplied = await main(['columns', 'apply', '5', '--project', 'TEST', '--layout', layoutPath, '--confirm'], { home: tempHome, token: 'test-token', fetchFn: cliFetch, out: (x) => capture.push(x) });
  assert.equal(cliApplied.applied, true); assert.equal(writes, 1);
  assert.equal(verifyBoardLayout(liveConfig, statuses, customLayout).columns_ok, true);
  assert.equal(cliCalls.some(([url, method]) => method === 'PUT' && url.includes('/rest/greenhopper/1.0/rapidviewconfig/columns')), true);
} finally { rmSync(tempHome, { recursive: true, force: true }); }
console.log('jira_columns_test: preview, categories, mapping, and readback verification pass');
