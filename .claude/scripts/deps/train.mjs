#!/usr/bin/env node
// Serial merge train for vetted Dependabot PRs (/babysit-deps Phase C, step 3).
//
//   node .claude/scripts/deps/train.mjs <pr> [<pr>...]
//
// For each PR in order:
//   1. If the head does not contain current main, bring it up to date ourselves instead of
//      waiting on `@dependabot rebase` (15-60 min per PR): in a temporary worktree, merge
//      origin/main into the branch, take main's lockfile on a lockfile-only conflict, then
//      regenerate it with `npm install --package-lock-only --ignore-scripts` (resolves
//      versions, runs no package code) and push. A plain push: rebasing would need a force
//      push, which the repo's hooks block. PRs are squash-merged, so main ends up the same.
//      If regenerating dropped a declared update (an indirect bump after a lockfile
//      conflict), nothing is pushed and the train falls back to `@dependabot rebase`.
//   2. Re-vet the head (vet.mjs): new versions get the full checks, vetted ones are skipped.
//   3. Wait for CI on that exact head, then `gh pr merge --squash --auto --match-head-commit`.
//
// Exit 0 when every PR merged or was skipped (closed, held), 2 flags/aging versions to look
// at, 3 hard stop, 4 CI red, 5 head moved underneath us, 6 timeout, 7 merge conflict or
// dropped update needing a human, 8 not a plain Dependabot npm PR (only those are pushed to
// and merged). Pipe it through tee only under `set -o pipefail`.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lockfileConflictPlan, missingUpdates } from './lib.mjs';
import {
  ciState,
  declaredUpdates,
  gh,
  git,
  isHeld,
  lockState,
  log,
  prInfo,
  prState,
  repo,
  run,
  shapeProblems,
} from './io.mjs';
import { vetPr } from './vet.mjs';

const MINUTE = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Stops the train with an exit code; thrown (not process.exit) so `finally` cleanup runs. */
class TrainStop extends Error {
  constructor(code, msg) {
    super(msg);
    this.code = code;
  }
}
const stop = (code, msg) => {
  throw new TrainStop(code, msg);
};

/** A PR closed (usually superseded) while the train waited on it: skip it, keep going. */
class PrGone extends Error {}

/**
 * The PR's state and head for a poll; throws PrGone once it is no longer open.
 * @param {number} n - PR number
 * @returns {{state: string, headRefOid: string}} the open PR's state
 */
function openPrState(n) {
  const s = prState(n);
  if (s.state !== 'OPEN')
    throw new PrGone(`PR ${n} became ${s.state} while the train waited on it`);
  return s;
}

/**
 * Call `check` until it returns a truthy value; stop the train (exit 6) after `minutes`.
 * @template T
 * @param {() => T} check - one poll; throw (stop) to abort early
 * @param {{minutes: number, everyMs: number, what: string}} opts - timeout, interval, label
 * @returns {Promise<T>} the first truthy result
 */
async function pollUntil(check, { minutes, everyMs, what }) {
  const deadline = Date.now() + minutes * MINUTE;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) stop(6, `${what}: still not done after ${minutes} min`);
    await sleep(everyMs);
  }
}

/**
 * Merge origin/main into the PR branch and regenerate its lockfile, in a throwaway worktree
 * (the main checkout is never touched), then push. Pushes nothing when the regenerated
 * lockfile lost a declared update (an indirect bump after a lockfile conflict).
 * @param {{number: number, headRefOid: string, headRefName: string}} pr - the PR
 * @param {{name: string, to: string}[]} updates - the PR's declared updates
 * @returns {string|null} the pushed head SHA, or null when the caller must fall back
 */
