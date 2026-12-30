#!/usr/bin/env node
// Phase A/B input for /babysit-deps: one row per open Dependabot PR.
//
//   node .claude/scripts/deps/triage.mjs [<pr>...]
//
// Read-only. For each PR: declared updates with their from/to versions, introduced lockfile
// versions, patch-only classification (transitive majors disqualify), CI state, the
// deps-agent record's outcome and whether it still matches the head, and whether the PR
// needs a dossier worker (everything except patch-only PRs with green CI).
// Prints JSON on stdout (pass `dossierPrs` to the dep-triage workflow) and a table on stderr.

import { pathToFileURL } from 'node:url';
import { classifyPr, needsDossier, recordCoverage } from './lib.mjs';
import {
  ciState,
  declaredUpdates,
  findRecord,
  isHeld,
  lockState,
  openDependabotPrs,
  prInfo,
} from './io.mjs';

/**
 * Triage rows for the given PRs (all open Dependabot PRs when none given).
 * @param {number[]} numbers - PR numbers, or [] for all
 * @returns {object[]} one row per PR
 */
export function triage(numbers) {
  const prs = numbers.length ? numbers.map(prInfo) : openDependabotPrs();
  return prs.map((pr) => {
    const { lock, fingerprint, upToDate } = lockState(pr.headRefOid);
    const updates = declaredUpdates(pr.headRefOid, lock.changed);
    const { patchOnly, transitiveMajors } = classifyPr({ updates, changed: lock.changed });
    const ci = ciState(pr.headRefOid);
    const record = findRecord(pr.number);
    const coverage = recordCoverage(record, { headSha: pr.headRefOid, fingerprint });
    return {
      number: pr.number,
      title: pr.title,
      head: pr.headRefOid,
      held: isHeld(pr),
      upToDate,
      labels: pr.labels.map((l) => l.name),
      updates,
      introduced: lock.changed.length,
      newPackages: lock.added,
      patchOnly,
      transitiveMajors,
      ci,
      needsDossier: needsDossier({ patchOnly, ci }),
      record: record
        ? {
            outcome: record.outcome,
            current: coverage.covered,
            failing: coverage.failing.map((r) => r.id),
          }
        : null,
    };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rows = triage(
    process.argv
      .slice(2)
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0),
  );
  for (const r of rows) {
    const bumps =
      r.updates.map((u) => `${u.name} ${u.from ?? '?'}→${u.to}`).join(', ') || '(no metadata)';
    const rec = r.record ? `${r.record.outcome}${r.record.current ? '' : ' (stale)'}` : 'no record';
    process.stderr.write(
      `#${r.number} ${bumps} | ${r.patchOnly ? 'patch-only' : 'needs dossier'} | CI ${r.ci} | ${r.introduced} introduced | agent: ${rec}${r.upToDate ? '' : ' | behind main'}${r.held ? ' | HELD' : ''}\n`,
    );
  }
  const dossierPrs = rows
    .filter((r) => r.needsDossier && !r.held)
    .map((r) => ({ number: r.number, title: r.title }));
  process.stdout.write(`${JSON.stringify({ rows, dossierPrs }, null, 2)}\n`);
}
