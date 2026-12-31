#!/usr/bin/env node
// Supply-chain vetting of one Dependabot PR for /babysit-deps.
//
//   node .claude/scripts/deps/vet.mjs <pr> [--resolve "<evidence>"]
//
// 1. Diffs the head's lockfile against its merge-base with main (deps-agent diffLockfiles()).
// 2. Checks only the lockfile transitions (`name@from→to`) the local ledger has not vetted
//    yet, with the deps-agent's own registry facts and supplyChainRules(), plus the
//    publisher-to-unknown-person hard stop. The cooldown is local (lib.mjs localCooldown()):
//    a young version waits, except a young direct update that fixes a reviewed GitHub
//    advisory (affects the old version, not the new one); a version without a publish time is
//    a flag. When the deps-agent record was evaluated on this head, or on any head introducing
//    the same versions (lockFingerprint), its failing fence rules except cooldown are added
//    as flags (notably the LLM code review, which no local check can replace); a record that
//    does not match adds nothing.
// 3. Always re-queries the malware feed for every introduced version (cheap, and an
//    advisory can appear after a version was vetted). A feed outage is a wait.
// 4. When a transition not in the ledger was checked, runs `npm ci --ignore-scripts` and
//    `npm audit signatures --json` on the head lockfile in a scratch directory (downloads
//    only, runs no package code). Invalid or missing signatures and integrity errors are hard
//    stops; a network failure is retried once, then reported as a wait.
//
// Prints a JSON verdict on stdout. Exit 0 clean, 2 flags to investigate or versions still
// aging, 3 hard stop. A verdict clean on its own records the checked transitions in the
// ledger; one clean only because of earlier resolutions, or a held (deps:hold) PR, records
// nothing. `--resolve` records the current flags as investigated (with your evidence) for
// this exact lockfile state only; it refuses held PRs and while a hard stop or a wait applies.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { supplyChainRules } from '../../../.github/deps-agent/gate.mjs';
import { malwareAdvisories, registryFacts } from '../../../.github/deps-agent/cli.mjs';
import {
  addToLedger,
  classifySignatureRun,
  filterResolved,
  localCooldown,
  publisherHardStops,
  recordCoverage,
  resolveLedger,
  securityFixIds,
  shouldRecordTransitions,
  supplyChainVerdict,
  transitionKey,
  versionsToCheck,
  youngDirectFacts,
} from './lib.mjs';
import {
  attempt,
  declaredUpdates,
  findRecord,
  isHeld,
  loadLedger,
  lockState,
  log,
  prInfo,
  saveLedger,
  securityAdvisories,
  shapeProblems,
} from './io.mjs';

/**
 * One signature check: `npm ci --ignore-scripts`, then `npm audit signatures --json`, on the
 * head's package.json + lockfile in a scratch directory.
 * @param {Record<string, unknown>} pkg - head package.json
 * @param {Record<string, unknown>} lockfile - head package-lock.json
 * @returns {{hardStop?: string, waiting?: string}} lib.mjs classifySignatureRun() of the
 *   first step that was not clean; empty when every signature verified
 */
