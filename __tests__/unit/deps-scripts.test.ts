import { describe, it, expect } from 'vitest';
import {
  FENCE_RULES,
  TRAIN_MERGE_SUBJECT,
  addToLedger,
  ciDetailOf,
  classifyPr,
  classifySignatureRun,
  commentIdFromUrl,
  dependabotAcked,
  filterResolved,
  flagKey,
  localCooldown,
  lockfileConflictPlan,
  missingUpdates,
  needsDossier,
  parseLedger,
  prShapeProblems,
  publisherHardStops,
  recordCoverage,
  regenerateLockArgs,
  resolveLedger,
  runIdFromDetailsUrl,
  securityFixIds,
  shouldRecordTransitions,
  supplyChainVerdict,
  trainShapeProblems,
  transitionKey,
  versionsToCheck,
  youngDirectFacts,
} from '../../.claude/scripts/deps/lib.mjs';

const passing = (ids: readonly string[]) =>
  ids.map((id) => ({ id, kind: 'soft', status: 'pass', detail: 'ok' }));

describe('recordCoverage', () => {
  const record = { headSha: 'aaa', lockFingerprint: 'fp1', rules: passing(FENCE_RULES) };

  it('covers the PR when the record was evaluated on the same head commit', () => {
    expect(recordCoverage(record, { headSha: 'aaa', fingerprint: 'other' })).toEqual({
      covered: true,
      failing: [],
    });
  });

  it('covers the PR when the head moved but the introduced versions are identical', () => {
    expect(recordCoverage(record, { headSha: 'bbb', fingerprint: 'fp1' }).covered).toBe(true);
  });

  it('does not cover a head whose introduced versions differ', () => {
    expect(recordCoverage(record, { headSha: 'bbb', fingerprint: 'fp2' }).covered).toBe(false);
  });

  it('adds nothing from a stale record (different head and fingerprint)', () => {
    const stale = {
      ...record,
      rules: [{ id: 'codeReview', kind: 'soft', status: 'fail', detail: 'suspicious code: x' }],
    };
    expect(recordCoverage(stale, { headSha: 'bbb', fingerprint: 'fp2' })).toEqual({
      covered: false,
      failing: [],
    });
  });

  it('does not cover anything without a record', () => {
    expect(recordCoverage(null, { headSha: 'aaa', fingerprint: 'fp1' }).covered).toBe(false);
  });

  it("drops the record's cooldown: the local cooldown supersedes it (time only helps)", () => {
    const rules = [
      ...passing(FENCE_RULES.filter((id) => id !== 'cooldown')),
      { id: 'cooldown', kind: 'soft', status: 'pending', detail: 'waiting: x@1.0.1' },
    ];
    expect(recordCoverage({ ...record, rules }, { headSha: 'aaa', fingerprint: 'fp1' })).toEqual({
      covered: true,
      failing: [],
    });
  });

  it('lists fence rules that failed, are pending, or are missing from the record (as failed), except cooldown', () => {
    const rules = [
      ...passing(FENCE_RULES.filter((id) => !['cooldown', 'codeReview', 'publisher'].includes(id))),
      { id: 'cooldown', kind: 'soft', status: 'fail', detail: 'published < 7d ago: x@1.0.1' },
      { id: 'codeReview', kind: 'soft', status: 'pending', detail: 'not assessed yet' },
    ];
    const { covered, failing } = recordCoverage(
      { ...record, rules },
      { headSha: 'aaa', fingerprint: 'fp1' },
    );
    expect(covered).toBe(true);
    expect(failing.map((r: { id: string }) => r.id).sort()).toEqual(['codeReview', 'publisher']);
  });
});

