import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SKILL = '.claude/skills/public-ai-ux';
const verifier = resolve(`${SKILL}/verifiers/check-ledger.mjs`);
const template = readFileSync(`${SKILL}/references/ledger-template.md`, 'utf8');
const run = (file, extra = []) => spawnSync(process.execPath, [verifier, file, ...extra], { encoding: 'utf8' });

function withLedger(content, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-test-'));
  const file = join(dir, 'ledger.md');
  try { writeFileSync(file, content); return fn(file); } finally { rmSync(dir, { recursive: true, force: true }); }
}
// 템플릿의 모든 '미충족' 행을 증거와 함께 '충족'으로 바꾼 원장
const filled = template.replace(/\| (UJ|PS) (\d-\d-[a-z]) \| 미충족 \| \|/g, '| $1 $2 | 충족 | tests/e2e/ai-ux.spec.ts 및 docs/qa/screens.png |');

test('template ledger fails strict mode (mandatory items start unmet)', () => {
  withLedger(template, (f) => {
    const r = run(f);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /미충족 22건/);
  });
});

test('template ledger passes --draft but says it is not complete', () => {
  withLedger(template, (f) => {
    const r = run(f, ['--draft']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /완료 아님/);
  });
});

test('fully evidenced ledger passes', () => {
  withLedger(filled, (f) => { const r = run(f); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /의무 21\/21/); });
});

test('a missing mandatory item fails', () => {
  withLedger(filled.replace(/^\| UJ 5-4-c .*$/m, ''), (f) => {
    const r = run(f);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /누락: UJ 5-4-c\(의무\)/);
  });
});

test('self-report evidence is rejected and evidence text is never echoed', () => {
  const bad = filled.replace(/^\| UJ 1-1-a \| 충족 \| [^|]+\|/m, '| UJ 1-1-a | 충족 | 구현함 |');
  withLedger(bad, (f) => {
    const r = run(f);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /UJ 1-1-a\(의무\): '충족'인데 증거 없음 또는 자기보고뿐/);
  });
  const secret = filled.replace(/^\| UJ 1-4-a \| 충족 \|/m, '| UJ 1-4-a | 이상한상태-private-note |');
  withLedger(secret, (f) => {
    const r = run(f);
    assert.equal(r.status, 1);
    assert.ok(!r.stderr.includes('private-note'));
  });
});

test('not-applicable needs a reason; declined recommendation needs reason and mitigation', () => {
  withLedger(filled.replace(/^\| UJ 4-2-f \| 충족 \| [^|]+\|/m, '| UJ 4-2-f | 해당없음 | |'), (f) => {
    assert.match(run(f).stderr, /UJ 4-2-f\(의무\): '해당없음' 사유 없음/);
  });
  withLedger(filled + '\n| UJ 3-2-a | 미채택 | 단계가 1개뿐 | |\n', (f) => {
    assert.match(run(f).stderr, /UJ 3-2-a\(권고\): '미채택'은 사유/);
  });
  withLedger(filled + '\n| UJ 3-2-a | 미채택 | 단계가 1개뿐 | 완료 메시지로 대체 |\n', (f) => {
    assert.equal(run(f).status, 0);
  });
});

test('unknown codes, duplicates, wrong states and the 4-4-c typo are caught', () => {
  withLedger(filled + '\n| UJ 9-9-z | 충족 | x.ts |\n', (f) => assert.match(run(f).stderr, /가이드라인에 없는 코드/));
  withLedger(filled + '\n| UJ 1-1-a | 충족 | x.ts |\n', (f) => assert.match(run(f).stderr, /중복/));
  withLedger(filled + '\n| UJ 1-2-a | 채택 | x.ts |\n', (f) => assert.match(run(f).stderr, /UJ 1-2-a\(필수\): 상태/));
  withLedger(filled + '\n| UJ 4-4-c | 충족 | x.ts |\n', (f) => assert.match(run(f).stderr, /본문 기준 UJ 4-4-b/));
});

test('missing ledger file is a failure', () => {
  const r = run(join(tmpdir(), 'definitely-missing-ledger.md'));
  assert.equal(r.status, 1);
});

// --- 문서 정합 (재서술은 어긋난다 → 기계로 묶는다) ---
const verifierTable = new Map(
  readFileSync(verifier, 'utf8').match(/const TABLE = `([^`]+)`/)[1].trim().split(/\s+/)
    .map((t) => { const [c, l] = t.split(':'); return [c.replace('_', ' '), { M: '의무', R: '필수', A: '권고' }[l]]; }),
);

test('catalog.md and verifier agree on all 97 codes and levels', () => {
  const rows = [...readFileSync(`${SKILL}/references/catalog.md`, 'utf8').matchAll(/^\| ((?:PS|UJ) \d-\d-[a-z]) \| \**(의무|필수|권고)\** \|/gm)];
  assert.equal(rows.length, 97);
  assert.equal(verifierTable.size, 97);
  for (const [, code, level] of rows) assert.equal(verifierTable.get(code), level, code);
  const n = (lv) => [...verifierTable.values()].filter((v) => v === lv).length;
  assert.deepEqual([n('의무'), n('필수'), n('권고')], [21, 46, 30]);
});

test('mandatory.md, ledger template and SKILL.md cover exactly the 21 mandatory codes', () => {
  const mandatory = [...verifierTable].filter(([, l]) => l === '의무').map(([c]) => c).sort();
  const md = [...readFileSync(`${SKILL}/references/mandatory.md`, 'utf8').matchAll(/^### ((?:UJ|PS) \d-\d-[a-z]) /gm)].map((m) => m[1]).sort();
  assert.deepEqual(md, mandatory);
  const tpl = template.split('## 의무')[1].split('## 필수')[0];
  assert.deepEqual([...tpl.matchAll(/^\| ((?:UJ|PS) \d-\d-[a-z]) \|/gm)].map((m) => m[1]).sort(), mandatory);
  const skillTable = readFileSync(`${SKILL}/SKILL.md`, 'utf8').split('## 2.')[1].split('## 3.')[0];
  assert.deepEqual([...skillTable.matchAll(/\| ((?:UJ|PS) \d-\d-[a-z]) \|/g)].map((m) => m[1]).sort(), mandatory);
});
