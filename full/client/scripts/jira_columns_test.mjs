import assert from 'node:assert/strict';
import { planOneStatusPerColumn, verifyOneStatusPerColumn } from './jira-columns.mjs';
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
assert.equal(plan.desired.length, 4);
assert.deepEqual(plan.desired.map((s) => s.name), ['To Do', 'Working', 'Done', 'Closed']);
assert.equal(plan.changes.statuses_to_move.length, 2);
assert.equal(plan.changes.order_change_required, true);
assert.deepEqual(plan.category_counts, { new: 1, indeterminate: 1, done: 2, unknown: 0 });
assert.equal(verifyOneStatusPerColumn(config, statuses).ok, false);
const good = { ...config, columnConfig: { columns: plan.desired.map((s) => ({ name: s.name, statuses: [{ id: s.status_ids[0] }] })) } };
assert.equal(verifyOneStatusPerColumn(good, statuses).ok, true);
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
console.log('jira_columns_test: preview, categories, mapping, and readback verification pass');