function updateFromMain(pr, updates) {
  const dir = mkdtempSync(join(tmpdir(), 'deps-train-'));
  git(['worktree', 'add', '--detach', dir, pr.headRefOid]);
  const wt = (args) => git(args, { cwd: dir });
  try {
    let conflicted = [];
    try {
      wt(['merge', '--no-commit', '--no-ff', 'origin/main']);
    } catch {
      conflicted = wt(['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean);
      if (!conflicted.length) throw new Error('git merge failed without conflicts');
    }
    const plan = lockfileConflictPlan(conflicted);
    if (plan === 'abort') {
      wt(['merge', '--abort']);
      stop(7, `PR ${pr.number}: merging main conflicts in ${conflicted.join(', ')}: needs a human`);
    }
    if (plan === 'take-main-lockfile') wt(['checkout', 'origin/main', '--', 'package-lock.json']);
    run(
      'npm',
      [
        'install',
        '--package-lock-only',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--loglevel=error',
      ],
      {
        cwd: dir,
      },
    );
    const lost = missingUpdates(
      updates,
      JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8')),
    );
    if (lost.length) {
      wt(['merge', '--abort']);
      log(`PR ${pr.number}: regenerating the lockfile dropped ${lost.join(', ')}; not pushing`);
      return null;
    }
    wt(['add', 'package.json', 'package-lock.json']);
    wt([
      'commit',
      '-m',
      `chore(deps): merge main into ${pr.headRefName} and regenerate package-lock.json`,
    ]);
    const pushed = wt(['rev-parse', 'HEAD']).trim();
    wt(['push', 'origin', `HEAD:refs/heads/${pr.headRefName}`]);
    log(`PR ${pr.number}: merged main in and regenerated the lockfile (${pushed.slice(0, 8)})`);
    return pushed;
  } finally {
    git(['worktree', 'remove', '--force', dir]);
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The slow path: ask Dependabot to rebase (it re-resolves the lockfile itself) and wait
 * for a new head, nudging every 15 min. Only valid while the branch has no commits of ours.
 * @param {number} n - PR number
 * @param {string} oldHead - head before the request
 * @returns {Promise<void>}
 */
async function dependabotRebase(n, oldHead) {
  const authors = git(['log', '--format=%ae', `origin/main..${oldHead}`])
    .split('\n')
    .filter(Boolean);
  if (authors.some((a) => !a.includes('dependabot'))) {
    stop(
      7,
      `PR ${n}: Dependabot will not rebase a branch with our commits, and regenerating dropped an update: merge main in by hand`,
    );
  }
  let nudgeAt = 0;
  const head = await pollUntil(
    () => {
      if (Date.now() >= nudgeAt) {
        gh(['pr', 'comment', String(n), '--repo', repo(), '--body', '@dependabot rebase']);
        nudgeAt = Date.now() + 15 * MINUTE;
      }
      const now = openPrState(n).headRefOid;
      return now !== oldHead && now;
    },
    { minutes: 90, everyMs: 20_000, what: `PR ${n}: Dependabot rebase` },
  );
  log(`PR ${n}: Dependabot rebased (${head.slice(0, 8)})`);
}

/**
 * Merge one PR at exactly `head` once CI on that head is green, and wait for GitHub to
 * finish. Stops on red CI or a head that moves underneath.
 * @param {number} n - PR number
 * @param {string} head - the vetted head SHA
 * @returns {Promise<void>}
 */
async function mergeWhenGreen(n, head) {
  await pollUntil(
    () => {
      if (openPrState(n).headRefOid !== head)
        stop(5, `PR ${n}: head moved from ${head.slice(0, 8)} while waiting for CI`);
      const ci = ciState(head);
      if (ci === 'red') stop(4, `PR ${n}: CI failed on ${head.slice(0, 8)} (gh pr checks ${n})`);
      return ci === 'green';
    },
    { minutes: 45, everyMs: 20_000, what: `PR ${n}: CI` },
  );
  try {
    gh([
      'pr',
      'merge',
      String(n),
      '--repo',
      repo(),
      '--squash',
      '--auto',
      '--match-head-commit',
      head,
    ]);
  } catch (err) {
    openPrState(n); // closed in between: PrGone; otherwise a real merge failure
    throw err;
  }
  await pollUntil(() => prState(n).state === 'MERGED', {
    minutes: 10,
    everyMs: 3_000,
    what: `PR ${n}: merge`,
  });
  log(`MERGED PR ${n} at ${head.slice(0, 8)}`);
}

/**
 * Bring one PR up to date with main if needed, re-vet it, and merge it.
 * @param {number} n - PR number
 * @returns {Promise<void>}
 */
async function ride(n) {
  try {
    await rideOpen(n);
  } catch (err) {
    if (!(err instanceof PrGone)) throw err;
    log(`${err.message}: skipped (a superseded PR is benign; triage its successor next cycle)`);
  }
}

/**
 * ride() for one PR; throws PrGone when the PR closes mid-way.
 * @param {number} n - PR number
 * @returns {Promise<void>}
 */
async function rideOpen(n) {
  let pr = prInfo(n);
  if (pr.state !== 'OPEN') {
    log(
      `PR ${n} is ${pr.state}: skipped (a superseded PR is benign; triage its successor next cycle)`,
    );
    return;
  }
  if (isHeld(pr)) {
    log(`PR ${n} is labeled deps:hold: skipped`);
    return;
  }
  const problems = shapeProblems(pr);
  if (problems.length) stop(8, `PR ${n} is not a plain Dependabot npm PR: ${problems.join('; ')}`);
  let state = lockState(pr.headRefOid);
  if (!state.upToDate) {
    const pushed = updateFromMain(pr, declaredUpdates(pr.headRefOid, state.lock.changed));
    // GitHub's PR API can show the old head for a few seconds after a push.
    if (pushed)
      await pollUntil(() => openPrState(n).headRefOid === pushed, {
        minutes: 5,
        everyMs: 5_000,
        what: `PR ${n}: pushed head`,
      });
    else await dependabotRebase(n, pr.headRefOid);
    pr = prInfo(n);
    state = lockState(pr.headRefOid);
  }
  const v = await vetPr(n, { pr, state });
  if (v.hardStops.length)
    stop(3, `PR ${n} at ${v.head.slice(0, 8)}: hard stop: ${v.hardStops.join('; ')}`);
  if (v.flags.length || v.waiting.length) {
    const open = [...v.flags, ...v.waiting].join('; ');
    stop(
      2,
      `PR ${n} at ${v.head.slice(0, 8)}: investigate, then vet.mjs ${n} --resolve "<evidence>": ${open}`,
    );
  }
  log(
    `PR ${n}: ${v.head.slice(0, 8)} vetted (${v.source}; ${v.checked.length} version(s) checked); waiting for CI`,
  );
  await mergeWhenGreen(n, v.head);
}

const prs = process.argv.slice(2).map(Number);
if (!prs.length || prs.some((n) => !Number.isInteger(n) || n <= 0)) {
  process.stderr.write('usage: train.mjs <pr> [<pr>...]\n');
  process.exit(64);
}
try {
  for (const n of prs) await ride(n);
  log('TRAIN DONE');
} catch (err) {
  if (!(err instanceof TrainStop)) throw err;
  log(`STOP ${err.message}`);
  process.exitCode = err.code;
}
