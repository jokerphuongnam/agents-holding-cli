// Planner/verifier for Jira board columns. Jira exposes no public write endpoint;
// the CLI's apply path uses the undocumented GreenHopper columns endpoint.
const referenceOrder = [
  "To Do", "In Progress", "BA Question", "Product Work", "Planned",
  "Pre Work", "Working", "QC", "Ready Testing on Integration",
  "Verified on Integration", "Ready Testing on Develop", "Verified on Develop",
  "In Review", "Blocked", "Reopened", "Closed", "Done",
];
const referenceRank = new Map(referenceOrder.map((name, index) => [name.toLowerCase(), index]));
const categoryRank = { new: 0, indeterminate: 1, done: 2 };
const unmatchedAnchor = { new: 0.5, indeterminate: 6.5, done: 15.5 };
const compareStatuses = (a, b) => {
  const nameA = String(a.name ?? ""); const nameB = String(b.name ?? "");
  const ca = String(a.statusCategory?.key ?? "unknown").toLowerCase();
  const cb = String(b.statusCategory?.key ?? "unknown").toLowerCase();
  const rankA = referenceRank.get(nameA.toLowerCase()) ?? unmatchedAnchor[ca] ?? 8.5;
  const rankB = referenceRank.get(nameB.toLowerCase()) ?? unmatchedAnchor[cb] ?? 8.5;
  return rankA - rankB
    || (categoryRank[ca] ?? 3) - (categoryRank[cb] ?? 3)
    || nameA.localeCompare(nameB, undefined, { sensitivity: "base" });
};
const categoryKey = (value) => ({ todo: "new", to_do: "new", in_progress: "indeterminate", done: "done" }[String(value ?? "").toLowerCase()] ?? String(value ?? "").toLowerCase());
const categoryNote = "Jira status categories are fixed to new, indeterminate, and done; categories/colors are independent of board columns.";

export function normalizeBoardColumns(config, statuses) {
  const columns = config?.columnConfig?.columns ?? [];
  const byId = new Map((statuses ?? []).map((s) => [String(s.id), s]));
  const mapped = new Map();
  for (const c of columns) for (const s of c.statuses ?? []) {
    const id = String(s.id); const xs = mapped.get(id) ?? []; xs.push(c.name); mapped.set(id, xs);
  }
  return { columns: columns.map((c, index) => ({ index: index + 1, name: c.name, status_ids: (c.statuses ?? []).map((s) => String(s.id)), statuses: (c.statuses ?? []).map((s) => ({ id: String(s.id), name: byId.get(String(s.id))?.name ?? s.name ?? `Unknown status ${s.id}`, category: byId.get(String(s.id))?.statusCategory?.key ?? null })) })), mapped };
}

export function oneStatusPerColumnLayout(statuses) {
  return [...new Map((statuses ?? []).map((s) => [String(s.id), s])).values()]
    .sort(compareStatuses)
    .map((s) => ({ name: s.name, status_ids: [String(s.id)] }));
}

