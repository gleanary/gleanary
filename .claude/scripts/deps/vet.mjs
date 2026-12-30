#!/usr/bin/env node
// Supply-chain vetting of one Dependabot PR for /babysit-deps.
//
//   node .claude/scripts/deps/vet.mjs <pr> [--no-signatures] [--resolve "<evidence>"]
//
// 1. Diffs the head's lockfile against its merge-base with main (deps-agent diffLockfiles()).
// 2. Checks only the introduced versions the local ledger has not vetted yet, with the
//    deps-agent's own registry facts and supplyChainRules(), plus the publisher-to-unknown-
//    person hard stop. When the deps-agent record was evaluated on this head, or on any head
//    introducing the same versions (lockFingerprint), its failing fence rules are added
//    (notably the LLM code review, which no local check can replace).
// 3. Always re-queries the malware feed for every introduced version (cheap, and an
//    advisory can appear after a version was vetted).
// 4. When a version not in the ledger was checked, runs `npm audit signatures` on the head
//    lockfile in a scratch directory (`npm ci --ignore-scripts`: downloads only, runs no
//    package code).
//
// Prints a JSON verdict on stdout. Exit 0 clean, 2 flags to investigate or versions still
// aging, 3 hard stop. A clean verdict records the checked versions in the ledger.
// `--resolve` records the current flags as investigated (with your evidence) for this exact
// lockfile state; it refuses while a hard stop or a wait applies.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { supplyChainRules } from '../../../.github/deps-agent/gate.mjs';
import { malwareAdvisories, registryFacts } from '../../../.github/deps-agent/cli.mjs';
import {
  addToLedger,
  publisherHardStops,
  recordCoverage,
  supplyChainVerdict,
  versionsToCheck,
} from './lib.mjs';
import {
  declaredUpdates,
  findRecord,
  loadLedger,
  lockState,
  log,
  prInfo,
  run,
  saveLedger,
  shapeProblems,
} from './io.mjs';

/**
 * `npm audit signatures` on the head's package.json + lockfile, in a scratch directory.
 * @param {Record<string, unknown>} pkg - head package.json
 * @param {Record<string, unknown>} lockfile - head package-lock.json
 * @returns {string|null} a hard-stop line, or null when every signature verified
 */
function signatureFailure(pkg, lockfile) {
  const dir = mkdtempSync(join(tmpdir(), 'deps-signatures-'));
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg));
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lockfile));
    run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], {
      cwd: dir,
    });
    run('npm', ['audit', 'signatures'], { cwd: dir });
    return null;
  } catch (err) {
    const why = String(err.stdout || err.stderr || err.message)
      .trim()
      .split('\n')
      .slice(-3)
      .join(' ');
    return `signatures: npm audit signatures failed: ${why}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Vet one PR's current head.
 * @param {number} n - PR number
 * @param {{signatures?: boolean, pr?: ReturnType<typeof prInfo>, state?: ReturnType<typeof lockState>}} [opts]
 *   signatures: false skips `npm audit signatures`; pr/state reuse what the caller (train.mjs)
 *   already fetched for this exact head
 * @returns {Promise<{pr: number, head: string, fingerprint: string, source: string,
 *   checked: string[], hardStops: string[], flags: string[], waiting: string[]}>} the verdict
 */
export async function vetPr(n, { signatures = true, pr = prInfo(n), state } = {}) {
  const problems = shapeProblems(pr);
  if (problems.length)
    throw new Error(`PR ${n} is not a plain Dependabot npm PR: ${problems.join('; ')}`);
  const head = pr.headRefOid;
  const { lock, fingerprint, pkg, lockfile } = state ?? lockState(head);
  const specs = lock.changed.map((c) => `${c.name}@${c.to}`);
  const ledger = loadLedger();
  const coverage = recordCoverage(findRecord(n), { headSha: head, fingerprint });
  const malware = malwareAdvisories(specs);
  const now = new Date();

  // Every version new to the ledger gets every local hard-stop check, record or not: the
  // agent never checks transitive publishers or signatures, and a lockfile regenerated here
  // can change `resolved` URLs without changing the versions (same lockFingerprint). The
  // lock-only rules (sources, newPackages, install scripts gained) always see the whole lock.
  const toCheck = versionsToCheck(lock.changed, new Set(Object.keys(ledger.versions)));
  const checked = toCheck.map((c) => `${c.name}@${c.to}`);
  const updates = declaredUpdates(head, lock.changed);
  const facts = await registryFacts(toCheck, new Map(updates.map((u) => [u.name, u.to])));
  const extra = publisherHardStops(facts);
  // Install-script packages are re-fetched every time; only a version new to the ledger
  // warrants downloading the whole tree for signatures.
  const unseen = checked.some((spec) => !ledger.versions[spec]);
  const sig = signatures && unseen ? signatureFailure(pkg, lockfile) : null;
  if (sig) extra.push(sig);
  const local = Object.values(supplyChainRules({ lock, registry: facts, malware, now }));
  // A matching record adds what only it has: the LLM code review and its other fence
  // failures (a cooldown it is waiting on, a provenance flag...).
  const verdict = supplyChainVerdict([...local, ...coverage.failing], extra);

  const resolved = new Set(ledger.resolved[fingerprint] ?? []);
  const flags = [...new Set(verdict.flags)].filter((f) => !resolved.has(f));
  const source = coverage.covered ? 'local checks + deps-agent record' : 'local checks';
  const result = { pr: n, head, fingerprint, source, checked, ...verdict, flags };

  if (
    checked.length &&
    !result.hardStops.length &&
    !result.flags.length &&
    !result.waiting.length
  ) {
    saveLedger({
      ...ledger,
      versions: addToLedger(ledger.versions, checked, 'local', now.toISOString()),
    });
  }
  return result;
}

/**
 * Record the current flags of a PR as investigated, for this exact lockfile state.
 * @param {Awaited<ReturnType<typeof vetPr>>} verdict - a fresh vetPr() result
 * @param {string} evidence - what the investigation found
 * @returns {void}
 */
export function resolveFlags(verdict, evidence) {
  if (verdict.hardStops.length)
    throw new Error('hard stops can never be resolved locally: escalate');
  if (verdict.waiting.length)
    throw new Error('versions are still aging or a source is down: wait, do not resolve');
  const ledger = loadLedger();
  const versions = addToLedger(
    ledger.versions,
    verdict.checked,
    'investigated',
    new Date().toISOString(),
    evidence,
  );
  const resolved = {
    ...ledger.resolved,
    [verdict.fingerprint]: [
      ...new Set([...(ledger.resolved[verdict.fingerprint] ?? []), ...verdict.flags]),
    ],
  };
  saveLedger({ versions, resolved });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { 'no-signatures': { type: 'boolean' }, resolve: { type: 'string' } },
  });
  const n = Number(positionals[0]);
  if (!Number.isInteger(n) || n <= 0) {
    process.stderr.write('usage: vet.mjs <pr> [--no-signatures] [--resolve "<evidence>"]\n');
    process.exit(64);
  }
  const verdict = await vetPr(n, { signatures: !values['no-signatures'] });
  if (values.resolve !== undefined) {
    if (!values.resolve.trim()) throw new Error('--resolve needs the evidence you found');
    resolveFlags(verdict, values.resolve);
    log(
      `PR ${n}: ${verdict.flags.length} flag(s) recorded as resolved for lockfile ${verdict.fingerprint}`,
    );
    verdict.flags = [];
  }
  process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
  process.exit(
    verdict.hardStops.length ? 3 : verdict.flags.length || verdict.waiting.length ? 2 : 0,
  );
}
