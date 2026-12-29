# GridWorks: pilot deployment to Azure

Single runbook for a **pilot** (one environment, one app instance, tens of users). Every step marked **[UNVERIFIED]** has never been run against real Azure/Entra/Postgres; expect to fix small things and send the fixes back. Steps without the mark are local commands whose behaviour was checked against the code.

**Design constraint: run exactly one instance.** Real-time pub/sub, the import upload store and form rate limits live in process memory. The Bicep template pins the App Service plan to one worker; do not scale out.

## 0. Prerequisites

- Azure subscription with **Owner** (or Contributor + User Access Administrator) on a resource group; Azure CLI (`az`) with Bicep (`az bicep install`).
- Entra rights: create app registrations and grant admin consent in the workforce tenant (Application or Global Administrator). For outside collaborators, permission to create an Entra **External ID** (external) tenant.
- Node 20.11+ and `npm` (to build and to run the import CLIs), `psql` (PostgreSQL client), and Python 3 (to run the importer from the migration repo).
- Docker is not required: `az acr build` builds the image in Azure.
- Decide: region (`westus3` is the example; `Standard_ZRS` storage needs a region that supports it), the first system administrator's email, the internal domain(s), and the final host name (custom domain or the default `*.azurewebsites.net`).

## 1. Entra app registrations (create these before deploying) [UNVERIFIED]

Registering first gives you the client ids the deployment needs. Redirect URIs need the final site URL, so they are added in step 3.

### 1a. Workforce tenant (HDR staff). Required.

**GridWorks API** (single tenant)
1. *App registrations → New registration*; name `GridWorks API`; supported accounts: *this organizational directory only*; no redirect URI.
2. *Expose an API*: Application ID URI `api://<api-client-id>`; add scope `access_as_user` (admins and users can consent; display text "Access GridWorks").
3. *Manifest*: set `requestedAccessTokenVersion` to `2` (under `api`; older manifests: `accessTokenAcceptedVersion`). The API accepts only the v2 issuer `https://login.microsoftonline.com/<tenant-id>/v2.0` and audience = the API **client id**.
4. *Token configuration → Add optional claim → Access: `email`, `preferred_username`*. The API identifies users by the `email` / `preferred_username` / `upn` claim, so the claim must hold the user's mail address.

**GridWorks Web** (single tenant)
1. New registration; name `GridWorks Web`; no redirect URI yet.
2. *Authentication → Add a platform → Single-page application*; redirect URIs are added in step 3. Leave implicit grant off.
3. *API permissions → Add → My APIs → GridWorks API → Delegated: `access_as_user`*; **Grant admin consent**. Optionally, on the API app (*Expose an API → Authorized client applications*), add the Web client id for the scope to avoid consent prompts.
4. Optional: *Enterprise applications → GridWorks Web → Properties → Assignment required = Yes* and assign pilot users or a group.

Record: tenant id, API client id, Web client id. Resulting settings (set by Bicep parameters in step 2):

| Setting | Value |
| --- | --- |
| `OIDC_WORKFORCE_ISSUER` | `https://login.microsoftonline.com/<tenant-id>/v2.0` |
| `OIDC_WORKFORCE_AUDIENCE` | `<api-client-id>` |
| `OIDC_WORKFORCE_SPA_CLIENT_ID` | `<web-client-id>` |
| `OIDC_WORKFORCE_AUTHORITY` | `https://login.microsoftonline.com/<tenant-id>` |
| `OIDC_WORKFORCE_SCOPES` | `api://<api-client-id>/access_as_user` |

The SPA uses the MSAL redirect flow with `redirectUri = window.location.origin`, so the redirect URI must be the **bare origin** (`https://host`, no path).

### 1b. Entra External ID tenant (outside collaborators). Optional for the pilot.

Skip if no outside collaborator is in the pilot; the API then trusts only the workforce issuer. Anyone from the external tenant is classed `external` even with an `hdrinc.com` address, and has no access until shared on a sheet.