function normalizeLayout(layout, statuses) {
  const columnsInput = Array.isArray(layout) ? layout : layout?.columns;
  if (!Array.isArray(columnsInput)) throw new Error("layout must be a JSON array or an object with a columns array");
  const all = new Map((statuses ?? []).map((s) => [String(s.id), s]));
  const byName = new Map();
  for (const s of all.values()) { const key = String(s.name ?? "").toLowerCase(); const rows = byName.get(key) ?? []; rows.push(s); byName.set(key, rows); }
  const resolve = (ref) => {
    const raw = typeof ref === "object" && ref !== null ? ref : { id: String(ref), name: String(ref) };
    let status = raw.id != null ? all.get(String(raw.id)) : null;
    const mayResolveByName = typeof ref !== "object" || raw.id == null;
    if (!status && raw.name != null && mayResolveByName) {
      const matches = byName.get(String(raw.name).toLowerCase()) ?? [];
      if (matches.length > 1) throw new Error(`status name is ambiguous; use its Jira ID: ${raw.name}`);
      status = matches[0] ?? null;
    }
    if (!status) throw new Error(`layout references unknown project status: ${raw.id ?? raw.name ?? ref}`);
    return { status, expected_category: raw.expected_category ?? raw.category };
  };
  const names = new Set(); const assigned = new Map(); const expectedCategories = new Map();
  const columns = columnsInput.map((column, index) => {
    const name = String(column?.name ?? "").trim();
    if (!name) throw new Error(`layout column ${index + 1} needs a name`);
    const key = name.toLowerCase(); if (names.has(key)) throw new Error(`duplicate column name: ${name}`); names.add(key);
    const refs = column.status_ids ?? column.statuses ?? [];
    if (!Array.isArray(refs)) throw new Error(`column ${name} statuses must be an array`);
    const statusIds = [];
    for (const ref of refs) {
      const { status, expected_category } = resolve(ref); const id = String(status.id);
      if (assigned.has(id)) throw new Error(`status ${status.name} (${id}) is assigned to more than one column`);
      assigned.set(id, name); statusIds.push(id);
      if (expected_category != null && String(expected_category).trim()) expectedCategories.set(id, categoryKey(expected_category));
    }
    return { name, status_ids: statusIds };
  });
  const hidden = new Set();
  const hiddenRefs = Array.isArray(layout) ? [] : layout?.hidden_status_ids ?? layout?.hidden_statuses ?? [];
  if (!Array.isArray(hiddenRefs)) throw new Error("hidden_status_ids must be an array");
  for (const ref of hiddenRefs) {
    const { status } = resolve(ref); const id = String(status.id);
    if (assigned.has(id)) throw new Error(`status ${status.name} (${id}) is both mapped and explicitly hidden`);
    if (hidden.has(id)) throw new Error(`status ${status.name} (${id}) is listed as hidden more than once`);
    hidden.add(id);
  }
  const unassigned = [...all.values()].filter((s) => !assigned.has(String(s.id)) && !hidden.has(String(s.id)))
    .map((s) => ({ id: String(s.id), name: s.name, category: s.statusCategory?.key ?? null }));
  return { columns, assigned, hidden, expectedCategories, unassigned };
}

