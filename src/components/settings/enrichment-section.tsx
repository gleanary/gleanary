'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import type { SettingEntry } from '@/components/settings/settings-page';
import {
  ENRICH_BATCH_MAX_AGE_DAYS_LIMIT,
  ENRICH_OUTPUT_TOKENS_ESTIMATE,
  estimateEnrichInputTokens,
} from '@/lib/enrichment-core';
import { ANTHROPIC_MODELS, ENRICH_MODEL_IDS } from '@/lib/models';
import { SETTINGS_SCHEMA } from '@/lib/settings-schema';
import {
  ENRICH_BACKFILL_SCOPES,
  ENRICH_MODES,
  ENRICH_POLICY_SOURCE_TYPES,
  type EnrichBackfillResponse,
  type EnrichBackfillScope,
  type EnrichMode,
  type EnrichPolicySourceType,
  type EnrichStatusResponse,
  type SettingKey,
} from '@/types';

interface EnrichmentSectionProps {
  /** The settings page's map: a missing or null value means "use the schema default". */
  settings: Record<string, Pick<SettingEntry, 'value'> | undefined>;
  /** Saves one setting (the page debounces and validates through PATCH /api/settings). */
  onChange: (key: string, value: string) => void;
}

const SOURCE_LABELS: Record<EnrichPolicySourceType, string> = {
  web_save: 'Web saves',
  rss_feed: 'RSS feeds',
  newsletter: 'Newsletters',
  readwise: 'Readwise',
  upload: 'Uploads',
};

const MODE_LABELS: Record<EnrichMode, string> = {
  auto: 'Auto',
  lazy: 'When opened',
  batch: 'Batch',
};

const SCOPE_LABELS: Record<EnrichBackfillScope, string> = {
  missing: 'Articles without a summary',
  legacy: 'Articles summarized before enrichment',
  all: 'All articles with content',
};

const LANGUAGE_PRESETS = [
  { value: 'en', label: 'English' },
  { value: 'fr', label: 'Français' },
] as const;

const SELECT_CLASS = 'border-input bg-background h-8 rounded-md border px-2 text-sm';

/** The input's `min`; the page updates `settings` per keystroke, so smaller drafts are partial. */
const MAX_INPUT_TOKENS_MIN = 10_000;
const COST_HINT_DEBOUNCE_MS = 300;

const modelName = (apiId: string) => ANTHROPIC_MODELS.find((m) => m.id === apiId)?.name ?? apiId;

/** Formats a dollar range with two decimals. */
const usdRange = (min: number, max: number) => `$${min.toFixed(2)}–$${max.toFixed(2)}`;

const batches = (n: number) => `${n} ${n === 1 ? 'batch' : 'batches'}`;

/** The status line of §6.2 from the counts of `GET /api/ai/enrich/status`. */
function formatStatusLine(status: EnrichStatusResponse): string {
  const inProgress = status.batches.filter((b) => b.status === 'in_progress').length;
  const parts = [
    `${status.queue.running} running`,
    `${status.queue.queued} queued`,
    `${status.waitingForBatch} waiting for batch`,
    `${batches(inProgress)} in progress`,
  ];
  if (status.failed > 0) parts.push(`${status.failed} failed`);
  return parts.join(' · ');
}

function ModelOptions({ inherit }: { inherit?: boolean }) {
  return (
    <>
      {inherit && <option value="">Default</option>}
      {ENRICH_MODEL_IDS.map((id) => (
        <option key={id} value={id}>
          {modelName(id)}
        </option>
      ))}
    </>
  );
}

function Labeled({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1 text-sm font-medium">
      {label}
      {children}
    </label>
  );
}

/**
 * Settings → Integrations → "Article enrichment" card (docs/modules/article-enrichment.md
 * §6.2): the default model and summary language, the per-source policy table, the batch
 * thresholds, the input budget with its cost hint, the live status line and the backfill
 * dialog. Setting values are saved through `onChange`; the status, the cost hint and the
 * backfill go through their own routes.
 * @param props.settings - The settings map of the page
 * @param props.onChange - Saves one setting
 * @returns The card
 */
