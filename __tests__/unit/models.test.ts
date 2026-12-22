import { describe, it, expect } from 'vitest';
import {
  CHARS_PER_TOKEN,
  CLAUDE_PRICING,
  ANTHROPIC_MODELS,
  DEFAULT_CHAT_MODEL,
  DEFAULT_ENRICH_MODEL,
  DEFAULT_FEATURE_MODEL,
  ENRICH_MODEL_IDS,
  DRAFT_MODEL_IDS,
  DEFAULT_DRAFT_MODEL,
  DRAFT_MODELS,
  UTILITY_MODEL,
  getModelBudget,
} from '@/lib/models';
import { computeCost } from '@/lib/pricing';
import { expectActiveModel } from '../mocks/active-models';

/**
 * A model id is priced when the production cost path resolves it — computeCost
 * normalizes date-suffixed API ids and returns 0 for unknown models.
 */
function isPriced(modelId: string): boolean {
  return (
    computeCost({
      model: modelId,
      feature: 'chat',
      inputTokens: 1_000_000,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      webSearchCount: 0,
    }) > 0
  );
}

describe('CLAUDE_PRICING rate card', () => {
  it('has positive finite values for all four rates of every model', () => {
    for (const [id, pricing] of Object.entries(CLAUDE_PRICING)) {
      for (const rate of [pricing.input, pricing.output, pricing.cacheRead, pricing.cacheWrite]) {
        expect(rate, `rate for ${id}`).toBeGreaterThan(0);
        expect(Number.isFinite(rate), `rate for ${id} is finite`).toBe(true);
      }
    }
  });

  it('keeps the standard rate relationships (output > input, cacheRead < input < cacheWrite)', () => {
    for (const [id, pricing] of Object.entries(CLAUDE_PRICING)) {
      expect(pricing.output, `output vs input for ${id}`).toBeGreaterThan(pricing.input);
      expect(pricing.cacheRead, `cacheRead vs input for ${id}`).toBeLessThan(pricing.input);
      expect(pricing.cacheWrite, `cacheWrite vs input for ${id}`).toBeGreaterThan(pricing.input);
    }
  });

  it('pins the current rates for the three active models (verified June 2026)', () => {
    expect(CLAUDE_PRICING['claude-haiku-4-5']).toEqual({
      input: 1.0,
      output: 5.0,
      cacheRead: 0.1,
      cacheWrite: 1.25,
    });
    expect(CLAUDE_PRICING['claude-sonnet-4-6']).toEqual({
      input: 3.0,
      output: 15.0,
      cacheRead: 0.3,
      cacheWrite: 3.75,
    });
    expect(CLAUDE_PRICING['claude-opus-4-8']).toEqual({
      input: 5.0,
      output: 25.0,
      cacheRead: 0.5,
      cacheWrite: 6.25,
    });
  });
});

describe('model selectors', () => {
  it('every chat model is priced through the production cost path', () => {
    expect(ANTHROPIC_MODELS.length).toBeGreaterThan(0);
    for (const model of ANTHROPIC_MODELS) {
      expect(isPriced(model.id), `pricing for ${model.id}`).toBe(true);
    }
  });

  it('every draft model is priced and has matching display metadata', () => {
    expect(DRAFT_MODEL_IDS.length).toBeGreaterThan(0);
    for (const id of DRAFT_MODEL_IDS) {
      expect(isPriced(id), `pricing for ${id}`).toBe(true);
    }
    expect(DRAFT_MODELS.map((m) => m.id)).toEqual([...DRAFT_MODEL_IDS]);
  });

  it('the default and utility models are selectable and priced', () => {
    expect(ANTHROPIC_MODELS.map((m) => m.id)).toContain(DEFAULT_CHAT_MODEL);
    expect(DRAFT_MODEL_IDS).toContain(DEFAULT_DRAFT_MODEL);
    expect(ANTHROPIC_MODELS.map((m) => m.id)).toContain(UTILITY_MODEL);
    expect(isPriced(UTILITY_MODEL)).toBe(true);
  });
});

