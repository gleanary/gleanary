#!/usr/bin/env node
// Serial merge train for vetted Dependabot PRs (/babysit-deps Phase C, step 3).
//
//   node .claude/scripts/deps/train.mjs <pr> [<pr>...]
//
// For each PR in order:
//   0. Refuses (exit 8) anything but a Dependabot npm PR that touches only package.json and
//      package-lock.json and whose commits since main are Dependabot's or the train's own
//      merge commits (lib.mjs trainShapeProblems). Held (deps:hold) and closed PRs are skipped.
//   1. If the head does not contain current main, bring it up to date ourselves instead of
//      waiting on `@dependabot rebase` (15-60 min per PR): in a temporary worktree, merge
//      origin/main into the branch, take main's lockfile on a lockfile-only conflict, then
//      regenerate it with `npm install --package-lock-only --ignore-scripts
//      --min-release-age=<cooldown days>` plus one `--min-release-age-exclude=<name>` per
//      declared update (resolves versions, runs no package code, picks no release younger than
//      the cooldown except the PR's own; needs npm >= 11.10), and push. If that npm install
//      fails (e.g. no version old enough satisfies a range), the merge is aborted (exit 7). A
//      plain push: rebasing would need a force push, which the repo's hooks block. PRs are
//      squash-merged, so main ends up the same. A rejected push (the branch moved) is exit 5.
//      If regenerating dropped a declared update (an indirect bump after a lockfile
//      conflict), nothing is pushed and the train falls back to `@dependabot rebase`: posted
//      once, it must be acknowledged by Dependabot's +1 reaction within 3 min (else exit 6),
//      then the new head is awaited for up to 90 min without re-posting.
//   2. Re-vet the head (vet.mjs): new transitions get the full checks, vetted ones are skipped.
//   3. Wait for CI on that exact head, then `gh pr merge --squash --auto --match-head-commit`.
//      A cancelled CI run is re-run once (`gh run rerun`); a second interruption is exit 9.
//
// A PR the train pushed to is frozen for Dependabot ("edited by someone else"): it no longer
// rebases it. To un-freeze one the train could not merge, comment `@dependabot recreate`.
//
// Exit 0 when every PR merged or was skipped (closed, held), 2 flags/aging versions to look
// at, 3 hard stop, 4 CI red, 5 head moved underneath us (or our push was rejected), 6 timeout
// (or no acknowledgement of the rebase request), 7 merge conflict, dropped update or failed
// lockfile regeneration needing a human, 8 not a plain Dependabot npm PR (only those are
// pushed to and merged), 9 CI interrupted twice. Pipe it through tee only under
// `set -o pipefail`.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LIMITS } from '../../../.github/deps-agent/gate.mjs';
import {
  TRAIN_MERGE_SUBJECT,
  commentIdFromUrl,
  dependabotAcked,
  isDependabotCommit,
  lockfileConflictPlan,
  missingUpdates,
  regenerateLockArgs,
} from './lib.mjs';
import {
  attempt,
  branchCommits,
  ciDetail,
  declaredUpdates,
  gh,
  git,
  isHeld,
  lockState,
  log,
  prInfo,
  prState,
  repo,
  trainShape,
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

/** Log line for a PR the train skips because it is no longer open. */
const logGone = (reason) =>
  log(`${reason}: skipped (a superseded PR is benign; triage its successor next cycle)`);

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
 * @param {{minutes: number, everyMs: number, what: string, timeoutMsg?: string}} opts -
 *   timeout, interval, label, and the stop message on timeout (default: still not done)
 * @returns {Promise<T>} the first truthy result
 */
async function pollUntil(check, { minutes, everyMs, what, timeoutMsg }) {
  const deadline = Date.now() + minutes * MINUTE;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline)
      stop(6, `${what}: ${timeoutMsg ?? `still not done after ${minutes} min`}`);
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
  const wt = (args) => git(args, { cwd: dir });
  try {
    git(['worktree', 'add', '--detach', dir, pr.headRefOid]);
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
    const npm = attempt('npm', regenerateLockArgs(updates, LIMITS.cooldownDays), { cwd: dir });
    if (!npm.ok) {
      wt(['merge', '--abort']);
      const why = npm.stderr.trim().split('\n').slice(-2).join(' ');
      stop(
        7,
        `PR ${pr.number}: regenerating the lockfile with a ${LIMITS.cooldownDays}-day minimum release age failed (no version old enough for a range?): ${why}`,
      );
    }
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
      `${TRAIN_MERGE_SUBJECT}${pr.headRefName} and regenerate package-lock.json`,
    ]);
    const pushed = wt(['rev-parse', 'HEAD']).trim();
    const push = attempt('git', ['push', 'origin', `HEAD:refs/heads/${pr.headRefName}`], {
      cwd: dir,
    });
    if (!push.ok) {
      if (/rejected|non-fast-forward|fetch first/.test(push.stderr))
        stop(
          5,
          `PR ${pr.number}: push rejected, the branch moved since ${pr.headRefOid.slice(0, 8)}`,
        );
      throw new Error(`git push failed: ${push.stderr.trim()}`);
    }
    log(`PR ${pr.number}: merged main in and regenerated the lockfile (${pushed.slice(0, 8)})`);
    return pushed;
  } finally {
    // Never let cleanup replace an in-flight TrainStop (and its exit code) with its own error.
    const removed = attempt('git', ['worktree', 'remove', '--force', dir]);
    if (!removed.ok) log(`warning: could not remove worktree ${dir}: ${removed.stderr.trim()}`);
    rmSync(dir, { recursive: true, force: true });
    attempt('git', ['worktree', 'prune']);
  }
}

