// Pure decision logic for the /babysit-deps helper scripts (triage.mjs, vet.mjs, train.mjs).
//
// Everything here is side-effect free and unit-tested (__tests__/unit/deps-scripts.test.ts).
// The supply-chain rules themselves are the deps-agent's (.github/deps-agent/gate.mjs): the
// scripts evaluate them locally, and this module only maps their results onto the
// /babysit-deps policy (hard stop vs flag to investigate vs wait).

import {
  LOCK_FILES,
  NPM_BRANCH_PREFIX,
  classifyBump,
  packageName,
} from '../../../.github/deps-agent/gate.mjs';

/**
 * Rules a deps-agent record must pass for /babysit-deps to trust it in place of local checks
 * (the local-execution fence in .claude/commands/babysit-deps.md).
 */
export const FENCE_RULES = Object.freeze([
  'cooldown',
  'malware',
  'installScripts',
  'provenance',
  'publisher',
  'codeReview',
]);

// Failures /babysit-deps never resolves itself. Deliberately stricter than the gate's
// RULE_KIND (installScripts is soft there): every other failure is a flag to investigate.
const LOCAL_HARD_STOPS = new Set(['sources', 'malware', 'installScripts']);

/**
 * Whether a deps-agent decision record still describes this PR, and which fence rules it
 * did not pass. A record applies to the head it was evaluated on, or to any head that
 * introduces exactly the same versions (same lockFingerprint): a pure base update keeps it,
 * a re-resolution that pulls new versions does not.
 * @param {{headSha?: string, lockFingerprint?: string, rules?: {id: string, status: string, detail: string}[]}|null} record
 *   decoded record (record.mjs decodeRecord), already filtered to App-authored comments
 * @param {{headSha: string, fingerprint: string}} current - the PR's head and lockFingerprint()
 * @returns {{covered: boolean, failing: {id: string, status: string, detail: string}[]}}
 *   failing lists fence rules that are not 'pass' (a rule missing from the record fails)
 */
export function recordCoverage(record, { headSha, fingerprint }) {
  if (!record) return { covered: false, failing: [] };
  const covered =
    record.headSha === headSha ||
    (Boolean(record.lockFingerprint) && record.lockFingerprint === fingerprint);
  const byId = new Map((record.rules ?? []).map((r) => [r.id, r]));
  const failing = FENCE_RULES.map(
    (id) => byId.get(id) ?? { id, status: 'fail', detail: 'not in the record' },
  ).filter((r) => r.status !== 'pass');
  return { covered, failing };
}

/**
 * Classify a Dependabot PR for triage. Patch-only means every declared update is a patch
 * and no introduced version is a major jump: a patch bump can still pull a transitive major
 * (mailparser 3.15.9 brought nodemailer 10 → 11), which deserves a dossier.
 * @param {{updates: {name: string, from: string|null, to: string|null}[],
 *   changed: {name: string, from: string|null, to: string}[]}} p - declared updates and
 *   diffLockfiles().changed
 * @returns {{patchOnly: boolean, transitiveMajors: string[]}} the classification
 */
export function classifyPr({ updates, changed }) {
  const declared = new Set(updates.map((u) => `${u.name}@${u.to}`));
  const transitiveMajors = changed
    .filter(
      (c) => c.from && !declared.has(`${c.name}@${c.to}`) && classifyBump(c.from, c.to) === 'major',
    )
    .map((c) => `${c.name} ${c.from}→${c.to}`);
  const declaredPatches =
    updates.length > 0 &&
    updates.every((u) => u.from && u.to && classifyBump(u.from, u.to) === 'patch');
  return { patchOnly: declaredPatches && transitiveMajors.length === 0, transitiveMajors };
}

/**
 * Whether a PR needs a dossier worker. A patch-only PR with green CI gets the deterministic
 * checks only (vet.mjs); everything else gets a dossier.
 * @param {{patchOnly: boolean, ci: 'green'|'red'|'pending'}} p - classifyPr() result and CI state
 * @returns {boolean} true when a dossier worker should run
 */
export function needsDossier({ patchOnly, ci }) {
  return !(patchOnly && ci === 'green');
}

/**
 * Introduced versions that still need registry checks. Versions vetted before (the ledger)
 * are skipped, except packages that run an install script: the installScripts rule compares
 * their command and provenance on every version, so they are always re-fetched.
 * @param {{name: string, to: string, installScript: boolean}[]} changed - diffLockfiles().changed
 * @param {Set<string>} vetted - `name@version` specs from the ledger
 * @returns {{name: string, to: string, installScript: boolean}[]} the changes to check
 */
export function versionsToCheck(changed, vetted) {
  return changed.filter((c) => c.installScript || !vetted.has(`${c.name}@${c.to}`));
}

/**
 * Map supply-chain rule results onto the /babysit-deps policy: a failure in
 * LOCAL_HARD_STOPS is a hard stop, any other failure a flag, anything pending a wait.
 * @param {{id: string, status: string, detail: string}[]} rules - gate supplyChainRules()
 *   results, or a record's failing fence rules
 * @param {string[]} [extraHardStops] - hard stops found outside the gate (publisher moved to
 *   an unknown person, failed `npm audit signatures`)
 * @returns {{hardStops: string[], flags: string[], waiting: string[]}} each entry `rule: detail`
 */