1. Create an **external** tenant (*Entra admin center → Manage tenants → Create → External*).
2. *User flows → New (sign up and sign in)*: email one-time passcode (or email + password); collect **Email Address** as an attribute.
3. In the external tenant register `GridWorks External API` (expose `access_as_user`, manifest `requestedAccessTokenVersion: 2`, optional claim `email`) and `GridWorks External Web` (SPA, delegated permission to the external API scope, admin consent). Add the Web app to the user flow (*User flows → Applications*).

| Setting | Value |
| --- | --- |
| `OIDC_EXTERNAL_ISSUER` | `https://<external-tenant-id>.ciamlogin.com/<external-tenant-id>/v2.0` |
| `OIDC_EXTERNAL_AUDIENCE` | `<external-api-client-id>` |
| `OIDC_EXTERNAL_SPA_CLIENT_ID` | `<external-web-client-id>` |
| `OIDC_EXTERNAL_AUTHORITY` | `https://<external-subdomain>.ciamlogin.com/` |
| `OIDC_EXTERNAL_SCOPES` | `api://<external-api-client-id>/access_as_user` |

If the `iss` claim of a real external token differs from `OIDC_EXTERNAL_ISSUER`, the API rejects it: fix the setting, not the code. Leave all `external*` parameters empty to disable this issuer.

### 1c. Email (optional). Pick one driver.

- **Graph** (`EMAIL_DRIVER=graph`): register an app in the workforce tenant, add the **Mail.Send application** permission, grant admin consent, create a client secret, and restrict it to the sender mailbox with an Exchange Online application access policy. Parameters: `graphTenantId`, `graphClientId`, `graphClientSecret`, `graphSender`. **[UNVERIFIED]: never tried against a tenant.**
- **SMTP** (`EMAIL_DRIVER=smtp`): `smtpHost`, `smtpPort`, `smtpSecure`, `smtpUser`, `smtpPass`, `smtpFrom`. **[UNVERIFIED]: TLS paths untested.**
- `console`: logs links and form answers to the app log. Fine for a smoke test only; recipients get no mail.

## 2. Provision resources (`infra/main.bicep`) [UNVERIFIED]

The template creates: Log Analytics + Application Insights; Storage account (`attachments` container, private, shared-key access off, 14-day blob soft delete); PostgreSQL Flexible Server 16 + `gridworks` database (public access with an "allow Azure services" rule, 7-day backups); Key Vault (RBAC) with `database-url`, `update-request-secret` and optional mail secrets; Linux App Service plan (**1 worker**) and web app with a system-assigned managed identity (roles: *Storage Blob Data Contributor*, *Key Vault Secrets User*, optional *AcrPull*), HTTPS only, FTPS off, TLS 1.2, health check `/api/health`, and diagnostic logs to Log Analytics.

The Bicep could not be compiled in the authoring environment (no CLI). Run `az bicep build -f infra/main.bicep` first and fix any complaint.

```powershell
az login
az account set --subscription <subscription-id>
az group create -n rg-gridworks-pilot -l westus3
Copy-Item infra\main.parameters.example.json infra\main.parameters.json   # fill in ids; do not commit
az bicep build -f infra\main.bicep

$pg  = [Convert]::ToBase64String([byte[]](1..24 | % { Get-Random -Max 256 }))   # or any 24+ char password
$urs = -join ((1..64) | % { '{0:x}' -f (Get-Random -Max 16) })                  # >= 32 chars
az deployment group create -g rg-gridworks-pilot -f infra\main.bicep -p infra\main.parameters.json `
  -p postgresAdminPassword=$pg updateRequestSecret=$urs