/**
 * The slow path: ask Dependabot to rebase (it re-resolves the lockfile itself) and wait
 * for a new head. The request is posted once; Dependabot must acknowledge it (a +1 reaction)
 * within 3 min, then the new head is awaited for up to 90 min. Only valid while the branch
 * has no commits of ours.
 * @param {number} n - PR number
 * @param {string} oldHead - head before the request
 * @returns {Promise<void>}
 */
async function dependabotRebase(n, oldHead) {
  if (branchCommits(oldHead).some((c) => !isDependabotCommit(c))) {
    stop(
      7,
      `PR ${n}: Dependabot will not rebase a branch with our commits, and regenerating dropped an update: merge main in by hand`,
    );
  }
  const url = gh(['pr', 'comment', String(n), '--repo', repo(), '--body', '@dependabot rebase']);
  const id = commentIdFromUrl(url);
  if (!id) stop(6, `PR ${n}: could not read the rebase comment's id from "${url.trim()}"`);
  const what = `PR ${n}: Dependabot rebase`;
  const moved = () => {
    const now = openPrState(n).headRefOid;
    return now !== oldHead && now;
  };
  await pollUntil(
    () =>
      moved() ||
      dependabotAcked(JSON.parse(gh(['api', `repos/${repo()}/issues/comments/${id}/reactions`]))),
    {
      minutes: 3,
      everyMs: 15_000,
      what,
      timeoutMsg:
        'Dependabot did not acknowledge the rebase command; retry later or @dependabot recreate',
    },
  );
  const head = await pollUntil(moved, { minutes: 90, everyMs: 20_000, what });
  log(`PR ${n}: Dependabot rebased (${head.slice(0, 8)})`);
}

/**
 * Re-run the cancelled Actions runs behind an interrupted CI.
 * @param {number} n - PR number
 * @param {string} head - the vetted head SHA
 * @param {number[]} runIds - lib.mjs ciDetailOf().interruptedRuns
 * @returns {void}
 */
function rerunInterrupted(n, head, runIds) {
  if (!runIds.length)
    stop(9, `PR ${n}: CI was cancelled on ${head.slice(0, 8)} and has no Actions run to re-run`);
  for (const id of runIds) {
    const r = attempt('gh', ['run', 'rerun', String(id), '--repo', repo()]);
    if (!r.ok) stop(9, `PR ${n}: could not re-run cancelled CI run ${id}: ${r.stderr.trim()}`);
    log(`PR ${n}: CI run ${id} was cancelled on ${head.slice(0, 8)}; re-running it once`);
  }
}

/**
 * Merge one PR at exactly `head` once CI on that head is green, and wait for GitHub to
 * finish. Stops on red CI or a head that moves underneath.
 * @param {number} n - PR number
 * @param {string} head - the vetted head SHA
 * @returns {Promise<void>}
 */
async function mergeWhenGreen(n, head) {
  // Check runs cancelled before our re-run: they stay visible until the re-run's new check
  // runs appear, and must not count as a second interruption.
  let rerunChecks = null;
  await pollUntil(
    () => {
      if (openPrState(n).headRefOid !== head)
        stop(5, `PR ${n}: head moved from ${head.slice(0, 8)} while waiting for CI`);
      const ci = ciDetail(head);
      if (ci.state === 'red')
        stop(4, `PR ${n}: CI failed on ${head.slice(0, 8)} (gh pr checks ${n})`);
      if (ci.state === 'interrupted') {
        if (!rerunChecks) {
          rerunInterrupted(n, head, ci.interruptedRuns);
          rerunChecks = new Set(ci.interruptedChecks);
        } else if (ci.interruptedChecks.some((id) => !rerunChecks.has(id))) {
          stop(9, `PR ${n}: CI interrupted twice on ${head.slice(0, 8)} (gh pr checks ${n})`);
        }
      }
      return ci.state === 'green';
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
    logGone(err.message);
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
    logGone(`PR ${n} is ${pr.state}`);
    return;
  }
  if (isHeld(pr)) {
    log(`PR ${n} is labeled deps:hold: skipped`);
    return;
  }
  const problems = trainShape(pr);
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
    `PR ${n}: ${v.head.slice(0, 8)} vetted (${v.source}; ${v.checked.length} transition(s) checked); waiting for CI`,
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
