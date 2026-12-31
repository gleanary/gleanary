// GitHub, git and ledger I/O shared by the /babysit-deps helper scripts.
//
// Read-only against GitHub except where a caller says otherwise (train.mjs pushes and
// merges). Requires `gh` authenticated for an account that can read the repo (set GH_TOKEN
// if the active account is the wrong one). Runs no dependency code.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  diffLockfiles,
  lockFingerprint,
  parseUpdatedDependencies,
} from '../../../.github/deps-agent/gate.mjs';
import { recordFrom } from '../../../.github/deps-agent/record.mjs';
import { ciDetailOf, parseLedger, prShapeProblems, trainShapeProblems } from './lib.mjs';

/** Repository root (this file lives in .claude/scripts/deps/). */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
/** The deps-agent GitHub App's bot login (cli.mjs derives it from APP_SLUG in CI). */
const BOT = process.env.DEPS_AGENT_BOT || 'gleanary-deps-agent[bot]';
const HOLD_LABEL = 'deps:hold';
const LEDGER = join(ROOT, '.local/deps-vet/ledger.json');
const BUFFER = 64 * 1024 * 1024;

/**
 * Run a command and return its stdout. stderr is captured, not echoed (keeps `gh` hints
 * out of the output); a failure throws with stderr attached.
 * @param {string} cmd - executable
 * @param {string[]} args - arguments (never a shell string)
 * @param {{cwd?: string, input?: string}} [opts] - options
 * @returns {string} stdout
 */
export function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    maxBuffer: BUFFER,
    cwd: ROOT,
    stdio: 'pipe',
    ...opts,
  });
}
export const gh = (args) => run('gh', args);
export const git = (args, opts) => run('git', args, opts);

/**
 * Run a command that may fail, without throwing.
 * @param {string} cmd - executable
 * @param {string[]} args - arguments (never a shell string)
 * @param {{cwd?: string}} [opts] - options
 * @returns {{ok: boolean, stdout: string, stderr: string}} the outcome
 */
export function attempt(cmd, args, opts = {}) {
  try {
    return { ok: true, stdout: run(cmd, args, opts), stderr: '' };
  } catch (err) {
    return {
      ok: false,
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? err.message),
    };
  }
}

/** Timestamped progress line on stderr, in UTC to match GitHub's timestamps. */
export const log = (msg) => process.stderr.write(`${new Date().toISOString()} ${msg}\n`);

let repoName;
/**
 * `owner/name` of the origin remote, the repo Dependabot PRs live on.
 * @returns {string} repository full name
 */
export function repo() {
  repoName ??= git(['remote', 'get-url', 'origin'])
    .trim()
    .replace(/^.*github\.com[:/]/, '')
    .replace(/\.git$/, '');
  return repoName;
}

/**
 * Current state of one PR.
 * @param {number} n - PR number
 * @returns {{number: number, title: string, state: string, headRefOid: string, headRefName: string,
 *   labels: {name: string}[], author: {login: string}, files: {path: string}[]}} PR fields
 */
export function prInfo(n) {
  return JSON.parse(
    gh([
      'pr',
      'view',
      String(n),
      '--repo',
      repo(),
      '--json',
      'number,title,state,headRefOid,headRefName,labels,author,files',
    ]),
  );
}

/**
 * The two fields a poll needs, without the heavy `files` list.
 * @param {number} n - PR number
 * @returns {{state: string, headRefOid: string}} PR state and head
 */
export function prState(n) {
  return JSON.parse(gh(['pr', 'view', String(n), '--repo', repo(), '--json', 'state,headRefOid']));
}

/**
 * Refuse anything but a Dependabot npm PR (lib.mjs prShapeProblems), for vet.mjs.
 * @param {ReturnType<typeof prInfo>} pr - from prInfo()
 * @returns {string[]} problems; empty when the PR is acceptable
 */
export const shapeProblems = (pr) =>
  prShapeProblems({ author: pr.author.login, branch: pr.headRefName });

/**
 * The commits a PR head adds on top of main, oldest last (`git log` order).
 * @param {string} headSha - PR head commit
 * @returns {{email: string, parents: number, subject: string}[]} author email, parent count
 *   and subject of each commit in origin/main..head
 */
export function branchCommits(headSha) {
  git(['fetch', '-q', 'origin', 'main', headSha]);
  return git(['log', '--format=%ae%x00%P%x00%s', `origin/main..${headSha}`])
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [email, parents, subject] = line.split('\0');
      return { email, parents: parents.split(' ').filter(Boolean).length, subject };
    });
}

/**
 * Refuse a PR the train must not push to or merge (lib.mjs trainShapeProblems): only the
 * manifest and lockfile changed, and only Dependabot's commits and our merge commits.
 * @param {ReturnType<typeof prInfo>} pr - from prInfo()
 * @returns {string[]} problems; empty when the PR is acceptable
 */
export const trainShape = (pr) =>
  trainShapeProblems({
    author: pr.author.login,
    branch: pr.headRefName,
    files: pr.files.map((f) => f.path),
    commits: branchCommits(pr.headRefOid),
  });

/**
 * Whether a PR carries the hold label. A held PR is never merged and never recorded in the
 * ledger; vet.mjs may still inspect it.
 * @param {{labels: {name: string}[]}} pr - from prInfo() or openDependabotPrs()
 * @returns {boolean} true when held
 */
export const isHeld = (pr) => pr.labels.some((l) => l.name === HOLD_LABEL);