```

Keep `$pg` and `$urs` in a password manager. `UPDATE_REQUEST_SECRET` signs update-request and form links: rotating it invalidates every issued link.

Important parameters (all have defaults; see the file):

| Parameter | Becomes env var | Notes |
| --- | --- | --- |
| `systemAdmins` | `SYSTEM_ADMINS` | Comma-separated emails that are always admins. **Set it**: in oidc mode there is no default admin. More admins can be granted in the Admin Center. |
| `internalDomains` | `INTERNAL_DOMAINS` | Workforce users with these domains are internal; other domains are external. |
| `publicBaseUrl` | `PUBLIC_BASE_URL` | Empty = `https://<webapp>.azurewebsites.net`. New App Service apps may get a hashed/regional default host name (`<app>-<hash>.<region>-01.azurewebsites.net`): after deploying, check `az webapp show -g rg-gridworks-pilot -n <webapp> --query defaultHostName` and redeploy with `publicBaseUrl` if it differs. Used in all emailed links. |
| `seedDemoData` | `SEED_ON_EMPTY` | Keep `false`. `true` seeds fake demo users and sheets. |
| `operatorIp` | (PG firewall) | Your public IP, for the data load in step 5. Remove afterwards. |
| `automationTimeZone`, `automationTickSeconds` | `AUTOMATION_TIMEZONE`, `AUTOMATION_TICK_SECONDS` | Zone for date triggers; scheduler period (0 disables). |
| `maxUploadMb` | `MAX_UPLOAD_MB` | Attachment cap. |
| `emailDriver` + mail params | `EMAIL_DRIVER`, `GRAPH_*`, `SMTP_*` | Secrets go to Key Vault. |
| `containerImage`, `containerRegistryName` | (image) | Step 3, option A. |

Fixed by the template: `AUTH_MODE=oidc`, `NODE_ENV=production`, `STORAGE_DRIVER=azure`, `AZURE_STORAGE_ACCOUNT_URL`, `AZURE_STORAGE_CONTAINER=attachments`, `DATABASE_SSL=true`, `PORT=8080`. In production `AUTH_MODE=dev` is refused at startup; oidc mode refuses an `UPDATE_REQUEST_SECRET` under 32 characters.

Operational notes:
- The database URL uses the Postgres **admin login** (pilot shortcut). Before production, create a limited app role and update the `database-url` secret.
- Key Vault has purge protection: a deleted vault name stays reserved for 30 days.
- Key Vault references resolve only after the role assignment exists, which is created *after* the web app. If an app setting shows an unresolved reference, or the app fails on first start, run `az webapp restart -g rg-gridworks-pilot -n <webapp>` once. **[UNVERIFIED]**

## 3. Deploy the app

Outputs: `az deployment group show -g rg-gridworks-pilot -n main --query properties.outputs`.

**Option A: container (recommended).** The `Dockerfile` builds shared, api and web, prunes dev dependencies and ships `apps/api/dist`, `apps/api/migrations`, `apps/web/dist` and `packages/shared/dist`. No lockfile is committed, so the build runs `npm install`; commit `package-lock.json` first for reproducible images.

```powershell
az acr create -g rg-gridworks-pilot -n <acrName> --sku Basic
az acr build -r <acrName> -t gridworks:1 .
az deployment group create -g rg-gridworks-pilot -f infra\main.bicep -p infra\main.parameters.json `
  -p postgresAdminPassword=$pg updateRequestSecret=$urs containerImage=<acrName>.azurecr.io/gridworks:1 containerRegistryName=<acrName>
```

Re-running the deployment is idempotent but needs the same secrets again.

**Option B: Node 20 runtime + zip deploy.**

```bash
npm ci && npm run build && npm prune --omit=dev
zip -ry app.zip package.json node_modules packages/shared/package.json packages/shared/dist \
  apps/api/package.json apps/api/dist apps/api/migrations apps/web/dist
az webapp deploy -g rg-gridworks-pilot -n <webapp> --src-path app.zip --type zip
```

`node_modules/@gridworks/shared` is a workspace symlink; the zip must preserve it (`zip -y`), and Windows `Compress-Archive` does not. Prefer option A. **[UNVERIFIED]**

Then **add the SPA redirect URIs** (step 1): on `GridWorks Web` (and `GridWorks External Web`) add the site origin, e.g. `https://<webapp>.azurewebsites.net` (plus `http://localhost:5173` for local testing only).

