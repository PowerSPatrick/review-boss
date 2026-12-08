import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createCliRunner } from './agents/cliRunner';
import { createHcRunner } from './agents/hcRunner';
import type { AgentRunner, AgentSpec } from './agents/runner';
import { buildApp } from './app';
import { exec } from './exec';
import { readStoredJson } from './json';
import { buildPrompt, renderRules } from './review/context';
import { BUILT_IN_AGENTS, type PromptView } from './review/plan';
import { PRIVATE_RULE_GUARD } from './review/reviewers';
import {
  isPackReviewer,
  loadRulePack,
  loadRulePacks,
  parsePackManifest,
  RulePackError,
} from './review/rulePacks';
import { discoverRules } from './review/rules';
import { type AgentRun, redactTranscriptEntry, type StoredEntry } from './review/storedRuns';
import { fakeClaude, loadTranscript } from './testing/fakeClaude';
import { fakeGitHub, fakePr } from './testing/fakeGitHub';
import { fakeHc, writeSessionLog } from './testing/fakeHc';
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

type App = ReturnType<typeof buildApp>;

async function waitForRunDone(app: App, sessionId: number, runId: number): Promise<AgentRun> {
  return vi.waitFor(
    async () => {
      const runs = (
        await app.inject({ method: 'GET', url: `/api/sessions/${sessionId}/agents` })
      ).json<AgentRun[]>();
      const found = runs.find((r) => r.id === runId);
      if (found?.status !== 'done' && found?.status !== 'error') {
        throw new Error(`run ${runId} still ${found?.status ?? 'missing'}`);
      }
      return found;
    },
    { timeout: 5000, interval: 10 },
  );
}

function assertRedactedEntries(entries: StoredEntry[]) {
  expect(entries.some((e) => e.entry.kind === 'text')).toBe(false);
  const toolUses = entries.flatMap((e) => (e.entry.kind === 'tool_use' ? [e.entry] : []));
  const toolResults = entries.flatMap((e) => (e.entry.kind === 'tool_result' ? [e.entry] : []));
  expect(toolUses.every((e) => e.input === null)).toBe(true);
  expect(toolResults.every((e) => e.content === '')).toBe(true);
}

const PRIVATE_RULE_TEXT = 'PROPRIETARY SECRET CHECKLIST LINE.';
const PRIVATE_PROMPT_TEXT = 'SECRET CLOUD PROMPT BODY.';

