#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// Collect immutable Git objects; verification against the remote is a separate step.
const args = process.argv.slice(2);
const options = {};
const allowed = new Set(['repo', 'head', 'base', 'target', 'pr', 'output', 'repo-url', 'provider', 'verification']);
for (let i = 0; i < args.length; i += 2) {
  if (!/^--[a-z-]+$/.test(args[i]) || args[i + 1] === undefined || args[i + 1].startsWith('--')) throw Error('Expected --option value pairs');
  const key = args[i].slice(2);
  if (!allowed.has(key) || Object.hasOwn(options, key)) throw Error(`Unknown or duplicate option: ${args[i]}`);
  options[key] = args[i + 1];
}
for (const name of ['repo', 'head', 'output']) if (!options[name]) throw Error(`Missing --${name}`);
if (!options.pr && !options['repo-url']) throw Error('Supply --pr for a pull/merge request or --repo-url for a commit range');
if (Boolean(options.base) === Boolean(options.target)) throw Error('Supply exactly one of --base (verified diff base) or --target (target branch tip)');
const repo = path.resolve(options.repo);
const git = a => execFileSync('git', ['--no-pager', ...a], { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const commit = ref => git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).trim();
const headSha = commit(options.head);
const targetSha = options.target ? commit(options.target) : undefined;
const diffBaseSha = options.base ? commit(options.base) : git(['merge-base', targetSha, headSha]).trim();
if (!/^[a-f0-9]{40,64}$/.test(diffBaseSha)) throw Error('Cannot resolve an unambiguous diff base');
const common = ['--no-ext-diff', '--no-textconv', '--find-renames', diffBaseSha, headSha, '--'];
const statusTokens = git(['diff', '--name-status', '-z', ...common]).split('\0');
const files = [];
for (let i = 0; i < statusTokens.length && statusTokens[i];) {
  const status = statusTokens[i++];
  let file = statusTokens[i++];
  let oldPath;
  if (/^[RC]/.test(status)) { oldPath = file; file = statusTokens[i++]; }
  if (status[0] === 'D') oldPath = file;
  if (!file) throw Error('Malformed name-status output');
  files.push({ path: file, ...(oldPath ? { oldPath } : {}), status,
    isTest: /(^|\/)(__tests?__|tests?|specs?)(\/|$)|(^|\/)(test_[^/]+\.py|[^/]+_test\.go)$|\.(test|spec)\.[^/]+$|(?:Test|Tests)\.(?:cpp|cc|cxx|h|hpp|java|kt|cs)$/.test(file),
    binary: false, added: 0, deleted: 0 });
}
const byPath = new Map(files.map(file => [file.path, file]));
const numTokens = git(['diff', '--numstat', '-z', ...common]).split('\0');
for (let i = 0; i < numTokens.length && numTokens[i];) {
  const entry = numTokens[i++];
  const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(entry);
  if (!match) throw Error('Malformed numstat output');
  let file = match[3];
  if (file === '') { i++; file = numTokens[i++]; }
  const row = byPath.get(file);
  if (!row) throw Error(`Missing changed file: ${file}`);
  row.binary = match[1] === '-' || match[2] === '-';
  row.added = row.binary ? null : Number(match[1]);
  row.deleted = row.binary ? null : Number(match[2]);
}
function total(rows) {
  const added = rows.reduce((sum, row) => sum + (row.added ?? 0), 0);
  const deleted = rows.reduce((sum, row) => sum + (row.deleted ?? 0), 0);
  return { files: rows.length, added, deleted, changed: added + deleted, binaryFiles: rows.filter(row => row.binary).length,
    lineCountsComplete: rows.every(row => !row.binary) };
}
function webUrl(value) {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw Error('Source URL must use HTTP(S) without credentials');
  return url;
}
const repoUrl = options['repo-url'] || options.pr.replace(/\/(?:-\/)?(?:pull|pulls|merge_requests)\/\d+.*$/, '');
const repository = webUrl(repoUrl);
if (repository.search || repository.hash || repository.pathname.split('/').filter(Boolean).length < 2) {
  throw Error('--repo-url must be the repository root without a query or fragment');
}
const { hostname } = options.pr ? webUrl(options.pr) : repository;
const provider = options.provider || (hostname === 'github.com' ? 'github' : hostname === 'gitcode.com' ? 'gitcode' : /gitlab/.test(hostname) ? 'gitlab' : undefined);
if (!provider || !['github', 'gitcode', 'gitlab'].includes(provider)) throw Error('Unsupported/unknown provider; verify the URL scheme before extending this script');
const snapshot = { schemaVersion: 1, ...(options.pr ? { prUrl: options.pr } : { sourceKind: 'commit' }), repoUrl, provider, headSha, diffBaseSha,
  ...(targetSha ? { targetSha } : {}), capturedAt: new Date().toISOString(),
  verification: options.verification || (options.pr ? 'Local Git objects collected; remote PR head and target require separate verification.' : '已从本地 Git 对象采集该提交范围。远端提交可访问性需单独核验。'),
  testClassification: 'Filename/directory heuristic; review ambiguous cases before reporting test percentages.',
  files, totals: { all: total(files), test: total(files.filter(file => file.isTest)), nonTest: total(files.filter(file => !file.isTest)) } };
const output = path.resolve(options.output);
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, JSON.stringify(snapshot, null, 2) + '\n');
console.log(JSON.stringify({ output, headSha, diffBaseSha, ...snapshot.totals.all }));