### Repeat deployments without Azure Cloud Shell

Cloud Shell sessions are ephemeral; do not use them to hold the source tree, migration files, generated
parameter files, or deployment credentials. After the first infrastructure deployment, application updates
use `.github/workflows/deploy-azure.yml`.

The workflow:

1. Checks out the exact GitHub commit.
2. Runs `npm ci`, the complete test suite, and the production build.
3. Signs in with Azure OpenID Connect (no client secret).
4. Builds the container in ACR.
5. Switches the existing App Service to the immutable image digest and restarts it.
6. Waits for `/api/health` to report a healthy database and storage connection.

One-time setup:

1. Create the protected GitHub Environment `azure-gridworks` and permit deployments from `main`.
2. Create a user-assigned managed identity for GitHub. This needs no Entra app registration rights, only
   Owner on the resource group. From a workstation with the Azure CLI, run:
   ```powershell
   az login
   pwsh scripts\setup-github-oidc.ps1 `
     -GitHubRepository jonschriner/GridWorks `
     -ResourceGroup rg-gridworks-pilot-wus2
   ```
   Or do the same in the portal: create the identity `id-gridworks-github-deploy`; under
   **Federated credentials** add issuer `https://token.actions.githubusercontent.com`, audience
   `api://AzureADTokenExchange` and subject
   `repo:<owner>@<owner-id>/<repo>@<repo-id>:environment:azure-gridworks`; then under
   **Azure role assignments** grant it Contributor on the resource group. The numeric IDs are
   `owner.id` and `id` from `https://api.github.com/repos/<owner>/<repo>`.
