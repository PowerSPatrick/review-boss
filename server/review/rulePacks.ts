import { readdir, readFile, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';

import { Ajv, type ErrorObject } from 'ajv';

import { errorCode, errorMessage } from '../../shared/errors';
import { parseJson } from '../json';
import { MAX_CHARS, parseReviewerMarkdown } from './extraReviewers';
import type { Reviewer } from './reviewers';

// External rule packs: directories (or pre-loaded packs passed to buildApp) supplying versioned
// rules and optional custom reviewers outside the target repo and outside the OSS checkout.

export type PackVisibility = 'public' | 'private';

export interface RulePackManifest {
  id: string;
  name: string;
  version: string;
  visibility: PackVisibility;
  mandatory: boolean;
}

export interface PackRule {
  name: string; // logical name: `pack/<packId>/<reviewer>/<file>.md` (never a host path)
  content: string;
  truncated?: true;
  packId: string;
  visibility: PackVisibility;
  mandatory: boolean;
}

export interface PackReviewer extends Reviewer {
  packId: string;
  visibility: PackVisibility;
  file: string; // logical label: `pack/<packId>/reviewers/<key>.md`
}

export interface LoadedRulePack {
  manifest: RulePackManifest;
  rules: Record<string, PackRule[]>;
  reviewers: PackReviewer[];
}

export class RulePackError extends Error {}

const KEY = /^[a-z0-9][a-z0-9_-]*$/;
const TRUNCATED = '\n[truncated]\n';
const byCodeUnit = (a: string, b: string) => Number(a > b) - Number(a < b);

const manifestSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'name', 'version'],
  properties: {
    id: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]*$' },
    name: { type: 'string', minLength: 1 },
    version: { type: 'string', minLength: 1 },
    visibility: { enum: ['public', 'private'] },
    mandatory: { type: 'boolean' },
  },
} as const;

interface RawManifest {
  id: string;
  name: string;
  version: string;
  visibility?: PackVisibility;
  mandatory?: boolean;
}

const validateManifest = new Ajv({ allErrors: true }).compile<RawManifest>(manifestSchema);

const describeError = (e: ErrorObject) => {
  const where = e.instancePath || '/';
  if (e.keyword === 'additionalProperties')
    return `${where} must NOT have additional properties (${String(e.params['additionalProperty'])})`;
  return `${where} ${e.message}`;
};

export function parsePackManifest(raw: string): RulePackManifest {
  let value: unknown;
  try {
    value = parseJson(raw);
  } catch (e) {
    throw new RulePackError(`Invalid pack.json: not valid JSON (${errorMessage(e)})`, { cause: e });
  }
  if (!validateManifest(value)) {
    const details = (validateManifest.errors ?? []).map(describeError).join('; ');
    throw new RulePackError(`Invalid pack.json: ${details}`);
  }
  return {
    id: value.id,
    name: value.name,
    version: value.version,
    visibility: value.visibility ?? 'public',
    mandatory: value.mandatory ?? false,
  };
}

export function isPackReviewer(agent: { key: string }): agent is PackReviewer {
  return 'packId' in agent;
}

// Resolves a path inside `root` and refuses symlinks or traversal escaping the pack root.
async function readPackFile(root: string, ...segments: string[]): Promise<string> {
  const candidate = join(root, ...segments);
  const resolved = await realpath(candidate);
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  if (!resolved.startsWith(prefix)) {
    throw new RulePackError(`Refusing to read "${segments.join('/')}": escapes pack root`);
  }
  return readFile(resolved, 'utf8');
}

async function listDirIfExists(root: string, sub: string): Promise<string[] | null> {
  const target = join(root, sub);
  try {
    const resolved = await realpath(target);
    const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
    if (!resolved.startsWith(prefix)) {
      throw new RulePackError(`Refusing to read "${sub}": escapes pack root`);
    }
    return (await readdir(resolved)).toSorted(byCodeUnit);
  } catch (e) {
    if (errorCode(e) === 'ENOENT') return null;
    throw e;
  }
}

