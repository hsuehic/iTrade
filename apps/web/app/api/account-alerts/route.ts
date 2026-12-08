import { NextRequest, NextResponse } from 'next/server';
import { AccountProfitAlertEntity } from '@itrade/data-manager';

import { getSession } from '@/lib/auth';
import { getDataManager } from '@/lib/data-manager';
import { parseAccountAlert } from '@/lib/profit-alert-validation';

export const dynamic = 'force-dynamic';

const MAX_RULES_PER_USER = 50;

/** GET /api/account-alerts — list the current user's account profit alert rules. */
export async function GET(request: NextRequest) {
  const session = await getSession(request);
  if (!session?.user)
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const dm = await getDataManager();
  const repo = dm.dataSource.getRepository(AccountProfitAlertEntity);
  const alerts = await repo.find({
    where: { userId: session.user.id },
    order: { id: 'ASC' },
  });
  return NextResponse.json({ alerts });
}

/** POST /api/account-alerts — create a rule. window defaults to "month" (UTC). */
export async function POST(request: NextRequest) {
  const session = await getSession(request);
  if (!session?.user)
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const parsed = parseAccountAlert(await request.json().catch(() => null));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  const dm = await getDataManager();
  const repo = dm.dataSource.getRepository(AccountProfitAlertEntity);
  if ((await repo.count({ where: { userId: session.user.id } })) >= MAX_RULES_PER_USER) {
    return NextResponse.json({ error: 'Too many alert rules' }, { status: 400 });
  }

  const accountInfoId = parsed.value.accountInfoId ?? null;
  if (accountInfoId !== null) {
    const accounts = await dm.getUserAccountsWithBalances(session.user.id);
    if (!accounts.some((a) => a.id === accountInfoId)) {
      return NextResponse.json({ error: 'Account not found' }, { status: 404 });
    }
  }

  const alert = await repo.save(
    repo.create({ ...parsed.value, accountInfoId, userId: session.user.id }),
  );
  return NextResponse.json({ alert }, { status: 201 });
}