describe('classifyPr', () => {
  it('is patch-only when every declared update and every introduced version is a patch', () => {
    const pr = classifyPr({
      updates: [{ name: 'marked', from: '18.4.2', to: '18.4.4' }],
      changed: [{ name: 'marked', from: '18.4.2', to: '18.4.4' }],
    });
    expect(pr.patchOnly).toBe(true);
  });

  it('is not patch-only when a declared update is a minor', () => {
    const pr = classifyPr({
      updates: [{ name: 'imapflow', from: '2.9.1', to: '2.15.1' }],
      changed: [{ name: 'imapflow', from: '2.9.1', to: '2.15.1' }],
    });
    expect(pr.patchOnly).toBe(false);
  });

  it('is not patch-only when a patch bump pulls a transitive major (mailparser → nodemailer 11)', () => {
    const pr = classifyPr({
      updates: [{ name: 'mailparser', from: '3.15.5', to: '3.15.9' }],
      changed: [
        { name: 'mailparser', from: '3.15.5', to: '3.15.9' },
        { name: 'nodemailer', from: '10.6.7', to: '11.1.0' },
      ],
    });
    expect(pr.patchOnly).toBe(false);
    expect(pr.transitiveMajors).toEqual(['nodemailer 10.6.7→11.1.0']);
  });

  it('is not patch-only when the declared versions are unknown', () => {
    expect(classifyPr({ updates: [], changed: [] }).patchOnly).toBe(false);
    expect(
      classifyPr({ updates: [{ name: 'x', from: null, to: '1.0.1' }], changed: [] }).patchOnly,
    ).toBe(false);
  });

  it('allows brand-new transitive packages in a patch-only PR', () => {
    const pr = classifyPr({
      updates: [{ name: 'a', from: '1.0.0', to: '1.0.1' }],
      changed: [
        { name: 'a', from: '1.0.0', to: '1.0.1' },
        { name: 'b', from: null, to: '0.0.5' },
      ],
    });
    expect(pr.patchOnly).toBe(true);
  });
});

describe('needsDossier', () => {
  it('skips the dossier worker only for a patch-only PR with green CI', () => {
    expect(needsDossier({ patchOnly: true, ci: 'green' })).toBe(false);
    expect(needsDossier({ patchOnly: true, ci: 'red' })).toBe(true);
    expect(needsDossier({ patchOnly: true, ci: 'pending' })).toBe(true);
    expect(needsDossier({ patchOnly: false, ci: 'green' })).toBe(true);
  });
});

describe('transitionKey', () => {
  it('keys a change by name, previous and introduced version', () => {
    expect(transitionKey({ name: 'a', from: '1.0.0', to: '1.0.1' })).toBe('a@1.0.0→1.0.1');
  });

  it('keys a package new to the lockfile with an empty previous version', () => {
    expect(transitionKey({ name: 'b', from: null, to: '0.0.5' })).toBe('b@→0.0.5');
  });
});

describe('versionsToCheck', () => {
  const changed = [
    { name: 'a', from: '1.0.0', to: '1.0.1', installScript: false },
    { name: 'b', from: '2.0.0', to: '2.1.0', installScript: false },
    { name: 'esbuild', from: '0.28.1', to: '0.28.2', installScript: true },
  ];

  it('checks only transitions the ledger has not vetted yet', () => {
    const out = versionsToCheck(changed.slice(0, 2), new Set(['a@1.0.0→1.0.1']));
    expect(out.map((c: { name: string }) => c.name)).toEqual(['b']);
  });

  it('checks the same name@to again when it is reached from a different version', () => {
    const out = versionsToCheck(
      [{ name: 'a', from: '0.9.0', to: '1.0.1', installScript: false }],
      new Set(['a@1.0.0→1.0.1']),
    );
    expect(out.map((c: { name: string }) => c.name)).toEqual(['a']);
  });

  it('always re-checks install-script packages, even when vetted before', () => {
    const vetted = new Set(changed.map(transitionKey));
    const out = versionsToCheck(changed, vetted);
    expect(out.map((c: { name: string }) => c.name)).toEqual(['esbuild']);
  });
});

