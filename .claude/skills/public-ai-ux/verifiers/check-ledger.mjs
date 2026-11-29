#!/usr/bin/env node
// 공공 AI UI/UX 준수 원장 검증기 (public-ai-ux 스킬 동봉)
// 사용: node .claude/skills/public-ai-ux/verifiers/check-ledger.mjs [원장 경로] [--draft]
//   기본 원장 경로: docs/public-ai-ux-compliance.md
//   --draft: 작업 중 점검용 — '미충족'을 실패로 세지 않는다(형식 오류는 여전히 실패). 완료 증거로 쓰지 말 것.
// 종료코드: 통과 0 / 실패 1. 증거·사유 본문은 출력하지 않는다(개인정보·내부 경로 보호) — 코드와 판정만.
//
// 근거: 「공공 AI 서비스 UI/UX 가이드라인」(2026.11.20) 설계 가이드라인 97개(의무 21·필수 46·권고 30).
// 코드표는 references/catalog.md와 같아야 한다 (M=의무, R=필수, A=권고).
import { readFileSync, existsSync, lstatSync } from 'node:fs';

const TABLE = `PS_1-1-a:R PS_1-1-b:R PS_1-1-c:A PS_2-1-a:A PS_2-1-b:R PS_2-1-c:R PS_2-1-d:A PS_2-2-a:R PS_2-2-b:A PS_2-2-c:R
PS_2-3-a:A PS_2-3-b:R PS_2-3-c:R PS_3-1-a:R PS_3-1-b:R PS_3-1-c:A PS_3-2-a:R PS_3-2-b:R UJ_1-1-a:M UJ_1-1-b:R
UJ_1-2-a:R UJ_1-2-b:R UJ_1-2-c:R UJ_1-2-d:A UJ_1-3-a:R UJ_1-3-b:R UJ_1-3-c:M UJ_1-3-d:A UJ_1-4-a:M UJ_1-4-b:R
UJ_1-4-c:R UJ_2-1-a:M UJ_2-1-b:M UJ_2-1-c:M UJ_2-1-d:M UJ_2-2-a:M UJ_2-2-b:M UJ_2-2-c:M UJ_2-3-a:R UJ_2-3-b:A
UJ_2-3-c:A UJ_2-3-d:A UJ_2-4-a:M UJ_2-4-b:M UJ_2-4-c:A UJ_2-4-d:M UJ_2-5-a:R UJ_2-5-b:A UJ_2-5-c:A UJ_2-6-a:R
UJ_2-6-b:A UJ_3-1-a:R UJ_3-1-b:A UJ_3-2-a:A UJ_3-2-b:R UJ_3-2-c:R UJ_3-2-d:M UJ_3-3-a:R UJ_3-3-b:R UJ_3-3-c:A
UJ_3-4-a:R UJ_3-4-b:R UJ_3-4-c:R UJ_4-1-a:R UJ_4-1-b:M UJ_4-1-c:M UJ_4-2-a:A UJ_4-2-b:A UJ_4-2-c:R UJ_4-2-d:R
UJ_4-2-e:R UJ_4-2-f:M UJ_4-3-a:M UJ_4-3-b:R UJ_4-3-c:A UJ_4-4-a:M UJ_4-4-b:M UJ_4-5-a:R UJ_4-5-b:A UJ_4-5-c:R
UJ_5-1-a:A UJ_5-1-b:R UJ_5-1-c:A UJ_5-1-d:R UJ_5-1-e:R UJ_5-2-a:A UJ_5-2-b:A UJ_5-2-c:A UJ_5-2-d:A UJ_5-3-a:R
UJ_5-3-b:R UJ_5-3-c:A UJ_5-3-d:R UJ_5-3-e:A UJ_5-4-a:R UJ_5-4-b:R UJ_5-4-c:M`;