async function loadPackRules(
  root: string,
  manifest: RulePackManifest,
): Promise<Record<string, PackRule[]>> {
  const reviewerDirs = await listDirIfExists(root, 'rules');
  if (!reviewerDirs) return {};
  const rules: Record<string, PackRule[]> = {};
  for (const reviewerKey of reviewerDirs) {
    if (reviewerKey.startsWith('.')) continue;
    if (!KEY.test(reviewerKey)) {
      throw new RulePackError(
        `Pack "${manifest.id}": invalid reviewer folder "rules/${reviewerKey}"`,
      );
    }
    const files = (await listDirIfExists(root, join('rules', reviewerKey))) ?? [];
    const mdFiles = files.filter((f) => f.endsWith('.md') && !f.startsWith('.'));
    if (mdFiles.length === 0) continue;
    rules[reviewerKey] = await Promise.all(
      mdFiles.map(async (file) => {
        const text = await readPackFile(root, 'rules', reviewerKey, file);
        const truncated = text.length > MAX_CHARS;
        return {
          name: `pack/${manifest.id}/${reviewerKey}/${file}`,
          content: truncated ? `${text.slice(0, MAX_CHARS)}${TRUNCATED}` : text,
          ...(truncated && { truncated: true as const }),
          packId: manifest.id,
          visibility: manifest.visibility,
          mandatory: manifest.mandatory,
        };
      }),
    );
  }
  return rules;
}

async function loadPackReviewers(
  root: string,
  manifest: RulePackManifest,
  reserved: readonly string[],
): Promise<PackReviewer[]> {
  const files = await listDirIfExists(root, 'reviewers');
  if (!files) return [];
  const mdFiles = files.filter((f) => f.endsWith('.md') && !f.startsWith('.'));
  const reviewers: PackReviewer[] = [];
  const taken = [...reserved];
  for (const file of mdFiles) {
    const key = file.slice(0, -3);
    const label = `pack/${manifest.id}/reviewers/${file}`;
    const text = await readPackFile(root, 'reviewers', file);
    const parsed = parseReviewerMarkdown(key, text, {
      reserved: taken,
      intro: (name) =>
        `You are the ${name} reviewer, defined by rule pack ${manifest.name} (${label}).`,
      reservedReason: 'a built-in or already-defined agent',
    });
    if (typeof parsed === 'string') {
      throw new RulePackError(`Pack "${manifest.id}" (${label}): ${parsed}`);
    }
    taken.push(parsed.key);
    reviewers.push({
      ...parsed,
      packId: manifest.id,
      visibility: manifest.visibility,
      file: label,
    });
  }
  return reviewers;
}

export async function loadRulePack(
  dir: string,
  reservedReviewers: readonly string[] = [],
): Promise<LoadedRulePack> {
  let root: string;
  try {
    root = await realpath(dir);
  } catch (e) {
    throw new RulePackError(`Could not open rule pack directory: ${errorMessage(e)}`, {
      cause: e,
    });
  }
  let rawManifest: string;
  try {
    rawManifest = await readPackFile(root, 'pack.json');
  } catch (e) {
    if (e instanceof RulePackError) throw e;
    throw new RulePackError(`Could not read pack.json: ${errorMessage(e)}`, { cause: e });
  }
  const manifest = parsePackManifest(rawManifest);
  const rules = await loadPackRules(root, manifest);
  const reviewers = await loadPackReviewers(root, manifest, reservedReviewers);
  return { manifest, rules, reviewers };
}

export async function loadRulePacks(
  dirs: readonly string[],
  reservedReviewers: readonly string[] = [],
): Promise<LoadedRulePack[]> {
  const loaded: LoadedRulePack[] = [];
  const seenIds = new Set<string>();
  const takenReviewers = [...reservedReviewers];
  for (const dir of dirs) {
    const pack = await loadRulePack(dir, takenReviewers);
    if (seenIds.has(pack.manifest.id)) {
      throw new RulePackError(`Duplicate rule pack id "${pack.manifest.id}"`);
    }
    seenIds.add(pack.manifest.id);
    takenReviewers.push(...pack.reviewers.map((r) => r.key));
    loaded.push(pack);
  }
  return loaded;
}