describe('supplyChainVerdict', () => {
  const rule = (id: string, status: string, detail = id) => ({ id, kind: 'soft', status, detail });

  it('is clean when every supply-chain rule passes', () => {
    const v = supplyChainVerdict([
      rule('sources', 'pass'),
      rule('cooldown', 'pass'),
      rule('provenance', 'pass'),
    ]);
    expect(v).toEqual({ hardStops: [], flags: [], flagKeys: [], waiting: [] });
  });

  it('turns foreign sources, malware and install-script changes into hard stops', () => {
    const v = supplyChainVerdict([
      rule('sources', 'fail'),
      rule('malware', 'fail'),
      rule('installScripts', 'fail'),
    ]);
    expect(v.hardStops).toHaveLength(3);
    expect(v.flags).toEqual([]);
  });

  it('turns every other failure into a flag, including rules it does not know', () => {
    const v = supplyChainVerdict([
      rule('provenance', 'fail'),
      rule('publisher', 'fail'),
      rule('cooldown', 'fail'),
      rule('codeReview', 'fail'),
      rule('someFutureRule', 'fail'),
    ]);
    expect(v.hardStops).toEqual([]);
    expect(v.flags).toHaveLength(5);
    expect(v.flagKeys).toHaveLength(5);
  });

  it('keeps a readable line and a waiver key for every flag', () => {
    const r = rule('provenance', 'fail', 'x@1.0.1 (provenance dropped)');
    const v = supplyChainVerdict([r]);
    expect(v.flags).toEqual(['provenance: x@1.0.1 (provenance dropped)']);
    expect(v.flagKeys).toEqual([flagKey(r)]);
  });

  it('reports aging versions and an unreachable registry as waiting', () => {
    const v = supplyChainVerdict([rule('cooldown', 'pending'), rule('registry', 'pending')]);
    expect(v.waiting).toHaveLength(2);
  });

  it('adds extra hard stops (publisher moved to an unknown human, failed signatures)', () => {
    const v = supplyChainVerdict([], ['x@1.0.1 published by mallory, not a maintainer of x@1.0.0']);
    expect(v.hardStops).toEqual(['x@1.0.1 published by mallory, not a maintainer of x@1.0.0']);
  });
});

describe('publisherHardStops', () => {
  const fact = (
    publisher: string,
    prevPublisher: string,
    prevMaintainers: string[] | null,
    attested = false,
  ) => ({
    name: 'x',
    version: '1.0.1',
    from: '1.0.0',
    publisher,
    prevPublisher,
    prevMaintainers,
    attested,
  });

  it('passes when the publisher is unchanged', () => {
    expect(publisherHardStops([fact('alice', 'alice', null)])).toEqual([]);
  });

  it('passes a new publisher who was already a maintainer of the previous version', () => {
    expect(publisherHardStops([fact('bob', 'alice', ['alice', 'bob'])])).toEqual([]);
  });

  it('passes an attested version built by CI (the provenance rule checks its repo)', () => {
    expect(publisherHardStops([fact('GitHub Actions', 'alice', ['alice'], true)])).toEqual([]);
  });

  it('stops on an unattested publisher who is not among the previous maintainers', () => {
    const out = publisherHardStops([fact('mallory', 'alice', ['alice'])]);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('mallory');
  });

  it('stops when the previous maintainers are unknown', () => {
    expect(publisherHardStops([fact('mallory', 'alice', null)])).toHaveLength(1);
  });
});

describe('lockfileConflictPlan', () => {
  it('needs nothing special for a clean merge', () => {
    expect(lockfileConflictPlan([])).toBe('clean');
  });

  it("takes main's lockfile and regenerates it when only the lockfile conflicts", () => {
    expect(lockfileConflictPlan(['package-lock.json'])).toBe('take-main-lockfile');
  });

  it('aborts when package.json or any other file conflicts', () => {
    expect(lockfileConflictPlan(['package.json', 'package-lock.json'])).toBe('abort');
    expect(lockfileConflictPlan(['src/x.ts'])).toBe('abort');
  });
});

describe('missingUpdates', () => {
  const lockfile = {
    packages: {
      '': { name: 'gleanary' },
      'node_modules/minimatch': { version: '11.0.31' },
      'node_modules/eslint/node_modules/minimatch': { version: '3.1.5' },
      'node_modules/lucide-react': { version: '1.96.0' },
      'node_modules/string-width-cjs': { name: 'string-width', version: '4.2.3' },
    },
  };

  it('finds every declared update still in the regenerated lockfile', () => {
    const updates = [
      { name: 'minimatch', to: '11.0.31' },
      { name: 'string-width', to: '4.2.3' },
    ];
    expect(missingUpdates(updates, lockfile)).toEqual([]);
  });

  it('accepts a newer version of the same major (a range re-resolved past the declared one)', () => {
    expect(missingUpdates([{ name: 'lucide-react', to: '1.95.0' }], lockfile)).toEqual([]);
  });

  it('reports an indirect update the regeneration dropped (main lockfile taken on conflict)', () => {
    expect(missingUpdates([{ name: 'minimatch', to: '11.0.40' }], lockfile)).toEqual([
      'minimatch@11.0.40',
    ]);
    expect(missingUpdates([{ name: 'absent', to: '1.0.0' }], lockfile)).toEqual(['absent@1.0.0']);
  });

  it('does not accept a different major as the declared update', () => {
    expect(missingUpdates([{ name: 'lucide-react', to: '0.9.0' }], lockfile)).toEqual([
      'lucide-react@0.9.0',
    ]);
  });
});

