import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTenant, createTestDb, type TestDb } from '../helpers/db';

/** supabase/scripts/delete_tenant_by_email.sql removes one tenant completely and nothing else. */
describe('delete tenant by email script', () => {
  let db: TestDb;
  let acme: { companyId: string; adminId: string };
  let beta: { companyId: string; adminId: string };
  let staffId: string;
  let empUserId: string;

  const script = (email: string) =>
    readFileSync(path.resolve(process.cwd(), 'supabase/scripts/delete_tenant_by_email.sql'), 'utf8').replaceAll(
      'owner@example.com',
      email,
    );
  const count = async (sql: string, params: unknown[] = []) => Number((await db.admin<{ n: number }>(sql, params))[0].n);

  beforeAll(async () => {
    db = await createTestDb();
    acme = await createTenant(db, 'Acme Textiles', 'owner@acme.test');
    beta = await createTenant(db, 'Beta Hospital', 'owner@beta.test');

    // A platform staff member who is also in Acme must survive.
    staffId = await db.createUser('sales@platform.test', ['sales_admin']);
    await db.admin(`insert into company_memberships (company_id, user_id) values ($1, $2)`, [acme.companyId, staffId]);

    // An employee with a login, a leave request (leave_types is ON DELETE RESTRICT) and a file.
    empUserId = await db.createUser('priya@acme.test');
    const [emp] = await db.admin<{ id: string }>(
      `insert into employees (company_id, employee_code, full_name, email, user_id) values ($1, 'E1', 'Priya R', 'priya@acme.test', $2) returning id`,
      [acme.companyId, empUserId],
    );
    await db.admin(
      `insert into leave_requests (company_id, employee_id, leave_type_id, start_date, end_date, days)
       select $1, $2, id, current_date, current_date, 1 from leave_types where company_id = $1 limit 1`,
      [acme.companyId, emp.id],
    );
    await db.admin(`insert into storage.buckets (id, name) values ('employee-documents', 'employee-documents') on conflict do nothing`);
    await db.admin(`insert into storage.objects (bucket_id, name) values ('employee-documents', $1)`, [`${acme.companyId}/${emp.id}/pan.pdf`]);
    await db.admin(
      `insert into leads (company_name, contact_person, phone, email, converted_company_id) values ('Acme Textiles', 'Owner', '9876500000', 'owner@acme.test', $1)`,
      [acme.companyId],
    );
  });

  afterAll(async () => db?.close());

  it('removes the tenant, its users and CRM rows, and leaves others alone', async () => {
    expect(await count(`select count(*) n from leave_requests where company_id = $1`, [acme.companyId])).toBe(1);

    const preview = await db.pg.query(script('Owner@Acme.test').split('-- ── STEP 2')[0]);
    expect(JSON.stringify(preview.rows)).toContain('Acme Textiles');

    await db.pg.exec(script('Owner@Acme.test'));

    expect(await count(`select count(*) n from companies where id = $1`, [acme.companyId])).toBe(0);
    expect(await count(`select count(*) n from employees where company_id = $1`, [acme.companyId])).toBe(0);
    expect(await count(`select count(*) n from subscriptions where company_id = $1`, [acme.companyId])).toBe(0);
    expect(await count(`select count(*) n from leads where email = 'owner@acme.test'`)).toBe(0);
    expect(await count(`select count(*) n from auth.users where id in ($1, $2)`, [acme.adminId, empUserId])).toBe(0);
    expect(await count(`select count(*) n from audit_logs where company_id = $1`, [acme.companyId])).toBe(0);

    // Untouched: the staff login and the other tenant.
    expect(await count(`select count(*) n from auth.users where id = $1`, [staffId])).toBe(1);
    expect(await count(`select count(*) n from companies where id = $1`, [beta.companyId])).toBe(1);
    expect(await count(`select count(*) n from auth.users where id = $1`, [beta.adminId])).toBe(1);
  });

  it('refuses an unknown email', async () => {
    await expect(db.pg.exec('--' + script('nobody@nowhere.test').split('-- ── STEP 2')[1])).rejects.toThrow(/Nothing found/);
  });
});