describe('DEFAULT_FEATURE_MODEL', () => {
  it('resolves to an active (selectable) registry model, not a retired historical one', () => {
    expectActiveModel(DEFAULT_FEATURE_MODEL);
  });

  it('is priced through the production cost path', () => {
    expect(isPriced(DEFAULT_FEATURE_MODEL)).toBe(true);
  });
});

describe('DEFAULT_ENRICH_MODEL and ENRICH_MODEL_IDS', () => {
  it('is Sonnet 5, active, priced and eligible for enrichment', () => {
    expect(DEFAULT_ENRICH_MODEL).toBe('claude-sonnet-5');
    expectActiveModel(DEFAULT_ENRICH_MODEL);
    expect(isPriced(DEFAULT_ENRICH_MODEL)).toBe(true);
    expect(ENRICH_MODEL_IDS).toContain(DEFAULT_ENRICH_MODEL);
  });

  it('is a separate constant from DEFAULT_FEATURE_MODEL', () => {
    expect(DEFAULT_FEATURE_MODEL).toBe('claude-sonnet-4-6');
  });

  it('keeps only chat-selectable models that accept forced tool use, by API id', () => {
    expect(ENRICH_MODEL_IDS.length).toBeGreaterThan(0);
    const chatIds = ANTHROPIC_MODELS.map((m) => m.id);
    for (const id of ENRICH_MODEL_IDS) {
      expect(chatIds, `enrich model ${id}`).toContain(id);
      expect(isPriced(id), `pricing for ${id}`).toBe(true);
    }
    expect(ENRICH_MODEL_IDS).toContain('claude-haiku-4-5-20251001');
  });

  it('exports the chars-per-token ratio used by the enrichment budget', () => {
    expect(CHARS_PER_TOKEN).toBe(4);
  });
});

describe('claude-sonnet-5 registry entry', () => {
  it('prices Sonnet 5 at its $2/$10 rate card', () => {
    expect(CLAUDE_PRICING['claude-sonnet-5']).toEqual({
      input: 2.0,
      output: 10.0,
      cacheRead: 0.2,
      cacheWrite: 2.5,
    });
  });

  it('is selectable for chat with its dateless API id', () => {
    expect(ANTHROPIC_MODELS).toContainEqual(
      expect.objectContaining({
        id: 'claude-sonnet-5',
        name: 'Sonnet 5',
        contextWindow: 1_000_000,
      }),
    );
  });

  it('is selectable for drafts with matching id and display metadata', () => {
    expect(DRAFT_MODEL_IDS).toContain('claude-sonnet-5');
    expect(DRAFT_MODELS).toContainEqual({ id: 'claude-sonnet-5', name: 'Sonnet 5' });
  });

  it('does not become the default chat or draft model', () => {
    expect(DEFAULT_CHAT_MODEL).toBe('claude-sonnet-4-6');
    expect(DEFAULT_DRAFT_MODEL).toBe('claude-sonnet-4-6');
  });

  it('is priced through the production cost path', () => {
    expect(isPriced('claude-sonnet-5')).toBe(true);
  });
});

describe('getModelBudget', () => {
  it('scales Sonnet 5 budgets to its 1M context window', () => {
    expect(getModelBudget('claude-sonnet-5')).toEqual({
      contextBudgetChars: 1_600_000,
      historyBudgetChars: 300_000,
      maxResponseTokens: 4_096,
    });
  });

  it('scales budgets to a 200k context window (Haiku, via dated API id or normalized id)', () => {
    const expected = {
      contextBudgetChars: 320_000,
      historyBudgetChars: 60_000,
      maxResponseTokens: 4_000,
    };
    expect(getModelBudget('claude-haiku-4-5-20251001')).toEqual(expected);
    expect(getModelBudget('claude-haiku-4-5')).toEqual(expected);
  });

  it('scales budgets to a 1M context window and caps the response at 4096 tokens', () => {
    expect(getModelBudget('claude-sonnet-4-6')).toEqual({
      contextBudgetChars: 1_600_000,
      historyBudgetChars: 300_000,
      maxResponseTokens: 4_096,
    });
  });

  it('falls back to the 200k window for an unrecognized model id', () => {
    expect(getModelBudget('some-unknown-model')).toEqual(getModelBudget('claude-haiku-4-5'));
  });
});