describe('prShapeProblems', () => {
  const ok = {
    author: 'app/dependabot',
    branch: 'dependabot/npm_and_yarn/minimatch-11.0.31',
    files: ['package.json', 'package-lock.json'],
  };

  it('accepts a Dependabot npm PR that touches only the manifest and lockfile', () => {
    expect(prShapeProblems(ok)).toEqual([]);
  });

  it('rejects a PR opened by anyone else', () => {
    expect(prShapeProblems({ ...ok, author: 'mallory' })).toEqual([
      'author mallory is not Dependabot',
    ]);
  });

  it('rejects a non-npm Dependabot branch', () => {
    expect(prShapeProblems({ ...ok, branch: 'dependabot/github_actions/x' })).toHaveLength(1);
  });

  it('accepts a Dependabot npm PR that also touches other files (a migration commit)', () => {
    const withSource = { ...ok, files: ['package-lock.json', 'src/lib/x.ts'] };
    expect(prShapeProblems(withSource)).toEqual([]);
  });
});

describe('trainShapeProblems', () => {
  const dependabot = {
    email: '49699333+dependabot[bot]@users.noreply.github.com',
    parents: 1,
    subject: 'chore(deps): bump minimatch from 11.0.30 to 11.0.31',
  };
  const trainMerge = {
    email: 'noreply@example.com',
    parents: 2,
    subject: `${TRAIN_MERGE_SUBJECT}dependabot/npm_and_yarn/minimatch-11.0.31 and regenerate package-lock.json`,
  };
  const ok = {
    author: 'app/dependabot',
    branch: 'dependabot/npm_and_yarn/minimatch-11.0.31',
    files: ['package.json', 'package-lock.json'],
    commits: [dependabot],
  };

  it('accepts a plain Dependabot npm PR', () => {
    expect(trainShapeProblems(ok)).toEqual([]);
  });

  it('accepts Dependabot commits plus a train merge commit', () => {
    expect(trainShapeProblems({ ...ok, commits: [trainMerge, dependabot] })).toEqual([]);
  });

  it('still applies the vet rules (author, branch)', () => {
    expect(trainShapeProblems({ ...ok, author: 'mallory' })).toEqual([
      'author mallory is not Dependabot',
    ]);
  });

  it('rejects a PR that changes any other file (e.g. a planted .npmrc)', () => {
    expect(trainShapeProblems({ ...ok, files: ['package-lock.json', '.npmrc'] })).toEqual([
      'touches files other than package.json/package-lock.json: .npmrc',
    ]);
  });

  it('rejects a commit by anyone else', () => {
    const out = trainShapeProblems({
      ...ok,
      commits: [{ email: 'me@example.com', parents: 1, subject: 'fix(deps): adapt' }, dependabot],
    });
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('me@example.com');
  });

  it('rejects a lookalike Dependabot email (exact match only)', () => {
    const fake = { ...dependabot, email: 'x@dependabot.evil' };
    expect(trainShapeProblems({ ...ok, commits: [fake] })).toHaveLength(1);
  });

  it('rejects a merge commit whose subject is not the train template', () => {
    expect(
      trainShapeProblems({ ...ok, commits: [{ ...trainMerge, subject: 'Merge main' }] }),
    ).toHaveLength(1);
  });

  it('rejects a single-parent commit using the train subject', () => {
    expect(trainShapeProblems({ ...ok, commits: [{ ...trainMerge, parents: 1 }] })).toHaveLength(1);
  });
});

