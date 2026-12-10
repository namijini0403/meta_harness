import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, cpSync, readFileSync, writeFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const checkVendor = resolve('scripts/check-vendor.mjs');
const run = (script, cwd, args = []) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' });

function vendorFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'vendor-test-'));
  for (const s of ['ready', 'go', 'migration']) cpSync(`.claude/skills/${s}`, join(dir, '.claude/skills', s), { recursive: true });
  mkdirSync(join(dir, 'scripts'));
  cpSync('scripts/dryforge-manifest.json', join(dir, 'scripts/dryforge-manifest.json'));
  return dir;
}

test('vendored Dryforge skills match the audited manifest', () => {
  const r = run(checkVendor, process.cwd());
  assert.equal(r.status, 0, r.stderr);
});

test('a modified vendored file is detected without echoing its content', () => {
  const dir = vendorFixture();
  try {
    const f = join(dir, '.claude/skills/go/SKILL.md');
    writeFileSync(f, readFileSync(f, 'utf8') + '\nsecret-injected-line\n');
    const r = run(checkVendor, dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /변경됨: \.claude\/skills\/go\/SKILL\.md/);
    assert.ok(!r.stderr.includes('secret-injected-line'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an unaudited extra file in a vendored skill fails closed', () => {
  const dir = vendorFixture();
  try {
    writeFileSync(join(dir, '.claude/skills/ready/references/extra.md'), 'x');
    const r = run(checkVendor, dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /추가됨\(미감사\)/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('missing manifest is a failure, not a pass', () => {
  const dir = vendorFixture();
  try {
    rmSync(join(dir, 'scripts/dryforge-manifest.json'));
    assert.equal(run(checkVendor, dir).status, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('every skill named in the core routing table exists (no ghost skills)', () => {
  const core = readFileSync('CLAUDE.md', 'utf8');
  const section = core.split('## 1.')[1].split('\n## ')[0];
  const names = [...section.matchAll(/`([a-z][a-z0-9-]+)`/g)].map((m) => m[1]);
  assert.ok(names.length >= 10, 'routing table parsed');
  for (const n of new Set(names)) assert.ok(existsSync(`.claude/skills/${n}/SKILL.md`), `routing names missing skill: ${n}`);
});

test('files the bridge and core point to exist', () => {
  for (const p of ['.claude/hooks/exposure-check.mjs', '.claude/tools/exposure-probe.mjs', '.claude/tools/exposure-review-template.md', '.claude/tools/deploy-doc-template.md', 'scripts/check-shared.mjs', 'docs/dryforge-bridge.md', 'NOTICE', 'LICENSE-APACHE-2.0', 'docs/decisions-log-template.md', 'docs/rationalization-guardrails.md']) {
    assert.ok(existsSync(p), p);
  }
});
