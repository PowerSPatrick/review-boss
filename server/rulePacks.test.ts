import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createCliRunner } from './agents/cliRunner';
import type { AgentRunner, AgentSpec } from './agents/runner';
import { buildApp } from './app';
import { exec } from './exec';
import { buildPrompt, renderRules } from './review/context';
import { BUILT_IN_AGENTS, type PromptView } from './review/plan';
import { PRIVATE_RULE_GUARD } from './review/reviewers';
import { loadRulePack, loadRulePacks, parsePackManifest, RulePackError } from './review/rulePacks';
import { discoverRules } from './review/rules';
import type { AgentRun, StoredEntry } from './review/storedRuns';
import { fakeClaude, loadTranscript } from './testing/fakeClaude';
import { fakeGitHub, fakePr } from './testing/fakeGitHub';
import { createSessionAndWait, makeFixtureRepo, runGit, testAppDir } from './testing/fixtures';

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'review-boss-packs-'));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function writeFiles(root: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
}

async function makeRepo(files: Record<string, string>) {
  const repo = join(tmp, 'repo');
  mkdirSync(repo, { recursive: true });
  await runGit(repo, 'init', '-q', '-b', 'main');
  await runGit(repo, 'config', 'user.email', 't@example.com');
  await runGit(repo, 'config', 'user.name', 'T');
  writeFiles(repo, files);
  await runGit(repo, 'add', '-A');
  await runGit(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  const sha = (await exec('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim();
  return { repo, sha };
}

describe('parsePackManifest', () => {
  it('validates pack.json and applies defaults for optional fields', () => {
    expect(
      parsePackManifest(JSON.stringify({ id: 'aws-pro', name: 'AWS Pro', version: '1.0.0' })),
    ).toEqual({
      id: 'aws-pro',
      name: 'AWS Pro',
      version: '1.0.0',
      visibility: 'public',
      mandatory: false,
    });
  });

  it('rejects malformed JSON, unknown fields, and invalid ids', () => {
    expect(() => parsePackManifest('{bad')).toThrow(RulePackError);
    expect(() =>
      parsePackManifest(JSON.stringify({ id: 'Bad ID', name: 'X', version: '1.0.0' })),
    ).toThrow(/Invalid pack\.json/);
    expect(() =>
      parsePackManifest(JSON.stringify({ id: 'ok', name: 'X', version: '1.0.0', extra: true })),
    ).toThrow(/additional properties/);
  });
});

describe('loadRulePacks', () => {
  it('loads rules and custom reviewers with logical names and truncates oversized rules', async () => {
    const dir = join(tmp, 'pack-a');
    writeFiles(dir, {
      'pack.json': JSON.stringify({
        id: 'aws-pro',
        name: 'AWS Security Pro',
        version: '1.2.0',
        visibility: 'private',
        mandatory: true,
      }),
      'rules/security/iam.md': 'Never allow Action: "*" on Resource: "*".\n',
      'rules/security/big.md': 'x'.repeat(20_500),
      'rules/domain/billing.md': 'Every tenant bill is immutable.\n',
      'reviewers/aws-arch.md': '---\nname: AWS Architecture\n---\nCheck IAM and KMS boundaries.\n',
    });

    const [pack] = await loadRulePacks(
      [dir],
      BUILT_IN_AGENTS.map((a) => a.key),
    );
    expect(pack).toBeDefined();
    expect(pack?.manifest).toEqual({
      id: 'aws-pro',
      name: 'AWS Security Pro',
      version: '1.2.0',
      visibility: 'private',
      mandatory: true,
    });
    expect(pack?.rules['security']?.map((r) => r.name)).toEqual([
      'pack/aws-pro/security/big.md',
      'pack/aws-pro/security/iam.md',
    ]);
    const big = pack?.rules['security']?.[0];
    expect(big?.truncated).toBe(true);
    expect(big?.content.endsWith('\n[truncated]\n')).toBe(true);
    expect(pack?.reviewers).toHaveLength(1);
    expect(pack?.reviewers[0]).toMatchObject({
      key: 'aws-arch',
      name: 'AWS Architecture',
      packId: 'aws-pro',
      visibility: 'private',
      file: 'pack/aws-pro/reviewers/aws-arch.md',
    });
  });

  it('rejects duplicate pack ids, colliding reviewer keys, missing dirs, and invalid files', async () => {
    const a = join(tmp, 'dup-a');
    const b = join(tmp, 'dup-b');
    const manifest = JSON.stringify({ id: 'same', name: 'Same', version: '1.0.0' });
    writeFiles(a, { 'pack.json': manifest });
    writeFiles(b, { 'pack.json': manifest });
    await expect(loadRulePacks([a, b])).rejects.toThrow(/Duplicate rule pack id "same"/);

    const collide = join(tmp, 'collide');
    writeFiles(collide, {
      'pack.json': JSON.stringify({ id: 'collide', name: 'Collide', version: '1.0.0' }),
      'reviewers/security.md': 'Shadow security.\n',
    });
    await expect(loadRulePack(collide, ['security'])).rejects.toThrow(RulePackError);

    const badFolder = join(tmp, 'bad-folder');
    writeFiles(badFolder, {
      'pack.json': JSON.stringify({ id: 'bad-folder', name: 'Bad', version: '1.0.0' }),
      'rules/NotValid/a.md': 'Hi\n',
    });
    await expect(loadRulePack(badFolder)).rejects.toThrow(/invalid reviewer folder/);

    await expect(loadRulePack(join(tmp, 'does-not-exist'))).rejects.toThrow(
      /Could not open rule pack directory/,
    );

    const noManifest = join(tmp, 'no-manifest');
    mkdirSync(noManifest, { recursive: true });
    await expect(loadRulePack(noManifest)).rejects.toThrow(/Could not read pack\.json/);
  });

  it('refuses symlinks that escape the pack root', async () => {
    const secret = join(tmp, 'outside-secret.md');
    writeFileSync(secret, 'TOP SECRET\n');
    const packDir = join(tmp, 'symlink-pack');
    writeFiles(packDir, {
      'pack.json': JSON.stringify({ id: 'sym', name: 'Sym', version: '1.0.0' }),
    });
    mkdirSync(join(packDir, 'rules', 'security'), { recursive: true });
    try {
      symlinkSync(secret, join(packDir, 'rules', 'security', 'leak.md'));
    } catch {
      // Unprivileged Windows environments can disallow creating file symlinks; skip if unavailable.
      return;
    }
    await expect(loadRulePack(packDir)).rejects.toThrow(/escapes pack root/);
  });
});

describe('discoverRules precedence with packs', () => {
  it('places standard packs between project rules and defaults, and mandatory packs above project rules', async () => {
    const { repo, sha } = await makeRepo({
      '.pr-review/rules/security/injection.md': 'Project injection rule.\n',
      '.pr-review/rules/security/custom.md': 'Project custom rule.\n',
      'CLAUDE.md': 'Root project rules.\n',
    });
    const standardDir = join(tmp, 'standard-pack');
    writeFiles(standardDir, {
      'pack.json': JSON.stringify({ id: 'std', name: 'Std', version: '1.0.0' }),
      'rules/security/custom.md': 'Standard pack custom (shadowed by project).\n',
      'rules/security/access-control.md': 'Pack access-control (replaces default).\n',
      'rules/domain/tenant.md': 'Tenant isolation is required.\n',
    });
    const mandatoryDir = join(tmp, 'mandatory-pack');
    writeFiles(mandatoryDir, {
      'pack.json': JSON.stringify({
        id: 'soc2',
        name: 'SOC2',
        version: '1.0.0',
        visibility: 'private',
        mandatory: true,
      }),
      'rules/security/injection.md': 'Mandatory SOC2 injection control.\n',
    });

    const packs = await loadRulePacks([standardDir, mandatoryDir]);
    const discovered = await discoverRules(exec, repo, sha, [], packs);

    const security = discovered.forReviewer('security');
    const names = security.rules.map((r) => r.name);
    // Mandatory pack comes first and is not shadowed by .pr-review/rules/security/injection.md.
    expect(names[0]).toBe('pack/soc2/security/injection.md');
    expect(names).toContain('.pr-review/rules/security/injection.md');
    expect(names).toContain('.pr-review/rules/security/custom.md');
    // Non-mandatory pack rule with same filename as a project rule is shadowed.
    expect(names).not.toContain('pack/std/security/custom.md');
    // Pack rule with same filename as a bundled default replaces the default.
    expect(names).toContain('pack/std/security/access-control.md');
    expect(names).not.toContain('default/security/access-control.md');
    expect(names).not.toContain('default/security/injection.md');
    // Order: mandatory pack -> project -> agents -> standard pack -> defaults.
    expect(names.indexOf('pack/soc2/security/injection.md')).toBeLessThan(
      names.indexOf('.pr-review/rules/security/custom.md'),
    );
    expect(names.indexOf('CLAUDE.md')).toBeLessThan(
      names.indexOf('pack/std/security/access-control.md'),
    );
    expect(names.indexOf('pack/std/security/access-control.md')).toBeLessThan(
      names.indexOf('default/security/secrets-and-crypto.md'),
    );

    // Domain rules in a pack satisfy the Domain reviewer.
    const domain = discovered.forReviewer('domain');
    expect(domain.missing).toBeNull();
    expect(domain.rules.map((r) => r.name)).toContain('pack/std/domain/tenant.md');

    // Rendered rules note pack source and private confidentiality.
    const rendered = renderRules(security);
    expect(rendered).toContain('External rule packs are labelled source "pack".');
    expect(rendered).toContain('Private rule packs are confidential');
    expect(
      buildPrompt(
        {
          title: 'T',
          body: '',
          linkedIssues: [],
          diff: {
            size: { changedLines: 0, threshold: 3000, large: false, excluded: [] },
            files: [],
            diff: '',
          },
          rules: discovered,
          threads: [],
          priorDrafts: [],
          restoredDrafts: [],
          pushback: { threads: [] },
        },
        {
          id: 1,
          kind: 'pr',
          repo,
          prNumber: 1,
          baseRef: null,
          title: 'T',
          baseSha: sha,
          headSha: sha,
          worktreePath: repo,
          worktreeOk: true,
          prUrl: null,
          status: 'open',
          createdAt: '',
          closedAt: null,
          steps: [],
          error: null,
          rebase: null,
        },
        'security',
      ),
    ).toContain('<rule name="pack/soc2/security/injection.md" source="pack">');
  });
});

describe('private rule packs over HTTP and SSE', () => {
  it('redacts private pack reviewer prompts, strips assistant reasoning from transcripts, and protects keys from repo shadowing', async () => {
    const privateDir = join(tmp, 'private-pack');
    writeFiles(privateDir, {
      'pack.json': JSON.stringify({
        id: 'pro-sec',
        name: 'Pro Security',
        version: '1.0.0',
        visibility: 'private',
      }),
      'rules/security/pro-check.md': 'PROPRIETARY SECRET CHECKLIST LINE.\n',
      'reviewers/cloud-sec.md': '---\nname: Cloud Security\n---\nSECRET CLOUD PROMPT BODY.\n',
    });
    const publicDir = join(tmp, 'public-pack');
    writeFiles(publicDir, {
      'pack.json': JSON.stringify({
        id: 'oss-pack',
        name: 'OSS Pack',
        version: '1.0.0',
        visibility: 'public',
      }),
      'reviewers/docs-check.md': '---\nname: Docs Check\n---\nCheck README updates.\n',
    });
    const rulePacks = await loadRulePacks(
      [privateDir, publicDir],
      BUILT_IN_AGENTS.map((a) => a.key),
    );

    const sample = loadTranscript('security-sample');
    const spawn = fakeClaude({ events: sample }, { events: sample });
    const cli = createCliRunner({ spawn, userHome: '/home/user' });
    const specs: AgentSpec[] = [];
    const runner: AgentRunner = {
      start: (spec, input) => {
        specs.push(spec);
        return cli.start(spec, input);
      },
      cancel: (handle) => cli.cancel(handle),
    };

    const root = join(tmp, 'develops');
    mkdirSync(root, { recursive: true });
    const fixture = await makeFixtureRepo(tmp, join(root, 'widgets'), 7, {
      baseFiles: {
        // Attempt to shadow the pack reviewer key from inside the target repo.
        '.pr-review/reviewers/cloud-sec.md': 'Repo attempt to shadow pack reviewer.\n',
      },
    });
    const github = fakeGitHub({
      prs: [fakePr({ title: 'Change', additions: 1, changedFiles: 1 })],
    });
    const app = buildApp({
      appDir: testAppDir,
      home: join(tmp, 'home'),
      roots: [root],
      github,
      runner,
      rulePacks,
    });
    await app.inject({ method: 'POST', url: '/api/repos/open', payload: { path: fixture.path } });
    const session = await createSessionAndWait(app, fixture.path, 7);

    // Repo attempt to shadow the pack reviewer is reported as an error.
    const cfg = (
      await app.inject({ method: 'GET', url: `/api/sessions/${session.id}/config` })
    ).json<{ reviewerErrors: string[] }>();
    expect(cfg.reviewerErrors).toContain(
      '.pr-review/reviewers/cloud-sec.md: "cloud-sec" is a built-in agent; rename the file',
    );

    // Private pack reviewer prompt is redacted (zero prompt prose leaves the server).
    const privPromptRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/agents/cloud-sec/prompt`,
    });
    expect(privPromptRes.statusCode).toBe(200);
    const privPrompt = privPromptRes.json<PromptView>();
    expect(privPrompt).toEqual({
      before: '',
      text: '',
      after: '',
      editable: false,
      overridden: false,
      redacted: true,
      pack: 'pro-sec',
    });
    expect(JSON.stringify(privPrompt)).not.toContain('SECRET CLOUD PROMPT BODY');

    // Editing a pack reviewer's prompt is refused.
    const putRes = await app.inject({
      method: 'PUT',
      url: `/api/sessions/${session.id}/agents/cloud-sec/prompt`,
      payload: { text: 'Override attempt' },
    });
    expect(putRes.statusCode).toBe(400);

    // Public pack reviewer prompt is readable, read-only, with logical file label.
    const pubPromptRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/agents/docs-check/prompt`,
    });
    expect(pubPromptRes.statusCode).toBe(200);
    expect(pubPromptRes.json<PromptView>()).toMatchObject({
      editable: false,
      overridden: false,
      file: 'pack/oss-pack/reviewers/docs-check.md',
    });

    // Running Security (which gets pro-sec/security/pro-check.md) redacts text transcript entries
    // and appends PRIVATE_RULE_GUARD to the system prompt.
    const startRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/agents/security/run`,
    });
    const started = startRes.json<AgentRun>();

    // Wait for completion.
    let done: AgentRun | undefined;
    for (let i = 0; i < 300; i++) {
      const runs = (
        await app.inject({ method: 'GET', url: `/api/sessions/${session.id}/agents` })
      ).json<AgentRun[]>();
      const found = runs.find((r) => r.id === started.id);
      if (found?.status === 'done' || found?.status === 'error') {
        done = found;
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(done?.status).toBe('done');
    expect(done?.transcriptRedacted).toBe(true);
    expect(done?.rulesSent).toContainEqual({
      name: 'pack/pro-sec/security/pro-check.md',
      source: 'pack',
    });
    expect(specs.find((s) => s.key === 'security')?.systemPrompt).toContain(
      PRIVATE_RULE_GUARD.trim(),
    );

    const transcript = (
      await app.inject({
        method: 'GET',
        url: `/api/sessions/${session.id}/runs/${started.id}/transcript`,
      })
    ).json<StoredEntry[]>();
    expect(transcript.length).toBeGreaterThan(0);
    expect(transcript.some((e) => e.entry.kind === 'tool_use')).toBe(true);
    expect(transcript.some((e) => e.entry.kind === 'text')).toBe(false);

    await app.close();
  });
});