describe('addToLedger', () => {
  it('adds new specs and never removes or rewrites existing entries', () => {
    const before = { 'a@1.0.0→1.0.1': { at: '2026-12-01T00:00:00.000Z', by: 'local' } };
    const after = addToLedger(
      before,
      ['a@1.0.0→1.0.1', 'b@2.0.0→2.1.0'],
      'deps-agent',
      '2026-12-30T00:00:00.000Z',
    );
    expect(after).toEqual({
      'a@1.0.0→1.0.1': { at: '2026-12-01T00:00:00.000Z', by: 'local' },
      'b@2.0.0→2.1.0': { at: '2026-12-30T00:00:00.000Z', by: 'deps-agent' },
    });
    expect(before).toEqual({ 'a@1.0.0→1.0.1': { at: '2026-12-01T00:00:00.000Z', by: 'local' } });
  });

  it('keeps the evidence of an investigation with the new entries only', () => {
    const before = { 'a@1.0.0→1.0.1': { at: '2026-12-01T00:00:00.000Z', by: 'local' } };
    const after = addToLedger(
      before,
      ['a@1.0.0→1.0.1', 'next@16.5.2→16.5.3'],
      'investigated',
      'T',
      'attested by vercel/next.js',
    );
    expect(after['a@1.0.0→1.0.1']).toEqual({ at: '2026-12-01T00:00:00.000Z', by: 'local' });
    expect(after['next@16.5.2→16.5.3']).toEqual({
      at: 'T',
      by: 'investigated',
      evidence: 'attested by vercel/next.js',
    });
  });
});

describe('localCooldown', () => {
  const now = new Date('2026-12-31T00:00:00Z');
  const old = '2026-12-01T00:00:00Z';
  const young = '2026-12-29T00:00:00Z';
  const fact = (over: Record<string, unknown> = {}) => ({
    name: 'x',
    from: '1.0.0',
    version: '1.0.1',
    direct: false,
    publishedAt: old,
    registryError: false,
    ...over,
  });
  const statuses = (rules: { status: string }[]) => rules.map((r) => r.status);

  it('passes when every introduced version is older than the cooldown', () => {
    const out = localCooldown([fact(), fact({ name: 'y', direct: true })], now, new Map());
    expect(statuses(out)).toEqual(['pass']);
    expect(out[0]?.id).toBe('cooldown');
  });

  it('waits on a young transitive version', () => {
    const out = localCooldown([fact({ publishedAt: young })], now, new Map());
    expect(statuses(out)).toEqual(['pending']);
    expect(out[0]?.detail).toContain('x@1.0.1');
  });

  it('waits on a young direct version that fixes no advisory', () => {
    expect(
      statuses(localCooldown([fact({ direct: true, publishedAt: young })], now, new Map())),
    ).toEqual(['pending']);
  });

  it('passes a young direct version that fixes an advisory, naming the fix', () => {
    const out = localCooldown(
      [fact({ direct: true, publishedAt: young })],
      now,
      new Map([['x@1.0.1', ['GHSA-aaaa-bbbb-cccc']]]),
    );
    expect(statuses(out)).toEqual(['pass']);
    expect(out[0]?.detail).toContain('GHSA-aaaa-bbbb-cccc');
  });

  it('does not fast-track a young transitive version, even with a fix entry', () => {
    const out = localCooldown(
      [fact({ publishedAt: young })],
      now,
      new Map([['x@1.0.1', ['GHSA-aaaa-bbbb-cccc']]]),
    );
    expect(statuses(out)).toEqual(['pending']);
  });

  it('fails (a flag) when the registry answered without a publish time', () => {
    const out = localCooldown([fact({ publishedAt: null })], now, new Map());
    expect(statuses(out)).toEqual(['fail']);
    expect(out[0]?.detail).toContain('x@1.0.1');
  });

  it('reports a missing publish time and a young version separately, so neither hides the other', () => {
    const out = localCooldown(
      [fact({ publishedAt: null }), fact({ name: 'y', publishedAt: young })],
      now,
      new Map(),
    );
    expect(statuses(out).sort()).toEqual(['fail', 'pending']);
  });

  it('skips versions the registry did not answer for (the registry rule waits on them)', () => {
    expect(
      statuses(localCooldown([fact({ publishedAt: null, registryError: true })], now, new Map())),
    ).toEqual(['pass']);
  });
});

