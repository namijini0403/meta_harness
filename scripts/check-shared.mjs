#!/usr/bin/env node
// 두 하네스(meta_harness · dev-harness)의 공용 파일이 서로 같은지 확인한다.
// 보안 점검 코드(훅·확인표 질문·배포 후 확인 도구)가 한쪽만 고쳐져 두 하네스가 다른 규칙으로 돌아가는 것을 막는다.
// 줄바꿈(CRLF/LF) 차이는 무시한다. 출력에는 경로만 쓴다(파일 내용은 출력하지 않는다).
// 사용: node scripts/check-shared.mjs [다른 하네스 폴더]
//   폴더를 주지 않으면 현재 폴더가 meta_harness면 ../dev-harness, dev-harness면 ../meta_harness 를 본다.
// 종료코드: 0 = 같음 · 1 = 다르거나 한쪽에 없음 · 2 = 비교 대상 폴더를 찾지 못함
// 이 파일 자체와 tests/shared-files.test.mjs 도 공용 목록에 들어 있어, 한쪽만 고치면 이 검사가 잡는다.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// 공용 파일(정확히 같아야 하는 것). 폴더는 안의 모든 파일을 본다. 두 하네스가 의도적으로 다른 파일은 넣지 않는다
// (CLAUDE.md, README.md, settings.json, skills/exposure-guard, risk-review, harness-integrity 테스트 등).
export const SHARED = [
  '.claude/hooks/README.md',
  '.claude/hooks/deploy-gate.conf',
  '.claude/hooks/exposure-check.mjs',
  '.claude/hooks/guard-bash.mjs',
  '.claude/hooks/guard-deploy.mjs',
  '.claude/hooks/guard-write.mjs',
  '.claude/hooks/run-node.sh',
  '.claude/tools/exposure-probe.mjs',
  '.claude/tools/exposure-review-template.md',
  '.claude/tools/deploy-doc-template.md',
  '.claude/tools/school-app-review-template.md',
  '.claude/tools/school-app-guard/',
  '.claude/skills/public-ai-ux/',
  '.claude/skills/harness-keeper/SKILL.md',
  '.github/workflows/security.yml',
  '.codex/config.toml',
  '.gitattributes',
  '.gitignore',
  'SECURITY.md',
  'scripts/check-shared.mjs',
  'tests/exposure.test.mjs',
  'tests/hooks.test.mjs',
  'tests/predeploy.test.mjs',
  'tests/public-ai-ux.test.mjs',
  'tests/shared-files.test.mjs',
];

function expand(root, entry) {
  if (!entry.endsWith('/')) return [entry];
  const out = [];
  const stack = [entry.slice(0, -1)];
  while (stack.length) {
    const rel = stack.pop();
    let items = [];
    try { items = readdirSync(join(root, rel), { withFileTypes: true }); } catch { continue; }
    for (const e of items) {
      const p = `${rel}/${e.name}`;
      if (e.isDirectory()) stack.push(p); else if (e.isFile()) out.push(p);
    }
  }
  return out;
}

const norm = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

export function otherHarness(cwd) {
  const name = basename(resolve(cwd));
  const sibling = name === 'dev-harness' ? 'meta_harness' : name === 'meta_harness' ? 'dev-harness' : null;
  return sibling ? resolve(cwd, '..', sibling) : null;
}

// @returns {{ checked: number, differ: string[], missing: string[] }}
export function compareShared(a, b) {
  const differ = [], missing = [];
  let checked = 0;
  for (const entry of SHARED) {
    const rels = new Set([...expand(a, entry), ...expand(b, entry)]);
    for (const rel of [...rels].sort()) {
      const pa = join(a, rel), pb = join(b, rel);
      const ea = existsSync(pa) && statSync(pa).isFile(), eb = existsSync(pb) && statSync(pb).isFile();
      checked += 1;
      if (!ea || !eb) { missing.push(`${rel} (${ea ? basename(b) : basename(a)}에 없음)`); continue; }
      if (norm(pa) !== norm(pb)) differ.push(rel);
    }
  }
  return { checked, differ, missing };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const here = process.cwd();
  const other = process.argv[2] ? resolve(process.argv[2]) : otherHarness(here);
  if (!other || !existsSync(other)) {
    console.error('비교할 하네스 폴더를 찾지 못했습니다 — 사용: node scripts/check-shared.mjs <다른 하네스 폴더>');
    process.exit(2);
  }
  const r = compareShared(here, other);
  for (const p of r.differ) console.error(`다름: ${p}`);
  for (const p of r.missing) console.error(`없음: ${p}`);
  if (r.differ.length || r.missing.length) {
    console.error(`공용 파일 ${r.checked}개 중 ${r.differ.length + r.missing.length}개가 어긋났습니다. 한쪽에서 고친 것을 다른 쪽에도 같게 반영하세요(줄바꿈 차이는 무시).`);
    process.exit(1);
  }
  console.log(`공용 파일 ${r.checked}개 일치 (${basename(here)} ↔ ${basename(other)})`);
}
