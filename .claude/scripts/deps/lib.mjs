// Pure decision logic for the /babysit-deps helper scripts (triage.mjs, vet.mjs, train.mjs).
//
// Everything here is side-effect free and unit-tested (__tests__/unit/deps-scripts.test.ts).
// The supply-chain rules themselves are the deps-agent's (.github/deps-agent/gate.mjs): the
// scripts evaluate them locally, and this module only maps their results onto the
// /babysit-deps policy (hard stop vs flag to investigate vs wait).

import {
  DEPENDABOT_LOGIN,
  LIMITS,
  LOCK_FILES,
  NPM_BRANCH_PREFIX,
  classifyBump,
  failedChecks,
  latestCheckRuns,
  packageName,
  pendingChecks,
  waiverKey,
} from '../../../.github/deps-agent/gate.mjs';

/**
 * Fence rules read from a matching deps-agent record. A record never replaces the local
 * checks: its failing fence rules are only added as flags (notably the LLM code review, which
 * no local check can replace). Its cooldown is ignored: the local cooldown (localCooldown())
 * is evaluated at vet time, and time only helps.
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
 * a re-resolution that pulls new versions does not. A record that does not apply adds
 * nothing, and the record's cooldown is never reported (the local cooldown supersedes it).
 * @param {{headSha?: string, lockFingerprint?: string, rules?: {id: string, status: string, detail: string}[]}|null} record
 *   decoded record (record.mjs decodeRecord), already filtered to App-authored comments
 * @param {{headSha: string, fingerprint: string}} current - the PR's head and lockFingerprint()
 * @returns {{covered: boolean, failing: {id: string, status: string, detail: string}[]}}
 *   failing lists fence rules other than cooldown that are not 'pass' (a rule missing from the
 *   record fails); always empty when the record does not cover the PR
 */