describe('youngDirectFacts', () => {
  const now = new Date('2026-12-31T00:00:00Z');
  it('selects only young direct updates of an existing package', () => {
    const facts = [
      {
        name: 'a',
        from: '1.0.0',
        version: '1.0.1',
        direct: true,
        publishedAt: '2026-12-30T00:00:00Z',
      },
      {
        name: 'b',
        from: '1.0.0',
        version: '1.0.1',
        direct: false,
        publishedAt: '2026-12-30T00:00:00Z',
      },
      {
        name: 'c',
        from: '1.0.0',
        version: '1.0.1',
        direct: true,
        publishedAt: '2026-11-01T00:00:00Z',
      },
      {
        name: 'd',
        from: null,
        version: '1.0.1',
        direct: true,
        publishedAt: '2026-12-30T00:00:00Z',
      },
      { name: 'e', from: '1.0.0', version: '1.0.1', direct: true, publishedAt: null },
    ];
    expect(youngDirectFacts(facts, now).map((f: { name: string }) => f.name)).toEqual(['a']);
  });
});

describe('securityFixIds', () => {
  it('is the advisories affecting the old version but not the new one', () => {
    expect(securityFixIds(['GHSA-1', 'GHSA-2'], ['GHSA-2'])).toEqual(['GHSA-1']);
  });

  it('is empty when every advisory also affects the new version, or none exists', () => {
    expect(securityFixIds(['GHSA-1'], ['GHSA-1'])).toEqual([]);
    expect(securityFixIds([], [])).toEqual([]);
  });
});

describe('regenerateLockArgs', () => {
  it('regenerates with the cooldown as a minimum release age, excluding each declared package', () => {
    const args = regenerateLockArgs(
      [{ name: 'next' }, { name: '@types/node' }, { name: 'next' }],
      7,
    );
    expect(args.slice(0, 3)).toEqual(['install', '--package-lock-only', '--ignore-scripts']);
    expect(args).toContain('--min-release-age=7');
    expect(args.filter((a: string) => a.startsWith('--min-release-age-exclude='))).toEqual([
      '--min-release-age-exclude=next',
      '--min-release-age-exclude=@types/node',
    ]);
  });
});

describe('parseLedger', () => {
  it('loads an empty ledger from nothing', () => {
    expect(parseLedger(null)).toEqual({ transitions: {}, resolved: {} });
  });

  it('ignores an old ledger keyed by versions', () => {
    expect(parseLedger({ versions: { 'a@1.0.1': { at: 'T', by: 'local' } } })).toEqual({
      transitions: {},
      resolved: {},
    });
  });

  it('keeps transitions and resolved flags', () => {
    const data = {
      transitions: { 'a@1.0.0→1.0.1': { at: 'T', by: 'local' } },
      resolved: { fp: ['k'] },
    };
    expect(parseLedger(data)).toEqual(data);
  });
});

describe('filterResolved and flagKey', () => {
  const rule = (detail: string) => ({ id: 'provenance', kind: 'soft', status: 'fail', detail });

  it('gives the same key to the same rule detail and a different key to another detail', () => {
    expect(flagKey(rule('x@1.0.1 (provenance dropped)'))).toBe(
      flagKey(rule('x@1.0.1 (provenance dropped)')),
    );
    expect(flagKey(rule('x@1.0.1 (provenance dropped)'))).not.toBe(
      flagKey(rule('x@1.0.2 (provenance dropped)')),
    );
    expect(flagKey(rule('a'))).toMatch(/^provenance:/);
  });

  it('drops flags whose key was resolved and counts them', () => {
    const v = supplyChainVerdict([rule('a'), rule('b')]);
    const out = filterResolved(v, [flagKey(rule('a'))]);
    expect(out.flags).toEqual(['provenance: b']);
    expect(out.flagKeys).toEqual([flagKey(rule('b'))]);
    expect(out.dropped).toBe(1);
  });

  it('never matches a legacy raw-text resolution', () => {
    const v = supplyChainVerdict([rule('a')]);
    const out = filterResolved(v, ['provenance: a']);
    expect(out.flags).toEqual(['provenance: a']);
    expect(out.dropped).toBe(0);
  });

  it('deduplicates flags with the same key', () => {
    const v = supplyChainVerdict([rule('a'), rule('a')]);
    expect(filterResolved(v, []).flags).toEqual(['provenance: a']);
  });
});