3. Add the printed `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, and `AZURE_SUBSCRIPTION_ID` as
   **Environment secrets**.
4. Add `AZURE_RESOURCE_GROUP`, `AZURE_WEBAPP_NAME`, and `AZURE_ACR_NAME` as **Environment variables**.
5. Run **Actions → Deploy GridWorks to Azure → Run workflow**.

The workflow changes only the App Service image. It does not recreate PostgreSQL, Blob Storage, Key Vault,
application settings, or data. The repository, workflow variables, and Azure resources are the durable state;
no files need to be re-uploaded into a new terminal for each deployment.

## 4. Startup, migrations and first run

- On every start the app runs `apps/api/migrations/*.sql` in name order (`001_init` ... `011_gantt`), each in its own transaction, recorded in `schema_migrations`; applied files are skipped. There is no down-migration: **roll back by restoring the database** (step 7).
- The runner takes no lock. With one instance that is fine; never start two new versions against one database at the same time.
- A failed migration aborts startup (the container restarts and the health check fails): read the log (step 6).
- Migrations can also run without starting the app: `npm run migrate` with `DATABASE_URL` set (step 5).
- With `SEED_ON_EMPTY=false` no data is created. No admin exists in the database: **the first admin is whoever's email is in `SYSTEM_ADMINS`**. They sign in and `/admin` (Admin Center) becomes available; more admins can be granted there. A user row is created on first sign-in and matched by email to rows pre-loaded by the importer.
- Health: `GET /api/health` returns `{ok, db, storage, email}`. Expect `db: "postgres"`, `storage: "azure"`.

## 5. Load migrated data [UNVERIFIED]

The importer lives in the separate **GridWorks-Migration** repo (`scripts/gridworks_import.py`); it reads the Smartsheet export and writes SQL plus attachment files. It never touches Smartsheet or the database.

```powershell
# in the migration repo, per workspace
python scripts/gridworks_import.py --workspace-id <ws> --internal-domains hdrinc.com
# -> import_out\<ws>\001_import.sql, 002_artifacts.sql, storage\<key>..., dry_run_report.json
```

Read `dry_run_report.json` (what was down-mapped or dropped; outside shares are capped at Editor) before loading.

1. **Allow your IP.** Redeploy with `operatorIp=<your-ip>`, or `az postgres flexible-server firewall-rule create -g rg-gridworks-pilot -n <psql-name> --rule-name operator --start-ip-address <ip> --end-ip-address <ip>`. Remove it when done.
2. **Make sure the schema exists** (the SQL assumes the app's tables). Either the app has started once (step 4) or, from the GridWorks repo (built with `npm ci; npm run build`):
   ```powershell
   $env:DATABASE_URL = "postgres://gridworksadmin:<url-encoded-password>@<psql-name>.postgres.database.azure.com:5432/gridworks"
   $env:DATABASE_SSL = "true"
   npm run migrate
   ```
3. **Load the SQL** in order, per workspace. The files are idempotent upserts keyed by deterministic ids, so a re-run at cutover updates instead of duplicating (**[UNVERIFIED]** on real Postgres):
   ```powershell
   $env:PGSSLMODE = "require"
   psql "host=<psql-name>.postgres.database.azure.com dbname=gridworks user=gridworksadmin" -v ON_ERROR_STOP=1 -1 -f import_out\<ws>\001_import.sql
   psql "host=<psql-name>.postgres.database.azure.com dbname=gridworks user=gridworksadmin" -v ON_ERROR_STOP=1 -1 -f import_out\<ws>\002_artifacts.sql
   ```
   `002_artifacts.sql` creates and fills `import_artifacts` (conditional formatting, workflows, forms, ... captured from the UI), which the CLIs below read.
4. **Upload attachments to Blob.** Files under `import_out\<ws>\storage\` are named by `storage_key`, and the app uses the key as the blob name. Shared keys are disabled, so give yourself *Storage Blob Data Contributor* first:
   ```powershell
   az role assignment create --assignee <your-upn> --role "Storage Blob Data Contributor" --scope $(az storage account show -g rg-gridworks-pilot -n <storage> --query id -o tsv)
   az storage blob upload-batch --auth-mode login --account-name <storage> -d attachments -s import_out\<ws>\storage --overwrite
   ```
   Role assignments take a few minutes to apply. Spot-check by downloading one attachment through the app.
5. **Post-load CLIs.** Run from the GridWorks repo with the same `DATABASE_URL` / `DATABASE_SSL`. Each runs pending migrations first and supports `--dry-run`; do a dry run, then the real run.
   ```powershell
   node apps\api\dist\cf-import-cli.js --dry-run --details            # conditional formatting + cell formats (idempotent)
   node apps\api\dist\form-import-cli.js --dry-run                    # forms: real run inserts INACTIVE drafts; counts only
   node apps\api\dist\automation-import-cli.js --dry-run --report automation-report.json   # [--owner <email>] [--sheet <id>]
   node apps\api\dist\xref-import-cli.js --export-dir <migration-repo>\sample_export\<ws> --dry-run --report xref-report.json   # [--borrow-references]
   ```
   (`npm run cf-import -w @gridworks/api -- ...` and `npm run xref-import -w @gridworks/api -- ...` are equivalent.)
   - Automations are imported **disabled**. Each draft lists the parameters a person must fill in; review, complete and enable per sheet.
   - Forms are **inactive** drafts; partial rule conversions are counted, not guessed. Review before activating; old published links are not carried over.
   - `xref-import` needs the original export directory (it reads `crossSheetReferences`); references lost in the export are not restored.
   - Reports contain sheet names and formulas: keep them out of version control, in restricted storage.
6. Remove the operator firewall rule.

## 6. Logs and monitoring

- Application logs: Log Analytics → `AppServiceConsoleLogs` / `AppServiceHTTPLogs` (a few minutes of lag), or `az webapp log tail -g rg-gridworks-pilot -n <webapp>`.
- Application Insights is provisioned but the app has no SDK; the App Service metrics and Log Analytics tables are the useful sources. **[UNVERIFIED]**
- Form links are redacted in app logs; redact them in any ingress logs too.
- The `console` email driver writes links and form answers to the log: do not use it with real data.

## 7. Backups, restore, rollback

- **Database:** Flexible Server automated backups, 7-day point-in-time restore (geo-redundancy off). A restore creates a **new** server: `az postgres flexible-server restore -g rg-gridworks-pilot -n <new-psql> --source-server <psql-name> --restore-time <UTC-time>`, then update the `database-url` Key Vault secret (host name) and restart the web app. **[UNVERIFIED]**
- **Logical backup before every risky step** (data load, upgrade): `pg_dump "host=... dbname=gridworks user=gridworksadmin sslmode=require" -Fc -f gridworks-<date>.dump`; restore with `pg_restore --clean --if-exists -d gridworks`. Dumps hold all sheet data: keep them in restricted storage.
- **Attachments:** blob soft delete 14 days (no versioning, no replication). The database stores keys only, so database and blobs must be restored to compatible points; copy the container (AzCopy or `az storage blob copy start-batch`) before a bulk load.
- **App rollback:** deploy the previous image tag (`containerImage=<acr>/gridworks:<previous>`; keep old tags). Migrations are forward-only: an older image keeps running if the newer migrations were additive. If unsure, restore the database to a point before the deploy.
- **Roll back a data load:** restore the pre-load dump or PITR; do not try to delete by hand.

## 8. Smoke test (about 20 minutes) [UNVERIFIED]

1. `curl https://<site>/api/health` → `ok: true`, `db: postgres`, `storage: azure`.
2. Open the site as a `SYSTEM_ADMINS` user: Microsoft sign-in redirects back and you land on Home. Sign out and in again.
3. `/admin` opens (Admin Center) and *Users* lists you.
4. Create a workspace and a sheet; add rows and columns; enter a formula; refresh and check persistence.
5. Attach a file to a row; download it; confirm a blob appeared in the `attachments` container.
6. Open the same sheet as two users in two browsers: edits show up live and presence avatars appear.
7. Share the sheet with another internal user; confirm the in-app notification (and email, if a mail driver is set). `@mention` someone in a comment.
8. Import an `.xlsx` (Home → Import file) and export one (xlsx and csv).
9. Create an automation (alert on row added), add a row, check the run history; for date triggers check `AUTOMATION_TIMEZONE`.
10. Create and activate a form, submit once from a private window; check the row appears.
11. Send an update request to yourself; follow the link without signing in.
12. If External ID is configured: invite an outside email as Viewer, sign in through the external flow, confirm access to that sheet only and 403 from `/api/admin/*`.
13. After a migrated-data load: compare per-sheet row counts with the dry-run report; open a schedule with Gantt, a sheet with attachments and one with cross-sheet formulas; check shares.
14. Restart the web app; it returns healthy with nothing re-seeded or duplicated.

## 9. Pilot-user checklist

- [ ] The user is in the workforce tenant (or invited as an outside collaborator with an External ID sign-up) and in the Web app's assignment group, if assignment is required.
- [ ] They can sign in at the site URL and see their name top-right.
- [ ] They have been **shared** the pilot workspace/sheets (access comes only from shares; being in Entra grants no data).
- [ ] They know the limits: Excel formulas import as values; automations and forms were imported as drafts and may be disabled; multi-select form answers are stored as delimited text; no row-level security for outside users.
- [ ] Email notifications work, or they know to check the in-app bell.
- [ ] They have a support contact and know to report the time and URL, not the content.
- [ ] Outside users: share expiry is set; they know they can edit but not share.

## 10. Open items before production

Private networking (VNet integration + private endpoints, drop the "allow Azure services" rule), a limited database role, custom domain and certificate, Front Door/WAF, shared pub/sub and limiter for more than one instance, Graph/SMTP validation, a lockfile and CI, malware scanning for attachments, alerts on health-check failures, and a tested restore.