export function recordCoverage(record, { headSha, fingerprint }) {
  const covered =
    Boolean(record) &&
    (record.headSha === headSha ||
      (Boolean(record.lockFingerprint) && record.lockFingerprint === fingerprint));
  if (!covered) return { covered: false, failing: [] };
  const byId = new Map((record.rules ?? []).map((r) => [r.id, r]));
  const failing = FENCE_RULES.filter((id) => id !== 'cooldown')
    .map((id) => byId.get(id) ?? { id, status: 'fail', detail: 'not in the record' })
    .filter((r) => r.status !== 'pass');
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
 * The ledger key of one lockfile change: the transition, not just the introduced version.
 * The publisher, provenance and install-script rules compare a version with the one it
 * replaces, so `x@2.0.0` vetted as an update from 1.9.0 says nothing about it replacing 1.0.0.
 * @param {{name: string, from: string|null, to: string}} c - a diffLockfiles() change
 * @returns {string} `name@from→to` (`from` empty for a package new to the lockfile)
 */
export const transitionKey = (c) => `${c.name}@${c.from ?? ''}→${c.to}`;

/**
 * Introduced versions that still need registry checks. Transitions vetted before (the
 * ledger) are skipped, except packages that run an install script: the installScripts rule
 * compares their command and provenance on every version, so they are always re-fetched.
 * @param {{name: string, from: string|null, to: string, installScript: boolean}[]} changed -
 *   diffLockfiles().changed
 * @param {Set<string>} vetted - transitionKey()s from the ledger
 * @returns {{name: string, from: string|null, to: string, installScript: boolean}[]} the
 *   changes to check
 */
export function versionsToCheck(changed, vetted) {
  return changed.filter((c) => c.installScript || !vetted.has(transitionKey(c)));
}

/** `name@version` of a registry fact. */
const label = (f) => `${f.name}@${f.version}`;
const DAY_MS = 86_400_000;
/** Whether a fact with a publish time is younger than the cooldown. */
const isYoung = (f, now) =>
  Boolean(f.publishedAt) &&
  new Date(f.publishedAt).getTime() > now.getTime() - LIMITS.cooldownDays * DAY_MS;

/**
 * Young direct updates of an existing package: the only versions a security fix can
 * fast-track, so the only ones vet.mjs looks up advisories for.
 * @template {{name: string, from: string|null, version: string, direct: boolean,
 *   publishedAt: string|null, registryError?: boolean}} F
 * @param {F[]} facts - gate registryFact() results
 * @param {Date} now - evaluation time
 * @returns {F[]} the facts to look up
 */
export function youngDirectFacts(facts, now) {
  return facts.filter((f) => f.direct && f.from && !f.registryError && isYoung(f, now));
}

/**
 * Advisories a version bump fixes: reviewed advisories affecting the old version and not the
 * new one.
 * @param {string[]} fromIds - GHSA ids affecting `name@from`
 * @param {string[]} toIds - GHSA ids affecting `name@to`
 * @returns {string[]} the fixed GHSA ids (empty: not a security fix)
 */
export function securityFixIds(fromIds, toIds) {
  const still = new Set(toIds);
  return fromIds.filter((id) => !still.has(id));
}

/**
 * The local cooldown, replacing the gate's (which escalates every young direct version and
 * counts waiting time on a PR the local scripts do not track). A version whose publish time
 * the registry did not give is a flag; a young version waits, except a young direct update
 * that fixes a reviewed advisory (Dependabot security updates skip its cooldown on purpose).
 * Versions the registry did not answer for are skipped: the gate's `registry` rule waits on them.
 * @param {{name: string, version: string, direct: boolean, publishedAt: string|null,
 *   registryError?: boolean}[]} facts - gate registryFact() results
 * @param {Date} now - evaluation time
 * @param {Map<string, string[]>} securityFixes - `name@version` of a direct update -> the GHSA
 *   ids it fixes (securityFixIds()); a failed lookup simply has no entry
 * @returns {{id: 'cooldown', kind: 'soft', status: 'pass'|'pending'|'fail', detail: string}[]}
 *   one 'fail' (no publish time) and/or one 'pending' (aging) result, or a single 'pass'; the
 *   failure and the wait are separate so resolving one can never hide the other
 */
export function localCooldown(facts, now, securityFixes) {
  const days = LIMITS.cooldownDays;
  const rule = (status, detail) => ({ id: 'cooldown', kind: 'soft', status, detail });
  const reachable = facts.filter((f) => !f.registryError);
  const fixes = (f) => (f.direct ? (securityFixes.get(label(f)) ?? []) : []);
  const unknown = reachable.filter((f) => !f.publishedAt);
  const young = reachable.filter((f) => isYoung(f, now));
  const aging = young.filter((f) => !fixes(f).length);
  const fastTracked = young.filter((f) => fixes(f).length);
  const out = [];
  if (unknown.length)
    out.push(rule('fail', `no publish time in the registry: ${unknown.map(label).join(', ')}`));
  if (aging.length)
    out.push(
      rule(
        'pending',
        `waiting for versions to be ${days} days old: ${aging.map(label).join(', ')}`,
      ),
    );
  if (out.length) return out;
  const tracked = fastTracked.map((f) => `${label(f)} (fixes ${fixes(f).join(', ')})`);
  return [
    rule(
      'pass',
      tracked.length
        ? `younger than ${days}d but security fixes: ${tracked.join('; ')}; every other version is older`
        : `all ${reachable.length} checked versions older than ${days}d`,
    ),
  ];
}

/**
 * What a `--resolve` matches a flag on: the rule id and the gate's waiverKey() (a hash of the
 * full detail), so a resolution covers only the exact problem that was investigated.
 * @param {{id: string, detail: string, matchKey?: string}} rule - a failing rule result
 * @returns {string} `id:waiverKey`
 */
export const flagKey = (rule) => `${rule.id}:${waiverKey(rule)}`;

/**
 * Map supply-chain rule results onto the /babysit-deps policy: a failure in
 * LOCAL_HARD_STOPS is a hard stop, any other failure a flag, anything pending a wait.
 * @param {{id: string, status: string, detail: string}[]} rules - gate supplyChainRules()
 *   results, or a record's failing fence rules
 * @param {string[]} [extraHardStops] - hard stops found outside the gate (publisher moved to
 *   an unknown person, failed `npm audit signatures`)
 * @returns {{hardStops: string[], flags: string[], flagKeys: string[], waiting: string[]}} each
 *   line `rule: detail`; flagKeys[i] is flagKey() of flags[i]
 */
export function supplyChainVerdict(rules, extraHardStops = []) {
  const out = { hardStops: [...extraHardStops], flags: [], flagKeys: [], waiting: [] };
  for (const r of rules) {
    const line = `${r.id}: ${r.detail}`;
    if (r.status === 'fail' && LOCAL_HARD_STOPS.has(r.id)) out.hardStops.push(line);
    else if (r.status === 'fail') {
      out.flags.push(line);
      out.flagKeys.push(flagKey(r));
    } else if (r.status === 'pending') out.waiting.push(line);
  }
  return out;
}

/**
 * Drop the flags investigated before for this lockfile state, and deduplicate the rest.
 * Legacy raw-text resolutions never match a key.
 * @param {{flags: string[], flagKeys: string[]}} verdict - supplyChainVerdict() result
 * @param {string[]} resolved - the ledger's resolved keys for this lockFingerprint
 * @returns {{flags: string[], flagKeys: string[], dropped: number}} remaining flags and how
 *   many were dropped as resolved
 */
export function filterResolved({ flags, flagKeys }, resolved) {
  const done = new Set(resolved);
  const seen = new Set();
  const out = { flags: [], flagKeys: [], dropped: 0 };
  flagKeys.forEach((key, i) => {
    if (seen.has(key)) return;
    seen.add(key);
    if (done.has(key)) out.dropped += 1;
    else {
      out.flags.push(flags[i]);
      out.flagKeys.push(key);
    }
  });
  return out;
}

/**
 * Whether a vet run may record its checked transitions as vetted (global trust: later PRs
 * skip them). Only a verdict that is clean on its own does: not one clean only because
 * flags resolved for this lockfile state were filtered out, and never for a held PR.
 * @param {{checked: string[], hardStops: string[], flags: string[], waiting: string[],
 *   dropped: number, held: boolean}} v - the vet result and filterResolved().dropped
 * @returns {boolean} true when the transitions go into the ledger
 */
export function shouldRecordTransitions(v) {
  return (
    v.checked.length > 0 &&
    !v.held &&
    !v.dropped &&
    !v.hardStops.length &&
    !v.flags.length &&
    !v.waiting.length
  );
}

/**
 * The ledger's shape on disk. An old ledger keyed by `versions` (name@version) loads as empty:
 * a version key does not say which transition was vetted.
 * @param {unknown} data - parsed ledger file, or null when there is none
 * @returns {{transitions: Record<string, {at: string, by: string, evidence?: string}>,
 *   resolved: Record<string, string[]>}} the ledger
 */
export function parseLedger(data) {
  return { transitions: data?.transitions ?? {}, resolved: data?.resolved ?? {} };
}

/**
 * The ledger after `--resolve`: the current flags' keys are added under this lockfile
 * fingerprint only. Transitions are never added: a resolution is evidence about one lockfile
 * state, not trust in the versions for other PRs.
 * @param {ReturnType<typeof parseLedger>} ledger - current ledger
 * @param {{held: boolean, fingerprint: string, hardStops: string[], waiting: string[],
 *   flagKeys: string[]}} verdict - a fresh vetPr() result
 * @returns {ReturnType<typeof parseLedger>} a new ledger object
 */
export function resolveLedger(ledger, verdict) {
  if (verdict.held) throw new Error('PR is on hold (deps:hold): nothing to resolve');
  if (verdict.hardStops.length)
    throw new Error('hard stops can never be resolved locally: escalate');
  if (verdict.waiting.length)
    throw new Error('versions are still aging or a source is down: wait, do not resolve');
  const fp = verdict.fingerprint;
  return {
    transitions: ledger.transitions,
    resolved: {
      ...ledger.resolved,
      [fp]: [...new Set([...(ledger.resolved[fp] ?? []), ...verdict.flagKeys])],
    },
  };
}

/** npm error codes that mean the registry or the network failed, not the packages. */
const NETWORK_CODE =
  /\b(FETCH_ERROR|ETIMEDOUT|ECONNRESET|EAI_AGAIN|ECONNREFUSED|ENOTFOUND|E5\d\d)\b/;

/** Parse JSON, or null. */
const tryJson = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/**
 * Classify one step of the signature check (`npm ci --ignore-scripts`, then
 * `npm audit signatures --json` whose output is `{invalid: [], missing: []}`, or
 * `{error: {code, summary}}` when it could not run). Invalid or missing signatures and an
 * integrity mismatch are hard stops; a network failure, or any failure without a readable
 * result, is a wait (the caller retries once).
 * @param {{step: 'ci'|'audit', ok: boolean, stdout: string, stderr: string}} r - the step's outcome
 * @returns {{hardStop?: string, waiting?: string}} empty when the step is clean
 */
export function classifySignatureRun({ step, ok, stdout, stderr }) {
  const json = tryJson(stdout);
  const pkgs = (list) => list.map((p) => `${p.name}@${p.version}`).join(', ');
  if (Array.isArray(json?.invalid) && Array.isArray(json?.missing)) {
    const problems = [];
    if (json.invalid.length) problems.push(`invalid: ${pkgs(json.invalid)}`);
    if (json.missing.length) problems.push(`missing: ${pkgs(json.missing)}`);
    if (problems.length)
      return { hardStop: `signatures: npm audit signatures found ${problems.join('; ')}` };
    if (ok) return {};
  }
  const text = `${json?.error?.code ?? ''} ${json?.error?.summary ?? ''}\n${stderr}\n${stdout}`;
  if (/\bEINTEGRITY\b/.test(text))
    return {
      hardStop: `signatures: npm ${step} reported EINTEGRITY (tarball does not match the lockfile)`,
    };
  if (ok && step === 'ci') return {};
  const network = NETWORK_CODE.exec(text)?.[1];
  const last = `${stderr}\n${stdout}`.trim().split('\n').slice(-1)[0] ?? '';
  return {
    waiting: network
      ? `signatures: npm ${step} hit a network error (${network}), retry later`
      : `signatures: npm ${step} gave no readable result (${json?.error?.code ?? last.slice(0, 200)}), retry later`,
  };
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
 * Why a PR must not go through vet.mjs: it reads only Dependabot npm PRs. Other files may
 * ride along (a migration commit we pushed); vet.mjs runs no package code and checks only
 * the lockfile. Not the gate's author rule: that one demands a Dependabot-signed head commit,
 * which a PR the train already updated no longer has.
 * @param {{author: string, branch: string}} pr - `gh pr view` author login and head branch
 * @returns {string[]} problems; empty when the PR is acceptable
 */
export function prShapeProblems({ author, branch }) {
  const problems = [];
  if (author !== 'app/dependabot') problems.push(`author ${author} is not Dependabot`);
  if (!branch.startsWith(NPM_BRANCH_PREFIX))
    problems.push(`branch ${branch} is not a Dependabot npm branch`);
  return problems;
}

/** Subject prefix of the train's merge commit (train.mjs updateFromMain). */
export const TRAIN_MERGE_SUBJECT = 'chore(deps): merge main into ';

/** Dependabot's exact commit author email (a substring match would accept x@dependabot.evil). */
export const DEPENDABOT_EMAIL = '49699333+dependabot[bot]@users.noreply.github.com';

/**
 * Whether a commit was authored by Dependabot.
 * @param {{email: string}} c - a branchCommits() entry
 * @returns {boolean} true for Dependabot's commits
 */
export const isDependabotCommit = (c) => c.email === DEPENDABOT_EMAIL;

/**
 * Why a PR must not ride the train. The train runs npm (with `--ignore-scripts`) on the PR's
 * tree, pushes to it and merges it, so on top of prShapeProblems() it only accepts PRs that
 * touch the manifest and lockfile and nothing else (no planted `.npmrc`, no source change
 * riding along), and whose commits since main are Dependabot's or its own merge commits.
 * @param {{author: string, branch: string, files: string[],
 *   commits: {email: string, parents: number, subject: string}[]}} pr - author login, head
 *   branch, changed paths, and the commits in origin/main..head (io.mjs branchCommits())
 * @returns {string[]} problems; empty when the PR is acceptable
 */
export function trainShapeProblems({ author, branch, files, commits }) {
  const problems = prShapeProblems({ author, branch });
  const others = files.filter((f) => !LOCK_FILES.has(f));
  if (others.length)
    problems.push(`touches files other than package.json/package-lock.json: ${others.join(', ')}`);
  const trainMerge = (c) => c.parents === 2 && c.subject.startsWith(TRAIN_MERGE_SUBJECT);
  const foreign = commits.filter((c) => !isDependabotCommit(c) && !trainMerge(c));
  if (foreign.length)
    problems.push(
      `has commits that are neither Dependabot's nor train merges: ${foreign.map((c) => `${c.email} "${c.subject}"`).join(', ')}`,
    );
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
 * `npm install` arguments that regenerate a lockfile without running package code, and
 * without resolving to any release younger than the cooldown, except the declared updates
 * (npm >= 11.10; `--min-release-age-exclude` takes package names or globs, not versions).
 * @param {{name: string}[]} updates - the PR's declared updates
 * @param {number} cooldownDays - minimum release age (gate LIMITS.cooldownDays)
 * @returns {string[]} the arguments after `npm`
 */
export function regenerateLockArgs(updates, cooldownDays) {
  return [
    'install',
    '--package-lock-only',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--loglevel=error',
    `--min-release-age=${cooldownDays}`,
    ...[...new Set(updates.map((u) => u.name))].map((n) => `--min-release-age-exclude=${n}`),
  ];
}

/** Conclusions of a check run that was stopped rather than failed (gate.mjs INTERRUPTED). */
const INTERRUPTED = ['cancelled', 'stale'];

/**
 * The workflow run behind a GitHub Actions check run.
 * @param {string|null|undefined} url - the check run's details_url
 * @returns {number|null} the run id, or null for a check run not from Actions
 */
export function runIdFromDetailsUrl(url) {
  const m = /\/actions\/runs\/(\d+)(?:\/|$)/.exec(url ?? '');
  return m ? Number(m[1]) : null;
}

/**
 * CI state of a head commit, with the deps-agent's definition of green (every required check
 * succeeded, nothing failed). A run that was cancelled with nothing else still running is
 * 'interrupted', with the Actions runs to re-run and the check runs that were cancelled.
 * @param {{id: number, name: string, status: string, conclusion: string|null,
 *   details_url?: string|null}[]} runs - raw check runs of the commit
 * @returns {{state: 'green'|'red'|'pending'|'interrupted', interruptedRuns: number[],
 *   interruptedChecks: number[]}} the state
 */
export function ciDetailOf(runs) {
  const checks = latestCheckRuns(runs);
  const none = { interruptedRuns: [], interruptedChecks: [] };
  if (failedChecks(checks).length) return { state: 'red', ...none };
  if (pendingChecks(checks).length) return { state: 'pending', ...none };
  const latest = new Map();
  for (const r of [...runs].sort((a, b) => a.id - b.id)) latest.set(r.name, r);
  const stopped = [...latest.values()].filter(
    (r) => r.status === 'completed' && INTERRUPTED.includes(r.conclusion),
  );
  if (!stopped.length) return { state: 'green', ...none };
  return {
    state: 'interrupted',
    interruptedRuns: [
      ...new Set(
        stopped.map((r) => runIdFromDetailsUrl(r.details_url)).filter((id) => id !== null),
      ),
    ],
    interruptedChecks: stopped.map((r) => r.id),
  };
}

/**
 * The id of the comment `gh pr comment` just posted.
 * @param {string} stdout - what `gh pr comment` printed (the comment URL)
 * @returns {number|null} the comment id, or null when none is found
 */
export function commentIdFromUrl(stdout) {
  const m = /#issuecomment-(\d+)/.exec(stdout);
  return m ? Number(m[1]) : null;
}

/**
 * Whether Dependabot acknowledged a command comment (it reacts with a thumbs-up).
 * @param {{content: string, user: {login: string}|null}[]} reactions - the comment's reactions
 * @returns {boolean} true once Dependabot's +1 is there
 */
export function dependabotAcked(reactions) {
  return reactions.some((r) => r.content === '+1' && r.user?.login === DEPENDABOT_LOGIN);
}

/**
 * Append vetted transitions to the ledger. Append-only: an existing entry is never rewritten
 * or dropped, so one run can never shrink what another recorded.
 * @param {Record<string, {at: string, by: string}>} ledger - current ledger transitions
 * @param {string[]} specs - transitionKey()s that passed
 * @param {string} by - who vetted them (vet.mjs records 'local' only)
 * @param {string} at - ISO timestamp
 * @param {string} [evidence] - what an investigation found, kept with the entry
 * @returns {Record<string, {at: string, by: string, evidence?: string}>} a new ledger object
 */
export function addToLedger(ledger, specs, by, at, evidence) {
  const next = { ...ledger };
  for (const spec of specs) next[spec] ??= { at, by, evidence };
  return next;
}
