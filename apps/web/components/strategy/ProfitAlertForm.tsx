'use client';

import React from 'react';
import { useTranslations } from 'next-intl';
import type { StrategyProfitAlertConfig } from '@itrade/data-manager';

import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

interface Props {
  value: StrategyProfitAlertConfig | null | undefined;
  onChange: (value: StrategyProfitAlertConfig | null) => void;
}

const FIELDS = [
  { key: 'roiUp', placeholder: '10' },
  { key: 'roiDown', placeholder: '-5' },
  { key: 'pnlUp', placeholder: '500' },
  { key: 'pnlDown', placeholder: '-200' },
] as const;

/**
 * Optional profit alert thresholds. Leaving every field empty disables alerts
 * (the API stores null). Push only — the strategy is never stopped or changed.
 */
export function ProfitAlertForm({ value, onChange }: Props) {
  const t = useTranslations('strategy.profitAlert');
  const cfg = value ?? {};

  const setField = (key: keyof StrategyProfitAlertConfig, raw: string) => {
    const next: StrategyProfitAlertConfig = { ...cfg };
    if (raw.trim() === '' || Number.isNaN(Number(raw))) delete next[key];
    else next[key] = Number(raw);
    const hasThreshold = FIELDS.some((f) => next[f.key] != null);
    onChange(hasThreshold ? next : null);
  };

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">{t('description')}</p>
      <div className="grid gap-4 sm:grid-cols-2">
        {FIELDS.map((f) => (
          <div key={f.key} className="space-y-1.5">
            <Label htmlFor={`pa-${f.key}`}>{t(`fields.${f.key}`)}</Label>
            <Input
              id={`pa-${f.key}`}
              type="number"
              step="any"
              inputMode="decimal"
              placeholder={f.placeholder}
              value={cfg[f.key] ?? ''}
              onChange={(e) => setField(f.key, e.target.value)}
            />
          </div>
        ))}
      </div>
      <div className="space-y-1.5 sm:w-1/2">
        <Label htmlFor="pa-cooldown">{t('fields.cooldownMin')}</Label>
        <Input
          id="pa-cooldown"
          type="number"
          min={0}
          placeholder="60"
          disabled={!value}
          value={cfg.cooldownMin ?? ''}
          onChange={(e) => setField('cooldownMin', e.target.value)}
        />
      </div>
      <p className="text-xs text-muted-foreground">{t('hint')}</p>
    </div>
  );
}
