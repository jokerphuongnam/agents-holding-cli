import assert from 'node:assert/strict';
import { planOneStatusPerColumn, verifyOneStatusPerColumn } from './jira-columns.mjs';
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
assert.equal(plan.changes.statuses_to_move.length, 2);
assert.equal(plan.changes.order_change_required, true);
assert.deepEqual(plan.category_counts, { new: 1, indeterminate: 1, done: 2, unknown: 0 });
assert.equal(verifyOneStatusPerColumn(config, statuses).ok, false);
const good = { ...config, columnConfig: { columns: plan.desired.map((s) => ({ name: s.name, statuses: [{ id: s.status_ids[0] }] })) } };
assert.equal(verifyOneStatusPerColumn(good, statuses).ok, true);
console.log('jira_columns_test: preview, categories, mapping, and readback verification pass');