describe('shouldRecordTransitions', () => {
  const clean = {
    checked: ['a@1.0.0→1.0.1'],
    hardStops: [],
    flags: [],
    waiting: [],
    dropped: 0,
    held: false,
  };

  it('records the checked transitions of a clean verdict', () => {
    expect(shouldRecordTransitions(clean)).toBe(true);
  });

  it('does not record when the verdict is clean only because resolved flags were filtered out', () => {
    expect(shouldRecordTransitions({ ...clean, dropped: 1 })).toBe(false);
  });

  it('does not record for a held PR', () => {
    expect(shouldRecordTransitions({ ...clean, held: true })).toBe(false);
  });

  it('does not record with flags, waits, hard stops, or nothing checked', () => {
    expect(shouldRecordTransitions({ ...clean, flags: ['x'] })).toBe(false);
    expect(shouldRecordTransitions({ ...clean, waiting: ['x'] })).toBe(false);
    expect(shouldRecordTransitions({ ...clean, hardStops: ['x'] })).toBe(false);
    expect(shouldRecordTransitions({ ...clean, checked: [] })).toBe(false);
  });
});

describe('resolveLedger', () => {
  const ledger = {
    transitions: { 'a@1.0.0→1.0.1': { at: 'T', by: 'local' } },
    resolved: { fp1: ['provenance:old'] },
  };
  const verdict = {
    fingerprint: 'fp1',
    held: false,
    checked: ['b@1.0.0→2.0.0'],
    hardStops: [],
    waiting: [],
    flags: ['provenance: b'],
    flagKeys: ['provenance:new'],
  };

  it('adds the flag keys under the fingerprint and never adds transitions', () => {
    const next = resolveLedger(ledger, verdict);
    expect(next.transitions).toEqual(ledger.transitions);
    expect(next.resolved).toEqual({ fp1: ['provenance:old', 'provenance:new'] });
    expect(ledger.resolved.fp1).toEqual(['provenance:old']);
  });

  it('refuses a held PR', () => {
    expect(() => resolveLedger(ledger, { ...verdict, held: true })).toThrow('PR is on hold');
  });

  it('refuses hard stops and waits', () => {
    expect(() => resolveLedger(ledger, { ...verdict, hardStops: ['x'] })).toThrow();
    expect(() => resolveLedger(ledger, { ...verdict, waiting: ['x'] })).toThrow();
  });
});

describe('classifySignatureRun', () => {
  it('is clean when npm ci succeeded', () => {
    expect(classifySignatureRun({ step: 'ci', ok: true, stdout: '', stderr: '' })).toEqual({});
  });

  it('is clean when the audit verified everything', () => {
    expect(
      classifySignatureRun({
        step: 'audit',
        ok: true,
        stdout: JSON.stringify({ invalid: [], missing: [] }),
        stderr: '',
      }),
    ).toEqual({});
  });

  it('hard-stops on invalid signatures', () => {
    const out = classifySignatureRun({
      step: 'audit',
      ok: false,
      stdout: JSON.stringify({
        invalid: [{ name: 'x', version: '1.0.1', code: 'EINTEGRITYSIGNATURE' }],
        missing: [],
      }),
      stderr: '',
    });
    expect(out.hardStop).toContain('x@1.0.1');
    expect(out.waiting).toBeUndefined();
  });

  it('hard-stops on missing signatures', () => {
    const out = classifySignatureRun({
      step: 'audit',
      ok: false,
      stdout: JSON.stringify({ invalid: [], missing: [{ name: 'y', version: '2.0.0' }] }),
      stderr: '',
    });
    expect(out.hardStop).toContain('y@2.0.0');
  });

  it('hard-stops on an integrity error from npm ci', () => {
    const out = classifySignatureRun({
      step: 'ci',
      ok: false,
      stdout: '',
      stderr: 'npm error code EINTEGRITY\nnpm error sha512-... integrity checksum failed',
    });
    expect(out.hardStop).toContain('EINTEGRITY');
  });

  it.each<['ci' | 'audit', string]>([
    ['ci', 'npm error code FETCH_ERROR\nnpm error network request failed'],
    ['ci', 'npm error code ECONNRESET\nnpm error network aborted'],
    ['ci', 'npm error code E503\nnpm error 503 Service Unavailable'],
  ])('waits on a network failure (%s: %s)', (step, stderr) => {
    const out = classifySignatureRun({ step, ok: false, stdout: '', stderr });
    expect(out.waiting).toBeTruthy();
    expect(out.hardStop).toBeUndefined();
  });

  it('waits on an audit error reported as JSON (npm --json error object)', () => {
    const out = classifySignatureRun({
      step: 'audit',
      ok: false,
      stdout: JSON.stringify({ error: { code: 'ETIMEDOUT', summary: 'timed out', detail: '' } }),
      stderr: '',
    });
    expect(out.waiting).toContain('ETIMEDOUT');
  });

  it('waits on an audit failure without parseable JSON', () => {
    const out = classifySignatureRun({ step: 'audit', ok: false, stdout: 'oops', stderr: '' });
    expect(out.waiting).toBeTruthy();
    expect(out.hardStop).toBeUndefined();
  });
});