export function supplyChainVerdict(rules, extraHardStops = []) {
  const out = { hardStops: [...extraHardStops], flags: [], waiting: [] };
  for (const r of rules) {
    const line = `${r.id}: ${r.detail}`;
    if (r.status === 'fail') (LOCAL_HARD_STOPS.has(r.id) ? out.hardStops : out.flags).push(line);
    else if (r.status === 'pending') out.waiting.push(line);
  }
  return out;
}

/**
 * The publisher hard stop, for direct and transitive versions alike: a version published by
 * a person who was not a maintainer of the version it replaces. A version carrying a
 * provenance attestation was built by CI, not uploaded by hand; its source repo is checked
 * by the provenance rule instead.
 * @param {{name: string, version: string, from: string|null, publisher: string|null,
 *   prevPublisher: string|null, prevMaintainers: string[]|null, attested: boolean}[]} facts
 *   gate registryFact() results
 * @returns {string[]} one hard stop per offending version (unknown maintainers included)
 */
export function publisherHardStops(facts) {
  return facts
    .filter((f) => f.from && f.publisher && f.publisher !== f.prevPublisher && !f.attested)
    .filter((f) => !(f.prevMaintainers ?? []).includes(f.publisher))
    .map(
      (f) =>
        `publisher: ${f.name}@${f.version} published by ${f.publisher}, not a maintainer of ${f.name}@${f.from}`,
    );
}

/**
 * Why a PR must not go through vet.mjs/train.mjs. The train runs npm (with
 * `--ignore-scripts`) on the PR's tree, pushes to it and merges it, so it only accepts
 * Dependabot npm PRs that touch the manifest and lockfile and nothing else (no planted
 * `.npmrc`, no source change riding along). Not the gate's author rule: that one demands a
 * Dependabot-signed head commit, which a PR the train already updated no longer has.
 * @param {{author: string, branch: string, files: string[]}} pr - `gh pr view` author login,
 *   head branch and changed paths
 * @returns {string[]} problems; empty when the PR is acceptable
 */
export function prShapeProblems({ author, branch, files }) {
  const problems = [];
  if (author !== 'app/dependabot') problems.push(`author ${author} is not Dependabot`);
  if (!branch.startsWith(NPM_BRANCH_PREFIX))
    problems.push(`branch ${branch} is not a Dependabot npm branch`);
  const others = files.filter((f) => !LOCK_FILES.has(f));
  if (others.length)
    problems.push(`touches files other than package.json/package-lock.json: ${others.join(', ')}`);
  return problems;
}

/**
 * How to finish merging main into a Dependabot branch. Only a lockfile conflict is
 * mechanical (take main's lockfile, then regenerate it from the merged package.json); a
 * conflict anywhere else means main changed the same declared dependency and needs a human.
 * @param {string[]} conflicted - paths git reports as unmerged
 * @returns {'clean'|'take-main-lockfile'|'abort'} the plan
 */
export function lockfileConflictPlan(conflicted) {
  if (!conflicted.length) return 'clean';
  return conflicted.every((p) => p === 'package-lock.json') ? 'take-main-lockfile' : 'abort';
}

/** True when `v` is `min` or a later release of the same major (plain x.y.z only). */
function sameMajorAtLeast(v, min) {
  const parse = (s) => /^(\d+)\.(\d+)\.(\d+)$/.exec(s)?.slice(1).map(Number) ?? null;
  const a = parse(v);
  const b = parse(min);
  if (!a || !b) return v === min;
  return a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] >= b[2]));
}

/**
 * Declared updates a regenerated lockfile no longer contains. Regenerating from main's
 * lockfile only re-applies what package.json declares, so an indirect (lockfile-only)
 * update such as a transitive minimatch bump silently disappears; the train must then not
 * push. A newer release of the same major counts as present (a declared range re-resolved
 * past Dependabot's version; vet.mjs checks it as a new version).
 * @param {{name: string, to: string}[]} updates - declared updates
 * @param {{packages?: Record<string, {name?: string, version?: string}>}} lockfile - regenerated lockfile
 * @returns {string[]} `name@version` of every declared update not found
 */
export function missingUpdates(updates, lockfile) {
  const versions = new Map();
  for (const [key, entry] of Object.entries(lockfile.packages ?? {})) {
    if (!key || !entry.version) continue;
    const name = packageName(key, entry);
    versions.set(name, [...(versions.get(name) ?? []), entry.version]);
  }
  return updates
    .filter((u) => !(versions.get(u.name) ?? []).some((v) => sameMajorAtLeast(v, u.to)))
    .map((u) => `${u.name}@${u.to}`);
}

/**
 * Append vetted specs to the ledger. Append-only: an existing entry is never rewritten or
 * dropped, so one run can never shrink what another recorded.
 * @param {Record<string, {at: string, by: string}>} ledger - current ledger
 * @param {string[]} specs - `name@version` specs that passed
 * @param {string} by - who vetted them: 'local' checks, a 'deps-agent' record, or
 *   'investigated' flags
 * @param {string} at - ISO timestamp
 * @param {string} [evidence] - what an investigation found, kept with the entry
 * @returns {Record<string, {at: string, by: string, evidence?: string}>} a new ledger object
 */
export function addToLedger(ledger, specs, by, at, evidence) {
  const next = { ...ledger };
  for (const spec of specs) next[spec] ??= { at, by, evidence };
  return next;
}
