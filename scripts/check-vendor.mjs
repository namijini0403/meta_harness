#!/usr/bin/env node
// 편입(vendored) Dryforge 스킬 무결성 검사 — NOTICE의 "원문 그대로" 선언을 기계로 강제한다.
// 사용: node scripts/check-vendor.mjs            (검사: 불일치·누락·추가 파일 있으면 exit 1)
//       node scripts/check-vendor.mjs --write    (상류 갱신 후 재감사를 마친 뒤에만: 매니페스트 재생성)
// 정본 매니페스트: scripts/dryforge-manifest.json (기준 버전·커밋·파일별 SHA-256)
// 파일 내용은 출력하지 않는다 — 경로와 판정만.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync, lstatSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const ROOTS = ['.claude/skills/ready', '.claude/skills/go', '.claude/skills/migration'];
const MANIFEST = 'scripts/dryforge-manifest.json';
const norm = (p) => p.split(sep).join('/');

function walk(dir, out) {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    const info = lstatSync(p);
    if (info.isSymbolicLink()) throw new Error(`심볼릭 링크 불가: ${norm(p)}`);
    if (info.isDirectory()) walk(p, out);
    else if (info.isFile()) out.push(norm(p));
  }
  return out;
}

function hashAll() {
  const files = {};
  for (const r of ROOTS) {
    if (!existsSync(r)) throw new Error(`편입 스킬 폴더 없음: ${r}`);
    for (const f of walk(r, [])) {
      // 줄바꿈 차이(CRLF 체크아웃)로 오탐하지 않도록 LF로 정규화해 해시
      const buf = readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
      files[f] = createHash('sha256').update(buf).digest('hex');
    }
  }
  return files;
}

try {
  const current = hashAll();
  if (process.argv.includes('--write')) {
    const prev = existsSync(MANIFEST) ? JSON.parse(readFileSync(MANIFEST, 'utf8')) : {};
    const manifest = { upstream: prev.upstream ?? {}, files: current };
    writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + '\n');
    console.log(`매니페스트 갱신: ${Object.keys(current).length}개 파일 — upstream 필드(버전·커밋)를 NOTICE와 맞춰 수기 확인할 것`);
    process.exit(0);
  }
  if (!existsSync(MANIFEST)) throw new Error(`매니페스트 없음: ${MANIFEST}`);
  const { files: expected } = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  const problems = [];
  for (const [f, h] of Object.entries(expected)) {
    if (!(f in current)) problems.push(`누락: ${f}`);
    else if (current[f] !== h) problems.push(`변경됨: ${f}`);
  }
  for (const f of Object.keys(current)) if (!(f in expected)) problems.push(`추가됨(미감사): ${f}`);
  if (problems.length) {
    console.error(`편입 스킬 무결성 실패 ${problems.length}건 — 편입 파일은 수정 금지(동작 조정은 docs/dryforge-bridge.md에서). 상류 갱신이면 NOTICE 절차대로 재감사 후 --write:\n` + problems.join('\n'));
    process.exit(1);
  }
  console.log(`편입 스킬 무결성 통과 — ${Object.keys(expected).length}개 파일 원문 일치`);
} catch (e) {
  console.error(`편입 스킬 검사 불가(=실패): ${e.message}`);
  process.exit(1);
}