async function makePacks() {
  const privateDir = join(tmp, 'private-pack');
  writeFiles(privateDir, {
    'pack.json': JSON.stringify({
      id: 'pro-sec',
      name: 'Pro Security',
      version: '1.0.0',
      visibility: 'private',
    }),
    'rules/security/pro-check.md': `${PRIVATE_RULE_TEXT}\n`,
    'reviewers/cloud-sec.md': `---\nname: Cloud Security\n---\n${PRIVATE_PROMPT_TEXT}\n`,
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
  return loadRulePacks(
    [privateDir, publicDir],
    BUILT_IN_AGENTS.map((a) => a.key),
  );
}

async function openPackApp({
  baseFiles = {},
  runner: customRunner,
}: {
  baseFiles?: Record<string, string>;
  runner?: AgentRunner;
} = {}) {
  const rulePacks = await makePacks();
  const sample = loadTranscript('security-sample');
  const spawn = fakeClaude({ events: sample }, { events: sample });
  const cli = createCliRunner({ spawn, userHome: '/home/user' });
  const specs: AgentSpec[] = [];
  const runner: AgentRunner = customRunner ?? {
    start: (spec, input) => {
      specs.push(spec);
      return cli.start(spec, input);
    },
    cancel: (handle) => cli.cancel(handle),
  };

  const root = join(tmp, 'develops');
  mkdirSync(root, { recursive: true });
  const fixture = await makeFixtureRepo(tmp, join(root, 'widgets'), 7, { baseFiles });
  const github = fakeGitHub({
    prs: [fakePr({ title: 'Change', additions: 1, changedFiles: 1 })],
  });
  const home = join(tmp, 'home');
  const app = buildApp({
    appDir: testAppDir,
    home,
    roots: [root],
    github,
    runner,
    rulePacks,
  });
  await app.inject({ method: 'POST', url: '/api/repos/open', payload: { path: fixture.path } });
  const session = await createSessionAndWait(app, fixture.path, 7);
  return { app, home, session, specs };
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

describe('redactTranscriptEntry', () => {
  it('redacts by allowlist: drops text, clears tool_use input and tool_result content, keeps denied', () => {
    expect(redactTranscriptEntry({ kind: 'text', text: 'secret' })).toBeNull();
    expect(
      redactTranscriptEntry({
        kind: 'tool_use',
        id: 't1',
        name: 'Write',
        input: { content: 'secret' },
      }),
    ).toEqual({ kind: 'tool_use', id: 't1', name: 'Write', input: null });
    expect(
      redactTranscriptEntry({
        kind: 'tool_result',
        toolUseId: 't1',
        isError: false,
        content: 'task.md with secret rules',
      }),
    ).toEqual({ kind: 'tool_result', toolUseId: 't1', isError: false, content: '' });
    expect(
      redactTranscriptEntry({
        kind: 'denied',
        toolUseId: 't2',
        toolName: 'Bash',
        message: 'Denied',
      }),
    ).toEqual({ kind: 'denied', toolUseId: 't2', toolName: 'Bash', message: 'Denied' });
  });
});

describe('loadRulePacks', () => {
  it('loads rules and custom reviewers with explicit discriminator, logical names, and truncation', async () => {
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
      kind: 'pack-reviewer',
      key: 'aws-arch',
      name: 'AWS Architecture',
      packId: 'aws-pro',
      visibility: 'private',
      file: 'pack/aws-pro/reviewers/aws-arch.md',
    });
    // Explicit discriminator: an arbitrary object with `packId` is not treated as a pack reviewer.
    const plainWithPackId = { key: 'other', packId: 'x' };
    expect(isPackReviewer(plainWithPackId)).toBe(false);
    expect(pack?.reviewers[0] && isPackReviewer(pack.reviewers[0])).toBe(true);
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

  it.skipIf(process.platform === 'win32')(
    'refuses a symlinked rule file escaping the pack root',
    async () => {
      const secret = join(tmp, 'outside-secret.md');
      writeFileSync(secret, 'TOP SECRET\n');
      const packDir = join(tmp, 'symlink-file-pack');
      writeFiles(packDir, {
        'pack.json': JSON.stringify({ id: 'sym-file', name: 'Sym', version: '1.0.0' }),
      });
      mkdirSync(join(packDir, 'rules', 'security'), { recursive: true });
      symlinkSync(secret, join(packDir, 'rules', 'security', 'leak.md'));
      await expect(loadRulePack(packDir)).rejects.toThrow(/escapes pack root/);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses a symlinked rules directory escaping the pack root',
    async () => {
      const outsideDir = join(tmp, 'outside-rules');
      writeFiles(outsideDir, { 'security/leak.md': 'TOP SECRET\n' });
      const packDir = join(tmp, 'symlink-dir-pack');
      writeFiles(packDir, {
        'pack.json': JSON.stringify({ id: 'sym-dir', name: 'SymDir', version: '1.0.0' }),
      });
      symlinkSync(outsideDir, join(packDir, 'rules'), 'dir');
      await expect(loadRulePack(packDir)).rejects.toThrow(/escapes pack root/);
    },
  );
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
    expect(names[0]).toBe('pack/soc2/security/injection.md');
    expect(names).toContain('.pr-review/rules/security/injection.md');
    expect(names).toContain('.pr-review/rules/security/custom.md');
    expect(names).not.toContain('pack/std/security/custom.md');
    expect(names).toContain('pack/std/security/access-control.md');
    expect(names).not.toContain('default/security/access-control.md');
    expect(names).not.toContain('default/security/injection.md');
    expect(names.indexOf('pack/soc2/security/injection.md')).toBeLessThan(
      names.indexOf('.pr-review/rules/security/custom.md'),
    );
    expect(names.indexOf('CLAUDE.md')).toBeLessThan(
      names.indexOf('pack/std/security/access-control.md'),
    );
    expect(names.indexOf('pack/std/security/access-control.md')).toBeLessThan(
      names.indexOf('default/security/secrets-and-crypto.md'),
    );

    const domain = discovered.forReviewer('domain');
    expect(domain.missing).toBeNull();
    expect(domain.rules.map((r) => r.name)).toContain('pack/std/domain/tenant.md');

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
  it('reports a repo reviewer colliding with a pack reviewer as a rule-pack agent', async () => {
    const { app, session } = await openPackApp({
      baseFiles: {
        '.pr-review/reviewers/cloud-sec.md': 'Repo attempt to shadow pack reviewer.\n',
      },
    });
    const cfg = (
      await app.inject({ method: 'GET', url: `/api/sessions/${session.id}/config` })
    ).json<{ reviewerErrors: string[] }>();
    expect(cfg.reviewerErrors).toContain(
      '.pr-review/reviewers/cloud-sec.md: "cloud-sec" is a rule-pack agent; rename the file',
    );
    await app.close();
  });

  it('redacts private pack reviewer prompts, refuses edits, and shows public pack prompts read-only', async () => {
    const { app, session } = await openPackApp();

    const privRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/agents/cloud-sec/prompt`,
    });
    expect(privRes.statusCode).toBe(200);
    const privPrompt = privRes.json<PromptView>();
    expect(privPrompt).toEqual({
      before: '',
      text: '',
      after: '',
      editable: false,
      overridden: false,
      redacted: true,
      pack: 'pro-sec',
    });
    expect(JSON.stringify(privPrompt)).not.toContain(PRIVATE_PROMPT_TEXT);

    const putRes = await app.inject({
      method: 'PUT',
      url: `/api/sessions/${session.id}/agents/cloud-sec/prompt`,
      payload: { text: 'Override attempt' },
    });
    expect(putRes.statusCode).toBe(400);

    const pubRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/agents/docs-check/prompt`,
    });
    expect(pubRes.statusCode).toBe(200);
    expect(pubRes.json<PromptView>()).toMatchObject({
      editable: false,
      overridden: false,
      file: 'pack/oss-pack/reviewers/docs-check.md',
    });
    await app.close();
  });

  it('redacts stored transcripts and live SSE events by allowlist for a built-in run with private pack rules', async () => {
    const { app, session, specs } = await openPackApp();
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const sseRes = await fetch(`${address}/api/sessions/${session.id}/events`);
    if (!sseRes.body) throw new Error('no SSE body');
    const reader = sseRes.body.pipeThrough(new TextDecoderStream()).getReader();
    let sseText = '';
    const collect = (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        sseText += value;
      }
    })();

    const started = (
      await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/agents/security/run` })
    ).json<AgentRun>();
    const done = await waitForRunDone(app, session.id, started.id);

    expect(done.status).toBe('done');
    expect(done.transcriptRedacted).toBe(true);
    expect(done.rulesSent).toContainEqual({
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
    assertRedactedEntries(transcript);

    // Live SSE stream must also carry only allowlist-redacted transcript events.
    await vi.waitFor(() => expect(sseText).toContain('event: transcript'));
    await app.close();
    await collect;
    const transcriptEvents = sseText
      .split('\n\n')
      .filter((block) => block.startsWith('event: transcript\n'))
      .map((block) => readStoredJson<StoredEntry>(block.slice('event: transcript\ndata: '.length)));
    expect(transcriptEvents.length).toBeGreaterThan(0);
    assertRedactedEntries(transcriptEvents);
  });

  it('redacts transcripts and appends the confidentiality guard for a private pack reviewer run', async () => {
    const { app, session, specs } = await openPackApp();
    const started = (
      await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/agents/cloud-sec/run` })
    ).json<AgentRun>();
    const done = await waitForRunDone(app, session.id, started.id);

    expect(done.status).toBe('done');
    expect(done.transcriptRedacted).toBe(true);
    expect(specs.find((s) => s.key === 'cloud-sec')?.systemPrompt).toContain(
      PRIVATE_RULE_GUARD.trim(),
    );
    const transcript = (
      await app.inject({
        method: 'GET',
        url: `/api/sessions/${session.id}/runs/${started.id}/transcript`,
      })
    ).json<StoredEntry[]>();
    assertRedactedEntries(transcript);
    await app.close();
  });

  it('never leaks private rule text via task.md tool_result or tool_use input under the hc backend', async () => {
    const userHome = join(tmp, 'hc-user');
    const home = join(tmp, 'home');
    const hc = fakeHc((run) => {
      run.status('working');
      const taskPath = join(dirname(run.findingsPath), 'task.md');
      const taskContent = readFileSync(taskPath, 'utf8');
      expect(taskContent).toContain(PRIVATE_RULE_TEXT);
      writeSessionLog(userHome, run.sessionId, [
        {
          type: 'assistant',
          message: {
            id: 'm1',
            content: [
              { type: 'text', text: `Applying ${PRIVATE_RULE_TEXT}` },
              { type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: taskPath } },
            ],
          },
        },
        {
          type: 'user',
          message: {
            content: [{ type: 'tool_result', tool_use_id: 'tu1', content: taskContent }],
          },
        },
        {
          type: 'assistant',
          message: {
            id: 'm2',
            content: [
              {
                type: 'tool_use',
                id: 'tu2',
                name: 'Write',
                input: { file_path: run.findingsPath, content: PRIVATE_RULE_TEXT },
              },
            ],
          },
        },
      ]);
      run.writeFindings({ summary: 'Clean.', findings: [], rulesUsed: [] });
      run.status('done');
    });
    const hcRunner = createHcRunner({
      exec: hc.exec,
      spawn: hc.spawn,
      userHome,
      runsDir: join(home, 'runs'),
    });
    const { app, session } = await openPackApp({ runner: hcRunner });

    const started = (
      await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/agents/security/run` })
    ).json<AgentRun>();
    const done = await waitForRunDone(app, session.id, started.id);
    expect(done.status).toBe('done');
    expect(done.transcriptRedacted).toBe(true);

    const transcriptRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/runs/${started.id}/transcript`,
    });
    expect(transcriptRes.body).not.toContain(PRIVATE_RULE_TEXT);
    const entries = transcriptRes.json<StoredEntry[]>();
    expect(entries.some((e) => e.entry.kind === 'tool_use')).toBe(true);
    assertRedactedEntries(entries);
    await app.close();
  });
});