const LEVEL_NAME = { M: '의무', R: '필수', A: '권고' };
const LEVELS = new Map(TABLE.split(/\s+/).map((t) => { const [c, l] = t.split(':'); return [c.replace('_', ' '), l]; }));
const MANDATORY = [...LEVELS].filter(([, l]) => l === 'M').map(([c]) => c);
const ALIASES = { 'UJ 4-4-c': 'UJ 4-4-b' }; // 원문 의무 목록(PDF p.9, 인쇄 p.8)의 오기
const STATES = { M: ['충족', '미충족', '해당없음'], R: ['충족', '미충족', '해당없음'], A: ['채택', '미채택', '해당없음', '충족'] };
// 자기보고만 있는 증거는 증거가 아니다
const SELF_REPORT = /^(구현함|구현됨|구현 완료|적용함|적용됨|적용 완료|완료|완료함|확인함|확인됨|반영함|반영됨|ok|done|yes|예|o|v|✓|✔|-|tbd|todo|추후|나중에)$/i;
const PLACEHOLDER = /^<.*>$|\{\{|^…$|^\.\.\.$/;

const args = process.argv.slice(2);
const draft = args.includes('--draft');
const path = args.find((a) => !a.startsWith('--')) ?? 'docs/public-ai-ux-compliance.md';

function fail(msg) { console.error(msg); process.exit(1); }

if (!existsSync(path)) fail(`원장 없음(=실패): ${path} — references/ledger-template.md를 복사해 작성하세요.`);
const info = lstatSync(path);
if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024) fail('원장 검사 불가(=실패): 일반 파일(1MB 이하)이 아님');

const problems = [];
const pending = [];
const seen = new Map();
const lines = readFileSync(path, 'utf8').split(/\r?\n/);
lines.forEach((line, i) => {
  if (!line.trim().startsWith('|')) return;
  const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
  const raw = (cells[0] ?? '').replace(/\*/g, '').replace(/\s+/g, ' ').trim();
  if (!/^(PS|UJ) \d-\d-[a-z]$/.test(raw)) return; // 머리글·구분선·설명 행
  const ln = i + 1;
  if (ALIASES[raw]) { problems.push(`${ln}행 ${raw}: 원문 오기 — 본문 기준 ${ALIASES[raw]}로 적으세요`); return; }
  const lv = LEVELS.get(raw);
  if (!lv) { problems.push(`${ln}행 ${raw}: 가이드라인에 없는 코드`); return; }
  if (seen.has(raw)) { problems.push(`${ln}행 ${raw}: 중복 (먼저 ${seen.get(raw)}행)`); return; }
  seen.set(raw, ln);
  const state = (cells[1] ?? '').replace(/\*/g, '').replace(/\s+/g, '');
  const evidence = (cells[2] ?? '').trim();
  const note = (cells[3] ?? '').trim();
  const empty = (s) => !s || PLACEHOLDER.test(s) || SELF_REPORT.test(s);
  if (!STATES[lv].includes(state)) { problems.push(`${ln}행 ${raw}(${LEVEL_NAME[lv]}): 상태 '${state ? '[값]' : '빈칸'}' 불가 — 허용: ${STATES[lv].join('/')}`); return; }
  if (state === '충족' || state === '채택') {
    if (empty(evidence)) problems.push(`${ln}행 ${raw}(${LEVEL_NAME[lv]}): '${state}'인데 증거 없음 또는 자기보고뿐 — 경로·테스트·스크린샷·조작 기록을 적으세요`);
  } else if (state === '해당없음') {
    if (empty(evidence)) problems.push(`${ln}행 ${raw}(${LEVEL_NAME[lv]}): '해당없음' 사유 없음`);
  } else if (state === '미채택') {
    if (empty(evidence) || empty(note)) problems.push(`${ln}행 ${raw}(권고): '미채택'은 사유(3열)와 보완 방법(4열)이 모두 필요`);
  } else if (state === '미충족') {
    pending.push(`${raw}(${LEVEL_NAME[lv]})`);
  }
});

for (const code of MANDATORY) if (!seen.has(code)) problems.push(`누락: ${code}(의무) — 의무 21개는 전부 기재해야 합니다`);
if (!draft && pending.length) problems.push(`미충족 ${pending.length}건: ${pending.join(', ')}`);

const counts = { M: 0, R: 0, A: 0 };
for (const c of seen.keys()) counts[LEVELS.get(c)]++;
const summary = `의무 ${counts.M}/21 · 필수 ${counts.R} · 권고 ${counts.A} 기재`;
if (problems.length) fail(`공공 AI UI/UX 원장 검증 실패 ${problems.length}건 (${summary}):\n- ${problems.join('\n- ')}`);
console.log(`공공 AI UI/UX 원장 통과 — ${summary}${draft && pending.length ? ` · [draft] 미충족 ${pending.length}건 남음 — 완료 아님` : ''}`);
