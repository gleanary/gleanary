---
description: Triage, verify, and merge open Dependabot PRs — fan out read-only dossier workers per PR, then decide serially: hard-stop only on real supply-chain red flags, investigate and resolve the rest, migrate majors yourself (map breaking changes to our code, apply, run the full suite), escalate only product decisions, and open tracking issues for adoptable new features.
argument-hint: '[PR number, or blank for all open dependabot PRs]'
allowed-tools: Bash, Read, Grep, Glob, WebFetch, AskUserQuestion, Edit, Write, Workflow
---

# Babysit Dependabot PRs

> **Unattended counterpart:** `.github/workflows/deps-agent.yml` runs this triage every 3 h
> with the shared policy in `.github/deps-agent/policy.md` (deterministic gate, one merge per
> run, decision records on each PR). Use this command for hands-on triage. Before merging
> by hand, read the PR's deps-agent decision record, and never merge a PR labeled
> `deps:hold`. This command goes further than the agent: it resolves the agent's soft
> escalations itself when it can explain them, and it migrates majors (policy below).

You are triaging Dependabot dependency-bump PRs for Gleanary. Three phases: preflight →
dossiers (fanned out, read-only) → decide (inline, serial). Workers gather evidence; **you**
make every call and perform every mutation. Be decisive within the policy; only stop to ask
on genuine judgment calls.

## Helper scripts (`.claude/scripts/deps/`)

The deterministic steps are checked-in Node scripts that reuse the deps-agent's own code
(`.github/deps-agent/gate.mjs` rules and lockfile diff, `record.mjs` record parsing,
`cli.mjs` registry and malware lookups), so local checks and the unattended agent agree.
Don't re-implement them inline in `/tmp`.

| Script                                | Does                                                                                                                                                                                                            | Mutates                                          |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `triage.mjs [<pr>...]`                | One row per open Dependabot PR: declared updates, introduced versions, patch-only, CI, deps-agent record. Prints `dossierPrs` for Phase B                                                                       | nothing                                          |
| `vet.mjs <pr>`                        | Supply-chain verdict for the current head: full checks on `name@from→to` transitions not yet in the ledger, plus a matching deps-agent record's code review and flags. Exit 0 clean, 2 flags/aging, 3 hard stop | the local ledger (`.local/deps-vet/ledger.json`) |
| `vet.mjs <pr> --resolve "<evidence>"` | Records the current flags as investigated, for this exact lockfile state only. Refuses hard stops, waits and held PRs                                                                                           | the local ledger                                 |
| `train.mjs <pr>...`                   | Serial merge train: brings each head up to date with main itself, re-vets, waits for green CI (re-runs a cancelled run once), merges at the vetted SHA                                                          | pushes to PR branches, merges                    |

- Run them outside the sandbox (`gh` reads the keychain, npm reads the registry). If the
  active `gh` account can't see the repo, set `GH_TOKEN` for one that can.
- Diffs are taken against the head's merge-base with main, so a stale branch does not show
  main's newer versions as introduced.
- Run long scripts with `run_in_background`. If you pipe through `tee`, use
  `set -o pipefail`, or a STOP exits 0. Logs are in UTC, like GitHub's timestamps.

## Phase A — Preflight (inline)

1. Verify auth: `gh auth status`. If the token is invalid, STOP and tell the user to run
   `! gh auth refresh -h github.com` — nothing below works without it.
2. Enumerate and classify: `node .claude/scripts/deps/triage.mjs` (or
   `triage.mjs $ARGUMENTS` for one PR). It prints a table on stderr and JSON on stdout.
3. Print the list.
4. **A.5 — main CI baseline** (one inline check so N workers don't each re-analyze the same
   failure): `gh run list --branch main --workflow CI --limit 3 --json databaseId,conclusion`.
   If the latest run is red, get the failing job names (`gh run view <id> --json jobs`) and one
   signature line from `--log-failed`. Summarize as ONE line, e.g. "main red on 'E2E Tests
   (critical paths)': login-submit-button never enabled, 35/44 failing — pre-existing". If
   main is red and no bug issue tracks it yet, open one. Note:
   `gh` needs the sandbox override to read the keychain — all these calls are read-only.

