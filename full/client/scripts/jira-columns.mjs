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

export function normalizeBoardColumns(config, statuses) {
  const columns = config?.columnConfig?.columns ?? [];
  const byId = new Map((statuses ?? []).map((s) => [String(s.id), s]));
  const mapped = new Map();
  for (const c of columns) for (const s of c.statuses ?? []) {
    const id = String(s.id); const xs = mapped.get(id) ?? []; xs.push(c.name); mapped.set(id, xs);
  }
  return { columns: columns.map((c, index) => ({ index: index + 1, name: c.name, status_ids: (c.statuses ?? []).map((s) => String(s.id)), statuses: (c.statuses ?? []).map((s) => ({ id: String(s.id), name: byId.get(String(s.id))?.name ?? s.name ?? `Unknown status ${s.id}`, category: byId.get(String(s.id))?.statusCategory?.key ?? null })) })), mapped };
}

export function planOneStatusPerColumn(config, statuses) {
  const current = normalizeBoardColumns(config, statuses);
  const active = [...new Map((statuses ?? []).map((s) => [String(s.id), s])).values()]
    .sort(compareStatuses);
  const desired = active.map((s) => ({ name: s.name, status_ids: [String(s.id)], category: s.statusCategory?.key ?? null }));
  const desiredIds = new Set(active.map((s) => String(s.id)));
  const currentIds = new Set(current.mapped.keys());
  const moved = active.filter((s) => (current.mapped.get(String(s.id)) ?? []).length !== 1 || (current.mapped.get(String(s.id)) ?? [])[0] !== s.name)
    .map((s) => ({ status_id: String(s.id), status: s.name, from_columns: current.mapped.get(String(s.id)) ?? [], to_column: s.name }));
  const hidden = active.filter((s) => !currentIds.has(String(s.id))).map((s) => ({ id: String(s.id), name: s.name, category: s.statusCategory?.key ?? null }));
  const stale = [...currentIds].filter((id) => !desiredIds.has(id)).map((id) => ({ id, columns: current.mapped.get(id) }));
  const category_counts = { new: 0, indeterminate: 0, done: 0, unknown: 0 };
  for (const s of active) { const c = String(s.statusCategory?.key ?? "unknown").toLowerCase(); category_counts[c] = (category_counts[c] ?? 0) + 1; }
  return { board_id: config?.id ?? null, board_name: config?.name ?? null, board_type: config?.type ?? null,
    desired, current: current.columns, changes: { columns_to_create: desired.filter((d) => !current.columns.some((c) => c.name === d.name)), statuses_to_move: moved,
      statuses_hidden_now: hidden, obsolete_mapped_status_ids: stale, order_change_required: current.columns.map((c) => c.name).join("\0") !== desired.map((d) => d.name).join("\0") },
    category_counts, category_note: "Jira status categories are fixed to new, indeterminate, and done; categories/colors are independent of board columns." };
}

export function verifyOneStatusPerColumn(config, statuses) {
  const plan = planOneStatusPerColumn(config, statuses);
  const violations = [];
  for (const s of statuses ?? []) {
    const cols = plan.current.flatMap((c) => c.status_ids.includes(String(s.id)) ? [c.name] : []);
    if (cols.length !== 1 || cols[0] !== s.name) violations.push({ id: String(s.id), status: s.name, mapped_columns: cols });
  }
  return { ok: violations.length === 0 && !plan.changes.order_change_required, board_id: plan.board_id, board_name: plan.board_name, violations,
    actual_order: plan.current.map((c) => c.name), desired_order: plan.desired.map((c) => c.name), category_counts: plan.category_counts, category_note: plan.category_note };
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

export async function applyOneStatusPerColumn({ config, statuses, boardId, backupPath, writeConfig, readConfig }) {
  const plan = planOneStatusPerColumn(config, statuses);
  const originalSignature = boardColumnSignature(config);
  const backupPayload = privateColumnsPayload(config, boardId, currentPrivateColumns(config));
  const rollback = async (cause) => {
    try {
      await writeConfig(backupPayload);
      const restored = await readConfig();
      if (boardColumnSignature(restored) !== originalSignature) throw new Error("rollback readback did not match the saved mapping");
    } catch (error) {
      throw new Error(`Apply failed (${cause}); automatic rollback failed (${error.message}). Recover with the saved backup: ${backupPath}`);
    }
    throw new Error(`Apply failed (${cause}); the previous board mapping was restored. Backup: ${backupPath}`);
  };

  try {
    await writeConfig(privateColumnsPayload(config, boardId, plan.desired));
  } catch (error) {
    return rollback(error.message);
  }
  let updated;
  try { updated = await readConfig(); }
  catch (error) { return rollback(`readback failed: ${error.message}`); }
  const verification = verifyOneStatusPerColumn(updated, statuses);
  if (!verification.ok) return rollback("readback did not match the requested one-status-per-column layout");
  return { applied: true, board_id: Number(boardId), board_name: updated.name, desired_columns: plan.desired.length, verification, backup_path: backupPath };
}
