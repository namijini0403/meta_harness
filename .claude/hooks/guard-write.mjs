#!/usr/bin/env node
// PreToolUse(Write|Edit|MultiEdit|NotebookEdit) 가드 — 파일 쓰기 직전에 기계로 판정 가능한 규칙만 강제한다.
//   차단(exit 2): 소스 파일에 실제 비밀값(API 키·토큰·개인 키·Supabase service_role) 하드코딩, 해석 불가 입력
//   사용자 확인(ask): .gitignore에 안 걸린 .env 파일 작성, 감사된 외부 편입 스킬 수정, append-only 결정 기록 고쳐 쓰기
// 이 훅은 보안 샌드박스가 아니다 — 셸 리디렉션(echo > file)·인코딩된 값은 보지 못한다. 비밀값·본문을 출력하지 않는다.
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { isAbsolute, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_INPUT = 16 * 1024 * 1024;
const block = (msg) => { process.stderr.write(`${msg}\n`); process.exit(2); };
const invalid = () => block('훅 입력을 해석할 수 없어 차단했습니다 — 다시 시도하세요. (이 훅은 보안 샌드박스가 아닙니다)');

const SECRETS = [
  ['개인 키(PRIVATE KEY)', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/],
  ['AWS 액세스 키', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['Anthropic API 키', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ['OpenAI API 키', /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|\bsk-[A-Za-z0-9]{40,}\b/],
  ['GitHub 토큰', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})/],
  ['Slack 토큰', /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ['Stripe 비밀 키', /\b[rs]k_live_[A-Za-z0-9]{20,}/],
  ['Google OAuth 클라이언트 시크릿', /\bGOCSPX-[A-Za-z0-9_-]{20,}/],
  ['Supabase 비밀 키', /\bsb_secret_[A-Za-z0-9_-]{20,}/],
];
// 문서·테스트의 명백한 자리표시자는 통과 (예: AWS 공식 예시 키, xxxx, your-key)
const PLACEHOLDER = /EXAMPLE|example|[xX]{6,}|\*{4,}|0{12,}|your|YOUR|dummy|DUMMY|fake|FAKE|placeholder|PLACEHOLDER/;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.(eyJ[A-Za-z0-9_-]{8,})\.[A-Za-z0-9_-]{8,}/g;

export function findSecrets(text) {
  const kinds = new Set();
  for (const [name, re] of SECRETS) {
    const g = new RegExp(re.source, 'g');
    for (const m of text.matchAll(g)) if (!PLACEHOLDER.test(m[0])) { kinds.add(name); break; }
  }
  for (const m of text.matchAll(JWT)) {
    try {
      const payload = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'));
      if (payload?.role === 'service_role') { kinds.add('Supabase service_role 키(전체 권한)'); break; }
    } catch { /* JWT 모양이지만 해석 불가 — 무시 */ }
  }
  return [...kinds];
}

const ENV_FILE = /(^|\/)(\.env(\.[\w-]+)?|\.dev\.vars)$/;
const ENV_EXAMPLE = /\.(example|sample|template|dist|defaults)$/i;

export function evaluate(input, projectDir) {
  const ti = input?.tool_input;
  const file = ti?.file_path ?? ti?.notebook_path;
  if (typeof file !== 'string' || !file) return { invalid: true };
  const texts = [ti.content, ti.new_string, ti.new_source, ...(Array.isArray(ti.edits) ? ti.edits.map((e) => e?.new_string) : [])].filter((t) => typeof t === 'string');
  const r = { block: [], ask: [] };
  const abs = isAbsolute(file) ? file : join(projectDir, file);
  const rel = relative(projectDir, abs).replace(/\\/g, '/');
  const isEnv = ENV_FILE.test(rel) && !ENV_EXAMPLE.test(rel);

  if (isEnv) {
    // 비밀값의 올바른 자리 — 단, git에 올라가지 않는지 확인 (secrets-basics: 키 받기 전에 .gitignore)
    const gi = spawnSync('git', ['check-ignore', '-q', '--no-index', rel], { cwd: projectDir, timeout: 5000 });
    if (gi.status === 1) r.ask.push(`${rel}이(가) .gitignore에 없습니다 — 이대로면 비밀값이 git 커밋·GitHub에 올라갈 수 있어요. .gitignore에 .env를 먼저 추가하세요. (secrets-basics 스킬)`);
  } else {
    const kinds = findSecrets(texts.join('\n'));
    if (kinds.length) r.block.push(`비밀값 하드코딩 차단: ${rel}에 ${kinds.join(', ')}로 보이는 값이 있습니다 — 값은 .env(.gitignore 등록)에 두고 코드는 환경 변수로 읽으세요. 테스트용 가짜 값이면 'fake'·'xxxxxx'처럼 가짜임이 드러나게 쓰세요. 이미 노출된 키라면 폐기·재발급이 필요합니다. (secrets-basics 스킬)`);
  }

  if (/^\.claude\/skills\/(ready|go|migration)\//.test(rel) && existsSync(join(projectDir, 'scripts/dryforge-manifest.json'))) {
    r.ask.push(`${rel}은(는) 감사된 외부 편입 원문(Dryforge, Apache-2.0)입니다 — 수정하면 NOTICE의 '원문 무수정'이 깨지고 check-vendor가 실패합니다. 동작을 바꾸려면 docs/dryforge-bridge.md에 적고, 상류 갱신이면 bridge §10 절차를 따르세요.`);
  }

  if (/^\.claude\/tools\/school-app-guard\//.test(rel)) {
    r.ask.push(`${rel}은(는) 배포 전 보안 점검 엔진(school-app-guard 원문, MIT) 편입본입니다 — 수정하면 UPSTREAM.json 해시 검사가 실패하고 점검 기준이 원본과 달라집니다. 규칙을 바꾸려면 원본 저장소를 고친 뒤 다시 편입하세요.`);
  }

  if (/^docs\/decisions\/(?!TEMPLATE\.md$)[^/]+\.md$/.test(rel) && existsSync(abs)) {
    const supersedeOnly = typeof ti.old_string === 'string' && typeof ti.new_string === 'string' &&
      ti.new_string.includes(ti.old_string) && /SUPERSEDED/.test(ti.new_string.replace(ti.old_string, ''));
    if (!supersedeOnly) r.ask.push(`${rel}은(는) append-only 결정 기록입니다 — 결정을 바꾸려면 새 결정 파일을 만들고 옛 파일 상단에 SUPERSEDED 한 줄만 추가하세요. 오타 수정 등 의도한 편집이면 승인하세요.`);
  }
  return r;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('error', invalid);
  process.stdin.on('data', (c) => { raw += c; if (raw.length > MAX_INPUT) invalid(); });
  process.stdin.on('end', () => {
    let input;
    try { input = JSON.parse(raw); } catch { invalid(); }
    const projectDir = process.env.CLAUDE_PROJECT_DIR || (typeof input?.cwd === 'string' ? input.cwd : process.cwd());
    const r = evaluate(input, projectDir);
    if (r.invalid) invalid();
    if (r.block.length) block(r.block.join('\n'));
    if (r.ask.length) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: `[하네스 확인] ${r.ask.join(' / ')}` } }));
    }
    process.exit(0);
  });
}