## Phase B — Dossiers

**No dossier for patch-only PRs with green CI.** `triage.mjs` marks a PR `patchOnly` when
every declared update is a patch and no introduced version is a major jump (a patch bump
that pulls a transitive major, like mailparser 3.15.9 → nodemailer 11, still gets a
dossier). For those PRs, `vet.mjs` and green CI are the evidence. Glance at the release
notes in the PR body, and if the deps-agent record's `codeReview` is not passing, read the
published-code diff yourself before merging. `dossierPrs` in the triage output lists every
other PR.

**One PR needs a dossier** (`$ARGUMENTS` given, or only one in `dossierPrs`): build it
inline. Run the worker steps yourself (classify, diff, changelog, usage cross-ref, CI
status; they are spelled out in the workflow script). The fan-out is overhead for one PR.

**Several PRs need dossiers**: run the `dep-triage` workflow. Invoke it by scriptPath
(`.claude/workflows/dep-triage.js`), not by name (name resolution can be stale), passing
`args: { prs: <dossierPrs>, mainCi: "<the A.5 one-liner>" }`. It fans out one
**read-only** worker per PR and returns one dossier each: semver delta, diff cleanliness,
breaking changes cross-referenced against our actual usage (file:line), deprecations,
security fixes, adoptable features, engine/peer-dep implications, CI status (baseline-aware:
failures matching `mainCi` are recorded but not re-analyzed), and `packageRisk`.

Treat each dossier as evidence, not verdict: `packageRisk` is deliberately CI-blind (you
combine it with CI state), and `ci.failureReadGuess` is a cheap-model hint. Any PR in
`failedPrs` gets triaged inline like the single-PR case.

## Phase C — Decide (inline, serial — one PR at a time)

Walk the dossiers in this order: `packageRisk: clean` merges first, then fix-then-merge
candidates, then escalations. **Never act on two PRs concurrently** — every npm PR touches
`package-lock.json`, so each merge rebases the siblings.

### 1. Decide — POLICY (combine `packageRisk` with CI state yourself)

- **Non-attribution rule**: a PR-CI red that matches the A.5 main baseline is
  **non-attributable** to the PR — it neither blocks nor validates that PR. If main is red,
  ask the user ONCE (batched, AskUserQuestion) whether to merge the clean PRs over the
  known-pre-existing red; never treat either answer as standing policy for future runs.

**Supply-chain checks: a failure is a question to investigate, not an automatic stop**,
except for the hard stops.

Run `node .claude/scripts/deps/vet.mjs <n>` for every PR. It does the checks below without
repeating work:

- **Checks only new transitions.** The ledger is keyed by transition (`name@from→to`), not
  by version: the publisher, provenance and install-script rules compare a version with the
  one it replaces, so the same `name@to` reached from another version is checked again.
  Transitions missing from the ledger get the deps-agent's registry rules (provenance,
  publisher, install scripts), the publisher-to-unknown-person check for direct and
  transitive versions, the local cooldown and the signature check. Transitions vetted before
  are skipped, except packages that run an install script, which are always re-checked. The
  lockfile-only rules (sources, new packages) always see the whole lockfile.
