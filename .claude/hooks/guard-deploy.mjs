#!/usr/bin/env node
// 배포 전 보안 점검 게이트 — 배포 명령(guard-bash가 감지) 또는 MCP 배포 도구 직전에 강제로 돈다.
// 검사 엔진 = school-app-guard 원문(.claude/tools/school-app-guard, MIT, 무수정 편입): 정적 코드 신호 + 데이터 사용 설문 10문항.
//   차단(deny): 구조 차단(실제 상담·건강·가정사 원문 × AI 분석 / 학생 정보 공개 접근 — 설문 응답 기준),
//               노출된 비밀값(실제 키 형태로 재확인된 것 · 접속 URL 비밀번호 · 공개 변수에 서버 비밀키)
//               공개 노출(exposure-check.mjs — 하네스 자체 규칙): 웹 앱인데 robots.txt 없음 · 웹 앱인데 확인표(docs/exposure-review.md) 없음 ·
//               유료 API를 부르는데 하루 상한 확인 없음 · 비밀 환경변수의 코드 속 대체값 · 환경변수 통째 출력 코드
//   저장소를 거치지 않는 배포(checkRepoState — guard-bash가 railway up 같은 "올리는 배포" 직전에 호출): 커밋 안 된 변경 · push 안 된 커밋 · 원격 없는 브랜치 = 차단,
//               railway up --no-gitignore인데 docs/deploy-assets.md가 없거나 함께 올라가는 git 밖 파일이 하나도 적혀 있지 않음 = 차단,
//               git 저장소가 아니거나 docs/deploy-assets.md가 없음·목록에 빠진 파일 = 확인. 근거: 로컬에서 바로 올린 코드는 저장소와 달라 다음 보안 수정이 운영에 닿지 않는다.
//               우회 설정은 없다 — 커밋·push한 뒤 그 커밋을 배포한다.
//   사용자 확인(ask): 그 밖의 모든 결과 — school-app-guard에는 '승인(APPROVED)' 상태가 없다. 검출 0건도 공개 승인이 아니다.
// 출력에 원문·비밀값을 넣지 않는다(규칙 ID·파일 경로·줄 번호만 — 경로는 로컬 세션 안에서만).
// 사용:
//   훅(자동):  guard-bash가 import / MCP 배포 도구는 settings.json이 이 파일을 직접 호출
//   직접:      node .claude/hooks/guard-deploy.mjs --check   (자세한 결과, 종료코드 2=차단 1=확인 필요 — 0은 없음)
//   CI:        node .claude/hooks/guard-deploy.mjs --ci      (차단만 실패=2, 나머지 0 + 요약 출력)
import { existsSync, readFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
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

// 저장소≠운영 방지: "올리는" 배포(railway up·vercel·fly deploy 등) 직전에 호출한다. git push로 배포되는 프로젝트(trigger)와 MCP 배포 도구에는 쓰지 않는다.
// noGitignore: railway up --no-gitignore — .gitignore 대상(seed·data/·참조 DB 등)도 올라가므로 그 목록 문서(docs/deploy-assets.md)가 있어야 한다.
export const ASSETS_DOCS = ['docs/deploy-assets.md', 'DEPLOY.md', 'docs/DEPLOY.md'];
const ASSETS_TEMPLATE = '.claude/tools/deploy-assets-template.md';
// --no-gitignore로 함께 올라가도 목록에 적을 필요가 없는 것(설치물·빌드 산출물·편집기 파일). .env는 따로 본다.
const UPLOAD_NOISE = /^(node_modules|\.env(\..*)?|dist|build|out|\.next|\.nuxt|\.svelte-kit|coverage|\.cache|\.turbo|\.parcel-cache|\.vercel|\.railway|\.venv|venv|__pycache__|\.pytest_cache|\.idea|\.vscode|\.DS_Store|Thumbs\.db|tmp|temp|logs?|playwright-report|test-results)(\/|$)|\.(log|pyc|tmp|swp)$|(^|\/)\.claude\/settings\.local\.json$/i;

export function checkRepoState(projectDir, { noGitignore = false } = {}) {
  const deny = [], ask = [];
  const git = (...args) => spawnSync('git', ['-C', projectDir, ...args], { encoding: 'utf8', timeout: 15000 });
  const docRel = ASSETS_DOCS.find((p) => existsSync(join(projectDir, p)));
  if (!docRel) {
    if (noGitignore) deny.push(`REPO_ASSETS_UNDOCUMENTED — railway up --no-gitignore는 git 밖 파일(.gitignore 대상)까지 올리는데, 그 목록 문서(docs/deploy-assets.md)가 없습니다. 템플릿 ${ASSETS_TEMPLATE}을 docs/deploy-assets.md로 복사해 함께 올라가야 하는 파일(seed 자료·data/·참조 DB 등)을 적은 뒤 배포하세요.`);
    else ask.push(`docs/deploy-assets.md(git 밖에서 따로 챙겨야 하는 배포 필수 파일 목록)가 없습니다 — 템플릿: ${ASSETS_TEMPLATE}`);
  }
  const top = git('rev-parse', '--show-toplevel');
  if (top.error || top.status !== 0) {
    ask.push('이 폴더는 git 저장소가 아니거나 git을 쓸 수 없어, 올리는 코드가 저장소와 같은지 확인하지 못했습니다. 저장소 밖에서 올린 코드는 다음 보안 수정을 받지 못합니다 — 가능하면 저장소에 커밋·push한 뒤 그 커밋을 배포하세요.');
    return { deny, ask };
  }
  const st = git('status', '--porcelain', '--', '.');
  const dirty = st.status === 0 ? st.stdout.split(/\r?\n/).filter(Boolean) : [];
  if (st.status !== 0) ask.push('git 상태를 읽지 못해 커밋 여부를 확인하지 못했습니다.');
  if (dirty.length) {
    deny.push(`REPO_UNCOMMITTED — 커밋하지 않은 변경 ${dirty.length}건이 있는 채로 올리는 배포입니다(예: ${dirty.slice(0, 5).map((l) => l.slice(3)).join(', ')}${dirty.length > 5 ? ' …' : ''}). 변경을 커밋하고 push한 뒤 그 커밋을 배포하세요 — 저장소에 없는 코드가 운영에 올라가면 저장소와 운영이 달라지고 다음 보안 수정이 운영에 닿지 않습니다.`);
  }
  if (noGitignore) checkUploadedIgnored(projectDir, git, docRel, deny, ask);
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
  if (!branch || branch === 'HEAD') { ask.push('브랜치가 아닌 상태(detached HEAD)라 원격에 올라갔는지 확인하지 못했습니다.'); return { deny, ask }; }
  const up = git('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}');
  if (up.status !== 0) {
    const remotes = git('remote').stdout.trim();
    deny.push(remotes
      ? `REPO_NOT_PUSHED — 브랜치 ${branch}가 원격 저장소에 올라가 있지 않습니다. git push -u로 올린 뒤 배포하세요.`
      : 'REPO_NOT_PUSHED — 원격 저장소(GitHub 등)가 연결돼 있지 않습니다. 저장소를 만들어 push한 뒤 배포하세요.');
    return { deny, ask };
  }
  const ahead = Number(git('rev-list', '--count', '@{u}..HEAD').stdout.trim() || 0);
  const behind = Number(git('rev-list', '--count', 'HEAD..@{u}').stdout.trim() || 0);
  if (ahead > 0) deny.push(`REPO_NOT_PUSHED — push하지 않은 커밋 ${ahead}개가 있습니다(${up.stdout.trim()} 기준). push한 뒤 그 커밋을 배포하세요.`);
  if (behind > 0) ask.push(`원격(${up.stdout.trim()})에 이 폴더에 없는 커밋이 ${behind}개 있습니다 — 오래된 코드를 올려 최신 수정을 덮어쓰는 것은 아닌지 확인하세요.`);
  return { deny, ask };
}

// --no-gitignore 배포: 함께 올라가는 .gitignore 대상이 문서에 적혀 있는지. 출력은 경로만(내용 없음).
function checkUploadedIgnored(projectDir, git, docRel, deny, ask) {
  const r = git('ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '--', '.');
  if (r.status !== 0) { ask.push('git 밖 파일 목록을 읽지 못해 docs/deploy-assets.md와 대조하지 못했습니다.'); return; }
  const raw = r.stdout.split(/\r?\n/).filter(Boolean).map((p) => p.replace(/\/$/, ''));
  const entries = raw.filter((p) => !raw.some((q) => q.startsWith(`${p}/`))); // 상위 폴더와 그 안의 파일이 함께 나오면 파일만
  const railwayignore = (() => { try { return readFileSync(join(projectDir, '.railwayignore'), 'utf8'); } catch { return ''; } })();
  if (entries.some((p) => /(^|\/)\.env(\.[\w.-]+)?$/.test(p) && !/\.env\.example$/.test(p)) && !/^\s*\/?\.env\b/m.test(railwayignore)) {
    ask.push('--no-gitignore로 올리면 .env(비밀값)도 함께 올라갑니다 — .railwayignore에 .env와 .env.*를 넣으세요.');
  }
  const assets = entries.filter((p) => !UPLOAD_NOISE.test(p));
  if (!assets.length || !docRel) return;
  // 템플릿의 "예:" 줄은 목록으로 치지 않는다. 경로 자체나 그 상위 폴더가 낱말 단위로 적혀 있으면 적힌 것으로 본다.
  const doc = readFileSync(join(projectDir, docRel), 'utf8').replace(/\\/g, '/').split(/\r?\n/).filter((l) => !/예\s*:/.test(l)).join('\n');
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mentioned = (p) => new RegExp(`(^|[\\s\`|(,])\\.?/?${esc(p)}(/|[\\s\`|),]|$)`, 'm').test(doc);
  const listed = (p) => p.split('/').some((_, i, a) => mentioned(a.slice(0, i + 1).join('/')));
  const missing = assets.filter((p) => !listed(p));
  const show = (a) => `${a.slice(0, 6).join(', ')}${a.length > 6 ? ` 외 ${a.length - 6}개` : ''}`;
  if (missing.length === assets.length) {
    deny.push(`REPO_ASSETS_UNDOCUMENTED — --no-gitignore로 함께 올라가는 git 밖 파일(${show(assets)})이 ${docRel}에 하나도 적혀 있지 않습니다. "git 밖에서 따로 챙기는 파일" 표에 경로·보관 위치를 적은 뒤 배포하세요(값·내용은 적지 않습니다).`);
  } else if (missing.length) {
    ask.push(`--no-gitignore로 함께 올라가는데 ${docRel}에 없는 git 밖 파일: ${show(missing)} — 배포에 필요한 것이면 목록에 적고, 아니면 .railwayignore로 빼세요.`);
  }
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