function signatureCheckOnce(pkg, lockfile) {
  const dir = mkdtempSync(join(tmpdir(), 'deps-signatures-'));
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg));
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lockfile));
    const ci = classifySignatureRun({
      step: 'ci',
      ...attempt('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], {
        cwd: dir,
      }),
    });
    if (ci.hardStop || ci.waiting) return ci;
    return classifySignatureRun({
      step: 'audit',
      ...attempt('npm', ['audit', 'signatures', '--json'], { cwd: dir }),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The signature check, retried once when it could not complete (registry or network down).
 * @param {Record<string, unknown>} pkg - head package.json
 * @param {Record<string, unknown>} lockfile - head package-lock.json
 * @returns {{hardStop?: string, waiting?: string}} the outcome
 */
function signatureCheck(pkg, lockfile) {
  const first = signatureCheckOnce(pkg, lockfile);
  if (!first.waiting) return first;
  log(`${first.waiting}; retrying the signature check once`);
  return signatureCheckOnce(pkg, lockfile);
}

/**
 * `name@version` -> GHSA ids fixed, for each young direct update. A failed advisory lookup
 * counts as not a security fix (the version then waits out the cooldown).
 * @param {object[]} facts - gate registryFact() results
 * @param {Date} now - evaluation time
 * @returns {Map<string, string[]>} the security fixes found
 */
function securityFixes(facts, now) {
  const fixes = new Map();
  for (const f of youngDirectFacts(facts, now)) {
    try {
      const fixed = securityFixIds(
        securityAdvisories(`${f.name}@${f.from}`),
        securityAdvisories(`${f.name}@${f.version}`),
      );
      if (fixed.length) fixes.set(`${f.name}@${f.version}`, fixed);
    } catch (err) {
      log(
        `advisory lookup failed for ${f.name}@${f.version} (not counted as a security fix): ${err.message}`,
      );
    }
  }
  return fixes;
}

/**
 * Vet one PR's current head.
 * @param {number} n - PR number
 * @param {{pr?: ReturnType<typeof prInfo>, state?: ReturnType<typeof lockState>}} [opts]
 *   pr/state reuse what the caller (train.mjs) already fetched for this exact head
 * @returns {Promise<{pr: number, head: string, fingerprint: string, source: string,
 *   held: boolean, checked: string[], hardStops: string[], flags: string[],
 *   flagKeys: string[], waiting: string[]}>} the verdict (checked: transition keys; flagKeys[i]
 *   is what `--resolve` records for flags[i])
 */
export async function vetPr(n, { pr = prInfo(n), state } = {}) {
  const problems = shapeProblems(pr);
  if (problems.length)
    throw new Error(`PR ${n} is not a Dependabot npm PR: ${problems.join('; ')}`);
  const head = pr.headRefOid;
  const held = isHeld(pr);
  const { lock, fingerprint, pkg, lockfile } = state ?? lockState(head);
  const specs = lock.changed.map((c) => `${c.name}@${c.to}`);
  const ledger = loadLedger();
  const coverage = recordCoverage(findRecord(n), { headSha: head, fingerprint });
  let malware;
  try {
    malware = malwareAdvisories(specs);
  } catch (err) {
    log(`malware feed unavailable: ${err.message}`);
    malware = null; // supplyChainRules() waits on an unavailable feed, as in cli.mjs
  }
  const now = new Date();

  // Every transition new to the ledger gets every local hard-stop check, record or not: the
  // agent never checks transitive publishers or signatures, and a lockfile regenerated here
  // can change `resolved` URLs without changing the versions (same lockFingerprint). The
  // lock-only rules (sources, newPackages, install scripts gained) always see the whole lock.
  const toCheck = versionsToCheck(lock.changed, new Set(Object.keys(ledger.transitions)));
  const checked = toCheck.map(transitionKey);
  const updates = declaredUpdates(head, lock.changed);
  const facts = await registryFacts(toCheck, new Map(updates.map((u) => [u.name, u.to])));
  const extra = publisherHardStops(facts);
  const waits = [];
  // Install-script packages are re-fetched every time; only a transition new to the ledger
  // warrants downloading the whole tree for signatures.
  if (checked.some((key) => !ledger.transitions[key])) {
    const sig = signatureCheck(pkg, lockfile);
    if (sig.hardStop) extra.push(sig.hardStop);
    if (sig.waiting) waits.push(sig.waiting);
  }
  // The gate's cooldown escalates every young direct version and tracks waiting time on the
  // PR; the local one (localCooldown) replaces it.
  const gateRules = Object.values(supplyChainRules({ lock, registry: facts, malware, now }));
  const local = [
    ...gateRules.filter((r) => r.id !== 'cooldown'),
    ...localCooldown(facts, now, securityFixes(facts, now)),
  ];
  const verdict = supplyChainVerdict([...local, ...coverage.failing], extra);
  const { flags, flagKeys, dropped } = filterResolved(verdict, ledger.resolved[fingerprint] ?? []);
  const source = coverage.covered ? 'local checks + deps-agent record' : 'local checks';
  const result = {
    pr: n,
    head,
    fingerprint,
    source,
    held,
    checked,
    hardStops: verdict.hardStops,
    flags,
    flagKeys,
    waiting: [...verdict.waiting, ...waits],
  };

  if (shouldRecordTransitions({ ...result, dropped })) {
    // Re-load: the checks above take minutes, and another vet run may have saved meanwhile.
    const fresh = loadLedger();
    saveLedger({
      ...fresh,
      transitions: addToLedger(fresh.transitions, checked, 'local', now.toISOString()),
    });
  }
  return result;
}

/**
 * Record the current flags of a PR as investigated, for this exact lockfile state only
 * (lib.mjs resolveLedger: never adds transitions, refuses held PRs, hard stops and waits).
 * The evidence goes to the log and the final report, not the ledger.
 * @param {Awaited<ReturnType<typeof vetPr>>} verdict - a fresh vetPr() result
 * @returns {void}
 */
export function resolveFlags(verdict) {
  saveLedger(resolveLedger(loadLedger(), verdict));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { resolve: { type: 'string' } },
  });
  const n = Number(positionals[0]);
  if (!Number.isInteger(n) || n <= 0) {
    process.stderr.write('usage: vet.mjs <pr> [--resolve "<evidence>"]\n');
    process.exit(64);
  }
  if (values.resolve !== undefined && !values.resolve.trim())
    throw new Error('--resolve needs the evidence you found');
  const verdict = await vetPr(n);
  if (values.resolve !== undefined) {
    resolveFlags(verdict);
    log(
      `PR ${n}: ${verdict.flags.length} flag(s) recorded as resolved for lockfile ${verdict.fingerprint}: ${values.resolve}`,
    );
    verdict.flags = [];
    verdict.flagKeys = [];
  }
  process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
  process.exit(
    verdict.hardStops.length ? 3 : verdict.flags.length || verdict.waiting.length ? 2 : 0,
  );
}