export function planBoardLayout(config, statuses, layout) {
  const current = normalizeBoardColumns(config, statuses); const normalized = normalizeLayout(layout, statuses);
  const active = [...new Map((statuses ?? []).map((s) => [String(s.id), s])).values()];
  const statusById = new Map(active.map((s) => [String(s.id), s]));
  const desired = normalized.columns.map((c) => ({ ...c, statuses: c.status_ids.map((id) => ({ id, name: statusById.get(id)?.name ?? `Unknown status ${id}`, category: statusById.get(id)?.statusCategory?.key ?? null })) }));
  const wantedSignature = (ids) => [...ids].sort().join("\0");
  const matchedCurrent = new Set(); const matchedDesired = new Set(); const columns_to_rename = [];
  for (let di = 0; di < desired.length; di++) for (let ci = 0; ci < current.columns.length; ci++) {
    const d = desired[di], c = current.columns[ci];
    if (!matchedCurrent.has(ci) && !matchedDesired.has(di) && d.name !== c.name && wantedSignature(d.status_ids) === wantedSignature(c.status_ids)) {
      columns_to_rename.push({ from: c.name, to: d.name, status_ids: d.status_ids }); matchedCurrent.add(ci); matchedDesired.add(di);
    }
  }
  const columns_to_create = desired.filter((d, di) => !matchedDesired.has(di) && !current.columns.some((c, ci) => !matchedCurrent.has(ci) && c.name === d.name && wantedSignature(c.status_ids) === wantedSignature(d.status_ids)));
  const exactCurrent = new Set(); const exactDesired = new Set();
  for (let di = 0; di < desired.length; di++) for (let ci = 0; ci < current.columns.length; ci++) {
    const d = desired[di], c = current.columns[ci];
    if (!matchedCurrent.has(ci) && !matchedDesired.has(di) && d.name === c.name && wantedSignature(d.status_ids) === wantedSignature(c.status_ids)) { exactCurrent.add(ci); exactDesired.add(di); }
  }
  const renamedCurrent = new Set(columns_to_rename.map((x) => x.from)); const renamedDesired = new Set(columns_to_rename.map((x) => x.to));
  const columns_to_remove = current.columns.filter((c, ci) => !exactCurrent.has(ci) && !matchedCurrent.has(ci));
  const desiredOrder = desired.map((c) => c.name);
  const currentAsDesired = current.columns.map((c) => columns_to_rename.find((x) => x.from === c.name)?.to ?? c.name);
  const order_change_required = currentAsDesired.join("\0") !== desiredOrder.join("\0");
  const statusByAssignment = new Map();
  for (const [id, name] of normalized.assigned) statusByAssignment.set(id, name);
  const statuses_to_move = active.filter((s) => {
    const id = String(s.id); const target = statusByAssignment.get(id); const from = current.mapped.get(id) ?? [];
    return target ? from.length !== 1 || from[0] !== target : from.length > 0;
  }).map((s) => ({ status_id: String(s.id), status: s.name, from_columns: current.mapped.get(String(s.id)) ?? [], to_column: statusByAssignment.get(String(s.id)) ?? null, explicitly_hidden: normalized.hidden.has(String(s.id)) }));
  const currentHidden = active.filter((s) => !(current.mapped.get(String(s.id)) ?? []).length)
    .map((s) => ({ id: String(s.id), name: s.name, category: s.statusCategory?.key ?? null }));
  const category_mismatches = [...normalized.expectedCategories].flatMap(([id, expected]) => {
    const status = statusById.get(id); const actual = categoryKey(status?.statusCategory?.key);
    return expected === actual ? [] : [{ status_id: id, status: status?.name, expected, actual: actual || "unknown", note: "Status category is separate from board columns and will not be changed by apply." }];
  });
  const category_counts = { new: 0, indeterminate: 0, done: 0, unknown: 0 };
  for (const s of active) { const c = categoryKey(s.statusCategory?.key ?? "unknown"); category_counts[c] = (category_counts[c] ?? 0) + 1; }
  return {
    board_id: config?.id ?? null, board_name: config?.name ?? null, board_type: config?.type ?? null,
    desired, current: current.columns,
    changes: {
      columns_to_create, columns_to_rename, columns_to_remove,
      columns_to_reorder: order_change_required ? { from: currentAsDesired, to: desiredOrder } : null,
      statuses_to_move, statuses_to_hide: active.filter((s) => !normalized.assigned.has(String(s.id))).map((s) => ({ id: String(s.id), name: s.name, category: s.statusCategory?.key ?? null, explicit: normalized.hidden.has(String(s.id)) })),
      statuses_hidden_now: currentHidden, unassigned_statuses: normalized.unassigned,
      obsolete_mapped_status_ids: [...current.mapped.keys()].filter((id) => !statusById.has(id)).map((id) => ({ id, columns: current.mapped.get(id) })),
      category_mismatches, order_change_required,
    },
    category_counts, category_note: categoryNote,
    layout_valid: normalized.unassigned.length === 0,
  };
}

export function planOneStatusPerColumn(config, statuses) {
  return planBoardLayout(config, statuses, oneStatusPerColumnLayout(statuses));
}

