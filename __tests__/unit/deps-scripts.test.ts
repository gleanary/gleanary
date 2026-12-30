import { describe, it, expect } from 'vitest';
import {
  FENCE_RULES,
  addToLedger,
  classifyPr,
  lockfileConflictPlan,
  missingUpdates,
  needsDossier,
  prShapeProblems,
  publisherHardStops,
  recordCoverage,
  supplyChainVerdict,
  versionsToCheck,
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

  it('does not cover anything without a record', () => {
    expect(recordCoverage(null, { headSha: 'aaa', fingerprint: 'fp1' }).covered).toBe(false);
  });

  it('lists fence rules that failed, are pending, or are missing from the record (as failed)', () => {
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
    expect(failing.map((r: { id: string }) => r.id).sort()).toEqual([
      'codeReview',
      'cooldown',
      'publisher',
    ]);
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

describe('versionsToCheck', () => {
  const changed = [
    { name: 'a', from: '1.0.0', to: '1.0.1', installScript: false },
    { name: 'b', from: '2.0.0', to: '2.1.0', installScript: false },
    { name: 'esbuild', from: '0.28.1', to: '0.28.2', installScript: true },
  ];

  it('checks only versions the ledger has not vetted yet', () => {
    const out = versionsToCheck(changed.slice(0, 2), new Set(['a@1.0.1']));
    expect(out.map((c: { name: string }) => c.name)).toEqual(['b']);
  });

  it('always re-checks install-script packages, even when vetted before', () => {
    const out = versionsToCheck(changed, new Set(['a@1.0.1', 'b@2.1.0', 'esbuild@0.28.2']));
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
    expect(v).toEqual({ hardStops: [], flags: [], waiting: [] });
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

  it('rejects a PR that changes any other file (e.g. a planted .npmrc)', () => {
    expect(prShapeProblems({ ...ok, files: ['package-lock.json', '.npmrc'] })).toEqual([
      'touches files other than package.json/package-lock.json: .npmrc',
    ]);
  });
});

describe('addToLedger', () => {
  it('adds new specs and never removes or rewrites existing entries', () => {
    const before = { 'a@1.0.1': { at: '2026-12-01T00:00:00.000Z', by: 'local' } };
    const after = addToLedger(
      before,
      ['a@1.0.1', 'b@2.1.0'],
      'deps-agent',
      '2026-12-30T00:00:00.000Z',
    );
    expect(after).toEqual({
      'a@1.0.1': { at: '2026-12-01T00:00:00.000Z', by: 'local' },
      'b@2.1.0': { at: '2026-12-30T00:00:00.000Z', by: 'deps-agent' },
    });
    expect(before).toEqual({ 'a@1.0.1': { at: '2026-12-01T00:00:00.000Z', by: 'local' } });
  });

  it('keeps the evidence of an investigation with the new entries only', () => {
    const before = { 'a@1.0.1': { at: '2026-12-01T00:00:00.000Z', by: 'local' } };
    const after = addToLedger(
      before,
      ['a@1.0.1', 'next@16.5.3'],
      'investigated',
      'T',
      'attested by vercel/next.js',
    );
    expect(after['a@1.0.1']).toEqual({ at: '2026-12-01T00:00:00.000Z', by: 'local' });
    expect(after['next@16.5.3']).toEqual({
      at: 'T',
      by: 'investigated',
      evidence: 'attested by vercel/next.js',
    });
  });
});
