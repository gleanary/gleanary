import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { runMigrations } from '../../scripts/migrate-runner.mjs';
import { insertRawRow, migrationsBefore, silentLog } from './setup';

const ROOT = path.resolve(__dirname, '..', '..');
const DRIZZLE = path.join(ROOT, 'drizzle');
const MIGRATION = '0026_enrich_status_catch_up';

describe(`migration ${MIGRATION}`, () => {
  let dir: string;
  let sqlite: Database.Database;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gleanary-0026-'));
    sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
  });

  afterEach(() => {
    sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is a one-statement data migration: no schema change', () => {
    const sql = fs.readFileSync(path.join(DRIZZLE, `${MIGRATION}.sql`), 'utf-8');
    const statements = sql
      .split('--> statement-breakpoint')
      .map((chunk) => chunk.replace(/^\s*--.*$/gm, '').trim())
      .filter(Boolean);
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/^UPDATE articles SET enrich_status = 'done'/);
    expect(sql).not.toMatch(/ALTER TABLE|CREATE TABLE|CREATE INDEX|DROP/i);
  });

  it('marks articles summarized by the old routes as done and leaves every other row alone', () => {
    runMigrations(sqlite, migrationsBefore(dir, MIGRATION), { log: silentLog });
    const { id: sourceId } = sqlite
      .prepare("SELECT id FROM sources WHERE type = 'web_save'")
      .get() as { id: number };
    const article = (values: Record<string, string | number | null>) =>
      insertRawRow(sqlite, 'articles', {
        url: `https://example.com/${Math.random().toString(36).slice(2)}`,
        title: 'Legacy',
        source_id: sourceId,
        ...values,
      });

    const summarizedNone = article({ ai_summary: 'Old generated summary', enrich_status: 'none' });
    const blankNone = article({ ai_summary: '   ', enrich_status: 'none' });
    const whitespaceNone = article({ ai_summary: '\t\n \r', enrich_status: 'none' });
    const nullNone = article({ ai_summary: null, enrich_status: 'none' });
    const summarizedFailed = article({ ai_summary: 'Kept', enrich_status: 'failed' });
    const summarizedBatched = article({ ai_summary: 'Kept', enrich_status: 'batched' });
    const alreadyDone = article({ ai_summary: 'Done', enrich_status: 'done' });
    const updatedAtBefore = sqlite
      .prepare('SELECT updated_at FROM articles WHERE id = ?')
      .get(summarizedNone) as { updated_at: string };

    expect(runMigrations(sqlite, DRIZZLE, { log: silentLog }).applied).toBe(1);

    const statusOf = (id: number) =>
      (
        sqlite.prepare('SELECT enrich_status FROM articles WHERE id = ?').get(id) as {
          enrich_status: string;
        }
      ).enrich_status;
    expect(statusOf(summarizedNone)).toBe('done');
    expect(statusOf(blankNone)).toBe('none');
    expect(statusOf(whitespaceNone)).toBe('none');
    expect(statusOf(nullNone)).toBe('none');
    expect(statusOf(summarizedFailed)).toBe('failed');
    expect(statusOf(summarizedBatched)).toBe('batched');
    expect(statusOf(alreadyDone)).toBe('done');
    expect(
      sqlite.prepare('SELECT updated_at FROM articles WHERE id = ?').get(summarizedNone),
    ).toEqual(updatedAtBefore);
  });
});