/** Open Dependabot PRs, oldest first. */
export function openDependabotPrs() {
  const prs = JSON.parse(
    gh([
      'pr',
      'list',
      '--repo',
      repo(),
      '--author',
      'app/dependabot',
      '--state',
      'open',
      '--json',
      'number,title,headRefOid,headRefName,labels',
      '--limit',
      '100',
    ]),
  );
  return prs.sort((a, b) => a.number - b.number);
}

/**
 * Fetch main and a head commit, and diff the head's lockfile against its merge-base with
 * main (the deps-agent's own diffLockfiles()). For a head that contains main the base IS
 * main; for a stale head, diffing against current main would count every version main moved
 * past since as "introduced" (a downgrade the squash merge never applies).
 * @param {string} headSha - PR head commit
 * @returns {{lock: ReturnType<typeof diffLockfiles>, fingerprint: string, upToDate: boolean,
 *   pkg: Record<string, unknown>, lockfile: Record<string, unknown>}} lockfile state
 */
export function lockState(headSha) {
  git(['fetch', '-q', 'origin', 'main', headSha]);
  const base = git(['merge-base', 'origin/main', headSha]).trim();
  const show = (ref, file) => JSON.parse(git(['show', `${ref}:${file}`]));
  const lockfile = show(headSha, 'package-lock.json');
  const lock = diffLockfiles(show(base, 'package-lock.json'), lockfile);
  const upToDate = base === git(['rev-parse', 'origin/main']).trim();
  return {
    lock,
    fingerprint: lockFingerprint(lock.changed),
    upToDate,
    pkg: show(headSha, 'package.json'),
    lockfile,
  };
}

/**
 * Declared updates from the newest Dependabot commit on the branch (after train.mjs merged
 * main in, the head commit is ours and carries no metadata), with `from` filled from the
 * lockfile diff.
 * @param {string} headSha - PR head commit (already fetched)
 * @param {{name: string, from: string|null, to: string}[]} changed - diffLockfiles().changed
 * @returns {{name: string, type: string, from: string|null, to: string}[]} declared updates
 */
export function declaredUpdates(headSha, changed) {
  // --first-parent: after train.mjs merged main in, the second parent's history holds other
  // PRs' squash-merged Dependabot commits, with their own updated-dependencies blocks.
  const message = git([
    'log',
    '-1',
    '--first-parent',
    '--author=dependabot',
    '--format=%B',
    headSha,
  ]);
  return parseUpdatedDependencies(message).map((u) => ({
    name: u.name,
    type: u.type,
    from: changed.find((c) => c.name === u.name && c.to === u.version)?.from ?? null,
    to: u.version,
  }));
}

/**
 * The deps-agent's decision record on a PR, from App-authored comments only (anyone can
 * paste a record marker into their own comment on a public repo).
 * @param {number} n - PR number
 * @returns {object|null} decoded record
 */
export function findRecord(n) {
  const comments = JSON.parse(
    gh(['api', '--paginate', '--slurp', `repos/${repo()}/issues/${n}/comments?per_page=100`]),
  ).flat();
  return recordFrom(comments, BOT).record;
}

/**
 * CI detail of a head commit (lib.mjs ciDetailOf): the deps-agent's definition of green, and
 * for a cancelled run the Actions run ids to re-run.
 * @param {string} sha - head commit
 * @returns {ReturnType<typeof ciDetailOf>} state, interrupted runs and check runs
 */
export function ciDetail(sha) {
  const runs = JSON.parse(
    gh(['api', '--paginate', '--slurp', `repos/${repo()}/commits/${sha}/check-runs?per_page=100`]),
  ).flatMap((page) => page.check_runs);
  return ciDetailOf(runs);
}

/**
 * CI state for triage: a cancelled run waits for a re-run, as in the gate.
 * @param {string} sha - head commit
 * @returns {'green'|'red'|'pending'} combined state
 */
export function ciState(sha) {
  const { state } = ciDetail(sha);
  return state === 'interrupted' ? 'pending' : state;
}

/**
 * Reviewed (non-malware) GitHub advisories affecting one version, withdrawn ones skipped.
 * Throws when the lookup fails; vet.mjs then treats the version as no security fix.
 * @param {string} spec - `name@version`
 * @returns {string[]} GHSA ids
 */
export function securityAdvisories(spec) {
  const pages = JSON.parse(
    gh([
      'api',
      '--paginate',
      '--slurp',
      `advisories?ecosystem=npm&type=reviewed&per_page=100&affects=${encodeURIComponent(spec)}`,
    ]),
  );
  return pages
    .flat()
    .filter((a) => !a.withdrawn_at)
    .map((a) => a.ghsa_id);
}

/**
 * The local vetting ledger (.local/, never committed): transitions (`name@from→to`) that
 * passed the checks, and flag keys investigated and resolved per lockfile fingerprint
 * (lib.mjs parseLedger; an old `versions` ledger loads as empty).
 * @returns {ReturnType<typeof parseLedger>} ledger
 */
export function loadLedger() {
  return parseLedger(existsSync(LEDGER) ? JSON.parse(readFileSync(LEDGER, 'utf8')) : null);
}

/**
 * Write the ledger atomically (temp file + rename), so an interrupted run cannot leave a
 * truncated file.
 * @param {ReturnType<typeof loadLedger>} ledger - ledger to save
 * @returns {void}
 */
export function saveLedger(ledger) {
  mkdirSync(dirname(LEDGER), { recursive: true });
  const tmp = `${LEDGER}.${process.pid}.tmp`;
  const { transitions, resolved } = ledger;
  writeFileSync(tmp, `${JSON.stringify({ transitions, resolved }, null, 1)}\n`);
  renameSync(tmp, LEDGER);
}