export function verifyBoardLayout(config, statuses, layout) {
  const plan = planBoardLayout(config, statuses, layout); const normalized = normalizeLayout(layout, statuses);
  const current = normalizeBoardColumns(config, statuses); const violations = [];
  for (const s of statuses ?? []) {
    const id = String(s.id); const actual = current.mapped.get(id) ?? []; const target = normalized.assigned.get(id);
    if (target && (actual.length !== 1 || actual[0] !== target)) violations.push({ id, status: s.name, expected_column: target, mapped_columns: actual });
    else if (normalized.hidden.has(id) && actual.length) violations.push({ id, status: s.name, expected_hidden: true, mapped_columns: actual });
    else if (!target && !normalized.hidden.has(id)) violations.push({ id, status: s.name, expected_column: "unassigned in layout", mapped_columns: actual });
  }
  const actualOrder = current.columns.map((c) => c.name);
  const desiredOrder = plan.desired.map((c) => c.name);
  const columns_ok = violations.length === 0 && !plan.changes.order_change_required
    && current.columns.length === plan.desired.length
    && current.columns.every((c, i) => c.name === plan.desired[i]?.name && wantedIds(c.status_ids) === wantedIds(plan.desired[i]?.status_ids));
  return { ok: columns_ok, columns_ok, layout_valid: plan.layout_valid, board_id: plan.board_id, board_name: plan.board_name, violations,
    actual_order: actualOrder, desired_order: desiredOrder, category_counts: plan.category_counts,
    category_mismatches: plan.changes.category_mismatches, category_note: plan.category_note };
}
function wantedIds(ids) { return [...ids].sort().join("\0"); }

export function verifyOneStatusPerColumn(config, statuses) {
  return verifyBoardLayout(config, statuses, oneStatusPerColumnLayout(statuses));
}

export function privateColumnsPayload(config, boardId, columns) {
  return {
    // GreenHopper expects its own statistic selector; the public board
    // estimation field (for example Story Points) is a different setting.
    currentStatisticsField: { id: "none_" },
    rapidViewId: Number(boardId),
    mappedColumns: columns.map((column) => ({
      name: column.name,
      mappedStatuses: column.status_ids.map((id) => ({ id: String(id) })),
      isKanPlanColumn: false,
    })),
  };
}

export function boardColumnSignature(config) {
  return JSON.stringify((config?.columnConfig?.columns ?? []).map((column) => ({
    name: String(column.name ?? ""),
    status_ids: (column.statuses ?? []).map((status) => String(status.id)),
  })));
}

export function currentPrivateColumns(config) {
  return (config?.columnConfig?.columns ?? []).map((column) => ({
    name: column.name,
    status_ids: (column.statuses ?? []).map((status) => String(status.id)),
  }));
}

export async function applyBoardLayout({ config, statuses, boardId, layout, backupPath, writeConfig, readConfig }) {
  const plan = planBoardLayout(config, statuses, layout);
  if (!plan.layout_valid) throw new Error(`layout leaves active project statuses unassigned: ${plan.changes.unassigned_statuses.map((x) => `${x.name} (${x.id})`).join(", ")}; map each status or explicitly list it in hidden_status_ids`);
  const originalSignature = boardColumnSignature(config);
  const backupPayload = privateColumnsPayload(config, boardId, currentPrivateColumns(config));
  const rollback = async (cause) => {
    let observed = null;
    try { observed = await readConfig(); } catch {}
    if (observed && boardColumnSignature(observed) === originalSignature) {
      throw new Error(`Apply failed (${cause}); the board mapping remained unchanged. Backup: ${backupPath}`);
    }
    try {
      await writeConfig(backupPayload);
      const restored = await readConfig();
      if (boardColumnSignature(restored) !== originalSignature) throw new Error("rollback readback did not match the saved mapping");
    } catch (error) {
      throw new Error(`Apply failed (${cause}); automatic rollback failed (${error.message}). Recover with the saved backup: ${backupPath}`);
    }
    throw new Error(`Apply failed (${cause}); the previous board mapping was restored. Backup: ${backupPath}`);
  };
  try { await writeConfig(privateColumnsPayload(config, boardId, plan.desired)); }
  catch (error) { return rollback(error.message); }
  let updated;
  try { updated = await readConfig(); }
  catch (error) { return rollback(`readback failed: ${error.message}`); }
  const verification = verifyBoardLayout(updated, statuses, layout);
  if (!verification.columns_ok) return rollback("readback did not match the requested board layout");
  return { applied: true, board_id: Number(boardId), board_name: updated.name, desired_columns: plan.desired.length, verification, backup_path: backupPath };
}

export async function applyOneStatusPerColumn(options) {
  return applyBoardLayout({ ...options, layout: oneStatusPerColumnLayout(options.statuses) });
}
