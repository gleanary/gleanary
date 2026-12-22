-- Custom SQL migration file, put your code below! --
-- Between the Session 3 deploy and the Session 4–6 deploy, the old Generate button
-- (POST /api/ai/summarize) still wrote ai_summary without touching enrich_status, so
-- those articles stayed 'none'. Repeat migration 0025's backfill for them, or the auto
-- sweep would re-enrich them (a paid call) and overwrite the summary the user generated.
-- See docs/modules/article-enrichment.md §11, "Status catch-up migration (Session 4)".
-- Blank means only spaces, tabs, LF and CR, as hasSummarySql() in src/lib/enrichment.ts.
UPDATE articles SET enrich_status = 'done'
  WHERE ai_summary IS NOT NULL AND trim(ai_summary, char(32, 9, 10, 13)) != ''
    AND enrich_status = 'none';
