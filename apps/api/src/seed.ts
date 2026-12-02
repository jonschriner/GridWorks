import { randomUUID } from 'node:crypto';
import { num, toJson, type Db, type Queryable } from './db/index.js';
import { createSheetRecord } from './routes/workspaces.js';

export const SEED_USERS = [
  { email: 'jon.developer@hdrinc.com', name: 'Jon Developer', type: 'internal' },
  { email: 'pat.manager@hdrinc.com', name: 'Pat Manager', type: 'internal' },
  { email: 'sam.scheduler@hdrinc.com', name: 'Sam Scheduler', type: 'internal' },
  { email: 'alex.partner@fraserhealth.ca', name: 'Alex Partner (Fraser Health)', type: 'external' },
  { email: 'casey.reviewer@brwncald.com', name: 'Casey Reviewer (Brown and Caldwell)', type: 'external' },
] as const;

const JON = 'jon.developer@hdrinc.com';
const PAT = 'pat.manager@hdrinc.com';
const SAM = 'sam.scheduler@hdrinc.com';
const ALEX = 'alex.partner@fraserhealth.ca';
const CASEY = 'casey.reviewer@brwncald.com';

export async function isEmpty(db: Queryable): Promise<boolean> {
  const r = await db.query<{ n: unknown }>('SELECT COUNT(*) AS n FROM workspaces');
  return num(r[0]?.n) === 0;
}

interface RowSpec {
  cells: Record<string, string | number | boolean | null>;
  children?: RowSpec[];
}

async function insertTree(q: Queryable, sheetId: string, colIds: Record<string, string>, specs: RowSpec[], parentId: string | null, by: string) {
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i];
    const id = randomUUID();
    const cells: Record<string, unknown> = {};
    for (const [name, v] of Object.entries(s.cells)) {
      if (v === null || v === undefined) continue;
      const cid = colIds[name];
      if (!cid) throw new Error(`seed: unknown column ${name}`);
      cells[cid] = v;
    }
    const now = new Date().toISOString();
    await q.query(
      'INSERT INTO sheet_rows (id, sheet_id, parent_id, sort_order, cells, created_by, created_at, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $6, $7)',
      [id, sheetId, parentId, (i + 1) * 1024, toJson(cells), by, now],
    );
    if (s.children?.length) await insertTree(q, sheetId, colIds, s.children, id, by);
  }
}

/** Rollup formulas used on every parent row (Smartsheet-style cell formulas). */
const ROLLUP = {
  Start: '=MIN(CHILDREN())',
  End: '=MAX(CHILDREN())',
  '% Complete': '=CALCPERCENT(CHILDREN(), CHILDREN([Duration]))',
};

const leaf = (
  name: string,
  start: string,
  end: string,
  pct: number,
  status: string,
  who: string,
  cost: number,
  qty: number,
  extra: Record<string, string | number | boolean> = {},
): RowSpec => ({
  cells: { 'Task Name': name, Start: start, End: end, '% Complete': pct, Status: status, 'Assigned To': who, Cost: cost, Qty: qty, ...extra },
});
const parent = (name: string, children: RowSpec[], extra: Record<string, string | number | boolean> = {}): RowSpec => ({
  cells: { 'Task Name': name, ...ROLLUP, ...extra },
  children,
});

