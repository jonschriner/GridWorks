# Pending changes (in code, not yet deployed)

Changes made after the first Azure deployment (`gridworks-dev-mxtr56`, image `gridworks:1`).
Deploy them together at the next redeploy (see `DEPLOY_AZURE.md`, section 3, option A), then move
the entries below to a "Deployed" list with the image tag.

## 1. System administrators can see and manage everything (2026-12-11)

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

Until deployed, the workaround on the live instance is `smartsheet-migration\scripts\grant_owner.py`
(makes one email owner of every workspace; already run for the pilot admin).

## 2. Show the folder path wherever sheets are picked (2026-12-14) — NOT STARTED

Migrated workspaces have repeated sheet names in different project folders (for example four "03 - RFI Tracker"
sheets). The report builder, dashboard widget picker, cross-sheet reference picker and search list only the
sheet name, so users cannot tell which project a sheet belongs to. Show the folder path (for example
"Client / Project number and name / Project Details") next to or under the name in those pickers.
Data is already available: `sheets.folder_id` and `folders.parent_id` (migration 018).

## 3. Reports and dashboards are not fully converted by the importer (2026-12-14) — REPORT DRAFTS IMPLEMENTED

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
available for review. Native chart reconstruction remains outstanding.

## 4. Importer does not keep folders; blank-date formulas (2026-12-14) — workarounds applied by SQL

- Folders: `smartsheet-migration\scripts\gen_folders_sql.py` builds `003_folders.sql` from the Smartsheet
  workspace tree. Fold this into the importer.
- `=[Date Created] + 10` evaluates to 10 in GridWorks when the date is blank (Smartsheet leaves it blank).
  `004_fix_blank_date_formulas.sql` guards it with ISBLANK. Fix the formula engine or the translator, and rerun
  the SQL after any reload of `001_import.sql`.

## Template for new entries

Title and date, what changed and why, files touched, known gaps, any migration or setting to apply.