- **Local cooldown (7 days, the gate's `LIMITS.cooldownDays`).** A young transitive version
  waits. A young direct version waits too, unless it is a security fix: some reviewed GitHub
  advisory affects `name@from` and not `name@to` (the pass names the GHSA ids). A failed
  advisory lookup counts as no fix. A version the registry answered for without a publish
  time is a flag. The record's cooldown is ignored: time only helps.
- **Signature check.** In a scratch directory, `npm ci --ignore-scripts` then
  `npm audit signatures --json`. Invalid or missing signatures, or an `EINTEGRITY` error from
  `npm ci`, are hard stops. A network error (`FETCH_ERROR`, `ECONNRESET`, `ETIMEDOUT`, `E5xx`
  ...) or a failure without a readable result is retried once, then reported as a wait.
- **Adds the deps-agent record only when it matches**: evaluated on this head commit, or on
  any head that introduces exactly the same versions (same `lockFingerprint`). It adds what
  only the record has: its LLM `codeReview` and its other failing fence rules, as flags. A
  stale record adds nothing. It never replaces the local checks: the agent does not check
  transitive publishers or signatures, and a regenerated lockfile can change `resolved` URLs
  without changing the fingerprint.
- **Always re-queries the malware feed** for every introduced version, because an advisory
  can appear after vetting. A feed outage is a wait, never a pass.
- **Held PRs** (`deps:hold`) can be vetted to see where they stand (`held: true` in the
  verdict), but never write the ledger, and `--resolve` refuses them.

Exit 3 is a hard stop (escalate). Exit 2 is a flag to investigate or a version still aging
(wait). After investigating, record the evidence with `vet.mjs <n> --resolve "<what you
found>"`. It records each current flag's key (rule id + a hash of its full detail) for that
exact lockfile state only: a later re-resolution, or the same rule failing for another
reason, asks again. A resolution never marks versions as vetted for other PRs: only a vet run
that is clean on its own (no flag dropped as resolved) adds transitions to the ledger. Keep
the evidence in your final report; the ledger stores only the keys. The script cannot do the
LLM code review: that stays the record's `codeReview`, the dossier, or your own read of the
diff.

- 🛑 **Hard stop (escalate, never resolve yourself)** when ANY holds for a version the PR
  introduces (direct or transitive):
  - a malware advisory:
    `gh api -X GET /advisories -f type=malware -f ecosystem=npm -f affects=<pkg>@<version>`
    is not `[]`;
  - a package source other than `registry.npmjs.org` (any added or changed lockfile entry
    whose `resolved` URL points elsewhere);
  - a new or changed install script: a package gains `hasInstallScript`, or its install
    command differs from the previous version's (`npm view <pkg>@<v> scripts`);
  - a publisher change to an unknown human account: the new version's `_npmUser` is a
    person who is not among the previous version's `maintainers`
    (`npm view <pkg>@<old> maintainers`);
  - `npm audit signatures` reporting invalid or missing signatures, or an integrity error.
    Run it in a scratch directory outside the repo, never in the checkout: copy the PR's
    `package.json` and `package-lock.json` there, then run `npm ci --ignore-scripts`
    (downloads only, runs no package code) and `npm audit signatures`. A network failure is
    not a hard stop: retry later.
- 🔎 **Investigate and resolve yourself**: provenance or source-repo changes, publisher
  changes between bot accounts (e.g. a move to npm trusted publishing from GitHub Actions),
  cooldown edge cases, and every flag from deps-agent's soft rules (its decision record,
  including `codeReview` findings and an `escalate` verdict). Find the root cause: a repo
  redirect (`gh api repos/<old-owner>/<old-repo> --jq .full_name` names the new repo), an
  attestation (`npm view <pkg>@<v> dist.attestations`), registry signatures (the
  `npm audit signatures` check above), the release notes. If it is benign, record the evidence in the final
  report and continue. If you cannot explain it, escalate with what you found.

**Major bumps (including 0.x minors) are never a reason to stop on their own.**

- 🔧 **Migrate**: read the migration guide and the changelog for every version in between,
  map every breaking change to our usage (`file:line`; the dossier's `breakingChanges`
  is the starting point, verify it with Grep), apply the changes on the PR branch (local
  checkout, after the local-execution fence in step 2), and run the full suite including
  E2E (`npm run lint && npm run typecheck && npm run test && npx playwright test`). Commit
  (`fix(deps): migrate to <pkg> <B>`) and push. **Merge** when every affected usage is
  covered and CI is green.
- ⚠️ **Escalate (AskUserQuestion) only for a product decision**: a change users would see,
  a data migration, or security-relevant semantics (auth, sanitization, URL validation,
  crypto) that no test covers. Give a crisp recommendation and the evidence.

