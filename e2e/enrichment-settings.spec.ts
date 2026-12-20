import { test, expect, type Page } from '@playwright/test';

/**
 * Settings → Integrations → "Article enrichment" card (docs/modules/article-enrichment.md
 * §6.2): the status line reads the real `GET /api/ai/enrich/status`; the backfill dialog's
 * route is stubbed in the browser, so no batch is ever submitted by this spec.
 */

async function openEnrichmentCard(page: Page) {
  await page.goto('/settings?tab=integrations');
  const toggle = page.getByRole('button', { name: /Article enrichment/ });
  await expect(toggle).toBeVisible({ timeout: 10_000 });
  // Sections start expanded; re-open it if a previous visit left it collapsed
  if (!(await page.getByTestId('enrich-status-line').isVisible())) await toggle.click();
  await expect(page.getByTestId('enrich-status-line')).toBeVisible();
}

test.describe('Enrichment settings card', () => {
  test('shows the defaults, the per-source table and the live status line', async ({ page }) => {
    await openEnrichmentCard(page);

    await expect(page.getByTestId('setting-enrich_default_model')).toBeVisible();
    await expect(page.getByTestId('setting-enrich_language')).toBeVisible();
    for (const type of ['web_save', 'rss_feed', 'newsletter', 'readwise', 'upload']) {
      await expect(page.getByTestId(`setting-enrich_mode_${type}`)).toBeVisible();
      await expect(page.getByTestId(`setting-enrich_model_${type}`)).toBeVisible();
    }
    await expect(page.getByTestId('enrich-cost-hint')).toContainText(
      /\$\d+\.\d\d–\$\d+\.\d\d per maximum-size document/,
    );
    await expect(page.getByTestId('enrich-status-line')).toHaveText(
      /^\d+ running · \d+ queued · \d+ waiting for batch · \d+ batch(es)? in progress( · \d+ failed)?$/,
    );
  });

  test('the backfill dialog dry-runs first, then confirms with dryRun: false', async ({ page }) => {
    const bodies: Array<Record<string, unknown>> = [];
    await page.route('**/api/ai/enrich/backfill', async (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      bodies.push(body);
      await route.fulfill({
        json: {
          articleCount: 12,
          estimatedCostUsd: { min: 0.1, max: 0.5 },
          submittedBatches: body.dryRun ? 0 : 1,
        },
      });
    });
    await openEnrichmentCard(page);

    await page.getByRole('button', { name: 'Enrich existing articles…' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Confirm' })).toHaveCount(0);

    await dialog.getByLabel('All articles with content').check();
    await dialog.getByRole('checkbox', { name: 'Uploads' }).click();
    await dialog.getByRole('button', { name: 'Estimate' }).click();

    await expect(dialog.getByTestId('enrich-backfill-estimate')).toHaveText(
      '12 articles · about $0.10–$0.50 at the batch rate',
    );
    expect(bodies).toEqual([
      {
        scope: 'all',
        sourceTypes: ['web_save', 'rss_feed', 'newsletter', 'readwise'],
        dryRun: true,
      },
    ]);

    await dialog.getByRole('button', { name: 'Confirm' }).click();

    await expect(dialog.getByTestId('enrich-backfill-result')).toHaveText(
      'Submitted 1 batch for 12 articles.',
    );
    expect(bodies[1]).toEqual({
      scope: 'all',
      sourceTypes: ['web_save', 'rss_feed', 'newsletter', 'readwise'],
      dryRun: false,
    });
  });
});
