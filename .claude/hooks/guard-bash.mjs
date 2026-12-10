#!/usr/bin/env node
// PreToolUse(Bash|PowerShell) 가드 — 하네스 규칙 중 "명령 문자열만 보고 판정할 수 있는 것"을 실행 직전에 강제한다.
//   차단(exit 2 → 사유가 Claude에게 감): 일괄 staging, git 훅 우회, 형식이 깨진 공공 AI 원장 상태의 커밋, 해석 불가 입력
//   사용자 확인(ask → 사유가 사용자에게 보임): 원격 히스토리 덮어쓰기, 작업 손실 git 명령, 광역 삭제, 파괴적 DB 명령,
//     환경변수 통째 출력(printenv·맨 env·set·export -p·railway variables 전체·railway run env·Get-ChildItem env:·node -e "console.log(process.env)") — 모든 비밀값이 대화 기록에 남는다
//   "올리는" 배포(railway up 등) 직전에는 커밋·push 여부도 확인 → 커밋 안 된 변경·push 안 된 커밋·upstream 없음이면 차단(저장소≠운영 방지),
//   railway up --no-gitignore면 git 밖 필수 파일 목록(docs/deploy-assets.md)도 확인
//   배포 명령(vercel·netlify·firebase·railway·fly·wrangler 등 + deploy-gate.conf trigger): 배포 전 보안 점검(guard-deploy.mjs)을 강제 실행 → 차단 또는 확인
// 이 훅은 셸 파서도 보안 샌드박스도 아니다 — 별칭·인코딩·스크립트 파일 경유 실행은 보지 못한다(하네스 규칙은 그대로 유효).
// 입력 본문(명령·메시지)은 출력하지 않는다. 설명: .claude/hooks/README.md
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_INPUT = 1024 * 1024;
const LEDGER = 'docs/public-ai-ux-compliance.md';
const VERIFIER = '.claude/skills/public-ai-ux/verifiers/check-ledger.mjs';

const block = (msg) => { process.stderr.write(`${msg}\n`); process.exit(2); };
const invalid = () => block('훅 입력을 해석할 수 없어 차단했습니다 — 명령을 단순한 형태로 다시 실행하세요. (이 훅은 보안 샌드박스가 아닙니다)');

// ── 토큰화: 따옴표를 존중해 명령을 세그먼트(; & | 줄바꿈으로 구분) × 토큰으로 나눈다 ──
export function segments(cmd) {
  const out = [];
  let seg = [], tok = '', has = false, q = null;
  const pushTok = () => { if (has) seg.push(tok); tok = ''; has = false; };
  const pushSeg = () => { pushTok(); if (seg.length) out.push(seg); seg = []; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) { if (c === q) q = null; else { tok += c; has = true; } continue; }
    if (c === '"' || c === "'") { q = c; has = true; continue; }
    if (c === ';' || c === '&' || c === '|' || c === '\n' || c === '\r') { pushSeg(); continue; }
    if (c === ' ' || c === '\t') { pushTok(); continue; }
    tok += c; has = true;
  }
  pushSeg();
  return out;
}

const base = (t) => t.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();

// git 전역 옵션을 건너뛰고 {sub, args, hooksPathOverride} 반환
function parseGit(seg) {
  const gi = seg.findIndex((t) => base(t) === 'git');
  if (gi < 0) return null;
  let i = gi + 1, hooksPath = false;
  while (i < seg.length && seg[i].startsWith('-')) {
    const t = seg[i];
    if (t === '-C' || t === '-c' || t === '--git-dir' || t === '--work-tree' || t === '--namespace') {
      if (t === '-c' && /^core\.hookspath=/i.test(seg[i + 1] ?? '')) hooksPath = true;
      i += 2;
    } else {
      if (/^-c/.test(t) && /core\.hookspath=/i.test(t)) hooksPath = true;
      i += 1;
    }
  }
  return { sub: (seg[i] ?? '').toLowerCase(), args: seg.slice(i + 1), hooksPath };
}

