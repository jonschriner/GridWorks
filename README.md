# GridWorks

GridWorks is a self-hosted, Smartsheet-style collaborative sheet app for HDR. It is an MVP meant to replace Smartsheet, and it is designed to deploy to Azure. The name is a placeholder: see [Renaming](#renaming).

## Why it exists: design drivers from HDR's Smartsheet estate

| Fact (current Smartsheet estate) | What GridWorks does about it |
| --- | --- |
| ~5,677 sheets; **30 % (1,703) are shared with outside emails**. There are 2,679 distinct outside users across 192 workspaces. | Outside collaboration is a first-class feature: invitations by email, internal/external badges, expiring access, and a second identity provider (Entra External ID). |
| 73.5 % of outside sharing entries can edit. | External users **can** be Editors. |
| **66 % of outside entries can re-share or admin.** | **Blocked.** External users are capped at Editor. They can never share, administer or own. This is enforced in the API policy, in effective-role computation, and by a DB `CHECK` constraint. |
| Row hierarchy goes 6+ levels deep, with ~1,015 `CHILDREN()` rollups. | Rows have `parent_id` + `sort_order`, and depth is derived. The formula engine supports `SUM/AVG/MIN/MAX/COUNT(CHILDREN())`, `PARENT()` and `CALCPERCENT()`. |
| Sheets use contact columns, summary fields, comments, attachments and update requests. | All of these are in the MVP. Update requests use signed, expiring, single-row links that need no sign-in. |

---

## Quick start (zero Azure setup)

```bash
npm install
npm run dev          # API on :3001 (PGlite + dev auth, auto-seeded) and web on :5173
```

Open http://localhost:5173. The **DEV** user switcher in the top bar picks who you are:

| Seeded user | Type | Access |
| --- | --- | --- |
| jon.developer@hdrinc.com | HDR | Workspace owner, owner of the schedule sheet |
| pat.manager@hdrinc.com | HDR | Workspace admin, owner of the tracker sheet |
| sam.scheduler@hdrinc.com | HDR | Workspace editor (inherited by both sheets) |
| alex.partner@fraserhealth.ca | **External** | Editor on *DEC Project Schedule* only |
| casey.reviewer@brwncald.com | **External** | Viewer on *DEC Project Schedule* only |

"Other email…" in the switcher signs you in as anyone. Unknown `@hdrinc.com` addresses are internal; everyone else is external.

Other commands:

```bash
npm run build        # shared → api → web (web output goes to apps/web/dist)
npm test             # formula engine, policy and hierarchy unit tests + API tests (Fastify inject + PGlite)
npm start            # production mode: API also serves apps/web/dist on PORT (default 3001)
npm run migrate      # apply SQL migrations to DATABASE_URL (or PGlite)
npm run seed         # seed demo data if the DB is empty (--force to seed anyway)
```

Local data is stored in `./data/pglite` (database) and `./data/uploads` (attachments). Delete `./data` to reset; the next `npm run dev` re-seeds.

### Using a real Postgres locally

```bash
docker compose up -d db
echo "DATABASE_URL=postgres://gridworks:gridworks@localhost:5432/gridworks" >> .env
npm run dev
```

`docker compose --profile azure up -d` also starts **Azurite**. To test the blob driver against it, set `STORAGE_DRIVER=azure` and `AZURE_STORAGE_CONNECTION_STRING=UseDevelopmentStorage=true`.

`docker compose --profile app up --build` runs the production container on :8080.

---

## Architecture

```
                 HDR staff                          Outside collaborators
                    │                                        │
         Entra ID (workforce tenant)             Entra External ID (CIAM tenant)
                    │  MSAL (SPA)                            │  MSAL (SPA)
                    └──────────────┬─────────────────────────┘
                                   ▼  Bearer JWT  (AUTH_MODE=dev → x-dev-user header)
┌──────────────────────────── App Service (Linux, Node 20) ─────────────────────────────┐
│  Fastify API  (apps/api)                                    static SPA (apps/web/dist)│
│  ├─ auth: jose JWT validation against 2 trusted issuers → internal / external         │
│  ├─ access: shares (sheet + workspace) → effective role → external cap → capability   │
│  ├─ routes: workspaces, sheets, columns, rows, hierarchy ops, shares, comments,       │
│  │          attachments, history, summary fields, update requests (+ public token API)│
│  ├─ formula engine (packages/shared) evaluates on read and after every edit           │
│  ├─ audit log (every cell change)                                                     │
│  ├─ storage driver: local disk | Azure Blob (managed identity)                        │
│  └─ email driver: console (dev) | Microsoft Graph sendMail                            │
└───────────┬───────────────────────────────┬─────────────────────────────┬─────────────┘
            ▼                               ▼                             ▼
 PostgreSQL Flexible Server      Storage account (blob:       Key Vault (DB URL, link secret,
 (PGlite in-process for dev/test) attachments)                 Graph secret) · App Insights
```

**Monorepo layout** (npm workspaces):

```
packages/shared   types, role/permission policy, hierarchy planners, formula engine (+ unit tests)
apps/api          Fastify API, SQL migrations (apps/api/migrations), seed, API tests
apps/web          React 18 + Vite + TanStack Table: grid / Gantt / card views
infra/            main.bicep (+ example parameters)
scripts/          dev.mjs (runs tsc -w, API and Vite together), run-tests.mjs
```

**Request flow for a cell edit:** `PATCH /api/sheets/:id/rows/:rowId {cells}`

1. The API authenticates the caller and resolves their effective role, then checks `editCells`.
2. Each value is validated and normalised for its column type. Strings that start with `=` are cell formulas, and they are syntax-checked.
3. The API writes the row's JSONB cells and one `audit_log` entry per changed cell, in one transaction.
4. It reloads the sheet, recomputes all formulas (rollups and dependents), and returns the rows.

---

## Data model

Plain PostgreSQL. Migrations live in `apps/api/migrations/*.sql` and are applied by a small runner (`src/db/migrate.ts`) that tracks them in `schema_migrations`. IDs are app-generated UUID strings.

| Table | Key columns | Notes |
| --- | --- | --- |
| `users` | email (unique), display_name, user_type, issuer | Upserted on sign-in. `user_type` = internal / external. |
| `workspaces` | name, created_by | Container for sheets; shares here are inherited. |
| `sheets` | workspace_id, name, settings JSONB | `settings` holds view config (Gantt start/end columns, card group column). |
| `sheet_columns` | sheet_id, name, type, options JSONB, formula, position, width, is_primary | Types: text, number, date, checkbox, dropdown, contact, percent, formula, plus the system types autoNumber, createdBy, createdAt, modifiedBy, modifiedAt (see [Column types](#column-types-and-properties)). Names are unique per sheet (case-insensitive). |
| `sheet_rows` | sheet_id, **parent_id**, **sort_order** (float, gap-numbered), **cells JSONB keyed by column id** | Depth is derived by walking the tree. New siblings get the midpoint of their neighbours; siblings are renumbered only when the gap is exhausted. |
| `shares` | workspace_id **or** sheet_id, email, role, user_type, expires_at, revoked_at | Invitations by email (they can exist before the person ever signs in). `CHECK (user_type='internal' OR role IN ('viewer','commenter','editor'))`. |
| `comments` | row_id, author_email, body | Flat, chronological thread per row. |
| `attachments` | row_id, file_name, content_type, size_bytes, storage_key | Bytes are stored by the storage driver. |
| `audit_log` | sheet_id, row_id, column_id, action, old_value, new_value, user_email, via, created_at | Append-only. `via` = app / update_request. Not FK-bound, so history survives deletes. |
| `summary_fields` | sheet_id, name, type, options, value JSONB | Sheet-level key/value fields. |
| `update_requests` | row_id, recipient_email, column_ids JSONB, expires_at, completed_at, revoked_at | Backs the tokenized links. |

Cell values: text and contact values are strings (contacts are lowercased emails); numbers and percents are numbers (percent is a fraction, so 0.5 = 50 %); dates are `YYYY-MM-DD`; checkboxes are booleans; `"=…"` is a cell formula.

---

## Permission model

Roles are ordered: **viewer < commenter < editor < admin < owner**.

| Capability | Minimum role | External users? |
| --- | --- | --- |
| View sheet, comments, attachments, history | viewer | ✓ |
| Comment | commenter | ✓ |
| Edit cells, add/delete/move/indent rows, attachments, view settings | editor | ✓ |
| Send update requests | editor | ✗ (they would be a re-share vector) |
| Change columns, summary field definitions, rename sheet | admin | ✗ |
| Share / invite / change roles / revoke | admin | ✗ |
| Delete sheet, grant owner | owner | ✗ |
| Create workspace or sheet | internal user (editor on the workspace for sheets) | ✗ |

**Effective role** = the highest *active* share (not revoked, not expired) on the sheet or its workspace. External users are then capped at Editor. A user counts as external if *either* their sign-in *or* any share record says so, so the most restrictive classification wins.

The policy lives in `packages/shared/src/permissions.ts` (`can`, `checkGrant`, `capRole`). The API enforces it in `apps/api/src/services/access.ts` and `routes/shares.ts`. The UI uses the same functions only to hide or disable controls; the API is the authority.

**Sharing rules (`checkGrant`):**

- Only **internal** admins and owners can invite, change or revoke.
- Nobody can grant a role higher than their own, so admins cannot create owners.
- External invitees can be **at most Editor**. Asking for admin/owner returns `403` with the message *"External collaborators (x@y) can be at most Editor. Admin and Owner are reserved for HDR staff."* and `code: "policy_violation"`.
- Invitations expire after **90 days** by default (max 365). External invitations must always expire.
- The last owner cannot be demoted or revoked.

Users with no access get `404`, so the existence of a sheet isn't leaked.

---

## External-collaboration design

- **Two trusted issuers.** HDR staff sign in through the Entra ID workforce tenant. Outside collaborators sign in through Entra External ID, so they need no guest accounts in the HDR tenant and no HDR licences. The API accepts JWTs from either issuer (`jose`, JWKS discovered or configured).
- **Classification.** A user is `internal` only if they come from the workforce issuer *and* their email domain is in `INTERNAL_DOMAINS` (default `hdrinc.com`, subdomains included). Anyone from the External ID tenant is external, even if they claim an `@hdrinc.com` address. Workforce B2B guests from other domains are external too.
- **Invite by email, not by account.** A share is just `(email, role, expiry)`. When the invitee signs in with that email through either issuer, access appears. Revoking a share takes effect immediately, and expiry is checked on every request.
- **No re-sharing.** External users can't see share controls in the UI, and the API rejects their share attempts with 403. They also can't send update requests, which would otherwise be a way to grant edit rights to others.
- **Defence in depth.** The external cap is applied in four places: the grant policy, effective-role computation, the capability checks, and a database `CHECK` constraint.
- **Update requests** give a third party (who may not even have an account) one-time edit access to a single row and only the columns the sender selected. The link is an HMAC-signed token `{requestId, exp}` (default 14 days, max 60). The server re-checks revocation, expiry and completion. The public endpoints only return the selected columns plus the primary column for context, and every change is audited as `via=update_request` with the recipient's email.

---

## Formula engine (`packages/shared/src/formula`)

- **Column formulas** (`type = formula`) apply to every row, e.g. `[Cost] * [Qty]`.
- **Cell formulas** are any cell value starting with `=` in a non-formula column. This is how parent-row rollups are written, as in Smartsheet: `=MIN(CHILDREN())`, `=CALCPERCENT(CHILDREN(), CHILDREN([Duration]))`.
- **Syntax:** `[Column Name]` (optional `@row`), numbers, `"strings"`, `TRUE/FALSE`, `+ - * / ^ &`, and `= <> != < > <= >=`.
- **Functions:** `IF, IFERROR, ISERROR, ISBLANK, AND, OR, NOT, ROUND, ABS, INT, SUM, AVG/AVERAGE, MIN, MAX, COUNT, CHILDREN([Col]?), PARENT([Col]?), HASCHILDREN, CALCPERCENT(pcts, weights?), NETDAYS, TODAY, DATE, LEN, UPPER, LOWER`.
  - `CHILDREN()` with no argument means the current column.
  - `MIN`/`MAX` over dates return dates.
  - `date − date` gives days, and `date ± n` gives a date.
- **`CALCPERCENT(pcts, weights)`** is the weighted completion Σ(pᵢ·wᵢ)/Σwᵢ. It falls back to a simple average when there are no weights or all weights are zero.
- **Evaluation** is lazy and memoised per cell, so cross-row dependencies resolve in any order. Cycles show **`#CIRCULAR`** (dependents show it too). Other errors are `#UNPARSEABLE`, `#REF`, `#NAME?`, `#VALUE`, `#DIV/0` and `#ERROR`. Errors propagate and never crash the request.
- The server evaluates on every read and returns `values` (computed) next to `cells` (raw) for each row.
- Renaming a column rewrites `[Old Name]` references in column formulas and cell formulas (string literals are left alone).

### Cross-sheet references

Added functions: `INDEX`, `MATCH` (exact by default; a miss is `#NO MATCH`), `VLOOKUP`, `COLLECT`, `COUNTIF(S)`, `SUMIF(S)`, `AVERAGEIF(S)`, `JOIN` and `SUBSTITUTE`. Criteria accept operators (`">5"`), `*`/`?` wildcards and `@cell` expressions. Ranges: `[A]:[B]` and `[A]@row:[B]@row`.

- A **named reference** points at one or more columns of another sheet. Create one with **Reference another sheet…** in the column formula editor, then use it as `{Costs - Amount}`, e.g. `SUM({Costs - Amount})` or `INDEX(COLLECT({Costs - Amount}, {Costs - ID}, [ID]@row), 1)`. References are whole-column ranges and are stored in `sheet_xrefs` (migration `007_xsheet.sql`). Renaming a reference rewrites `{Old}` in formulas.
- **Permissions (decision):** like Smartsheet, creating, renaming or deleting a reference needs `editColumns` on the destination sheet (internal users only) *and* access to the source sheet. Evaluation then runs with server authority, so viewers of the destination see only formula results, never source data. Source sheet and column names are hidden from callers who cannot open the source. Access is not re-checked at view time.
- **Errors:** `#INVALID REF` (source sheet or column gone), `#CIRCULAR REFERENCE` (cross-sheet cycle), `#NO MATCH`, `#LIMIT`. Saving a formula that would create a cross-sheet cycle is rejected with 400 and rolled back.
- **Recompute:** values are computed on read, so dependents are always current. Source sheets are preloaded by a bounded BFS (max 40 sheets, 200k rows, depth 8, 200 refs per sheet; beyond that `#LIMIT`). After a mutation the in-process `xsheetEvents` emitter publishes `dependents-changed {sourceSheetId, dependentSheetIds}`, coalesced and async, for the realtime layer to fan out.
- **API:** `GET/POST /api/sheets/:id/xrefs`, `PATCH/DELETE /api/sheets/:id/xrefs/:xrefId`, `GET /api/sheets/:id/xref-graph`, `GET /api/xref/sheets?q=`, `GET /api/xref/sheets/:sheetId/columns`.
- **Importer:** `npm run xref-import -w @gridworks/api -- --export-dir <sample_export/workspace> [--dry-run] [--borrow-references] [--sheet id]... [--report file] [--details]` rebuilds references from the Smartsheet JSON `crossSheetReferences`, translates the column and cell formulas, and runs against a database already loaded by the Python importer. `--dry-run` rolls back and reports unresolved references and error counts by code. On the captured export, 12 of 19 column formulas containing `{` translate; the rest belong to a sheet copy ("Quality Control (XCEL) Archive 2.0") that lost its definitions, and `--borrow-references` reuses same-named definitions from other sheets as a guess. Reports name sheets and formulas: keep them out of version control.
- **Gaps:** row-bounded ranges import as whole columns; events fire only for authenticated sheet mutations (not public forms or update requests); cell-level formulas are restored only where they differ from the column formula.

---

## API overview

All routes are under `/api` and require auth, except `health`, `config`, `dev/users` (dev mode only) and `public/*`.

```
GET    /api/me                                   GET  /api/config  (SPA runtime config)
GET    /api/workspaces                           POST /api/workspaces
PATCH  /api/workspaces/:id    DELETE …           POST /api/workspaces/:id/sheets
GET|POST /api/workspaces/:id/shares              PATCH|DELETE …/shares/:shareId
GET|PATCH|DELETE /api/sheets/:id                 (PATCH {name} or {settings})
POST   /api/sheets/:id/columns                   PATCH|DELETE …/columns/:colId
POST   /api/sheets/:id/columns/reorder {columnIds}
POST   /api/sheets/:id/rows {position: above|below|child|top|bottom, anchorRowId, cells}
PATCH  /api/sheets/:id/rows/:rowId {cells}       DELETE …/rows/:rowId (deletes subtree)
POST   /api/sheets/:id/cells/bulk {updates:[{rowId,cells}], newRows?}   atomic multi-cell edit/paste/fill (editor+, audited, honours locked rows)
POST   /api/sheets/:id/rows/delete {rowIds}      atomic multi-row delete
POST   /api/sheets/:id/rows/:rowId/(indent|outdent|move-up|move-down)
POST   /api/sheets/:id/rows/:rowId/move {parentId, index}
POST   /api/sheets/:id/sort {keys}               permanent sort (editor+), siblings only, max 3 keys
GET|POST /api/sheets/:id/filters                  saved filters: shared + your own; shared needs editor+
PATCH|DELETE /api/sheets/:id/filters/:filterId
GET|POST /api/sheets/:id/views                      saved views + your default; shared needs editor+
GET|PATCH|DELETE /api/sheets/:id/views/:viewId
PUT /api/sheets/:id/views/default                   { viewId | null } your own default view
GET    /api/sheets/:id/history?rowId=&columnId=
GET|POST /api/sheets/:id/rows/:rowId/comments    DELETE /api/sheets/:id/comments/:cid
GET    /api/sheets/:id/rows/:rowId/attachments
POST   /api/sheets/:id/rows/:rowId/attachments?fileName=&contentType=   (raw body, application/octet-stream)
GET    /api/sheets/:id/attachments/:aid/download DELETE /api/sheets/:id/attachments/:aid
POST   /api/sheets/:id/summary-fields            PATCH|DELETE …/summary-fields/:fid
GET|POST /api/sheets/:id/shares                  PATCH|DELETE …/shares/:shareId
GET    /api/sheets/:id/contacts
POST   /api/sheets/:id/rows/:rowId/update-requests   GET /api/sheets/:id/update-requests   DELETE …/:rid
GET|POST /api/sheets/:id/automations          GET|PATCH|DELETE …/automations/:ruleId  (editors+, audited)
POST   /api/sheets/:id/automations/:ruleId/(enable|disable)   GET …/:ruleId/runs
GET|POST /api/public/update-requests/:token      (no sign-in; token is the credential)
GET|POST /api/sheets/:id/rows/:rowId/proofs       list proofs / upload one (raw body, ?fileName=&name=)
GET|DELETE /api/sheets/:id/proofs/:proofId        full detail (versions, markups, decisions, reviewers) / delete
POST   /api/sheets/:id/proofs/:proofId/versions   upload a new version        GET …/versions/:vid/file  inline file
POST   /api/sheets/:id/proofs/:proofId/markups    PATCH|DELETE …/markups/:mid {resolved}
POST   /api/sheets/:id/proofs/:proofId/decision   {decision: approved|changes_requested}
POST   /api/sheets/:id/proofs/:proofId/reviewers  email a review link          DELETE …/reviewers/:rid
GET|POST /api/public/proofs/:token[/markups|/decision]  GET …/versions/:vid/file   (emailed-link reviewers, no sign-in)
GET    /api/sheets/:id/events                     SSE live changes + presence (any role on the sheet)
POST   /api/sheets/:id/presence {connectionId, cell|null}
GET    /api/notifications?limit=&unread=true      POST /api/notifications/read-all   POST …/:id/read
GET    /api/notifications/stream                  SSE: your notifications and unread count
GET|PUT /api/notifications/preferences            {preferences:[{type,inApp,email}]}
```

Errors are JSON `{ "error": "...", "code": "..." }` with 400/401/403/404/409/410.

## Admin Center (`/admin`)

A Smartsheet-style Admin Center for **system administrators** only. A system admin is an *internal* user who is listed in `SYSTEM_ADMINS` or has been granted the flag by another admin (external users can never be admins). Everything lives under `/api/admin/*`; one guard runs before any parameter or body is read and answers every non-admin (editor, external, deactivated) with the same `403 System administrator access is required.` The web UI shows the **Admin** link only to admins, and `/admin` shows an access-denied message to anyone else. Every mutation and every export is written to the org audit log; responses are `cache-control: no-store`.

| Area | What it does |
| --- | --- |
| **Users** (`GET/PATCH /users`, `/users/:id/deactivate`, `/reactivate`, `/transfer-ownership`) | Search and filter by internal/external, status, licence (`licensed`, `free_collaborator`, `resource_viewer`; informational, defaults from user type), admin flag; last login (`last_seen_at`, ~1 min granularity). Deactivated users are blocked on their next request. **Transfer ownership** moves all sheets, workspaces, reports and dashboards a user owns to another active internal user (the old owner is removed, or kept as admin) and can be done as part of deactivation, atomically. Guards: no self-deactivation, no deactivating admins, always at least one active admin, config admins cannot be demoted in the UI. |
| **Sheet access** (`GET /access-report`, `/access-report/export.csv`) | Every sheet, report and dashboard with owner, workspace, last modified, row count and everyone with access (direct or via workspace), flagging external shares, shares expiring within 30 days and active public (unauthenticated) form links. Filter by type, search, user, external, expiring, public form; CSV has one line per asset × person and neutralises spreadsheet formulas. |
| **Plan usage** (`GET /stats?days=`) | Counts of sheets, workspaces, reports, dashboards, rows, forms, automation rules, users, shares, attachment storage (top sheets) and a daily activity series. |
| **Policies** (`GET/PUT /policies`, `POST /policies/enforce`) | External sharing on/off, maximum external role (viewer/commenter/editor, never above Editor), maximum access duration, an allow-list of external domains (empty = any), and audit retention. Enforced at share time on sheets, workspaces, reports and dashboards (create *and* raising role / extending expiry) with a clear `403` (`code: org_policy`). Editing a policy does not touch existing access; *Preview* / *Apply to existing shares* (`enforce`, dry-run by default) revokes or downgrades shares that violate it. |
| **Audit log** (`GET /audit`, `/audit/export.csv`, `POST /audit/purge`) | Sheet activity and admin actions in one filterable list (date, user, action prefix, target, text, source) with CSV export (capped at 50,000 rows). Retention (30–3650 days) is applied by a daily job and by *Purge expired* (dry-run first). |

Admin data lives in migration `010_admin.sql` (`users` admin/licence/deactivation columns, `org_settings`, `org_audit_log`).

**Admin Center limitations:** licence type is a label, not enforced; a policy's maximum duration is not applied retroactively to existing shares; public forms have no org-level policy (they appear in the report so they can be reviewed); the access report is computed in memory (fine for thousands of assets, not millions); the dev default makes `jon.developer@hdrinc.com` an admin — set `SYSTEM_ADMINS` explicitly in production.

---

## Web app

- **Grid:** a tree grid built with TanStack Table, plus its own fixed-row-height virtualisation.
  - Inline, type-aware editors.
  - Keyboard: arrows to navigate; Enter/F2 to edit; typing starts an edit; Enter commits and moves down; Tab commits and moves right while editing; Esc cancels; Delete clears the cell; Space toggles a checkbox.
  - **Tab / Shift+Tab** indent and outdent the selected row (also available as toolbar buttons).
  - Add a row above, below or as a child; delete a row; move up/down; drag rows by their row number.
  - Expand/collapse parents, collapse all and expand all.
  - Column dialog: add, rename, change type, dropdown options, formula, move left/right, make primary, delete. Columns can be resized.
  - Formula bar.
- **Range selection, clipboard, fill, undo, freeze/hide:**
  - Click-drag or Shift+click/arrows select a cell range; click row numbers (Ctrl/Shift for several rows) select rows; Ctrl+A selects all.
  - Copy/cut/paste use the system clipboard as TSV (Excel and Smartsheet compatible). Paste is anchored at the active cell, parsed per column type, skips read-only/formula/system columns, and extends the sheet with new rows when the block runs past the end (editors only). Each paste, cut, clear and fill is one atomic `cells/bulk` call.
  - Ctrl+D / Ctrl+R fill down/right; drag the fill handle on the selection corner.
  - Undo/redo (toolbar and keys) covers cell edits, paste, fill, clear, row insert/delete, indent/outdent and formats. Undo sends compensating API calls; if the server rejects one, the entry is dropped, a message is shown and the sheet reloads.
  - Column menu: *Freeze up to this column*, *Hide column*; a *Hidden columns* toolbar menu. Editors persist these in sheet settings; others keep them locally.
  - Pure logic: `packages/shared/src/{range,clipboard,fill,history,columnView,gridPlans}.ts`.

  | Shortcut | Action |
  | --- | --- |
  | Arrows / Shift+Arrows | Move / extend range |
  | Ctrl+A | Select all |
  | Ctrl+C / X / V | Copy / cut / paste |
  | Delete, Backspace | Clear range |
  | Ctrl+D / Ctrl+R | Fill down / right |
  | Ctrl+Z / Ctrl+Shift+Z or Ctrl+Y | Undo / redo |
  | Ctrl/Shift+click row number | Multi-select rows |
  | Esc | Clear range / row selection |
- **Filter, sort and find:** the Filter menu builds multi-condition filters (AND/OR; text, number, date, checkbox and contact conditions) with "Show parent rows of matches", and shows an active-filter pill with a row count and one-click clear. Filters can be saved per sheet as personal or shared (editors and above). Sort works on up to three levels via the Sort dialog or by clicking a column header; it sorts siblings within their parent and is a view-only change unless an editor chooses "Apply sort permanently". Ctrl+F opens in-grid find with next/previous, match count and case option. Gantt and Card views use the filtered rows. Pure logic lives in `packages/shared/src/{filter,sort,find}.ts`.
- **Gantt:** pick the start and end columns (saved per sheet) and zoom to days, weeks or months. It's a plain SVG: parents are summary bars, zero-length tasks are milestones, % complete fills the bar, and there's a today line. It respects the grid's collapsed rows.
- **Card:** lanes grouped by a dropdown column. Drag a card to another lane to change its value; editors only.
- **Row panel:** comments, attachments (upload/download/delete), cell or row **history**, and **Request update**.
- **Summary panel** for sheet-level fields. The **Share** dialog shows HDR/External badges, expiry, inherited workspace members, and the external-cap notice.
- **Auth:** in `AUTH_MODE=dev` there's a user switcher. In `AUTH_MODE=oidc`, MSAL is wired with two `PublicClientApplication`s (staff and partner sign-in buttons). The SPA reads its auth settings at runtime from `/api/config`, so one build works in every environment.

---

## Conditional formatting and cell formats (`packages/shared/src/formatting`)

- **Rules** are an ordered list per sheet (`sheet_cf_rules`, migration `004_formatting.sql`). Each has an AND/OR condition tree over column conditions, a scope (whole row or chosen columns) and a style (fill, text colour, bold/italic/underline/strikethrough).
- **Evaluation** (pure, `resolveRowStyles`): rules run top to bottom; the first matching rule wins *per property*, and properties it leaves unset fall through to lower rules. Any rule beats a static format. Blank and unchecked checkboxes count as blank; formulas are evaluated on computed values and errors never match; `inLast`/`inNext` include today.
- **Static formats** (bold, colours, etc. on a cell, row or column) live in `sheet_cell_formats` (sparse, one row per formatted cell).
- **API**: rules and formats are returned with the sheet payload; `POST/PATCH/DELETE /api/sheets/:id/cf-rules[/:ruleId]`, `POST .../cf-rules/reorder`, `POST .../formats` (editor+, audited).
- **Import** from Smartsheet captures: `npm run cf-import -w @gridworks/api -- [--sheet id] [--dry-run] [--details]` converts `import_artifacts` rows into rules and formats (idempotent) and prints a report of rules it could not convert (codes: unparsed, unknown-column, unsupported, bad-value, empty-style, bad-style, truncated). Report output contains indexes and codes only unless `--details` is given.
- **Limits**: font, size, alignment and number formats are not modelled; the editor does not edit nested groups; the grid selects a single cell, so the format toolbar offers a cell/row/column scope.

## Configuration

See `.env.example` for every variable. The important ones:

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | *(unset → PGlite)* | Postgres connection string. Set `DATABASE_SSL=true` for Azure. |
| `PGLITE_DATA_DIR` | memory (`npm run dev`: `./data/pglite`) | Where PGlite persists data. |
| `AUTH_MODE` | `dev` | `dev` or `oidc`. **Never run `dev` on a reachable host.** With `NODE_ENV=production`, dev auth refuses to start unless `ALLOW_DEV_AUTH=true`. |
| `INTERNAL_DOMAINS` | `hdrinc.com` | Comma-separated internal domains. |
| `SYSTEM_ADMINS` | dev: `jon.developer@hdrinc.com`; oidc: *(none)* | Comma-separated emails that are always system administrators (Admin Center). More can be granted in the UI. |
| `OIDC_WORKFORCE_*`, `OIDC_EXTERNAL_*` | – | Issuer, audience, optional JWKS URI, and the SPA client id / authority / scopes. |
| `UPDATE_REQUEST_SECRET` | dev placeholder | HMAC key for update-request links. Required (≥ 32 chars) in oidc mode. |
| `STORAGE_DRIVER` | `local` | `local` (`STORAGE_LOCAL_DIR`) or `azure` (`AZURE_STORAGE_ACCOUNT_URL` + managed identity, or a connection string). |
| `EMAIL_DRIVER` | `console` | `console` logs emails and links; `graph` uses Microsoft Graph `sendMail` (app-only); `smtp` uses `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, `SMTP_REQUIRE_TLS`. |
| `PUBLIC_BASE_URL` | `http://localhost:5173` | Base URL used in emailed links. |
| `SEED_ON_EMPTY` | `true` in dev mode | Seed demo data into an empty DB at startup. |
| `AUTOMATION_TIMEZONE` | `UTC` | Time zone in which date-based triggers read their time of day. |
| `AUTOMATION_TICK_SECONDS` | `60` | How often the scheduler looks for due date triggers (`0` disables it). |
| `WEBHOOKS_ALLOW_PRIVATE` | `false` | Lets webhooks reach loopback and private addresses and use plain `http`. For development and tests only; leave off in production. |

---

## Excel / CSV import and export

**Import** (Home → *Import file…* creates a new sheet; sheet toolbar → *Export / Import → Import from file…* adds to an existing one). Upload `.xlsx` or `.csv`/`.tsv` (UTF-8 or Windows-1252, up to `MAX_UPLOAD_MB`), preview, then adjust: worksheet, header row (auto-detected, can sit under a title block), per-column include/name/type (text, number, date, checkbox, dropdown, contact, percent — inferred from the data, overridable) and primary column. Indentation (Excel indent/outline level, or leading spaces in CSV) can become row hierarchy. Into an existing sheet, map file columns to sheet columns and either **append** or **update by key column** (case-insensitive match; locked rows are skipped unless admin). Unconvertible values become blanks and are reported as warnings. Limits: 50,000 rows, 200 columns, 2M cells; xlsx zips are size-checked (zip bombs) and legacy `.xls` is refused. Imported formula cells arrive as their values; a leading `'` (added by our CSV export) is stripped.

**Export** (`POST /api/sheets/:id/export`) honours the active filter (inline definition or saved `filterId`), hidden columns (`columnIds`) and the caller's `view` permission — anyone who can open a sheet can export it, nobody else can (404).

| Format | Details |
| --- | --- |
| `xlsx` | Real dates and numbers with Excel number formats (currency, percent, date), bold shaded header row frozen with the sheet's frozen columns, autofilter, hierarchy as cell indent + row outline, fills/fonts resolved from conditional and static formats, dropdown validation, checkboxes as booleans. Formulas export as values; `includeFormulas: true` writes same-row formulas as Excel formulas (untranslatable ones fall back to the value). |
| `csv` | UTF-8 with BOM, ISO dates, `12.5%`, optional `hierarchy: "indent"`. Text starting with `= + - @` is prefixed with `'` to prevent CSV/formula injection. |
| `html` | Print view: escaped HTML with `@page` size/orientation (`paper`, `orientation`, `fontSize`), repeating header row, fills and indentation, sent with a locked-down CSP. The web app prints it from a hidden iframe (Print / PDF…). |

Endpoints: `POST /api/imports?filename=` (octet-stream) → analysis + token; `POST /api/imports/:token/analyze`; `.../commit-new`; `.../commit-existing`. Parsed uploads wait in an in-process store (20 min, 4 per user).

**Library choice:** [exceljs](https://github.com/exceljs/exceljs) reads and writes cell styles, fills, number formats, frozen panes, outline levels, data validation and autofilter in one maintained package. SheetJS Community on npm is stuck at 0.18.5 (known advisories) and doesn't write styles. CSV uses a small in-repo RFC 4180 parser, so no dependency.

**Bulk performance.** Profiling `/cells/bulk` showed the time was N+1 statements (one insert per row, one audit insert per row and per cell). Row inserts, placement updates, cell updates and audit writes are now multi-row statements (`jsonb_to_recordset`, 500 rows per statement): 5,000 new rows through `/cells/bulk` take ~4 s (previously ~20 s extrapolated from 1,000 rows = 4.3 s); a 6,000-row import takes ~0.5 s.

Gaps: automations are not triggered by imported rows; xlsx import loads the workbook in memory (bounded by the limits above); time-of-day in dates is dropped; the upload store is per process (use sticky sessions with several instances); export ignores the on-screen sort order and cross-sheet/report data.
## Real-time collaboration and notifications

**Live sheets.** Opening a sheet connects to `GET /api/sheets/:id/events` (Server-Sent Events over `fetch`, so the same `x-dev-user` / Bearer headers apply). The stream is permission-checked on connect, re-checked every 60 s and immediately after any share change; a revoked viewer receives `revoked` and is disconnected. Events say *what* changed (action, row, column, actor), never *values*: clients refetch the sheet with their own permissions, so formulas, hidden data and locked rows stay correct and nothing leaks across sheets.

- **Mutation layer hook:** every write goes through `writeAudit`, which now also emits on a per-database `MutationBus` (`db/index.ts`); the few un-audited writes (rename, settings, summary fields, comments) emit explicitly. Single edits, bulk cells, automations, forms and update requests therefore all broadcast. Bursts on one sheet are coalesced (40 ms).
- **No clobbering:** the grid editor keeps its own text; the server merges per cell; refreshes are deferred while this client has a save in flight and discarded if a save started during the fetch. Remotely changed cells flash.
- **Presence:** avatars for other viewers next to the sheet title and coloured outlines on the cells they have selected (`POST …/presence`, throttled).
- **Resilience:** the client reconnects with exponential backoff + jitter and fully resyncs on every reconnect; failed refreshes retry with backoff.
- **Pub/sub:** `services/realtime.ts` defines a `PubSub` interface with an in-memory implementation. A multi-instance deployment needs a shared implementation (Postgres `LISTEN/NOTIFY` or Redis); until then run a single API process.

**Notifications.** The bell in the header shows an unread count, the list, *mark read / all read* and per-type preferences (in-app and email). Types: `@name@company.com` mentions in comments, contact-cell assignment, completed update requests, shares, and automation alerts/failures. A notification is only created or listed for someone who can still open the sheet. Email goes through the `EmailSender` interface (`console`, `graph` or `smtp`); shares and automation alerts already send their own email, so those types are in-app only. Code: `services/notifications.ts`, `routes/notifications.ts`, migration `006_notifications.sql`.

Limits: events are emitted just before the surrounding transaction commits (the short coalescing window and a re-verify step for assignments absorb this); two tabs of the same user do not sync with each other (a user's own events are skipped); the built-in SMTP client sends one message per connection and never sends credentials over plaintext.
## Reports and dashboards

Sizing context: the Smartsheet source held 37 reports and 2 dashboards, so both are built to be few, shared and long-lived rather than per-user.

**Reports** (`/reports`, nav bar): a saved report pulls rows from several sheets (or a whole workspace) into one table.
- **Sources:** pick sheets and/or workspaces; a workspace source also covers sheets added later.
- **Columns by name:** each report column is matched to a sheet column by name (case-insensitive) or alias; virtual *Sheet* and *Workspace* columns are available. Sheets without a match show blanks.
- **Query:** filter (same engine and dialog as sheet filters), up to 3 sort keys, up to 2 group keys, per-column summaries (sum, avg, count, distinct, ...), conditional formatting rules (same model as sheets).
- **Write-back:** double-click a cell to edit the source sheet. It requires edit access to that sheet, is rejected for formula columns and rows locked to non-admins, is audited (`report.writeback`) and fires the sheet's automations. Each row links to its source row (`/sheets/:id?row=:rowId`).
- **Export:** `GET /api/reports/:id/export?format=csv` (UTF-8, adds a "Source sheet" column). XLSX export belongs to the Excel import/export work.
- **Builder:** sources, columns, filter, sort/group, summaries, formatting, with a debounced live preview.

**Dashboards** (`/dashboards`): a 12-column grid with drag-and-resize in edit mode. Widgets: chart (column, bar, line, pie, donut; hand-written SVG, no chart dependency), metric, report, sheet, rich text (small markdown subset rendered without HTML injection), image (URL or upload up to about 500 KB; SVG refused), shortcuts and title. Charts and metrics aggregate a sheet or a report (count, sum, average, min, max, distinct, checked; date bucketing; series splitting).

**Permissions.** Reports and dashboards live in a workspace and have their own shares (`asset_shares`) plus inherited workspace shares; external users must have an expiring share. Data is always computed with the *viewer's* sheet access: rows from sheets the viewer cannot open are omitted without revealing names or counts, and a dashboard share never grants access to its source sheets. A chart whose sheet the viewer cannot read shows "No access to this data source". Authors can only reference sheets and reports they can see.

**API:** `GET/POST /api/reports`, `GET /api/reports/source-catalog`, `POST /api/reports/preview`, `GET/PATCH/DELETE /api/reports/:id`, `GET /api/reports/:id/data`, `GET /api/reports/:id/export`, `PATCH /api/reports/:id/rows/:rowId`; the same shape under `/api/dashboards` (`/data` returns data per widget id, `/preview` evaluates an unsaved definition); `/api/{reports|dashboards}/:id/shares`. **Code:** `packages/shared/src/{aggregate,reports,dashboard}.ts`, `apps/api/src/services/{assets,reports,dashboards}.ts`, routes `reports.ts`, `dashboards.ts`, `assetShares.ts`, migration `008_reports.sql`, web `pages/{AssetList,ReportPage,ReportBuilder,DashboardPage}.tsx`.

Smartsheet report artifacts can be converted after the main SQL import with
`npm run report-import -w @gridworks/api -- --dry-run`. Omit `--dry-run` to upsert deterministic
`[IMPORT REVIEW]` drafts. The converter infers source sheets and column mappings from exported result rows.
Because the Smartsheet report API does not export query criteria, the import report marks every result with
`criteria-not-captured`; review filters, sorting, grouping, and summaries before using the report.
Authenticated report captures produced by `smartsheet-migration\scripts\ui_report_extract.py` are attached to
the artifact by `gridworks_import.py`. Once `ui_capture.definition` is normalized from the raw panel capture,
the importer applies captured sources, filters, sort, groups, and summaries and records `criteria-captured`.
Simple multi-value filters are converted to nested any-match groups. Captured expressions that combine an
any-of group with other criteria retain that semantics as a nested `(A or B) and C` filter.

After report conversion, run `npm run dashboard-import -w @gridworks/api -- --dry-run`. Omit `--dry-run`
to create `[IMPORT REVIEW]` dashboards. Linked report and sheet widgets, title text, and layout are converted.
Charts with a linked report become live report widgets because the API result does not expose chart column ids;
private images and opaque widgets are listed as gaps rather than fabricated.

---

## Groups, search, favorites and folders

- **Groups:** a group is a list of HDR staff (`/groups`, `groups` and `group_members`, migration `016`). Anyone on staff can create one and becomes its admin; group admins and system administrators add and remove members and rename or delete it; a group always keeps at least one admin. Members must be internal users, so a group share can never give an outside collaborator anything (outside people are still shared with one by one). **Share workspace / Share sheet** has a *Share with a group* row (`POST /api/{sheets|workspaces}/:id/group-shares {groupId, role, expiresInDays}`); everyone in the group gets that role, the highest role from all their routes wins, and membership changes apply immediately. A group can be given at most **Admin**, never Owner. Group shares can expire and be revoked like any other share, are audited (`share.group.*`), and group changes go to the organisation audit log.
- **How group access is enforced:** every "what can this email open" query reads the `access_shares` view, which is the person's own `shares` plus the `group_shares` of every group they belong to. That is one place, so sharing, the Sheets page, search, reports, cross-sheet pickers and the admin access report all agree. Per-sheet sharing screens still list individual shares and group shares separately.
- **Search:** the box in the top bar (press **/**) searches the names of sheets, workspaces, reports and dashboards, and, from three characters, the text inside the cells of every sheet you can open (`GET /api/search?q=`). It only ever looks at what you can open (your shares and your groups'), never at sheets in the trash, ignores formulas and column ids, treats `%` and `_` as ordinary characters, returns at most 50 rows and says when there are more. Row results open the sheet with that row's panel. The cell search reads each accessible sheet's rows directly, so on a very large estate expect it to take longer; it stops reading as soon as it has enough matches.
- **Favorites and recents:** the star next to a sheet (Sheets page, sheet header) adds it to **Favorites** on the Sheets page; opening a sheet, report or dashboard records it under **Recent** (the last 50 are kept). Both are per person, and anything that is trashed, deleted or no longer shared simply stops showing, then returns if access does. **Shared with me** lists sheets and workspaces that someone else shared with you, directly or through a group, with who shared them.
- **Folders:** a workspace can hold nested folders (up to 8 levels, `folders` and `sheets.folder_id`, migration `018`). They organise sheets only; sharing stays on the workspace and the sheet. Create folders from the workspace header or inside another folder, create a sheet straight into a folder, move sheets with *Move*, rename, and delete: deleting a folder never deletes its contents, they move up one level. People who are shared on individual sheets see only the folders those sheets sit in. A copy stays in the original's folder, *Move* and *Copy* can name a folder in the destination, copying a workspace copies the whole tree, and search results show the folder path.
- **Not built:** sharing a folder (access is workspace or sheet), folders for reports and dashboards, group-owned sheets, nested groups, and searching comments, attachments or history.
- **Code:** `routes/{groups,browse,folders}.ts`, `services/browse.ts`, `packages/shared/src/{groups,browse,folders}.ts`, web `pages/GroupsPage.tsx`, `pages/Home.tsx`, `components/{GlobalSearch,FavoriteStar}.tsx`, `favorites.ts`.

## Sheet lifecycle: trash, copy, templates, move

- **Trash (recycle bin):** deleting a sheet, workspace, report or dashboard moves it to the trash (`deleted_at`/`deleted_by`, migration `015`). It disappears everywhere at once: the sheet and its workspace read as not found (404) for everyone, public links (update requests, proofs, intake forms) answer 410/unavailable, automations stop, and cross-sheet references and reports skip it. Shares, rows, files and history are untouched. **Trash** in the top bar lists what you deleted or own (system administrators see everything) with the days left; *Restore* puts it back exactly as it was, *Delete forever* removes it and its files. Items are removed automatically after `TRASH_RETENTION_DAYS` (default 30) by a daily job. A sheet whose workspace is also in the trash is restored into a workspace you choose. Deleted rows are not in the trash: use undo, or restore the sheet.
- **Copy a sheet:** *Copy* on the Sheets page (or `POST /api/sheets/:id/copy {name?, workspaceId?, include?}`) needs view on the source and create rights on the destination. It copies columns, formulas, rows with hierarchy, locks and auto-numbers, formats, links, dependencies, summary fields, conditional formatting, saved shared filters and views, cross-sheet references and settings, remapping every internal id. Options: rows and data (default on), comments, attachments (files are copied too), automations (copied **switched off**), intake forms (copied **inactive** with new links). Sharing, history and proofs are not copied; the copier becomes the owner. Rows are copied with set-based SQL, so large sheets do not pass through the application.
- **Copy a workspace:** `POST /api/workspaces/:id/copy` copies every sheet the caller can open, the workspace's reports and dashboards the caller can view, and points cross-sheet references, automations, report sources and dashboard widgets at the copies instead of the originals. Internal users only. Only a workspace-level share lets a person copy a workspace, and that share covers every report and dashboard in it, so in practice the copy includes all of them and a copied dashboard never points at a report that was left out. The report and dashboard filter is a guard for any future per-asset restriction; if one is added, the copy must report dashboards whose widgets reference skipped reports, since the copy would otherwise keep the original report's id.
- **Templates:** an admin can mark a sheet or workspace as a template (`PUT /api/sheets/:id/template`, `PUT /api/workspaces/:id/template`). **New from template…** lists the templates the person can open and creates a copy with the ordinary copy endpoints (the copy is not itself a template). A workspace template is how a new project's set of sheets, reports and dashboards is stood up in one step.
- **Move a sheet:** `POST /api/sheets/:id/move {workspaceId}` needs admin on the sheet and create rights on the destination. Access follows the new workspace: people who had access only through the old workspace lose it, and sharing on the sheet itself stays.
- **Code:** `services/trash.ts`, `services/copy.ts`, `routes/lifecycle.ts`, `packages/shared/src/lifecycle.ts`, web `components/LifecycleDialogs.tsx` and `pages/TrashPage.tsx`.
- **Not built:** restoring individual rows, a per-sheet version history to roll back to, sharing carried over on copy, and copying proofs.

## Column types and properties

Beyond the basic types, columns match what HDR's Smartsheet sheets use:

- **Multi-select dropdown and multi-contact:** a dropdown or contact column with *Allow several selections*. The cell holds `A, B` (the way Smartsheet shows and exports it); commas, semicolons and line breaks all separate values on input, and repeats are dropped. Choices of a multi-select cannot contain those characters. The grid shows chips and edits through a tick list with type-ahead. Formulas work with `HAS`, `COUNTM` and `CONTAINS`; filters use *contains*. Pasted text, spreadsheet imports and intake forms understand multi values. Changing a column back to single leaves existing values as they are.
- **Restrict to the list:** dropdowns accept only their options unless *Only accept values from this list* is off. A contact column can have its own list of people (one email per line) and be restricted to it; with no list it offers everyone on the sheet.
- **System columns:** *Auto-number*, *Created by*, *Created date*, *Modified by*, *Modified date*. They are calculated from the row, never stored in a cell and never editable (API 400, grid read-only, skipped by paste and fill, not allowed as import or update-request targets, summary fields or the primary column). Created and Modified values use the row's `created_by/at` and `updated_by/at`; they work in formulas, filters, sorting, reports and cross-sheet references. Auto-number is `start + sequence - 1` with an optional prefix, suffix and zero padding. The sequence is assigned by a database trigger when a row is inserted (`sheets.row_seq`, `sheet_rows.seq`), so every insert path is covered, numbers are never reused after a delete, and changing the format renumbers the display only. Sheets with Modified columns and formulas refresh in full after an edit instead of patching rows.
- **Symbols:** a checkbox can show as a star or flag, and a dropdown as red/yellow/green (also with gray or blue), priority, Harvey balls or arrows. A dropdown's symbols are assigned to its options **in order**, whatever the labels say (Smartsheet does the same, and HDR's sheets use labels like "Approved" on a red/yellow/green/blue set). Choosing a set pre-fills the default labels. Symbols are drawn with a text alternative.
- **Locked columns:** only sheet admins and owners can change values in a locked column (cells, paste, fill, new rows, links, update requests). Everyone else sees a lock badge and gets a 403. Formula and system columns are read-only already.
- **Hyperlinks:** *Link* in the toolbar or Ctrl+K sets an address on a text, number or date cell; the cell keeps its own text. Text that is itself a web address shows as a link with no setup. Only `http:`, `https:`, `mailto:` and in-app `/sheets|reports|dashboards/…` paths are accepted, so `javascript:` and `data:` addresses are refused; external links open in a new tab with `noopener`. `PUT /api/sheets/:id/links {rowId, columnId, url|null}` (editor and above, audited as `cell.link`). Links live in `cell_links` (migration `014`) and come with the sheet as `cellLinks`.
- **Not built yet:** true date-time columns (the date type keeps the day only; Created/Modified show the time), images inside cells, cell links to other sheets' cells, and copying links with a row.
- **Code:** `packages/shared/src/{multi,symbols,links}.ts`, `normalizeCell` and `withSystemValues` in `apps/api/src/services/sheetData.ts`, `routes/links.ts`, migrations `013_column_types.sql` and `014_cell_links.sql`, web `components/{CellView,CellEditor,ColumnDialog}.tsx`.

## Proofing

Smartsheet-style proofs: a PDF or image on a row that people mark up and approve. **Row panel → Proofs** uploads a file (one per proof; several per row are fine) and opens the viewer.

- **Viewer:** PDFs render page by page with pdf.js (loaded on demand; worker in `assets/`), images render directly. **Pin** drops a numbered marker, **Box** outlines an area, **+ General comment** has no position. Each markup is a thread with replies; editors resolve and reopen them. Positions are fractions of the page, so they survive zoom. Select the version in the header to see older ones read-only.
- **Versions:** *Upload new version* adds v2, v3, … Markups and decisions belong to a version, so a new version starts a fresh review while history is kept.
- **Status:** *In review*, *Changes requested* or *Approved*, computed from the decisions on the latest version: any request for changes wins; otherwise approved once nobody asked is still waiting. Anyone who can comment can decide.
- **Outside reviewers:** *Reviewers → Request a review* emails a signed, expiring link (`/proof/<token>`, default 14 days, max 60), the same pattern as update requests, so reviewers need no account. The link opens only that proof: they can read, add markups and replies, and approve or request changes. As in Smartsheet, where the reviewer opens the proof and then approves from its panel, an approval is refused until the reviewer has opened the current version (link or in-app; recorded in `proof_views`, migration `023`), so there are no blind approvals. Re-opening is needed for each new version. Other people's email addresses are never sent to a reviewer link. Cancelling a request stops its link at once.
- **Permissions:** view = viewer; markup, reply and decide = commenter; upload, new version, resolve and delete = editor; *request a review* is internal-only (`requestProof`, like update requests). External users stay capped at Editor. Markups can be deleted by their author or an internal admin.
- **Files:** only PDF, PNG, JPEG, GIF and WebP are accepted, identified by their bytes (the client's content type is ignored); SVG and Office files are refused. Size limit is `MAX_UPLOAD_MB`. Files are served inline with `nosniff` and are fetched with the caller's auth, then drawn on a canvas, so the `X-Frame-Options: DENY` header is unaffected.
- **Notifications and audit:** deciding notifies the uploader and whoever asked for the review (`proof` notification type). Uploads, versions, markups, decisions, resolves and review requests are audited (`proof.*`; reviewer actions carry `via = proof`).
- **Code:** model and rules in `packages/shared/src/proofs.ts`; `apps/api/src/routes/proofs.ts`, `services/proofs.ts`, migration `012_proofing.sql`; web `components/ProofViewer.tsx`, `proofSources.ts`, `pages/ProofReviewPage.tsx`, and the Proofs tab in `components/RowPanel.tsx`.
- **Not built:** Word/Excel/PowerPoint and video proofs (these need server-side conversion), side-by-side version compare, range requests (the whole file is fetched), a rate limit on reviewer links, drawing tools other than pin and box, and the Smartsheet proof importer (the proof API gives proofs, versions, files and discussions, so it can be added to the migration scripts).

## Automation parity and integrations

What Smartsheet users reach for beyond cell edits: approvals, schedules, and a way to connect other tools.

- **Approval requests:** *Row panel → Approvals* (or an automation's *Request an approval* action) emails each approver a signed, expiring link (`/approve/<token>`, default 14 days, max 60), no sign-in needed. The page shows the row, takes Approve or Decline and an optional comment. **Everyone must approve; one decline settles it.** An optional status column on the sheet is kept at Pending / Approved / Declined (a restricted dropdown must have those three choices, otherwise the request is refused with a message saying so). A newer request on the same row replaces any still waiting; requests expire; the requester can cancel. The requester gets an in-app and email notification (`approval` type) when it is settled. Asking is internal-only (`sendUpdateRequest` capability); viewers can see the state.
- **Who can be asked:** every approver must already be able to view the sheet. A request naming anyone who cannot is refused when it is created (a 400 that lists those addresses), so share the sheet first. If access is removed later, that approver's emailed page shows only that the request exists, not the sheet name, message or row, and their answers are refused in the app and from the link.
- **Approval order:** a request is either *everyone at once* (the default) or *in the order listed, one at a time*. In sequence mode only the current approver can act; the next approver is emailed after each approval. Anyone else sees "It is not your turn yet".
- **In-app inbox:** the bell lists approvals waiting on you. Each one opens the approval page (Review) where you read the row and then answer. Nobody can answer blind: the first open of the page (emailed link or in-app) is recorded, and an answer is refused until it is. The sheet, row and message are shown only while you can open the sheet; the check runs on every load and on every answer.

- **Reminders and escalation:** a waiting approver is reminded every 3 days, up to 3 times. After 7 days the requester is told the request is still waiting. The job runs hourly; each reminder is claimed before sending, so a failed send uses up that reminder.
- **Scheduled automations:** the *On a schedule* trigger runs daily, weekly (chosen weekdays) or monthly (a day, or the last day) at a time in `AUTOMATION_TIMEZONE`, and acts on every row that meets the rule's conditions. An *Alert someone* action becomes **one list per person** instead of one email per row; other actions (change a cell, lock, move, request approval...) apply to each matching row. Each occurrence is claimed once in `automation_runs` (a unique `(rule, occurrence)` key), so two servers or a restart never send it twice; an occurrence missed by up to 24 hours is caught up, older ones are skipped, and occurrences before the rule was enabled are never replayed. At most 500 rows per run.
- **Approval-decided trigger:** rules can react to a settled approval (approved by everyone, declined by anyone, or either). Messages can use `{{approval}}`, `{{approver}}` and `{{approvalComment}}`. The same loop protection as other rules applies.
- **Personal API tokens** (*API access* in the top bar, HDR staff only): `gwt_...` tokens, **read** or **read and write**, 1-365 days (default 90), 20 active per person. Only a SHA-256 hash is stored and the token is shown once. Send `Authorization: Bearer gwt_...`. A token is exactly as powerful as its owner and no more: it cannot manage tokens, sharing, groups, the trash or administration, stops working when the person leaves or becomes external, and can be revoked by its owner or any system administrator. Creating and revoking are in the organisation audit log.
- **Webhooks:** tell another system a sheet changed. Needs editor access on the sheet (`manageWebhooks`, internal-only). Deliveries are batched (about 1.5 s), carry only *what* changed and *who* changed it (object, event, row and column ids, user), never cell values, and are signed: `X-GridWorks-Signature: sha256=HMAC(secret, "<X-GridWorks-Timestamp>.<body>")`. Failed deliveries retry after 30 s, 2 min, 10 min, 1 h and 6 h; a webhook that fails 10 times in a row is switched off with the reason shown. A webhook also stops if its creator loses access to the sheet. Callbacks must be `https` to a public address: loopback, private ranges and link-local/cloud-metadata addresses are refused when it is created *and* when it connects (the check is made on the resolved address, so re-pointing a hostname does not help), redirects are not followed, replies are capped and time out after 10 s. Up to 10 per sheet; *Send test* sends a ping; the last deliveries are listed.
- **Power Automate:** `GET /api/public/connector/swagger.json` is a Swagger 2.0 description to import as a custom connector (API-key auth on the `Authorization` header, value `Bearer gwt_...`). It offers *List sheets*, *List columns*, *List / Get / Add / Update / Delete row* with cells keyed by **column name** (`/api/connector/...`, forwarded to the normal API as the same caller so permissions, locked rows, formulas, history and automations all apply) and a *When a sheet changes* trigger (`POST /api/webhooks`, which answers with a `Location` for the platform to unsubscribe).
- **Code:** `packages/shared/src/{integrations,approvals,automation}.ts`; `apps/api/src/services/{apiTokens,webhooks,approvals}.ts`, `services/automation/*`, `routes/{tokens,webhooks,connector,approvals}.ts`, migrations `019_integrations.sql` and `020_approvals_schedules.sql`; web `pages/{ApiAccessPage,ApprovalPage}.tsx`, the Approvals tab in `RowPanel.tsx`, `AutomationRuleEditor.tsx`.
- **Not built:** webhook retries are in memory (a restart drops pending retries; the next change still delivers), per-token scopes narrower than read/write, token use limits, an Smartsheet-compatible webhook challenge handshake.

---

## Saved views

The **Views** menu in the sheet toolbar saves the current layout under a name: filter, sort (up to 3 keys), hidden and frozen columns, column order, grid/Gantt/card mode and, optionally, which rows are collapsed. *Save current layout as view…*, *Update view*, *Save as new view…*, *Rename…*, *Delete view*, *Set as my default*, *Copy link to view* and *Discard changes* are all in the menu; the button shows **• modified** whenever the screen differs from the active view.

- **Personal vs shared.** Any viewer can keep personal views. Shared views need editor or above; the owner or a sheet admin can change or delete a shared view, and only the owner can change whether it is shared. Another user's personal view is a 404. Each user has at most one default view per sheet (stored per user; applied on open when there is no `?view=`).
- **Deep link.** `/sheets/<id>?view=<viewId>` opens the sheet with that view applied (precedence: `?view` → your default → the view you last used). The URL follows the active view. A link to a view you cannot see shows a notice.
- **Display state only.** A view stores no data and grants nothing: every endpoint requires access to the sheet, views are scoped to one sheet, and saving rejects column ids from other sheets. Applying a view never writes sheet settings; column layout is held in the browser (`gridworks.viewcols.*`) while a view is open, and filter/sort reuse the existing localStorage keys, so the Filter menu and Sort dialog keep working and simply mark the view modified. *Move left/right (this view)* in a column header menu reorders columns for the open view only.
- **Deleted columns.** Stored views are never rewritten when a column is deleted. When applied, references to missing columns are skipped (with a notice), and they never count as a modification.
- **Code:** `packages/shared/src/views.ts` (validate, reconcile, diff), `apps/api/src/routes/views.ts`, migration `009_views.sql` (`sheet_views`, `sheet_view_defaults`), web `components/ViewsMenu.tsx` and `views/useSheetViews.ts`.

## Automations

Smartsheet-style rules: **trigger → conditions → actions**, per sheet, managed from the **Automation** button in the sheet toolbar (internal editors and above).

- **Triggers:** row added / changed / added or changed, with column conditions that can use previous → new transitions (*changes*, *changes to*, *changes from*, *changes to one of*), or a **date reached** (N days before/after a date column, at a time of day in `AUTOMATION_TIMEZONE`). Date triggers fire once per row and date: runs are claimed in `automation_runs` (unique on rule, row and trigger key), so restarts never double-fire.
- **Actions:** alert (templated subject and message with `{{Column name}}`, recipients from contact columns or fixed addresses), request an update, change/clear cells, record a date or user, move or copy a row (within the sheet or to another sheet where the rule owner can edit), lock/unlock a row. Locked rows reject edits, deletes and moves from non-admins.
- **Identity:** a rule runs as the person who last defined or enabled it, and access is re-checked on every run.
- **Safety:** changes made by automations carry an origin marker, chains stop at depth 5 and a rule never re-enters itself in one chain. Failures never affect the user's own request; they are recorded in the rule's run history. Rules with unfinished parts can be saved but not enabled.
- **Code:** model and evaluator in `packages/shared/src/automation.ts`; engine, actions, scheduler and store in `apps/api/src/services/automation/`; routes in `routes/automations.ts`; migration `002_automations.sql`.

### Importing Smartsheet workflows

After the importer has loaded `import_artifacts`, run `node apps/api/dist/automation-import-cli.js [--sheet <id>] [--owner <email>] [--dry-run] [--report file.json]`. It converts the captured workflow text into **disabled** rules and reports converted / partial / unconvertible counts; nothing is dropped silently. The Smartsheet UI capture has no action parameters (which cell, value, destination, message), so imported rules are drafts that list what a person must fill in. Groups of near-identical rules (for example one per operating company) are reported as routing-table candidates. The report names sheets and rules: keep it out of version control.
---

### Dependencies, scheduling and Gantt

Sheet settings → **Dependencies…** (Gantt view toolbar) enables Smartsheet-style scheduling by mapping Start, Finish, Duration, Predecessors and (optional) % Complete columns, plus a working-day calendar (weekdays and holidays). Stored in `settings.schedule`; links live in `row_dependencies` (migration `011_gantt.sql`).

- **Predecessors**: `3FS+2d`, `5SS`, `7FF-1w`, `4SF`, comma-separated, plain row numbers default to FS. Lag units `d`, `w`, `h`, `m`; negative lag = lead. Durations (`5d`, `2w`) count working days only.
- **Server-side cascade** on every write path (cell edit, bulk, add/delete/move/sort, forms, import, automations): only the affected successors are recalculated (incremental, capped at 10,000 changes), changes are audited with `via = schedule`, cycles are rejected (400, naming rows), and locked rows are not moved by a cascade unless the caller may edit locked rows (403 otherwise). Editing a dependent row's start adjusts the driving link's lag.
- **Parents** roll up start/finish/duration and duration-weighted % complete from children.
- **Gantt**: dependency arrows, drag to move or resize (cascades), baseline bars (baseline start/finish columns), critical path toggle, today line and Today button, day/week/month/quarter zoom.
- **Smartsheet converter**: `convertSmartsheetSchedule` and friends in `@gridworks/shared` translate exported predecessor, duration and project settings values.
- Limitations: cascades don't fire automations; parent rows support only FS/SS links; formula cells in schedule columns are left unmanaged; SF lag semantics and the converter's `projectSettings` field names are unconfirmed against real exports.

## Deploying to Azure

The step-by-step pilot runbook (resources, app registrations, migrations, data load, backups, smoke tests, rollback) is [`docs/DEPLOY_AZURE.md`](docs/DEPLOY_AZURE.md). The notes below are a summary.

### 1. Register the two Entra apps

**A. Workforce tenant (HDR staff)**

1. *App registrations → New*, named **GridWorks API**, single tenant.
   - *Expose an API*: set the Application ID URI (`api://<api-client-id>`) and add the scope `access_as_user`.
   - In the *Manifest*, set `"requestedAccessTokenVersion": 2` (older manifests call it `accessTokenAcceptedVersion`). This makes the token issuer `https://login.microsoftonline.com/<tenant-id>/v2.0` and the audience the API client id.
   - *Token configuration*: add the optional claims `email` and `preferred_username` (access token).
2. *App registrations → New*, named **GridWorks Web**, single tenant.
   - Platform **Single-page application**. Redirect URIs: `http://localhost:5173` and `https://<webapp>.azurewebsites.net`.
   - *API permissions*: add **GridWorks API → access_as_user** (delegated) and grant admin consent.
   - Optionally assign users or groups under *Enterprise applications → Properties → Assignment required*.
3. Settings:
   - `OIDC_WORKFORCE_ISSUER=https://login.microsoftonline.com/<tenant-id>/v2.0`
   - `OIDC_WORKFORCE_AUDIENCE=<api-client-id>`
   - `OIDC_WORKFORCE_SPA_CLIENT_ID=<web-client-id>`
   - `OIDC_WORKFORCE_AUTHORITY=https://login.microsoftonline.com/<tenant-id>`
   - `OIDC_WORKFORCE_SCOPES=api://<api-client-id>/access_as_user`

**B. Entra External ID tenant (outside collaborators)**

1. Create an **external tenant** in the Entra admin center (*Entra ID → Overview → Manage tenants → Create → External*).
2. Create a *User flow* (sign up and sign in) using **Email one-time passcode** or email + password, and collect the email address. Access is still granted only by GridWorks shares, so open sign-up gives nobody data access. You can restrict sign-up if you prefer invite-only accounts.
3. Register **GridWorks External API** in the external tenant. Expose the scope `access_as_user`, set `requestedAccessTokenVersion: 2`, and add the optional claim `email`.
4. Register **GridWorks External Web** as a SPA with the same redirect URIs. Grant it the External API scope with admin consent, then add the app to the user flow (*User flows → Applications*).
5. Settings:
   - `OIDC_EXTERNAL_ISSUER=https://<ext-tenant-id>.ciamlogin.com/<ext-tenant-id>/v2.0`
   - `OIDC_EXTERNAL_AUDIENCE=<ext-api-client-id>`
   - `OIDC_EXTERNAL_SPA_CLIENT_ID=<ext-web-client-id>`
   - `OIDC_EXTERNAL_AUTHORITY=https://<ext-subdomain>.ciamlogin.com/`
   - `OIDC_EXTERNAL_SCOPES=api://<ext-api-client-id>/access_as_user`

**C. Email (optional).** Register an app in the workforce tenant with the **Mail.Send application permission** and grant admin consent. Restrict it to the sender mailbox with an Exchange Online `New-ApplicationAccessPolicy`. Then set `EMAIL_DRIVER=graph`, `GRAPH_TENANT_ID`, `GRAPH_CLIENT_ID` and `GRAPH_SENDER`; the client secret goes in Key Vault.

### 2. Provision infrastructure

```bash
az login
az group create -n rg-gridworks-dev -l westus3
cp infra/main.parameters.example.json infra/main.parameters.json   # fill in the tenant / client ids
az deployment group create -g rg-gridworks-dev -f infra/main.bicep -p infra/main.parameters.json \
  -p postgresAdminPassword="$(openssl rand -base64 24)" updateRequestSecret="$(openssl rand -base64 48)"
```

This creates:

- An App Service plan and a Linux web app with a system-assigned managed identity.
- PostgreSQL Flexible Server 16 with a `gridworks` database.
- A storage account with an `attachments` container. The web app gets *Storage Blob Data Contributor*, and shared keys are disabled.
- Key Vault (RBAC) holding `database-url`, `update-request-secret` and optionally `graph-client-secret`. The web app gets *Key Vault Secrets User*, and its app settings use Key Vault references.
- Log Analytics and Application Insights (App Service auto-instrumentation via `ApplicationInsightsAgent_EXTENSION_VERSION=~3`).

### 3. Deploy the app

**Option A: container (recommended)**

```bash
az acr create -g rg-gridworks-dev -n <acrName> --sku Basic
az acr build -r <acrName> -t gridworks:1 .
az deployment group create … -p containerImage=<acrName>.azurecr.io/gridworks:1 containerRegistryName=<acrName>
```

**Option B: Node 20 runtime + zip deploy**

```bash
npm ci && npm run build && npm prune --omit=dev
zip -r app.zip package.json node_modules packages/shared/package.json packages/shared/dist \
  apps/api/package.json apps/api/dist apps/api/migrations apps/web/dist
az webapp deploy -g rg-gridworks-dev -n <webAppName> --src-path app.zip --type zip
```

The startup command is `node apps/api/dist/server.js`. Migrations run automatically at startup; you can also run `npm run migrate` from a pipeline.

For production:

- Leave `seedDemoData=false` (the default), set `systemAdmins`, and size up the App Service and Postgres SKUs. Keep a single instance (see Known limitations).
- Replace the `AllowAzureServices` Postgres firewall rule with VNet integration and private access.
- Add Front Door or WAF if needed.

---

## Testing

`npm test` runs Node's built-in test runner on the compiled output:

- **packages/shared:**
  - Formula engine: parsing, precedence, IF and comparisons, ROUND, dates and NETDAYS, CHILDREN/PARENT/CALCPERCENT across 3 to 7 levels, cycles and errors, rename rewriting, and a 5,000-row performance check.
  - Permission policy and external caps.
  - Hierarchy planners (insert, indent, outdent, move, renumbering, order preservation).
- **apps/api:** tests using `fastify.inject` against in-memory PGlite with the seeded demo data.
  - Permissions and 403s for externals, invitations, expiry, revocation and inheritance, plus the DB constraint.
  - Hierarchy operations via the API.
  - Formula recomputation and `#CIRCULAR`.
  - Column operations, the audit log, and the update-request token flow (tampered, expired, revoked, single-use, column scoping).
  - Summary fields, view settings, attachments, and config/auth helpers (dev-auth production guard, claim parsing, tokens).

The list above is the original core; the suites have since grown with every feature (formatting, forms, automations, cross-sheet formulas, reports, views, real-time, admin, scheduling); `npm test` is the source of truth for counts.

### Verification status

- **Verified:** build (`npm run build`), typecheck and the test suites run against in-memory PGlite and the real npm packages (Fastify, PGlite, jose, exceljs, Azure SDKs).
- **Not verified against real infrastructure:** PostgreSQL (the `pg` driver path and migrations 001-011 have not run on a real server), Entra ID / External ID token validation and the MSAL sign-in flow, Azure Blob storage (including managed identity), Microsoft Graph email, SMTP TLS, Key Vault references, the Bicep template and the Docker image. `docs/DEPLOY_AZURE.md` marks each unverified step.
- No `package-lock.json` is committed; the first `npm install` generates one. Commit it so deployments are reproducible.

---

## Deviations from the requested stack

| Requested | What was done | Why |
| --- | --- | --- |
| A virtualizer (if practical) | Built-in fixed-row-height windowing in `Grid.tsx` | Simple and dependency-free. `@tanstack/react-virtual` can be swapped in later. |
| Test runner (unspecified) | `node:test` | No extra dependency, and works on Node 20+. |
| `concurrently` | `scripts/dev.mjs` | Dependency-free process runner with prefixed output. |
| Multipart uploads | Raw `application/octet-stream` body plus `?fileName=&contentType=` | Avoids `@fastify/multipart`. Uploads stream straight from `File`. |
| `@fastify/static` / CORS | Small built-in static handler; Vite proxy in dev; same origin in prod | Fewer dependencies. |

Everything else follows the requested stack: Node 20+, Fastify, `pg` with plain SQL migrations, PGlite when `DATABASE_URL` is unset, React 18 with Vite and TanStack Table, `jose`, `@azure/storage-blob`, MSAL, Bicep and a Dockerfile.

## Known limitations / stubs

Deployment and scale:

- **Run exactly one API instance.** Real-time pub/sub (`RealtimeHub`), the Excel/CSV upload store (20 min, per process) and the form/update-request rate limiters are in-memory. Several instances need a shared pub/sub (Postgres `LISTEN/NOTIFY` or Redis), sticky sessions for imports and a shared limiter. The Bicep template pins one instance.
- **Never run against real infrastructure yet:** PostgreSQL (the `pg` pool, SSL and migrations 001-011), Entra ID / External ID token validation and MSAL sign-in, Azure Blob with managed identity, Key Vault references, the Bicep template and the Docker image. Tests use PGlite only.
- **Email:** the Graph sender (`sendMail`, client credentials) has never been tried against a tenant; the built-in SMTP client's STARTTLS/implicit TLS paths are untested against a real server. Use `console` only for testing: it logs links and answers.
- Every mutation recomputes and returns the whole sheet; fine for typical sizes, not incremental.
- No row-level security: externals see a sheet or nothing. No malware scanning of attachments (do it at the storage boundary).

Features:

- **Migrated Smartsheet content is draft-quality where Smartsheet's API gave no detail:** automations import as **disabled drafts** with the missing parameters listed; form logic conversion is partial (unmapped rules are counted, not guessed; historical submissions and published links are not imported); cross-sheet formulas whose references were lost in the export are not restored; row-bounded cross-sheet ranges import as whole columns.
- Cross-sheet formulas, reports and dashboards, @mention notifications, saved views and Gantt dependencies exist (see their sections) with the limits listed there. Examples: summary fields cannot hold formulas; comments are one flat thread per row; automations do not fire for imported rows or schedule cascades; Gantt parents support only FS/SS links.
- Not built: generated documents, digest alerts, attachment/comment triggers, font/size/alignment/number formats in conditional formatting, access-review (re-certification) workflows for external shares. Importing Smartsheet row approvals is not possible: Smartsheet's public API has no sheet-row approval endpoint (its `approvals` endpoint covers time entries and expenses only).

## Intake forms

Internal editors and above can open **Forms** from a sheet toolbar. Add columns and layout elements, configure defaults and logic, and use **Preview** before enabling **Active** in Settings. Deactivating or deleting a form disables its link; deleting a form does not delete response rows. Staff-only links require workforce authentication but do not grant sheet access. Public links accept only new rows and grant no grid or publishing rights.

- To enable Turnstile, configure both `FORM_TURNSTILE_SITE_KEY` and `FORM_TURNSTILE_SECRET`. The API also supports injecting a verifier and a rate limiter. Configure `TRUSTED_PROXY_CIDRS` only for trusted ingress. Rate limits are instance-local; use an ingress limit or shared limiter for multi-instance deployments. Redact form links in ingress logs as well as application logs.
- Uploads are private row attachments, with at most five files and 2 MiB combined (or the configured attachment cap if lower). Apply malware scanning at the storage boundary before permitting downloads in deployments that require it. Public submitters can download a copy; staff can request it by email. A form can reset for another response after submission, and copies can include a custom plain-text message. Notification email is best-effort after the row commits. Use a production email driver to avoid console-logging answers.
- Show targets start hidden; any matching Show rule reveals them unless a matching Hide rule wins. Hidden fields cannot trigger other rules. Cyclic dependencies are rejected. Multi-value responses are encoded in sheet cells as delimited text because native multi-value columns are not yet supported.

### Import captured forms

After loading sheet metadata and `import_artifacts`, build the API and run `node apps/api/dist/form-import-cli.js --dry-run` against the target database. Run without `--dry-run` to insert inactive drafts. Re-running does not replace existing forms. The CLI reports counts only, including duplicate rule captures and unresolved-rule reasons. Compare partial conversions with the source before activation. A rule needs identifiable source and target fields and typed condition values. A generic Heading or named divider without a matching captured identity, or a contact display name without an email address, is not guessed. Re-capture stable layout/column identities and contact values or map those rules manually in the builder. Historical submission counts and old share links are not imported.

The sampled captures contain text and textarea (including generic `test1` and numeric `hashmark-icon`), single- and multi-select, radio and checkbox choices, standalone checkboxes, single- and multi-contact pickers, heading/description, divider, and uploads. The four observed operators were `is`, `is not blank`, `is any of`, and `has any of`; the only observed action was `show`. The builder additionally supports Hide and AND/OR rules. Ambiguous or unavailable mappings and unsupported settings are counted, not guessed.

## Next steps

1. **Pilot deployment** following [`docs/DEPLOY_AZURE.md`](docs/DEPLOY_AZURE.md); this closes most "never run against real infrastructure" gaps.
2. **Migration rollout.** The importer (`scripts/gridworks_import.py` in the separate migration repo) produces SQL plus attachment files; run it with the CLIs described above, review automation and form drafts by hand, and replace links for the 31 published forms.
3. **Multi-instance readiness:** shared pub/sub, shared upload store and rate limiter, if one instance proves insufficient.
4. **Row-level security** (e.g. externals see only rows assigned to them), optionally backed by Postgres RLS.
5. **Delta sync:** a per-sheet change sequence, incremental formula recompute and optimistic concurrency (row versions).
6. Remaining Smartsheet parity listed under *Known limitations*, and access reviews for external shares.

## Renaming

The product name appears in `apps/web/src/config.ts` (`PRODUCT_NAME`), `apps/api/src/routes/meta.ts` (`productName`), `index.html`, the email subject lines, and the package names (`@gridworks/*`).
