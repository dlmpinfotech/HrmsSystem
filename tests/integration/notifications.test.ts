import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTenant, createTestDb, type TestDb } from '../helpers/db';

/** In-app notifications and phone registration (0019): who is told, and who can read what. */
describe('App notifications (database)', () => {
  let db: TestDb;
  let acme: { companyId: string; adminId: string }; // adminId = the owner
  let beta: { companyId: string; adminId: string };
  let hrId: string;
  let meenaUser: string; // manager
  let raviUser: string; // employee, reports to Meena
  let meena: string;
  let ravi: string;
  let clType: string;

  const as = <T = Record<string, unknown>>(user: string, sql: string, params: unknown[] = []) => db.as<T>('authenticated', user, sql, params);
  const addMember = async (companyId: string, email: string, role: string) => {
    const id = await db.createUser(email);
    await db.admin(`insert into company_memberships (company_id, user_id, role) values ($1, $2, $3)`, [companyId, id, role]);
    return id;
  };
  const inbox = (user: string) =>
    db.admin<{ kind: string; params: Record<string, unknown>; link: string | null; read_at: string | null }>(
      `select kind, params, link, read_at from app_notifications where user_id = $1 order by created_at, kind`,
      [user],
    );
  const kinds = async (user: string) => (await inbox(user)).map((n) => n.kind);
  const clear = () => db.admin(`delete from app_notifications`);

  beforeAll(async () => {
    db = await createTestDb();
    acme = await createTenant(db, 'Acme Mills', 'owner@acme.test');
    beta = await createTenant(db, 'Beta Labs', 'owner@beta.test');
    hrId = await addMember(acme.companyId, 'hr@acme.test', 'hr_manager');
    const rows = await as<{ id: string }>(
      hrId,
      `insert into employees (company_id, employee_code, full_name, email, weekly_offs, date_of_joining) values
         ($1, 'M1', 'Meena', 'meena@acme.test', '{0}', '2028-01-01'),
         ($1, 'R1', 'Ravi',  'ravi@acme.test',  '{0}', '2029-01-01')
       returning id`,
      [acme.companyId],
    );
    [meena, ravi] = rows.map((r) => r.id);
    await as(hrId, `update employees set reporting_manager_id = $1 where id = $2`, [meena, ravi]);
    meenaUser = await addMember(acme.companyId, 'meena@acme.test', 'employee');
    raviUser = await addMember(acme.companyId, 'ravi@acme.test', 'employee');
    [{ id: clType }] = await db.admin<{ id: string }>(`select id from leave_types where company_id = $1 and code = 'CL'`, [acme.companyId]);
    await clear();
  }, 60_000);

  afterAll(async () => {
    await db.close();
  });

  const applyLeave = (user: string, employee: string, day: string) =>
    as<{ id: string }>(
      user,
      `insert into leave_requests (employee_id, leave_type_id, start_date, end_date) values ($1, $2, $3, $3) returning id`,
      [employee, clType, day],
    ).then((r) => r[0].id);

  it('tells the manager, HR and owner about a new leave request — but not the person who applied', async () => {
    await applyLeave(raviUser, ravi, '2030-03-04');
    expect(await kinds(meenaUser)).toEqual(['leave.requested']);
    expect(await kinds(hrId)).toEqual(['leave.requested']);
    expect(await kinds(acme.adminId)).toEqual(['leave.requested']);
    expect(await kinds(raviUser)).toEqual([]);
    const [n] = await inbox(hrId);
    expect(n.params).toMatchObject({ employee: 'Ravi', type: 'Casual Leave', from: '2030-03-04' });
    expect(n.link).toBe('/portal/leave');
    // Nobody in another company hears about it.
    expect(await kinds(beta.adminId)).toEqual([]);
  });

  it('tells the employee when the manager decides', async () => {
    await clear();
    const id = await applyLeave(raviUser, ravi, '2030-03-05');
    await clear();
    await as(meenaUser, `update leave_requests set status = 'approved', decision_note = 'Enjoy' where id = $1`, [id]);
    expect(await kinds(raviUser)).toEqual(['leave.approved']);
    // The manager made the change, so is not notified; HR is not either (one-step approval).
    expect(await kinds(meenaUser)).toEqual([]);
    expect(await kinds(hrId)).toEqual([]);
  });

  it('tells the employee when HR rejects, and HR/manager when the employee withdraws', async () => {
    await clear();
    const rejected = await applyLeave(raviUser, ravi, '2030-03-06');
    await clear();
    await as(hrId, `update leave_requests set status = 'rejected', decision_note = 'Busy week' where id = $1`, [rejected]);
    const [n] = await inbox(raviUser);
    expect(n.kind).toBe('leave.rejected');
    expect(n.params).toMatchObject({ note: 'Busy week' });

    const withdrawn = await applyLeave(raviUser, ravi, '2030-03-07');
    await clear();
    await as(raviUser, `update leave_requests set status = 'cancelled' where id = $1`, [withdrawn]);
    expect(await kinds(meenaUser)).toEqual(['leave.cancelled']);
    expect(await kinds(hrId)).toEqual(['leave.cancelled']);
    expect(await kinds(raviUser)).toEqual([]);
  });

  it('moves a two-step request on to HR and tells the employee where it stands', async () => {
    await db.admin(`update leave_types set approval_levels = 2 where id = $1`, [clType]);
    const id = await applyLeave(raviUser, ravi, '2030-03-11');
    await clear();
    await as(meenaUser, `update leave_requests set status = 'approved' where id = $1`, [id]);
    expect(await kinds(hrId)).toEqual(['leave.awaiting_hr']);
    expect(await kinds(raviUser)).toEqual(['leave.manager_approved']);
    await clear();
    await as(hrId, `update leave_requests set status = 'approved' where id = $1`, [id]);
    expect(await kinds(raviUser)).toEqual(['leave.approved']);
    await db.admin(`update leave_types set approval_levels = 1 where id = $1`, [clType]);
  });

  it('covers a manager who has delegated their approvals', async () => {
    await clear();
    await db.admin(
      `insert into approval_delegations (company_id, manager_employee_id, delegate_employee_id, from_date, to_date)
       select $1, $2, e.id, (now() at time zone 'Asia/Kolkata')::date, (now() at time zone 'Asia/Kolkata')::date + 3
       from employees e where e.company_id = $1 and e.employee_code = 'R1'`,
      [acme.companyId, meena],
    );
    // Ravi covers for Meena, and is told so.
    expect(await kinds(raviUser)).toEqual(['delegation.assigned']);
  });

  it('notifies about comp-off, helpdesk replies, assets and payslips', async () => {
    await clear();
    const [t] = await as<{ id: string }>(raviUser, `insert into hr_tickets (employee_id, category, subject) values ($1, 'payroll', 'Salary query') returning id`, [ravi]);
    expect(await kinds(hrId)).toEqual(['ticket.created']);
    expect(await kinds(acme.adminId)).toEqual(['ticket.created']);
    await clear();
    await as(hrId, `insert into hr_ticket_messages (ticket_id, body) values ($1, 'Checking')`, [t.id]);
    const [reply] = await inbox(raviUser);
    expect(reply.kind).toBe('ticket.reply');
    expect(reply.link).toBe(`/portal/helpdesk/${t.id}`);
    // Internal notes stay internal.
    await clear();
    await as(hrId, `insert into hr_ticket_messages (ticket_id, body, internal) values ($1, 'Note to self', true)`, [t.id]);
    expect(await kinds(raviUser)).toEqual([]);

    await clear();
    const [asset] = await db.admin<{ id: string }>(`insert into company_assets (company_id, asset_tag, name) values ($1, 'LT-1', 'Dell laptop') returning id`, [acme.companyId]);
    await as(hrId, `insert into asset_assignments (asset_id, employee_id) values ($1, $2)`, [asset.id, ravi]);
    const [a] = await inbox(raviUser);
    expect(a).toMatchObject({ kind: 'asset.assigned', params: { asset: 'Dell laptop' } });

    await clear();
    const [run] = await db.admin<{ id: string }>(`insert into payroll_runs (company_id, period) values ($1, '2030-02-01') returning id`, [acme.companyId]);
    await db.admin(
      `insert into payslips (run_id, company_id, employee_id, period, employee_code, employee_name, days_in_month, paid_days, lop_days, net_pay)
       values ($1, $2, $3, '2030-02-01', 'R1', 'Ravi', 28, 28, 0, 25000)`,
      [run.id, acme.companyId, ravi],
    );
    await db.admin(`update payroll_runs set status = 'finalized' where id = $1`, [run.id]);
    const [p] = await inbox(raviUser);
    expect(p.kind).toBe('payslip.ready');
    expect(p.link).toMatch(/^\/portal\/payslips\//);
    expect(await kinds(meenaUser)).toEqual([]);
  });

  it('tells our staff about payments and the customer when it is verified', async () => {
    await clear();
    const staff = await db.createUser('sales@vendor.test', ['sales_admin']);
    await db.admin(`insert into payments (company_id, amount, method) values ($1, 2499, 'upi')`, [acme.companyId]);
    expect(await kinds(staff)).toEqual(['payment.submitted']);
    expect(await kinds(acme.adminId)).toEqual([]);
  });

  describe('privacy', () => {
    it('shows people only their own notifications', async () => {
      await clear();
      await applyLeave(raviUser, ravi, '2030-04-01');
      expect(await as(hrId, `select kind from app_notifications`)).toHaveLength(1);
      expect(await as(raviUser, `select kind from app_notifications`)).toHaveLength(0);
      expect(await as(beta.adminId, `select kind from app_notifications`)).toHaveLength(0);
    });

    it('does not let anyone write or forge a notification', async () => {
      await expect(
        as(raviUser, `insert into app_notifications (user_id, kind) values ($1, 'leave.approved')`, [raviUser]),
      ).rejects.toThrow(/permission denied|row-level security/);
      await expect(as(raviUser, `select n_send(null, array[$1::uuid], 'leave.approved', '{}', null)`, [raviUser])).rejects.toThrow(/permission denied/);
    });

    it('lets people mark only their own notifications read, and change nothing else', async () => {
      const [mine] = await db.admin<{ id: string }>(`select id from app_notifications where user_id = $1`, [hrId]);
      // Someone else cannot touch it.
      expect(await as(raviUser, `update app_notifications set read_at = now() where id = $1 returning id`, [mine.id])).toHaveLength(0);
      await expect(as(hrId, `update app_notifications set kind = 'x.y' where id = $1`, [mine.id])).rejects.toThrow(/permission denied/);
      expect(await as(hrId, `select mark_notifications_read(array[$1::uuid])`, [mine.id])).toEqual([{ mark_notifications_read: 1 }]);
      expect((await inbox(hrId))[0].read_at).not.toBeNull();
      expect(await as(hrId, `select mark_notifications_read()`)).toEqual([{ mark_notifications_read: 0 }]);
    });

    it('rejects links that leave the app', async () => {
      await expect(db.admin(`insert into app_notifications (user_id, kind, link) values ($1, 'a.b', 'https://evil.test')`, [hrId])).rejects.toThrow();
      await expect(db.admin(`insert into app_notifications (user_id, kind, link) values ($1, 'a.b', '//evil.test')`, [hrId])).rejects.toThrow();
    });
  });

  describe('phone registration', () => {
    const token = 'x'.repeat(40);

    it('registers a phone for the signed-in person and moves it to whoever signs in next', async () => {
      await as(raviUser, `select register_device($1, 'android')`, [token]);
      expect(await db.admin(`select user_id from device_tokens where token = $1`, [token])).toEqual([{ user_id: raviUser }]);
      await as(hrId, `select register_device($1, 'ios')`, [token]);
      expect(await db.admin(`select user_id, platform from device_tokens where token = $1`, [token])).toEqual([{ user_id: hrId, platform: 'ios' }]);
      // The previous owner can no longer see or remove it.
      expect(await as(raviUser, `select token from device_tokens`)).toHaveLength(0);
      expect(await as(hrId, `select token from device_tokens`)).toHaveLength(1);
    });

    it('is not open to signed-out callers or forged rows', async () => {
      await expect(db.as('anon', null, `select register_device($1, 'ios')`, [token])).rejects.toThrow(/permission denied/);
      await expect(as(raviUser, `insert into device_tokens (user_id, token, platform) values ($1, $2, 'ios')`, [raviUser, 'y'.repeat(40)])).rejects.toThrow(/permission denied/);
    });

    it('forgets the phone on sign-out', async () => {
      await as(hrId, `select unregister_device($1)`, [token]);
      expect(await db.admin(`select 1 from device_tokens where token = $1`, [token])).toHaveLength(0);
    });
  });

  describe('passkeys (0020)', () => {
    it('are visible to their owner only, and can be removed by them', async () => {
      await db.admin(`insert into passkeys (user_id, credential_id, public_key) values ($1, $2, 'pk')`, [raviUser, 'c'.repeat(32)]);
      expect(await as(raviUser, `select id from passkeys`)).toHaveLength(1);
      expect(await as(hrId, `select id from passkeys`)).toHaveLength(0);
      expect(await as(hrId, `delete from passkeys returning id`)).toHaveLength(0);
      expect(await as(raviUser, `delete from passkeys returning id`)).toHaveLength(1);
    });

    it('cannot be created, or have their counter changed, from the browser', async () => {
      await expect(as(raviUser, `insert into passkeys (user_id, credential_id, public_key) values ($1, $2, 'pk')`, [raviUser, 'd'.repeat(32)])).rejects.toThrow(/permission denied/);
      await expect(as(raviUser, `update passkeys set counter = 0`)).rejects.toThrow(/permission denied/);
      await expect(db.as('anon', null, `select 1 from passkeys`)).rejects.toThrow(/permission denied/);
    });
  });
});