const BROAD_PATHSPEC = (t) => t === '.' || t === './' || t === '.\\' || t === ':/' || t.startsWith(':(top)') || /[*?]/.test(t);
const EXPANSION = (t) => /[$`]/.test(t);

function checkGit(g, r) {
  const { sub, args } = g;
  const has = (...f) => args.some((a) => f.includes(a));
  if (g.hooksPath) r.block.push('git 훅 우회(core.hooksPath 덮어쓰기) 금지 — 훅이 막은 이유를 해결하세요.');
  if (['commit', 'push', 'merge', 'am', 'cherry-pick', 'rebase', 'revert'].includes(sub) && (has('--no-verify') || (sub === 'commit' && has('-n')))) {
    r.block.push('git 훅 우회(--no-verify) 금지 — 훅이 막은 이유를 해결하세요.');
  }
  if (sub === 'add') {
    const bulk = args.some((a) => a === '--all' || a === '--update' || /^-[A-Za-z]*[Au][A-Za-z]*$/.test(a) || BROAD_PATHSPEC(a) || EXPANSION(a));
    if (bulk) r.block.push('git add -A / . / -u / 와일드카드 금지 — 명시 경로만 add하세요 (비밀 파일·원본 자료 일괄 커밋 방지 규약).');
  }
  if (sub === 'push') {
    if (args.some((a) => a === '-f' || a === '--force' || a.startsWith('--force-with-lease') || a === '--force-if-includes' || a === '--mirror' || /^-[A-Za-z]*f[A-Za-z]*$/.test(a) || (a.startsWith('+') && a.length > 1))) {
      r.ask.push('강제 푸시 — 원격 저장소의 기존 기록을 덮어씁니다. 다른 사람(또는 다른 컴퓨터)의 작업이 사라질 수 있습니다.');
    }
    if (args.some((a) => a === '--delete' || a === '-d' || (a.startsWith(':') && a.length > 1))) {
      r.ask.push('원격 브랜치·태그 삭제 — 되돌리려면 다른 곳에 남은 사본이 필요합니다.');
    }
  }
  if (sub === 'reset' && has('--hard', '--merge')) r.ask.push('git reset --hard — 커밋하지 않은 변경이 영구히 사라집니다. 먼저 git stash나 커밋으로 보관할 수 있습니다.');
  if (sub === 'clean' && args.some((a) => a === '--force' || /^-[A-Za-z]*f/.test(a))) r.ask.push('git clean — 추적되지 않는 파일(새로 만든 파일)이 영구히 삭제됩니다.');
  if ((sub === 'checkout' || sub === 'restore') && !has('--staged', '-S') && (args.some(BROAD_PATHSPEC) || (sub === 'checkout' && has('-f', '--force')))) {
    r.ask.push(`git ${sub} — 작업 폴더 전체의 커밋하지 않은 변경을 되돌립니다(복구 불가).`);
  }
  if (sub === 'stash' && ['drop', 'clear'].includes((args[0] ?? '').toLowerCase())) r.ask.push('git stash drop/clear — 보관해 둔 변경을 삭제합니다.');
  if (sub === 'branch' && (has('-D') || ((has('-d', '--delete')) && has('-f', '--force')))) r.ask.push('git branch -D — 합쳐지지 않은 커밋이 있는 브랜치를 강제로 삭제합니다.');
  if (['filter-branch', 'filter-repo'].includes(sub)) r.ask.push(`git ${sub} — 저장소 히스토리 전체를 다시 씁니다(되돌리기 어려움).`);
  if (sub === 'update-ref' && has('-d')) r.ask.push('git update-ref -d — 참조(브랜치)를 직접 삭제합니다.');
}

// ── 광역 삭제 ──
const BROAD_TARGET = (t) => {
  const s = t.replace(/[\\/]+$/, '').replace(/\\/g, '/');
  return ['', '.', '..', '*', './*', '.*', '~', '~/*', '$HOME', '${HOME}', '$env:USERPROFILE', '$env:HOMEPATH', '.git', './.git'].includes(s) ||
    /^\/\*?$/.test(t) || /^[A-Za-z]:(\/\*?)?$/.test(s) || /^\$(env:)?(HOME|USERPROFILE)(\/\*)?$/i.test(s) || /^~\/?\*?$/.test(s);
};
function checkDelete(seg, r) {
  const cmd = base(seg[0] ?? '');
  const args = seg.slice(1);
  let recursive = false, targets = [];
  if (cmd === 'rm') {
    recursive = args.some((a) => a === '--recursive' || /^-[A-Za-z]*[rR]/.test(a) || /^-recurse$/i.test(a) || /^-r$/i.test(a));
    targets = args.filter((a) => !a.startsWith('-'));
  } else if (['remove-item', 'ri', 'del', 'erase', 'rd', 'rmdir'].includes(cmd)) {
    recursive = args.some((a) => /^-r(e(c(u(r(s(e)?)?)?)?)?)?$/i.test(a) || /^\/s$/i.test(a)) || ((cmd === 'rd' || cmd === 'rmdir') && args.some((a) => /^\/s$/i.test(a)));
    targets = args.filter((a) => !a.startsWith('-') && !/^\/[a-z]$/i.test(a));
  } else return;
  if (recursive && targets.some(BROAD_TARGET)) r.ask.push('광역 삭제(폴더 전체·홈·드라이브·.git) — 파일이 휴지통을 거치지 않고 영구히 사라집니다. 삭제 대상을 구체적인 경로로 좁힐 수 있는지 먼저 확인하세요.');
}

// ── 환경변수 통째 출력: printenv · env · export -p · set · railway variables · railway run env · Get-ChildItem env: · console.log(process.env) ──
// 사용자 확인(ask): 출력은 대화 기록에 남지만 되돌릴 수 없는 작업은 아니므로 막지 않고 묻는다. 코드 속 출력(console.log(process.env))은 배포 전 점검이 차단한다.
const ENV_DUMP_MSG = '환경변수 전체 출력 — 모든 비밀값(PIN·키·토큰)이 화면과 대화 기록에 한꺼번에 남습니다. 보통은 필요한 변수 이름 하나만, 값이 아니라 "설정됨/길이"로 확인하면 됩니다(예: node -e "console.log(Boolean(process.env.NAME))", railway variables는 대시보드에서 이름만). 정말 전체가 필요할 때만 승인하세요.';
const RAILWAY_VAR_WRITE = new Set(['set', 'delete', 'remove', 'rm', 'unset']);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_DUMP_INLINE = /\b(?:console\.\w+|print|pprint)\(\s*(?:JSON\.stringify\(\s*|dict\(\s*)?(?:process\.env|os\.environ)\s*[,)]|\/proc\/[\w/]*\/environ\b|\[Environment\]::GetEnvironmentVariables\(/i;
function envDumpSeg(seg) {
  let i = 0;
  while (i < seg.length && (/^[A-Za-z_]\w*=/.test(seg[i]) || ['sudo', 'command', 'exec', 'time', 'nohup'].includes(base(seg[i])))) i++;
  const cmd = base(seg[i] ?? '');
  const args = seg.slice(i + 1);
  const positional = args.filter((a) => !a.startsWith('-'));
  if (cmd === 'printenv' || cmd === 'env') return positional.length === 0;
  if (cmd === 'export') return args.length === 0 || args.includes('-p');
  if (cmd === 'set') return args.length === 0;
  if (cmd === 'declare' || cmd === 'typeset') return positional.length === 0 && args.some((a) => /^-[a-z]*[px]/.test(a));
  if (['get-childitem', 'gci', 'ls', 'dir', 'get-item', 'gi'].includes(cmd)) return args.some((a) => /^\$?env:[\\/]?\*?$/i.test(a));
  if (cmd === 'railway') {
    const sub = positional[0];
    if (['variables', 'variable', 'vars', 'var'].includes(sub)) {
      if (args.some((a) => /^--(set|set-from-stdin|delete|remove)(=|$)/.test(a))) return false; // 값 넣기·지우기
      // 옵션 값(--service web 등)을 빼고 남은 위치 인자: set/delete면 쓰기, list 뒤나 바로 뒤에 변수 이름이 있으면 그 이름만 보는 것
      const rest = [];
      for (let k = args.indexOf(sub) + 1; k < args.length; k++) {
        if (args[k].startsWith('-')) { if (!args[k].includes('=') && /^--?(s|e|p|service|environment|project)$/.test(args[k])) k++; continue; }
        rest.push(args[k]);
      }
      if (RAILWAY_VAR_WRITE.has((rest[0] ?? '').toLowerCase())) return false;
      const names = rest[0] && ['list', 'ls', 'get'].includes(rest[0].toLowerCase()) ? rest.slice(1) : rest;
      return !(names.length && names.every((n) => ENV_NAME.test(n)));
    }
    if (['run', 'shell', 'ssh'].includes(sub)) {
      const tail = args.slice(args.indexOf(sub) + 1).filter((t) => !t.startsWith('-'));
      return tail.some((t) => base(t) === 'printenv') || (tail.length === 1 && base(tail[0]) === 'env');
    }
  }
  return seg.some((t) => /^\/proc\/[\w/]*\/environ$/.test(t));
}

// ── 파괴적 DB 명령 ──
const DB_CLIENT = /\b(psql|pg_restore|mysql|mariadb|sqlite3?|sqlcmd|duckdb|mongosh|mongo|cockroach|turso|supabase|prisma|drizzle-kit|knex|sequelize|wrangler|redis-cli|bq|snowsql)\b/i;
const UPPER_SQL = /\b(DROP\s+(TABLE|DATABASE|SCHEMA)|TRUNCATE(\s+TABLE)?|DELETE\s+FROM|UPDATE\s+\S+\s+SET|ALTER\s+TABLE)\b/;
const DB_TOOL = [
  [/\bprisma\s+migrate\s+reset\b/i, 'prisma migrate reset (DB 전체 초기화)'],
  [/\bprisma\s+db\s+push\b[^\n]*--(force-reset|accept-data-loss)\b/i, 'prisma db push --force-reset/--accept-data-loss (데이터 손실 허용)'],
  [/\bsupabase\s+db\s+reset\b/i, 'supabase db reset (DB 초기화)'],
  [/\bdrizzle-kit\s+drop\b/i, 'drizzle-kit drop'],
  [/\b(rails|rake)\s+db:(drop|reset|schema:load|purge)\b/i, 'rails db:drop/reset'],
  [/\bartisan\s+(migrate:(fresh|reset)|db:wipe)\b/i, 'artisan migrate:fresh/reset/db:wipe'],
  [/\bmanage\.py\s+flush\b/i, 'manage.py flush'],
  [/\b(typeorm|sequelize)\b[^\n]*\b(schema:drop|db:drop)\b/i, 'schema:drop/db:drop'],
  [/(^|[\s;&|])dropdb\b/i, 'dropdb'],
];
function checkDb(cmd, r) {
  const hits = [];
  for (const [re, name] of DB_TOOL) if (re.test(cmd)) hits.push(name);
  if (DB_CLIENT.test(cmd) || UPPER_SQL.test(cmd)) {
    if (/\bdrop\s+(table|database|schema|view|materialized\s+view|column|type|policy|role|user)\b/i.test(cmd)) hits.push('DROP');
    if (/\btruncate\s+(table\s+)?["`\w.]+/i.test(cmd)) hits.push('TRUNCATE');
    if (/\balter\s+table\b[^;]*\balter\s+column\b[^;]*\btype\b/i.test(cmd)) hits.push('컬럼 타입 변경');
    for (const m of cmd.matchAll(/\bdelete\s+from\b([^;]*)/gi)) if (!/\bwhere\b/i.test(m[1])) { hits.push('WHERE 없는 DELETE'); break; }
    for (const m of cmd.matchAll(/\bupdate\s+["`\w.]+\s+set\b([^;]*)/gi)) if (!/\bwhere\b/i.test(m[1])) { hits.push('WHERE 없는 UPDATE'); break; }
    if (/\bflush(all|db)\b/i.test(cmd)) hits.push('FLUSHALL/FLUSHDB');
    if (/\.drop(Database)?\(\)/.test(cmd)) hits.push('컬렉션/DB drop');
  }
  if (hits.length) r.ask.push(`파괴적 DB 명령(${[...new Set(hits)].join(', ')}) — 저장된 데이터가 지워지거나 바뀌어 되돌리기 어렵습니다. 백업과 대상 DB(개발용인지 실제 서비스용인지)를 먼저 확인하세요. (safe-db 스킬)`);
}

// ── 공공 AI 원장: AI 기능 프로젝트(원장 존재)에서 형식이 깨진 상태로 커밋 금지 ──
function checkLedger(projectDir, r) {
  if (!existsSync(join(projectDir, LEDGER))) return;
  const verifier = join(projectDir, VERIFIER);
  if (!existsSync(verifier)) { r.block.push(`${LEDGER}가 있는데 검증기(${VERIFIER})가 없어 원장을 평가할 수 없습니다 — 평가 못 한 검증은 실패입니다. public-ai-ux 스킬을 복원하세요.`); return; }
  const res = spawnSync(process.execPath, [verifier, LEDGER, '--draft'], { cwd: projectDir, encoding: 'utf8', timeout: 10000 });
  if (res.status !== 0) {
    const detail = String(res.stderr || res.stdout || '').split(/\r?\n/).filter(Boolean).slice(0, 12).join('\n');
    r.block.push(`공공 AI UI/UX 원장 형식 오류로 커밋 차단 (의무 누락·자기보고 증거 등 — 미충족 자체는 작업 중 허용):\n${detail || '검증기 실행 실패'}\n확인: node ${VERIFIER} --draft`);
  }
}

// ── 배포 명령 감지 → 배포 전 보안 점검(guard-deploy.mjs) 강제 ──
const DEPLOY_CLI = {
  vercel: (a) => !a[0] || a[0].startsWith('-') || ['deploy', 'redeploy', 'promote'].includes(a[0]),
  netlify: (a) => a[0] === 'deploy', ntl: (a) => a[0] === 'deploy',
  firebase: (a) => /deploy$/.test(a[0] ?? ''),
  railway: (a) => ['up', 'redeploy'].includes(a[0]),
  fly: (a) => a[0] === 'deploy', flyctl: (a) => a[0] === 'deploy',
  wrangler: (a) => ['deploy', 'publish'].includes(a[0]) || (a[0] === 'pages' && ['deploy', 'publish'].includes(a[1])),
  surge: (a) => !['login', 'logout', 'whoami', 'list', 'token', 'help', '--help'].includes(a[0]),
  'gh-pages': () => true,
  gcloud: (a) => a.includes('deploy'),
  eb: (a) => a[0] === 'deploy', amplify: (a) => a[0] === 'publish',
  serverless: (a) => a[0] === 'deploy', sls: (a) => a[0] === 'deploy', cdk: (a) => a[0] === 'deploy', sam: (a) => a[0] === 'deploy',
  pulumi: (a) => a[0] === 'up', terraform: (a) => a[0] === 'apply',
  supabase: (a) => (a[0] === 'functions' && a[1] === 'deploy') || (a[0] === 'db' && a[1] === 'push'),
};
const RUNNER = new Set(['npx', 'bunx', 'pnpx', 'dlx', 'exec', 'pnpm', 'yarn', 'bun', 'npm']);
export function isDeploy(seg, triggers = []) {
  const text = seg.join(' ');
  if (triggers.some((re) => re.test(text))) return true;
  const toks = seg.map(base);
  // npm/pnpm/yarn/bun run deploy*
  const ri = toks.findIndex((t) => ['npm', 'pnpm', 'yarn', 'bun'].includes(t));
  if (ri >= 0) {
    const rest = seg.slice(ri + 1).filter((t) => !t.startsWith('-'));
    const script = rest[0] === 'run' || rest[0] === 'run-script' ? rest[1] : rest[0];
    if (/^(deploy|release)(:|$)/i.test(script ?? '')) return true;
  }
  let i = 0;
  while (i < toks.length && (RUNNER.has(toks[i]) || seg[i].startsWith('-') || /^[A-Z_]+=/.test(seg[i]))) i++;
  const cli = toks[i];
  if (cli && DEPLOY_CLI[cli]) {
    const args = seg.slice(i + 1);
    if (args.some((t) => ['--version', '-v', '--help', '-h', 'help'].includes(t))) return false;
    return DEPLOY_CLI[cli](cli === 'vercel' ? args : args.filter((t) => !t.startsWith('-')));
  }
  const g = parseGit(seg);
  if (g?.sub === 'push' && g.args.some((a) => ['heroku', 'dokku'].includes(a))) return true;
  return false;
}

// 올리는 배포(저장소 상태가 중요한 것) — git push로 배포되는 경우(trigger·heroku·dokku)는 제외
export const isUploadDeploy = (seg, triggers = []) => isDeploy(seg, triggers) && parseGit(seg)?.sub !== 'push';

export function evaluate(cmd, projectDir, triggers = []) {
  const r = { block: [], ask: [], deploy: false, upload: false, noGitignore: false };
  let commit = false;
  for (const seg of segments(cmd)) {
    const g = parseGit(seg);
    if (g) { checkGit(g, r); if (g.sub === 'commit') commit = true; }
    checkDelete(seg, r);
    if (envDumpSeg(seg)) r.ask.push(ENV_DUMP_MSG);
    if (isDeploy(seg, triggers)) {
      r.deploy = true;
      if (isUploadDeploy(seg, triggers)) { r.upload = true; if (seg.includes('--no-gitignore')) r.noGitignore = true; }
    }
  }
  if (ENV_DUMP_INLINE.test(cmd)) r.ask.push(ENV_DUMP_MSG);
  checkDb(cmd, r);
  if (commit && projectDir) checkLedger(projectDir, r);
  return r;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('error', invalid);
  process.stdin.on('data', (c) => { raw += c; if (raw.length > MAX_INPUT) invalid(); });
  process.stdin.on('end', async () => {
    let input;
    try { input = JSON.parse(raw); } catch { invalid(); }
    const cmd = input?.tool_input?.command;
    if (typeof cmd !== 'string') invalid();
    const projectDir = process.env.CLAUDE_PROJECT_DIR || (typeof input.cwd === 'string' ? input.cwd : process.cwd());
    let gate = null;
    try { gate = await import('./guard-deploy.mjs'); } catch { /* 아래에서 배포면 차단 */ }
    const r = evaluate(cmd, projectDir, gate ? gate.readConf(projectDir).triggers : []);
    if (r.deploy) {
      if (!gate) r.block.push('배포 명령인데 배포 전 보안 점검(.claude/hooks/guard-deploy.mjs)을 불러오지 못했습니다 — 평가 못 한 검증은 실패입니다.');
      else {
        const g = await gate.runGate(projectDir);
        if (g.deny.length) r.block.push(gate.denyMessage(g.deny));
        else r.ask.push(...g.ask);
        if (r.upload) { const rs = gate.checkRepoState(projectDir, { noGitignore: r.noGitignore }); r.block.push(...rs.deny); r.ask.push(...rs.ask); }
      }
    }
    if (r.block.length) block(r.block.join('\n'));
    if (r.ask.length) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: `[하네스 확인] ${[...new Set(r.ask)].join(' / ')}` } }));
    }
    process.exit(0);
  });
}
