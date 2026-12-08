'use client';

import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';

type Metric = 'roi' | 'pnl';
type Direction = 'up' | 'down';
type Window = 'day' | 'month' | 'year';

interface AlertRule {
  id: number;
  accountInfoId: number | null;
  metric: Metric;
  direction: Direction;
  threshold: number;
  window: Window;
  enabled: boolean;
  cooldownMin?: number | null;
}

export interface AlertAccount {
  id: number;
  exchange: string;
}

/** Account profit alerts: ROI % or absolute PnL over a UTC day/month/year window. */
export function AccountAlertsCard({ accounts }: { accounts: AlertAccount[] }) {
  const t = useTranslations('accounts.alerts');
  const [rules, setRules] = useState<AlertRule[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const [metric, setMetric] = useState<Metric>('roi');
  const [direction, setDirection] = useState<Direction>('up');
  const [threshold, setThreshold] = useState('');
  const [window_, setWindow] = useState<Window>('month'); // default: month
  const [account, setAccount] = useState<string>('all');
  const [cooldown, setCooldown] = useState(''); // empty => once per period

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/account-alerts', { cache: 'no-store' });
      if (!res.ok) throw new Error();
      setRules((await res.json()).alerts as AlertRule[]);
    } catch {
      toast.error(t('errors.load'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const add = async () => {
    const n = Number(threshold);
    if (threshold.trim() === '' || !Number.isFinite(n)) {
      toast.error(t('errors.threshold'));
      return;
    }
    setSaving(true);
    try {
      const res = await fetch('/api/account-alerts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          metric,
          direction,
          threshold: n,
          window: window_,
          accountInfoId: account === 'all' ? null : Number(account),
          cooldownMin: cooldown.trim() === '' ? null : Number(cooldown),
        }),
      });
      if (!res.ok) throw new Error((await res.json()).error);
      setThreshold('');
      setCooldown('');
      await load();
    } catch (e) {
      toast.error(e instanceof Error && e.message ? e.message : t('errors.save'));
    } finally {
      setSaving(false);
    }
  };

  const toggle = async (rule: AlertRule, enabled: boolean) => {
    setRules((rs) => rs.map((r) => (r.id === rule.id ? { ...r, enabled } : r)));
    const res = await fetch(`/api/account-alerts/${rule.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    if (!res.ok) {
      toast.error(t('errors.save'));
      void load();
    }
  };

  const remove = async (rule: AlertRule) => {
    const res = await fetch(`/api/account-alerts/${rule.id}`, { method: 'DELETE' });
    if (!res.ok) toast.error(t('errors.save'));
    void load();
  };

  const describe = (r: AlertRule) => {
    const who = r.accountInfoId
      ? (accounts.find((a) => a.id === r.accountInfoId)?.exchange ??
        `#${r.accountInfoId}`)
      : t('allAccounts');
    const value = r.metric === 'roi' ? `${r.threshold}%` : String(r.threshold);
    const repeat = r.cooldownMin ? ` · ${t('repeatEvery', { min: r.cooldownMin })}` : '';
    return `${who} · ${t(`window.${r.window}`)} · ${t(`metric.${r.metric}`)} ${t(
      `direction.${r.direction}`,
    )} ${value}${repeat}`;
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('title')}</CardTitle>
        <CardDescription>{t('description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-7">
          <div className="space-y-1.5">
            <Label>{t('fields.account')}</Label>
            <Select value={account} onValueChange={setAccount}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t('allAccounts')}</SelectItem>
                {accounts.map((a) => (
                  <SelectItem key={a.id} value={String(a.id)}>
                    {a.exchange}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>{t('fields.window')}</Label>
            <Select value={window_} onValueChange={(v) => setWindow(v as Window)}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="day">{t('window.day')}</SelectItem>
                <SelectItem value="month">{t('window.month')}</SelectItem>
                <SelectItem value="year">{t('window.year')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>{t('fields.metric')}</Label>
            <Select value={metric} onValueChange={(v) => setMetric(v as Metric)}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="roi">{t('metric.roi')}</SelectItem>
                <SelectItem value="pnl">{t('metric.pnl')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>{t('fields.direction')}</Label>
            <Select value={direction} onValueChange={(v) => setDirection(v as Direction)}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="up">{t('direction.up')}</SelectItem>
                <SelectItem value="down">{t('direction.down')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>
              {t('fields.threshold')} {metric === 'roi' ? '(%)' : ''}
            </Label>
            <Input
              type="number"
              step="any"
              placeholder={metric === 'roi' ? '5' : '500'}
              value={threshold}
              onChange={(e) => setThreshold(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label>{t('fields.cooldownMin')}</Label>
            <Input
              type="number"
              min={0}
              placeholder={t('cooldownPlaceholder')}
              value={cooldown}
              onChange={(e) => setCooldown(e.target.value)}
            />
          </div>
          <div className="flex items-end">
            <Button onClick={add} disabled={saving} className="w-full">
              {t('add')}
            </Button>
          </div>
        </div>

        {loading ? null : rules.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('empty')}</p>
        ) : (
          <ul className="divide-y rounded-md border">
            {rules.map((r) => (
              <li key={r.id} className="flex items-center justify-between gap-3 p-3">
                <span className="text-sm">{describe(r)}</span>
                <div className="flex items-center gap-3">
                  <Switch
                    checked={r.enabled}
                    onCheckedChange={(v) => void toggle(r, v)}
                    aria-label={t('enabled')}
                  />
                  <Button variant="outline" size="sm" onClick={() => void remove(r)}>
                    {t('delete')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <p className="text-xs text-muted-foreground">{t('hint')}</p>
      </CardContent>
    </Card>
  );
}