export function EnrichmentSection({ settings, onChange }: EnrichmentSectionProps) {
  const value = (key: SettingKey) =>
    settings[key]?.value ?? SETTINGS_SCHEMA[key].defaultValue ?? '';

  const defaultModel = value('enrich_default_model');
  const language = value('enrich_language');
  const maxInputTokens = Number(value('enrich_max_input_tokens'));

  // --- Summary language: presets, or Other… with a free two-letter code ---
  const isPreset = LANGUAGE_PRESETS.some((p) => p.value === language);
  const [otherSelected, setOtherSelected] = useState(!isPreset);
  const [codeDraft, setCodeDraft] = useState(isPreset ? '' : language);
  // `!isPreset` also covers a non-preset code that arrives after mount (settings load async)
  const showCodeInput = otherSelected || !isPreset;

  // --- Cost hint: a maximum-size document on the default model (pricing.ts via the route) ---
  const [costHint, setCostHint] = useState<string | null>(null);
  const latestEstimateRef = useRef(0);
  useEffect(() => {
    if (!Number.isFinite(maxInputTokens) || maxInputTokens < MAX_INPUT_TOKENS_MIN) return;
    const id = ++latestEstimateRef.current;
    const params = new URLSearchParams({
      model: defaultModel,
      maxInputTokens: String(
        estimateEnrichInputTokens(Number.MAX_SAFE_INTEGER, defaultModel, maxInputTokens),
      ),
      minOutputTokens: String(ENRICH_OUTPUT_TOKENS_ESTIMATE.min),
      maxOutputTokens: String(ENRICH_OUTPUT_TOKENS_ESTIMATE.max),
      maxWebSearches: '0',
    });
    // Debounced: one request per pause in typing, not one per digit
    const timer = setTimeout(async () => {
      const res = await fetch(`/api/usage/estimate?${params}`).catch(() => null);
      if (!res?.ok || id !== latestEstimateRef.current) return;
      const { minUsd, maxUsd } = (await res.json()) as { minUsd: number; maxUsd: number };
      setCostHint(
        `≈ ${usdRange(minUsd, maxUsd)} per maximum-size document on ${modelName(defaultModel)}`,
      );
    }, COST_HINT_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [defaultModel, maxInputTokens]);

  // --- Status line ---
  const [statusLine, setStatusLine] = useState('Loading status…');
  const refreshStatus = useCallback(async () => {
    const res = await fetch('/api/ai/enrich/status').catch(() => null);
    if (!res?.ok) {
      setStatusLine('Status unavailable');
      return;
    }
    setStatusLine(formatStatusLine((await res.json()) as EnrichStatusResponse));
  }, []);
  useEffect(() => {
    // Async IIFE: the setState calls all run after an await, which the
    // react-hooks/set-state-in-effect rule can't see through a direct useCallback call.
    (async () => {
      await refreshStatus();
    })();
  }, [refreshStatus]);

  return (
    <div className="space-y-6">
      <div className="grid gap-4 sm:grid-cols-2">
        <Labeled label="Default model">
          <select
            value={defaultModel}
            onChange={(e) => onChange('enrich_default_model', e.target.value)}
            className={SELECT_CLASS}
            data-testid="setting-enrich_default_model"
          >
            <ModelOptions />
          </select>
        </Labeled>
        <Labeled label="Summary language">
          <div className="flex gap-2">
            <select
              value={showCodeInput ? 'other' : language}
              onChange={(e) => {
                if (e.target.value === 'other') {
                  setOtherSelected(true);
                  return;
                }
                setOtherSelected(false);
                setCodeDraft('');
                onChange('enrich_language', e.target.value);
              }}
              className={`${SELECT_CLASS} flex-1`}
              data-testid="setting-enrich_language"
            >
              {LANGUAGE_PRESETS.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.label}
                </option>
              ))}
              <option value="other">Other…</option>
            </select>
            {showCodeInput && (
              <Input
                value={codeDraft}
                onChange={(e) => {
                  const code = e.target.value;
                  setCodeDraft(code);
                  if (/^[a-z]{2}$/.test(code)) onChange('enrich_language', code);
                }}
                placeholder="de"
                maxLength={2}
                aria-label="Language code"
                className="h-8 w-16"
                data-testid="setting-enrich_language_code"
              />
            )}
          </div>
          <span className="text-muted-foreground text-xs font-normal">
            Two-letter ISO 639-1 code. Tags and the concept index stay in English.
          </span>
        </Labeled>
      </div>

      <div className="space-y-2">
        <h3 className="text-sm font-semibold">Per source</h3>
        <table className="w-full text-sm" aria-label="Per source enrichment policy">
          <thead>
            <tr className="text-muted-foreground border-b text-left">
              <th className="pb-1 font-medium">Source</th>
              <th className="pb-1 font-medium">Mode</th>
              <th className="pb-1 font-medium">Model</th>
            </tr>
          </thead>
          <tbody>
            {ENRICH_POLICY_SOURCE_TYPES.map((type) => (
              <tr key={type} className="border-b last:border-0">
                <td className="py-1.5 pr-3">{SOURCE_LABELS[type]}</td>
                <td className="py-1.5 pr-3">
                  <select
                    value={value(`enrich_mode_${type}`)}
                    onChange={(e) => onChange(`enrich_mode_${type}`, e.target.value)}
                    className={SELECT_CLASS}
                    aria-label={`${SOURCE_LABELS[type]} mode`}
                    data-testid={`setting-enrich_mode_${type}`}
                  >
                    {ENRICH_MODES.map((mode) => (
                      <option key={mode} value={mode}>
                        {MODE_LABELS[mode]}
                      </option>
                    ))}
                  </select>
                </td>
                <td className="py-1.5">
                  <select
                    value={value(`enrich_model_${type}`)}
                    onChange={(e) => onChange(`enrich_model_${type}`, e.target.value)}
                    className={SELECT_CLASS}
                    aria-label={`${SOURCE_LABELS[type]} model`}
                    data-testid={`setting-enrich_model_${type}`}
                  >
                    <ModelOptions inherit />
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="text-muted-foreground text-xs">
          Auto enriches at ingestion, When opened waits for the reader, Batch uses the half-price
          Message Batches API.
        </p>
      </div>

      <div className="space-y-2">
        <h3 className="text-sm font-semibold">Batch</h3>
        <p className="flex flex-wrap items-center gap-2 text-sm">
          Submit when
          <Input
            type="number"
            min={1}
            max={500}
            value={value('enrich_batch_min_articles')}
            onChange={(e) => onChange('enrich_batch_min_articles', e.target.value)}
            aria-label="Minimum articles per batch"
            className="h-8 w-20"
            data-testid="setting-enrich_batch_min_articles"
          />
          articles are waiting or the oldest has waited
          <Input
            type="number"
            min={1}
            max={ENRICH_BATCH_MAX_AGE_DAYS_LIMIT}
            value={value('enrich_batch_max_age_days')}
            onChange={(e) => onChange('enrich_batch_max_age_days', e.target.value)}
            aria-label="Maximum days before a batch is submitted"
            className="h-8 w-20"
            data-testid="setting-enrich_batch_max_age_days"
          />
          day(s)
        </p>
        <Labeled label="Bulk threshold">
          <Input
            type="number"
            min={1}
            max={1000}
            value={value('enrich_bulk_threshold')}
            onChange={(e) => onChange('enrich_bulk_threshold', e.target.value)}
            className="h-8 w-24"
            data-testid="setting-enrich_bulk_threshold"
          />
          <span className="text-muted-foreground text-xs font-normal">
            A single ingestion run (one feed poll, one newsletter poll, one Readwise sync or one
            sender approval) that brings in more Auto articles than this sends them all to the batch
            path instead of the live queue.
          </span>
        </Labeled>
      </div>

      <div className="space-y-2">
        <h3 className="text-sm font-semibold">Limits</h3>
        <Labeled label="Max input tokens per article">
          <Input
            type="number"
            min={MAX_INPUT_TOKENS_MIN}
            max={500_000}
            step={1_000}
            value={value('enrich_max_input_tokens')}
            onChange={(e) => onChange('enrich_max_input_tokens', e.target.value)}
            className="h-8 w-32"
            data-testid="setting-enrich_max_input_tokens"
          />
          <span
            className="text-muted-foreground text-xs font-normal"
            data-testid="enrich-cost-hint"
          >
            {costHint && `${costHint} `}Longer documents are cut and the summary says so.
          </span>
        </Labeled>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-muted-foreground text-sm" data-testid="enrich-status-line">
          {statusLine}
        </p>
        <BackfillDialog onSubmitted={refreshStatus} />
      </div>
    </div>
  );
}

/** Scope, source types, dry-run estimate, then Confirm (§6.2 backfill). */
function BackfillDialog({ onSubmitted }: { onSubmitted: () => void }) {
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<EnrichBackfillScope>('missing');
  const [sourceTypes, setSourceTypes] = useState<EnrichPolicySourceType[]>([
    ...ENRICH_POLICY_SOURCE_TYPES,
  ]);
  const [estimate, setEstimate] = useState<EnrichBackfillResponse | null>(null);
  const [result, setResult] = useState<EnrichBackfillResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const allSources = sourceTypes.length === ENRICH_POLICY_SOURCE_TYPES.length;

  /** Any change to the selection invalidates the estimate. */
  function invalidate() {
    setEstimate(null);
    setResult(null);
    setError(null);
  }

  function reset() {
    setScope('missing');
    setSourceTypes([...ENRICH_POLICY_SOURCE_TYPES]);
    invalidate();
  }

  async function submit(dryRun: boolean) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/ai/enrich/backfill', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope,
          ...(allSources ? {} : { sourceTypes }),
          dryRun,
        }),
      });
      const data = (await res.json().catch(() => null)) as
        EnrichBackfillResponse | { error?: string } | null;
      if (!res.ok || !data || !('articleCount' in data)) {
        throw new Error((data as { error?: string } | null)?.error ?? `Failed (${res.status})`);
      }
      if (dryRun) {
        setEstimate(data);
      } else {
        setResult(data);
        onSubmitted();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button
        variant="outline"
        size="sm"
        onClick={() => {
          // Reset on open, not on close: every close path then starts the next run fresh.
          reset();
          setOpen(true);
        }}
      >
        Enrich existing articles…
      </Button>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Enrich existing articles</DialogTitle>
          <DialogDescription>
            Runs through the Message Batches API at half the live price. Get an estimate first, then
            confirm.
          </DialogDescription>
        </DialogHeader>

        <fieldset className="space-y-1.5" disabled={busy || !!result}>
          <legend className="mb-1 text-sm font-medium">Scope</legend>
          {ENRICH_BACKFILL_SCOPES.map((s) => (
            <label key={s} className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="enrich-backfill-scope"
                value={s}
                checked={scope === s}
                onChange={() => {
                  setScope(s);
                  invalidate();
                }}
              />
              {SCOPE_LABELS[s]}
            </label>
          ))}
        </fieldset>

        <fieldset className="space-y-1.5" disabled={busy || !!result}>
          <legend className="mb-1 text-sm font-medium">Source types</legend>
          {ENRICH_POLICY_SOURCE_TYPES.map((type) => {
            const id = `enrich-backfill-source-${type}`;
            return (
              <div key={type} className="flex items-center gap-2 text-sm">
                <Checkbox
                  id={id}
                  checked={sourceTypes.includes(type)}
                  onCheckedChange={(checked) => {
                    setSourceTypes((prev) =>
                      checked === true
                        ? ENRICH_POLICY_SOURCE_TYPES.filter((t) => t === type || prev.includes(t))
                        : prev.filter((t) => t !== type),
                    );
                    invalidate();
                  }}
                />
                <label htmlFor={id}>{SOURCE_LABELS[type]}</label>
              </div>
            );
          })}
        </fieldset>

        {error && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}
        {estimate && !result && (
          <p className="text-sm" data-testid="enrich-backfill-estimate">
            {estimate.articleCount} articles · about{' '}
            {usdRange(estimate.estimatedCostUsd.min, estimate.estimatedCostUsd.max)} at the batch
            rate
          </p>
        )}
        {result && (
          <p className="text-sm" data-testid="enrich-backfill-result">
            Submitted {batches(result.submittedBatches)} for {result.articleCount} articles.
          </p>
        )}

        <DialogFooter>
          {result ? (
            <Button size="sm" data-testid="enrich-backfill-close" onClick={() => setOpen(false)}>
              Close
            </Button>
          ) : (
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={busy || sourceTypes.length === 0}
                onClick={() => submit(true)}
              >
                {busy && !estimate ? 'Estimating…' : 'Estimate'}
              </Button>
              {estimate && (
                <Button
                  size="sm"
                  disabled={busy || estimate.articleCount === 0}
                  onClick={() => submit(false)}
                >
                  {busy ? 'Submitting…' : 'Confirm'}
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
