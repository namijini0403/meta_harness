import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SHARED, compareShared, otherHarness } from '../scripts/check-shared.mjs';

// 두 하네스(meta_harness · dev-harness)의 공용 보안 파일이 같은지 — 한쪽만 고치면 두 하네스가 다른 규칙으로 돈다.
// 형제 폴더가 없는 환경(저장소 하나만 받은 CI)에서는 건너뛴다.
const other = otherHarness(process.cwd());

test('shared security files are identical in meta_harness and dev-harness', { skip: !(other && existsSync(other)) && '형제 하네스 폴더 없음' }, () => {
  const r = compareShared(process.cwd(), other);
  assert.ok(r.checked >= SHARED.length, 'every listed file was looked at');
  assert.deepEqual(r.differ, [], '다른 파일 — 한쪽을 고쳤으면 다른 쪽도 같게 맞출 것');
  assert.deepEqual(r.missing, []);
});

test('comparison detects a differing and a missing file without printing contents', () => {
  const mk = (files) => {
    const d = mkdtempSync(join(tmpdir(), 'shared-'));
    for (const [p, c] of Object.entries(files)) { mkdirSync(join(d, p, '..'), { recursive: true }); writeFileSync(join(d, p), c); }
    return d;
  };
  const a = mk({ '.claude/hooks/guard-bash.mjs': 'one\r\ntwo\r\n', '.claude/hooks/guard-write.mjs': 'same\n' });
  const b = mk({ '.claude/hooks/guard-bash.mjs': 'one\ntwo CHANGED\n', '.claude/hooks/guard-write.mjs': 'same\r\n' });
  const r = compareShared(a, b);
  assert.deepEqual(r.differ, ['.claude/hooks/guard-bash.mjs'], 'CRLF vs LF alone is not a difference');
  assert.ok(r.missing.length > 0, 'files absent on both sides are reported missing');
  const cli = spawnSync(process.execPath, [resolve('scripts/check-shared.mjs'), b], { cwd: a, encoding: 'utf8' });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /다름: \.claude\/hooks\/guard-bash\.mjs/);
  assert.ok(!cli.stderr.includes('CHANGED'));
});
