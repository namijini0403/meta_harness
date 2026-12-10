#!/usr/bin/env node
// 배포 전 보안 점검 게이트 — 배포 명령(guard-bash가 감지) 또는 MCP 배포 도구 직전에 강제로 돈다.
// 검사 엔진 = school-app-guard 원문(.claude/tools/school-app-guard, MIT, 무수정 편입): 정적 코드 신호 + 데이터 사용 설문 10문항.
//   차단(deny): 구조 차단(실제 상담·건강·가정사 원문 × AI 분석 / 학생 정보 공개 접근 — 설문 응답 기준),
//               노출된 비밀값(실제 키 형태로 재확인된 것 · 접속 URL 비밀번호 · 공개 변수에 서버 비밀키)
//               공개 노출(exposure-check.mjs — 하네스 자체 규칙): 웹 앱인데 robots.txt 없음 · 유료 API를 부르는데 하루 상한 확인 없음
//   사용자 확인(ask): 그 밖의 모든 결과 — school-app-guard에는 '승인(APPROVED)' 상태가 없다. 검출 0건도 공개 승인이 아니다.
// 출력에 원문·비밀값을 넣지 않는다(규칙 ID·파일 경로·줄 번호만 — 경로는 로컬 세션 안에서만).
// 사용:
//   훅(자동):  guard-bash가 import / MCP 배포 도구는 settings.json이 이 파일을 직접 호출
//   직접:      node .claude/hooks/guard-deploy.mjs --check   (자세한 결과, 종료코드 2=차단 1=확인 필요 — 0은 없음)
//   CI:        node .claude/hooks/guard-deploy.mjs --ci      (차단만 실패=2, 나머지 0 + 요약 출력)
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { findSecrets } from './guard-write.mjs';

export const REVIEW_FILE = 'docs/school-app-review.md';
export const CONF_FILE = '.claude/hooks/deploy-gate.conf';
const ENGINE = new URL('../tools/school-app-guard/src/', import.meta.url);
const HARNESS_PREFIXES = ['.claude/', '.dryforge/'];
const SECRET_RULES = new Set(['SECRET_LITERAL', 'ASSIGNED_SECRET']);
const ALWAYS_DENY = new Set(['CREDENTIAL_URL', 'PUBLIC_EXPOSED_SECRET']);
const ANSWER = { '예': 'yes', '아니요': 'no', '아니오': 'no', '모름': 'unknown', yes: 'yes', no: 'no', unknown: 'unknown' };