describe('CI detail', () => {
  const run = (
    id: number,
    name: string,
    status: string,
    conclusion: string | null,
    details_url = '',
  ) => ({
    id,
    name,
    status,
    conclusion,
    details_url,
  });
  const required = [
    'Lint',
    'Type-check',
    'Unit + Integration Tests',
    'E2E Tests (critical paths)',
    'Docker image smoke test',
  ];
  const green = required.map((n, i) => run(i + 1, n, 'completed', 'success'));

  it('parses the run id from an Actions check run details_url', () => {
    expect(runIdFromDetailsUrl('https://github.com/o/r/actions/runs/123456789/job/987654321')).toBe(
      123456789,
    );
  });

  it('finds no run id in a non-Actions details_url', () => {
    expect(runIdFromDetailsUrl('https://ci.example.com/build/42')).toBeNull();
    expect(runIdFromDetailsUrl(null)).toBeNull();
  });

  it('is green when every required check succeeded', () => {
    expect(ciDetailOf(green)).toEqual({
      state: 'green',
      interruptedRuns: [],
      interruptedChecks: [],
    });
  });

  it('is red when a check failed', () => {
    expect(ciDetailOf([...green, run(10, 'Lint', 'completed', 'failure')]).state).toBe('red');
  });

  it('is pending while a required check runs', () => {
    expect(ciDetailOf([...green, run(10, 'Lint', 'in_progress', null)]).state).toBe('pending');
  });

  it('is interrupted when the latest attempt of a check was cancelled, with its run and check ids', () => {
    const url = 'https://github.com/o/r/actions/runs/555/job/1';
    expect(ciDetailOf([...green, run(10, 'Lint', 'completed', 'cancelled', url)])).toEqual({
      state: 'interrupted',
      interruptedRuns: [555],
      interruptedChecks: [10],
    });
  });

  it('is green again once the re-run succeeded', () => {
    const url = 'https://github.com/o/r/actions/runs/555/job/1';
    const runs = [
      run(0, 'Lint', 'completed', 'cancelled', url),
      ...green.slice(1),
      run(20, 'Lint', 'completed', 'success', url),
    ];
    expect(ciDetailOf(runs).state).toBe('green');
  });
});

describe('Dependabot rebase acknowledgement', () => {
  it('reads the comment id from the URL gh pr comment prints', () => {
    expect(commentIdFromUrl('https://github.com/o/r/pull/212#issuecomment-2741234567\n')).toBe(
      2741234567,
    );
    expect(commentIdFromUrl('')).toBeNull();
  });

  it("is acknowledged only by Dependabot's +1 reaction", () => {
    expect(dependabotAcked([{ content: '+1', user: { login: 'dependabot[bot]' } }])).toBe(true);
    expect(dependabotAcked([{ content: '+1', user: { login: 'mallory' } }])).toBe(false);
    expect(dependabotAcked([{ content: 'eyes', user: { login: 'dependabot[bot]' } }])).toBe(false);
    expect(dependabotAcked([])).toBe(false);
  });
});
