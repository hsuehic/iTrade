import { NextRequest, NextResponse } from 'next/server';
import { AccountProfitAlertEntity } from '@itrade/data-manager';

import { getSession } from '@/lib/auth';
import { getDataManager } from '@/lib/data-manager';
import { parseAccountAlert } from '@/lib/profit-alert-validation';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ id: string }> };

async function loadOwned(request: NextRequest, ctx: Ctx) {
  const session = await getSession(request);
  if (!session?.user)
    return { res: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };
  const id = parseInt((await ctx.params).id, 10);
  if (Number.isNaN(id))
    return { res: NextResponse.json({ error: 'Invalid id' }, { status: 400 }) };
  const dm = await getDataManager();
  const repo = dm.dataSource.getRepository(AccountProfitAlertEntity);
  const alert = await repo.findOne({ where: { id, userId: session.user.id } });
  if (!alert) return { res: NextResponse.json({ error: 'Not found' }, { status: 404 }) };
  return { repo, alert, dm, userId: session.user.id };
}

/** PATCH /api/account-alerts/:id — update a rule. Changing the rule re-arms it. */
export async function PATCH(request: NextRequest, ctx: Ctx) {
  const r = await loadOwned(request, ctx);
  if ('res' in r && r.res) return r.res;
  const { repo, alert, dm, userId } = r as Exclude<typeof r, { res: NextResponse }>;

  const parsed = parseAccountAlert(await request.json().catch(() => null), true);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  if (parsed.value.accountInfoId != null) {
    const accounts = await dm.getUserAccountsWithBalances(userId);
    if (!accounts.some((a) => a.id === parsed.value.accountInfoId)) {
      return NextResponse.json({ error: 'Account not found' }, { status: 404 });
    }
  }

  const changesRule = [
    'metric',
    'direction',
    'threshold',
    'window',
    'accountInfoId',
  ].some((k) => k in parsed.value);
  Object.assign(alert, parsed.value);
  if (changesRule) {
    alert.lastTriggeredPeriod = null;
    alert.lastTriggeredAt = null;
  }
  return NextResponse.json({ alert: await repo.save(alert) });
}

/** DELETE /api/account-alerts/:id */
export async function DELETE(request: NextRequest, ctx: Ctx) {
  const r = await loadOwned(request, ctx);
  if ('res' in r && r.res) return r.res;
  const { repo, alert } = r as Exclude<typeof r, { res: NextResponse }>;
  await repo.remove(alert);
  return NextResponse.json({ success: true });
}