- ✅ **Merge** (`gh pr merge <n> --squash --auto --match-head-commit <vetted-sha>`: `--auto`
  respects branch protection, and `--match-head-commit` refuses the merge if the head moved
  after you vetted it, see step 3) when no hard stop applies, every investigated flag is resolved with recorded evidence, any
  migration is applied, and CI is green (or red only with baseline-matching failures the
  user approved merging over). Green CI is the verification signal for PRs that need no
  code change — do not check those out locally. A `deps:needs-human` label is no blocker
  once you have resolved its causes; remove it after the merge
  (`gh pr edit <n> --remove-label deps:needs-human`).

### 2. CI failures — POLICY: fix mechanical failures and migrations, escalate product decisions

Start from the dossier's `ci.logExcerpt` and `failureReadGuess`, but read the logs yourself
before acting (`gh pr checks <n>` / `gh run view <id> --log-failed`).

- **Mechanical or migration** (fix, push, re-wait for green): lockfile drift / peer-dep resolution,
  test snapshot updates, a type signature that shifted, an ESLint/Prettier auto-fixable nit,
  a renamed export with a 1:1 replacement. This is the ONE case for local checkout, and it
  must pass the **local-execution fence** first (below): `gh pr checkout <n>`, install with
  `npm ci --ignore-scripts`, then `npm rebuild better-sqlite3` (the only install script we
  rely on; skip the rebuild if the bump IS better-sqlite3 and escalate instead), make the
  fix, run the affected gates locally
  (`npm run lint && npm run typecheck && npm run test`), commit
  (`fix(deps): adapt to <pkg> <B>`), push, restore with `git checkout <original-branch>`,
  and re-monitor. Sequential only — never while another PR is mid-checkout or mid-merge.
  Breaking changes from a major bump follow the same path (step 1, Migrate).
- **Product decision** (STOP, escalate): a failure that reflects a change users would see,
  a data migration, or security-relevant semantics no test covers. Ask the user with the
  log excerpt and your read of it. A removed API or changed semantics with a clear
  replacement in the migration guide is a migration, not a stop.

**Local-execution fence.** Checking out a PR and running npm or the tests executes the new
package code on this laptop, which holds real credentials (`.env`, SSH keys, the `gh`
token). A compromised release would run here before any gate sees it. Check out and run a
PR locally ONLY when all of these hold for its current head commit:

1. `vet.mjs <n>` exits 0 for this head, or every flag it reported was investigated and
   recorded with `--resolve`. It checks age, malware, install scripts (from the new
   lockfile entry, not just the diff), provenance and publisher itself, and adds the
   matching deps-agent record's `codeReview`. When `source` doesn't mention the record,
   no code review ran: read the package diff yourself before checking out.
2. You install with `--ignore-scripts`, as above.

If any check fails, do NOT check out. Escalate to the user with the proposed fix as a patch
in your message, and let CI (which has no secrets) be the only place the new code runs.

### 3. The merge train — update each branch ourselves, re-vet, merge at the vetted SHA

Every merge makes the siblings' lockfiles stale. Waiting on `@dependabot rebase` costs 15
to 60+ minutes per PR (it was ~80% of a 4.5 h run on 2026-12-30), so once the PRs are
vetted and their flags resolved, run the train in the background:

```bash
mkdir -p .local/deps-vet; set -o pipefail; node .claude/scripts/deps/train.mjs <n1> <n2> ... 2>&1 | tee .local/deps-vet/train.log
```

For each PR, the train brings a stale head up to date itself, re-vets it, and merges it at
that exact SHA once CI is green. The step-by-step mechanics are in the `train.mjs` header.
The policy points:

- **It merges main in rather than rebasing.** A rebase needs a force push, which
  `.claude/secret-scanner.sh` blocks. PRs are squash-merged, so main ends up the same.
  Regenerating the lockfile (`npm install --package-lock-only --ignore-scripts`) runs no
  package code, so it needs no local-execution fence. It regenerates with
  `--min-release-age=7` and one `--min-release-age-exclude=<name>` per declared update
  (npm >= 11.10), so the regeneration itself picks no release younger than the cooldown
  besides the PR's own. If no version old enough satisfies a range, npm fails, the merge is
  aborted and the train stops with exit 7.
