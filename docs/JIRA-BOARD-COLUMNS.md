# Jira board columns

The CLI reads status IDs from the selected Jira project and the current mapping from the explicitly selected board. It can plan, apply, verify, and restore ordered column layouts.

```sh
holding jira columns plan 123 --one-per-status --project PROJ
holding jira columns apply 123 --one-per-status --project PROJ --confirm
holding jira columns verify 123 --one-per-status --project PROJ
```

For a custom ordered layout, pass a JSON file. Statuses can be referenced by Jira ID or by an unambiguous name. Every active project status must be mapped exactly once or explicitly listed in `hidden_status_ids`.

```json
{
  "columns": [
    { "name": "To Do", "status_ids": ["10012"] },
    { "name": "In Progress", "statuses": [{ "id": "10013", "expected_category": "indeterminate" }] },
    { "name": "Done", "status_ids": ["10014"] }
  ],
  "hidden_status_ids": []
}
```

```sh
holding jira columns plan 123 --layout ./columns.json --project PROJ
holding jira columns apply 123 --layout ./columns.json --project PROJ --confirm
holding jira columns verify 123 --layout ./columns.json --project PROJ
```

The plan reports column creation, renames, removals, reordering, status moves, hidden/unassigned statuses, and requested category mismatches. Status categories belong to statuses, not columns; apply never changes them. Jira supports only `new`, `indeterminate`, and `done` categories.

Apply replaces the complete board mapping through Jira's undocumented GreenHopper endpoint. It saves a mode-0600 local backup, reads the board back, and rolls the mapping back if verification fails. Because Jira regenerates internal column IDs, integrations that store those IDs may need refresh. Restore a backup with:

```sh
holding jira columns restore 123 --backup ~/.config/agents-holding/jira/board-column-backups/proj-123-....json --project PROJ --confirm
```
