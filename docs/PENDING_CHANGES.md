# Pending changes

Open work not yet in the live app (`gridworks-dev-mxtr56`). Deploy with the **Deploy GridWorks to Azure**
workflow (see `DEPLOY_AZURE.md`), then move entries to "Deployed" with the commit.

## 2. Show the folder path wherever sheets are picked (2026-12-14) — NOT STARTED

Migrated workspaces have repeated sheet names in different project folders (for example four "03 - RFI Tracker"
sheets). The report builder, dashboard widget picker, cross-sheet reference picker and search list only the
sheet name, so users cannot tell which project a sheet belongs to. Show the folder path (for example
"Client / Project number and name / Project Details") next to or under the name in those pickers.
Data is already available: `sheets.folder_id` and `folders.parent_id` (migration 018).

## 4. Importer does not keep folders; blank-date formulas (2026-12-14) — workarounds applied by SQL

- Folders: `smartsheet-migration\scripts\gen_folders_sql.py` builds `003_folders.sql` from the Smartsheet
  workspace tree. Fold this into the importer.
- `=[Date Created] + 10` evaluates to 10 in GridWorks when the date is blank (Smartsheet leaves it blank).
  `004_fix_blank_date_formulas.sql` guards it with ISBLANK. Fix the formula engine or the translator, and rerun
  the SQL after any reload of `001_import.sql`.

## Template for new entries

Title and date, what changed and why, files touched, known gaps, any migration or setting to apply.

# Deployed

## 1. System administrators can see and manage everything (2026-12-11) — commit b5acd8b

Internal system admins (`SYSTEM_ADMINS` or granted in `/admin`) are treated as **owner** on every
workspace, sheet, report and dashboard, so content is never orphaned when its owner leaves.
External users are never admins and still need shares.

Files:
- `apps/api/src/services/access.ts` (`effectiveAccess`)
- `apps/api/src/services/browse.ts` (`accessible`: sidebar, search, home)
- `apps/api/src/routes/workspaces.ts` (`GET /api/workspaces`)
- `apps/api/src/services/assets.ts` (`assetAccess`)
- `apps/api/src/services/reports.ts` (`visibleSheets`)

Known gap: `apps/api/src/routes/xrefs.ts` (cross-sheet reference listing) still filters by shares, so admins may see an incomplete list there.

## 3. Report and dashboard importers (2026-12-14) — commit b5acd8b; not yet run against live data

`gridworks_import.py` stages Smartsheet reports and dashboards in `import_artifacts`.
`report-import-cli` now infers source sheets and source-column mappings from report result rows and creates
deterministically named `[IMPORT REVIEW]` report drafts. Its JSON output reports uncaptured criteria, hidden
columns, and inferred aliases. Smartsheet's API export contains the result but not the query criteria, so these
drafts must be reviewed before use.

Run `npm run report-import -w @gridworks/api -- --dry-run` first, then omit `--dry-run` to upsert drafts.
`dashboard-import-cli` converts title text and live report/sheet widgets, scales Smartsheet's six-column layout to
GridWorks' twelve columns, and creates `[IMPORT REVIEW]` drafts. Charts become their linked live report because the
API payload contains pre-rendered series but not the chart's column IDs. Private images and unsupported/opaque
widgets are reported explicitly. Run `npm run dashboard-import -w @gridworks/api -- --dry-run` after report import.

`ui_report_extract.py` inventories the authenticated Smartsheet report builder's Sheet, Columns, Filters, Group,
Summary, and Sort panels. Captures are preserved as raw controls/text and can be normalized into
`ui_capture.definition`; `gridworks_import.py` attaches that capture to the staged report artifact. The report
importer applies normalized captured sources, filters, sort, group, and summaries and replaces the
`criteria-not-captured` warning with `criteria-captured`. Capture normalization still requires review against
the raw panel text. Simple multi-value filters and compound expressions (`(A or B) and C`) now convert to nested GridWorks
filter groups. `FilterDialog` displays imported groups and permits adding/removing groups; raw captures remain
available for review. Native chart reconstruction remains outstanding. Report columns that no source sheet has
are kept empty, and columns used only by captured criteria are added as visible columns.

`smartsheet-migration\scripts\report_definitions.py` reads each report's filters, grouping, summaries, sort and
source scope from Smartsheet's public API (token from `SMARTSHEET_TOKEN` or a hidden prompt). When a report has
that `api_definition`, the importer uses it instead of the UI capture, takes sources from the reported scope,
and fails the report with `criteria-invalid` for anything GridWorks cannot express (for example "is a number").
Multi-value filters expand to one condition per value, so the filter limit is now 100 conditions (was 25).
Reports (was 60) and file imports (was 200) now allow 400 columns, Smartsheet's per-sheet maximum.