- **It only rides plain PRs.** The train accepts a Dependabot npm PR that touches only
  `package.json` and `package-lock.json`, and whose commits since main are Dependabot's or
  its own merge commits (two parents, subject `chore(deps): merge main into ...`). Anything
  else is exit 8. `vet.mjs` is looser: it only requires a Dependabot npm PR, so a PR with
  a migration commit can still be vetted.
- **Fallback rebase request, once.** When regenerating dropped a declared update, the train
  posts `@dependabot rebase` once and waits up to 3 min for Dependabot's +1 reaction on that
  comment (exit 6 if none: retry later, or comment `@dependabot recreate`), then up to 90 min
  for the new head, without re-posting.
- **CI.** A cancelled CI run is re-run once (`gh run rerun`); a second interruption is exit 9.
  A rejected push (the branch moved while the train worked) is exit 5, like a head that
  moves while waiting for CI.
- **Updating can change versions, not just the base.** A re-resolved range or a Dependabot
  rebase can bring a newer release (on 2026-12-20 that put 69 unvetted versions on main),
  which is why every head is re-vetted. On exit 2, investigate, run
  `vet.mjs <n> --resolve "<evidence>"`, and restart the train with the remaining PRs. For
  a new version of a direct dependency, also re-read its changelog from the vetted version
  (step 1, Migrate).
- **Exits 7 and 8 need you.** Exit 7 is a `package.json` conflict, a dropped update on a
  branch Dependabot will no longer rebase, or a failed lockfile regeneration: merge main in
  by hand. Exit 8 is a PR that is not a plain Dependabot npm PR; the train never touches
  those.

A PR the train pushed to is no longer a pure Dependabot PR. The deps-agent's `author` hard
gate fails on it, and Dependabot treats it as "edited by someone else": it stops rebasing
and updating it. That is expected: the train merges it in the same run. **Recovery** when
it could not (the train stopped on that PR): comment `@dependabot recreate` to un-freeze it.
Dependabot rebuilds the branch from scratch, dropping our merge commit, and the PR goes back
through triage and vet.

If Dependabot closes a queued PR mid-train as **superseded by a newer version**, that's
benign. The train skips closed PRs: count it as handled and triage the successor next
cycle.

### 4. Adoptable new features — POLICY: open a tracking issue/todo

For each dossier `adoptableFeatures` entry, do NOT act on it in this PR. Instead:
`gh issue create --title "chore: evaluate <feature> from <pkg> <B>" --label enhancement --body "<what it is, where we'd use it, link to changelog>"`
If `gh issue create` isn't available/permitted, append a line to `TECH_DEBT.md` instead.

## Final report

Print a table: PR | pkg A→B | semver | usage impact | pkg risk | decision | CI | notes —
flag any row where your decision differs from what `packageRisk` alone would suggest, and why
(usually the CI axis).
Then list: merged, escalated (with the open questions), and tracking issues opened.

## Guardrails

- **Workers never mutate**: no checkout, no merge, no push, no file edits, no `npm ci`, no
  touching `data/`. All mutations happen here in Phase C, serially. (The workflow prompt
  enforces this too — but if a dossier reports it changed something, stop and tell the user.)
- Never run a PR's dependency code on this machine unless it passed the local-execution
  fence (step 2).
- **Pre-authorized** (no need to ask): pushing non-Dependabot commits to a PR branch
  (merging `main` in, which includes the train's merge-and-regenerate commits, aligning
  peer packages, migration changes); merging over a
  `deps:needs-human` label once you have resolved its causes; removing that label after
  the merge; closing duplicate feature issues.
- Never merge a PR labeled `deps:hold`, and never resolve a hard stop yourself.
- Never merge while required checks are pending/failing (use `--auto`, don't force).
- Never edit `.github/workflows/`, `.env`, `infra/`, or `docs/architecture.md` to make a bump
  pass — those are protected; escalate instead.
- One PR's failure must not block triage of the others — continue and report.
- The ledger (`.local/deps-vet/ledger.json`) is append-only, written only by `vet.mjs`.
  Never edit it by hand to get past a flag: investigate, then use `--resolve`. An old
  ledger keyed by `versions` is ignored (everything is checked once more).