export function readConf(projectDir) {
  const conf = { triggers: [], ignores: [] };
  const p = join(projectDir, CONF_FILE);
  if (!existsSync(p)) return conf;
  for (const raw of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(trigger|ignore):\s*(.+)$/);
    if (!m) continue;
    if (m[1] === 'trigger') { try { conf.triggers.push(new RegExp(m[2])); } catch { /* 잘못된 정규식은 무시 — 테스트가 잡는다 */ } }
    else conf.ignores.push(m[2].replace(/\\/g, '/').replace(/^\.\//, ''));
  }
  return conf;
}

export function readAnswers(projectDir) {
  const p = join(projectDir, REVIEW_FILE);
  if (!existsSync(p)) return { answers: {}, present: false };
  const answers = {};
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
    if (!line.trim().startsWith('|')) continue;
    const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.replace(/[`*]/g, '').trim());
    if (!/^[a-zA-Z]+$/.test(cells[0] ?? '') || cells[0] === '항목') continue;
    const a = ANSWER[(cells[2] ?? '').replace(/\s+/g, '')];
    if (a) answers[cells[0]] = a;
  }
  return { answers, present: true };
}

export async function runGate(projectDir) {
  let scanner, policy;
  try {
    scanner = await import(new URL('scanner.mjs', ENGINE));
    policy = await import(new URL('policy.mjs', ENGINE));
  } catch {
    return { deny: ['배포 전 보안 점검 엔진(.claude/tools/school-app-guard)을 불러오지 못했습니다 — 평가 못 한 검증은 실패입니다. 하네스 파일을 복원하세요.'], ask: [], details: [] };
  }
  const conf = readConf(projectDir);
  const locations = new Map();
  const scan = await scanner.scanDirectory(projectDir, { onFile: ({ fileId, relativePath }) => locations.set(fileId, relativePath.replace(/\\/g, '/')) });
  const skip = (p) => HARNESS_PREFIXES.some((x) => p.startsWith(x)) || conf.ignores.some((x) => p === x || p.startsWith(x.endsWith('/') ? x : `${x}/`));
  const kept = scan.findings.filter((f) => !f.fileId || !skip(locations.get(f.fileId) ?? ''));
  const { answers, present } = readAnswers(projectDir);
  const assessment = policy.combineAssessment({ ...scan, findings: kept }, policy.evaluatePolicy(answers));

  // 비밀값 형태 신호는 실제 키 형태로 한 번 더 확인 — 공개용 Google/Firebase 키·테스트 키·자리표시자는 확인(ask)으로
  const confirmed = new Map();
  const isRealSecret = (fileId) => {
    if (confirmed.has(fileId)) return confirmed.get(fileId);
    let real = false;
    try {
      const p = join(projectDir, locations.get(fileId));
      if (statSync(p).size <= 8 * 1024 * 1024) real = findSecrets(readFileSync(p, 'utf8')).length > 0;
    } catch { real = true; } // 다시 읽지 못하면 안전하다고 추론하지 않는다
    confirmed.set(fileId, real);
    return real;
  };
  // 접속 URL 비밀번호: 로컬·예시 호스트나 자리표시자 비밀번호(docker-compose·.env.example·테스트)는 확인(ask)으로
  const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|host\.docker\.internal|db|postgres|mysql|redis|mongo|example\.(com|org|net)|[\w.-]+\.(local|test|example|invalid))$/i;
  const PLACEHOLDER_PW = /^(password|passw(or)?d|pass|postgres|root|secret|changeme|admin|test|example|x+|\*+|\$\{?[\w:-]+\}?|<[^>]+>|private-pass)$/i;
  const isRealCredentialUrl = (fileId, line) => {
    try {
      const text = readFileSync(join(projectDir, locations.get(fileId)), 'utf8').split(/\r?\n/)[line - 1] ?? '';
      const urls = [...text.matchAll(/\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|https?):\/\/[^\s/:@"'<>]{1,256}:([^\s/@"'<>]{1,1024})@([^\s/:?#"'<>]+)/gi)];
      if (!urls.length) return true;
      return urls.some((m) => !LOCAL_HOST.test(m[2]) && !PLACEHOLDER_PW.test(m[1]));
    } catch { return true; }
  };
  const deny = [], details = [];
  for (const f of assessment.findings) {
    const where = f.fileId ? `${locations.get(f.fileId) ?? f.fileId}:${f.line}` : '(설문·전체)';
    const hard = f.severity === 'blocker' || (ALWAYS_DENY.has(f.id) && (f.id !== 'CREDENTIAL_URL' || !f.fileId || isRealCredentialUrl(f.fileId, f.line))) ||
      (SECRET_RULES.has(f.id) && f.fileId && isRealSecret(f.fileId));
    details.push({ id: f.id, severity: f.severity, where, title: f.title, remediation: f.remediation, hard });
    if (hard) deny.push(`${f.id} — ${where}: ${f.title}`);
  }
  // 공개 노출 점검(하네스 자체 규칙). 불러오지 못하면 평가 못 한 검증이므로 차단한다.
  let exposureNote = '';
  try {
    const { checkExposure } = await import(new URL('./exposure-check.mjs', import.meta.url));
    const ex = checkExposure(projectDir, { skip });
    details.push(...ex.details);
    deny.push(...ex.deny);
    exposureNote = ex.note;
  } catch {
    deny.push('공개 노출 점검(.claude/hooks/exposure-check.mjs)을 실행하지 못했습니다 — 평가 못 한 검증은 실패입니다. 하네스 파일을 복원하세요.');
  }
  const counts = {};
  for (const d of details) if (!d.hard) counts[d.severity] = (counts[d.severity] ?? 0) + 1;
  const sev = { high: '고위험', medium: '중간', review: '확인 필요' };
  const parts = Object.entries(counts).map(([k, v]) => `${sev[k] ?? k} ${v}건`);
  const rules = [...new Set(details.filter((d) => !d.hard && d.severity === 'high').map((d) => d.id))];
  const ask = [`배포 전 보안 점검(school-app-guard 규칙) 결과: ${assessment.status}${parts.length ? ` — ${parts.join(', ')}` : ''}${rules.length ? ` (고위험: ${rules.join(', ')})` : ''}` +
    `${present ? '' : ` · 데이터 사용 설문(${REVIEW_FILE}) 없음`}${assessment.missingAnswers?.length ? ` · 설문 미응답 ${assessment.missingAnswers.length}개` : ''}` +
    `${exposureNote} · 자동 검사는 배포 승인이 아닙니다. 배포 뒤에는 실제 주소를 직접 열어 확인합니다(node .claude/tools/exposure-probe.mjs <주소>). 자세히: node .claude/hooks/guard-deploy.mjs --check`];
  return { deny, ask: deny.length ? [] : ask, details, status: assessment.status };
}

export function denyMessage(deny) {
  return `배포 전 보안 점검에서 배포를 막았습니다 (school-app-guard 규칙 + 공개 노출 점검):\n- ${deny.slice(0, 15).join('\n- ')}${deny.length > 15 ? `\n- …외 ${deny.length - 15}건` : ''}\n` +
    '고친 뒤 다시 배포하세요. 비밀값이면 값을 .env(서버 전용)로 옮기고, 이미 노출된 키는 폐기·재발급해야 합니다. 구조 차단(상담 원문×AI, 학생 정보 공개 접근)은 설계를 바꿔야 풀립니다 — .claude/tools/school-app-guard/GUIDELINES.md. EXPOSURE_ 항목은 고치는 방법이 --check 출력에 있습니다(exposure-guard 스킬). 자세히: node .claude/hooks/guard-deploy.mjs --check';
}

const READ_ONLY_TOOL = /(list|get|describe|status|logs?|diagnosis|search|fetch|read|inspect|whoami)/i;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const projectDir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const mode = process.argv.includes('--check') ? 'check' : process.argv.includes('--ci') ? 'ci' : 'hook';
  if (mode !== 'hook') {
    const r = await runGate(projectDir);
    for (const d of r.details) console.log(`${d.hard ? '[차단]' : `[${d.severity}]`} ${d.id} ${d.where} — ${d.title}`);
    const seen = new Set();
    for (const d of r.details) if (!seen.has(d.id) && (d.hard || d.severity === 'high' || d.severity === 'blocker')) { seen.add(d.id); console.log(`  → ${d.id} 수정 방향: ${d.remediation}`); }
    console.log(r.deny.length ? denyMessage(r.deny) : r.ask[0]);
    process.exit(r.deny.length ? 2 : mode === 'ci' ? 0 : 1);
  }
  // 훅 모드: MCP 배포 도구 (matcher가 이름에 deploy가 든 도구만 보낸다 — 조회성 도구는 통과)
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { raw += c; if (raw.length > 1024 * 1024) { process.stderr.write('훅 입력이 너무 커서 차단했습니다.\n'); process.exit(2); } });
  process.stdin.on('end', async () => {
    let input;
    try { input = JSON.parse(raw); } catch { process.stderr.write('훅 입력을 해석할 수 없어 차단했습니다.\n'); process.exit(2); }
    const tool = String(input?.tool_name ?? '');
    if (READ_ONLY_TOOL.test(tool.split('__').pop().replace(/deploy(ment)?s?/gi, ''))) process.exit(0);
    const r = await runGate(process.env.CLAUDE_PROJECT_DIR || (typeof input?.cwd === 'string' ? input.cwd : process.cwd()));
    if (r.deny.length) { process.stderr.write(`${denyMessage(r.deny)}\n`); process.exit(2); }
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: `[하네스 확인] ${r.ask[0]}` } }));
    process.exit(0);
  });
}