export async function seedDemo(db: Db): Promise<{ workspaceId: string; scheduleSheetId: string; trackerSheetId: string }> {
  return db.tx(async (q) => {
    const now = new Date().toISOString();
    const in90 = new Date(Date.now() + 90 * 86_400_000).toISOString();
    for (const u of SEED_USERS) {
      await q.query(
        'INSERT INTO users (id, email, display_name, user_type, issuer, created_at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (email) DO NOTHING',
        [randomUUID(), u.email, u.name, u.type, 'seed', now],
      );
    }

    const workspaceId = randomUUID();
    await q.query('INSERT INTO workspaces (id, name, created_by, created_at) VALUES ($1, $2, $3, $4)', [workspaceId, 'Demo – DEC Schedule', JON, now]);
    const wsShare = (email: string, role: string) =>
      q.query(`INSERT INTO shares (id, workspace_id, email, role, user_type, invited_by, created_at, expires_at) VALUES ($1, $2, $3, $4, 'internal', $5, $6, $7)`, [
        randomUUID(),
        workspaceId,
        email,
        role,
        JON,
        now,
        email === JON ? null : in90,
      ]);
    await wsShare(JON, 'owner');
    await wsShare(PAT, 'admin');
    await wsShare(SAM, 'editor');

    /* ----------------------------- schedule sheet ---------------------------- */
    const scheduleCols = [
      { name: 'Task Name', type: 'text', isPrimary: true, width: 300 },
      { name: 'Status', type: 'dropdown', options: { choices: ['Not Started', 'In Progress', 'Complete', 'Blocked'] }, width: 120 },
      { name: 'Assigned To', type: 'contact', width: 200 },
      { name: 'Start', type: 'date', width: 115 },
      { name: 'End', type: 'date', width: 115 },
      { name: 'Duration', type: 'formula', formula: 'NETDAYS([Start], [End])', options: { format: 'number' }, width: 100 },
      { name: '% Complete', type: 'percent', width: 125 },
      { name: 'Cost', type: 'number', options: { currency: true }, width: 105 },
      { name: 'Qty', type: 'number', width: 70 },
      { name: 'Total Cost', type: 'formula', formula: 'IF(COUNT(CHILDREN()) > 0, SUM(CHILDREN()), IF(ISBLANK([Cost]), "", [Cost] * [Qty]))', options: { format: 'currency' }, width: 130 },
      { name: 'Health', type: 'formula', formula: 'IF(ISBLANK([End]), "", IF([% Complete] >= 1, "Done", IF([End] < TODAY(), "Late", IF([At Risk], "At Risk", "On Track"))))', options: { format: 'text' }, width: 100 },
      { name: 'At Risk', type: 'checkbox', width: 80 },
      { name: 'Notes', type: 'text', width: 220 },
    ];
    const schedule = await createSheetRecord(q, { workspaceId, name: 'DEC Project Schedule', ownerEmail: JON, columns: scheduleCols });
    const sc: Record<string, string> = Object.fromEntries(scheduleCols.map((c, i) => [c.name, schedule.columnIds[i]]));

    const tree: RowSpec[] = [
      parent('Phase 1 – Pre-Design', [
        leaf('Project kickoff & charter', '2026-01-05', '2026-01-09', 1, 'Complete', JON, 1500, 1),
        parent('Site assessment', [
          leaf('Survey existing conditions', '2026-01-12', '2026-01-23', 1, 'Complete', ALEX, 120, 40),
          leaf('Geotechnical investigation', '2026-01-19', '2026-02-06', 0.8, 'In Progress', SAM, 8500, 1),
          leaf('Environmental review', '2026-01-26', '2026-02-13', 0.5, 'In Progress', PAT, 95, 60),
        ]),
        leaf('Functional programming workshops', '2026-02-02', '2026-02-20', 0.6, 'In Progress', ALEX, 140, 36, { Notes: 'Clinical leads from Fraser Health attend' }),
      ]),
      parent('Phase 2 – Design', [
        parent('Schematic design', [
          leaf('Architectural SD package', '2026-02-23', '2026-03-27', 0.25, 'In Progress', PAT, 140, 160),
          leaf('MEP narratives', '2026-03-02', '2026-03-27', 0.1, 'In Progress', SAM, 130, 80),
          leaf('Class C cost estimate', '2026-03-23', '2026-04-03', 0, 'Not Started', JON, 110, 40),
        ]),
        parent('Design development', [
          leaf('Structural DD', '2026-04-06', '2026-05-29', 0, 'Not Started', SAM, 150, 200),
          leaf('Clinical equipment planning', '2026-04-13', '2026-05-22', 0, 'Not Started', ALEX, 120, 60, { 'At Risk': true, Notes: 'Vendor list outstanding' }),
          leaf('Client DD review', '2026-05-25', '2026-06-05', 0, 'Not Started', CASEY, 0, 0),
        ]),
        leaf('Permit submission', '2026-06-08', '2026-06-19', 0, 'Not Started', JON, 2500, 1),
      ]),
      parent('Phase 3 – Construction', [
        parent('Procurement', [
          leaf('Bid package issue', '2026-06-22', '2026-07-17', 0, 'Not Started', PAT, 125, 80),
          leaf('Contractor selection', '2026-07-20', '2026-08-14', 0, 'Blocked', JON, 125, 40, { 'At Risk': true }),
        ]),
        leaf('Construction administration', '2026-08-17', '2026-12-18', 0, 'Not Started', SAM, 165, 600),
        leaf('Substantial completion', '2026-12-18', '2026-12-18', 0, 'Not Started', PAT, 0, 0, { Notes: 'Milestone' }),
      ]),
    ];
    await insertTree(q, schedule.sheetId, sc, tree, null, JON);
    await q.query('UPDATE sheets SET settings = $2::jsonb WHERE id = $1', [
      schedule.sheetId,
      toJson({ gantt: { startColumnId: sc['Start'], endColumnId: sc['End'] }, card: { groupColumnId: sc['Status'] } }),
    ]);

    // Outside collaborators: one external editor, one external viewer (both expire in 90 days).
    for (const [email, role] of [
      [ALEX, 'editor'],
      [CASEY, 'viewer'],
    ] as const) {
      await q.query(`INSERT INTO shares (id, sheet_id, email, role, user_type, invited_by, created_at, expires_at) VALUES ($1, $2, $3, $4, 'external', $5, $6, $7)`, [
        randomUUID(),
        schedule.sheetId,
        email,
        role,
        JON,
        now,
        in90,
      ]);
    }

    const summary: [string, string, unknown, object?][] = [
      ['Project Manager', 'contact', JON],
      ['Client', 'text', 'Fraser Health'],
      ['Contract Value', 'number', 1250000, { currency: true }],
      ['Current Phase', 'dropdown', 'Design', { choices: ['Pre-Design', 'Design', 'Construction', 'Closeout'] }],
      ['Next Milestone', 'date', '2026-06-19'],
      ['Schedule Approved', 'checkbox', true],
    ];
    for (let i = 0; i < summary.length; i++) {
      const [name, type, value, options] = summary[i];
      await q.query('INSERT INTO summary_fields (id, sheet_id, name, type, options, value, position) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)', [
        randomUUID(),
        schedule.sheetId,
        name,
        type,
        toJson(options ?? {}),
        toJson(value),
        (i + 1) * 1024,
      ]);
    }

    const rowByName = async (name: string) =>
      (await q.query<{ id: string; cells: unknown }>('SELECT id, cells FROM sheet_rows WHERE sheet_id = $1', [schedule.sheetId])).find((r) => {
        const cells = typeof r.cells === 'string' ? JSON.parse(r.cells) : r.cells;
        return (cells as Record<string, unknown>)[sc['Task Name']] === name;
      })!.id;
    const comments: [string, string, string][] = [
      ['Geotechnical investigation', ALEX, 'Boring logs for BH-3 and BH-4 will be uploaded by Friday.'],
      ['Geotechnical investigation', SAM, 'Thanks Alex — I will update the % complete once they land.'],
      ['Clinical equipment planning', JON, 'Waiting on the vendor list from the client before we can start.'],
    ];
    for (const [rowName, who, text] of comments) {
      await q.query('INSERT INTO comments (id, sheet_id, row_id, author_email, body, created_at) VALUES ($1, $2, $3, $4, $5, $6)', [
        randomUUID(),
        schedule.sheetId,
        await rowByName(rowName),
        who,
        text,
        new Date().toISOString(),
      ]);
    }

    /* ----------------------------- tracker sheet ----------------------------- */
    const trackerCols = [
      { name: 'Issue', type: 'text', isPrimary: true, width: 300 },
      { name: 'Status', type: 'dropdown', options: { choices: ['Open', 'In Progress', 'Resolved'] }, width: 120 },
      { name: 'Priority', type: 'dropdown', options: { choices: ['High', 'Medium', 'Low'] }, width: 100 },
      { name: 'Owner', type: 'contact', width: 200 },
      { name: 'Due', type: 'date', width: 115 },
      { name: 'Resolved', type: 'checkbox', width: 90 },
    ];
    const tracker = await createSheetRecord(q, { workspaceId, name: 'RFI & Issue Tracker', ownerEmail: PAT, columns: trackerCols });
    const tc: Record<string, string> = Object.fromEntries(trackerCols.map((c, i) => [c.name, tracker.columnIds[i]]));
    const issues: RowSpec[] = [
      { cells: { Issue: 'RFI-001 Confirm ceiling heights in imaging suite', Status: 'Resolved', Priority: 'High', Owner: PAT, Due: '2026-02-10', Resolved: true } },
      { cells: { Issue: 'RFI-002 Generator location conflicts with parking', Status: 'In Progress', Priority: 'High', Owner: SAM, Due: '2026-03-06' } },
      { cells: { Issue: 'RFI-003 Medical gas outlet count per bay', Status: 'Open', Priority: 'Medium', Owner: JON, Due: '2026-03-20' } },
      { cells: { Issue: 'Issue: Survey control points disturbed', Status: 'Open', Priority: 'Low', Owner: SAM, Due: '2026-04-01' } },
      { cells: { Issue: 'Issue: Hazmat report pending for Wing B', Status: 'In Progress', Priority: 'Medium', Owner: PAT, Due: '2026-03-13' } },
    ];
    await insertTree(q, tracker.sheetId, tc, issues, null, PAT);
    await q.query('UPDATE sheets SET settings = $2::jsonb WHERE id = $1', [tracker.sheetId, toJson({ card: { groupColumnId: tc['Status'] } })]);

    return { workspaceId, scheduleSheetId: schedule.sheetId, trackerSheetId: tracker.sheetId };
  });
}
