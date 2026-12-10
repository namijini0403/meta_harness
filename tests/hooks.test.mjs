import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, cpSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// 하네스 가드 훅 회귀 테스트 — 막아야 할 것은 막고, 평범한 작업은 조용히 통과해야 한다.
// 가짜 비밀값은 조각을 이어 붙여 만든다 (이 파일 자체가 비밀 스캐너·쓰기 가드에 걸리지 않게).
const BASH = resolve('.claude/hooks/guard-bash.mjs');
const WRITE = resolve('.claude/hooks/guard-write.mjs');

function run(script, input, projectDir) {
  const env = { ...process.env };
  if (projectDir) env.CLAUDE_PROJECT_DIR = projectDir; else delete env.CLAUDE_PROJECT_DIR;
  const r = spawnSync(process.execPath, [script], { input, encoding: 'utf8', env, cwd: projectDir ?? process.cwd() });
  let decision = r.status === 2 ? 'deny' : r.status === 0 ? 'pass' : `exit ${r.status}`;
  if (r.status === 0 && r.stdout.trim()) decision = JSON.parse(r.stdout).hookSpecificOutput.permissionDecision;
  return { ...r, decision };
}
const empty = () => mkdtempSync(join(tmpdir(), 'hook-test-'));
// 키처럼 생긴 문자열을 실행 시에만 만든다 — 소스에 고엔트로피 리터럴이 없어야 Gitleaks(generic-api-key)가 오탐하지 않는다
const synth = (n) => Array.from({ length: n }, (_, i) => (i % 2 ? String((i * 7) % 10) : String.fromCharCode(65 + ((i * 11) % 26)))).join('');
const bash = (command, dir = empty()) => run(BASH, JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), dir);
const write = (file_path, content, dir = empty(), extra = {}) =>
  run(WRITE, JSON.stringify({ tool_name: 'Write', tool_input: { file_path, content, ...extra } }), dir);

test('settings.json wires both guards through the launcher to scripts that exist', () => {
  const s = JSON.parse(readFileSync('.claude/settings.json', 'utf8'));
  const pre = s.hooks.PreToolUse;
  const byMatcher = Object.fromEntries(pre.map((h) => [h.matcher, h.hooks[0].command]));
  assert.match(byMatcher['Bash|PowerShell'], /run-node\.sh" guard-bash\.mjs$/);
  assert.match(byMatcher['Write|Edit|MultiEdit|NotebookEdit'], /run-node\.sh" guard-write\.mjs$/);
  for (const cmd of Object.values(byMatcher)) {
    assert.match(cmd, /\$\{CLAUDE_PROJECT_DIR\}/, 'braced form is substituted in Git Bash and PowerShell');
    const [, launcher, guard] = cmd.match(/\$\{CLAUDE_PROJECT_DIR\}\/([^"]+)" (\S+)$/);
    assert.ok(existsSync(launcher), launcher);
    assert.ok(existsSync(`.claude/hooks/${guard}`), guard);
  }
});

// Windows에선 Claude Code처럼 Git Bash를 쓴다 (System32\bash.exe는 WSL이라 경로 체계가 다름)
const bashExe = process.platform === 'win32'
  ? [process.env.ProgramFiles, process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs')]
    .filter(Boolean).map((d) => join(d, 'Git', 'bin', 'bash.exe')).find((p) => existsSync(p)) ?? null
  : (spawnSync('which', ['bash'], { encoding: 'utf8' }).stdout ?? '').trim() || null;
test('launcher finds node without PATH (HARNESS_NODE) and blocks unknown scripts', { skip: !bashExe && 'bash 없음' }, () => {
  const launcher = '.claude/hooks/run-node.sh';
  const input = JSON.stringify({ tool_input: { command: 'git add -A' } });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH'));
  Object.assign(env, { PATH: '', HARNESS_NODE: process.execPath });
  const r = spawnSync(bashExe, [launcher, 'guard-bash.mjs'], { input, encoding: 'utf8', env });
  assert.equal(r.status, 2, 'guard ran via HARNESS_NODE and blocked bulk staging');
  assert.match(r.stderr, /명시 경로/);
  const ok = spawnSync(bashExe, [launcher, 'guard-bash.mjs'], { input: JSON.stringify({ tool_input: { command: 'git status' } }), encoding: 'utf8', env });
  assert.equal(ok.status, 0);
  assert.equal(spawnSync(bashExe, [launcher, '../../evil.mjs'], { input, encoding: 'utf8', env }).status, 2);
});

test('invalid hook input fails closed without echoing input', () => {
  for (const script of [BASH, WRITE]) {
    for (const input of ['private-input', JSON.stringify({ tool_input: {} })]) {
      const r = run(script, input, empty());
      assert.equal(r.decision, 'deny');
      assert.ok(!r.stderr.includes('private-input'));
    }
  }
});

test('bulk staging and hook bypass are blocked', () => {
  for (const c of ['git add -A', 'git add .', 'git -C repo add --all', 'git add --force .', 'git add "*"', 'git add -u', 'git add -- :/',
    'git add src/*.ts', 'git status; git add -A', 'git commit --no-verify -m x', 'git commit -n -m x', 'git push --no-verify',
    'git -c core.hooksPath=/dev/null commit -m x']) {
    assert.equal(bash(c).decision, 'deny', c);
  }
});

test('risky git, broad deletes and destructive DB commands ask the user', () => {
  const sql = ['DROP', 'TABLE students'].join(' ');
  for (const c of ['git push --force', 'git push -f origin main', 'git push --force-with-lease', 'git push origin +main', 'git push origin --delete old',
    'git reset --hard HEAD~1', 'git clean -fd', 'git checkout -- .', 'git restore .', 'git stash clear', 'git branch -D feature', 'git filter-repo --path x',
    'rm -rf /', 'rm -rf ~', 'rm -rf .', 'rm -rf *', 'Remove-Item -Recurse -Force .', 'Remove-Item C:\\ -Recurse', 'rd /s /q .',
    `psql -c "${sql}"`, `sqlite3 app.db "delete from users"`, `psql -c "UPDATE users SET role='admin'"`, 'npx prisma migrate reset',
    'npx prisma db push --accept-data-loss', 'supabase db reset --linked', 'redis-cli FLUSHALL', 'dropdb app']) {
    assert.equal(bash(c).decision, 'ask', c);
  }
  const r = bash('git push --force');
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason, /하네스 확인/);
});

test('ordinary commands pass silently', () => {
  for (const c of ['git add README.md .claude/hooks/guard-bash.mjs', 'git status --short', 'git commit -m "Add feature. Fix * bug"',
    'git push -u origin feat/x', 'git push', 'git restore --staged .', 'git checkout -b feat/x', 'git reset --soft HEAD~1', 'git branch -d merged',
    'rm -rf node_modules dist', 'Remove-Item -Recurse -Force .\\build', 'npm test', 'npx prisma migrate dev',
    `psql -c "DELETE FROM sessions WHERE expires_at < now()"`, 'echo truncate the long title', 'git log --oneline -5']) {
    const r = bash(c);
    assert.equal(r.decision, 'pass', c);
    assert.equal(r.stdout, '', c);
  }
});

test('commit is blocked when the public AI ledger is malformed, allowed when well-formed', () => {
  const dir = empty();
  mkdirSync(join(dir, 'docs'));
  cpSync('.claude/skills/public-ai-ux/verifiers', join(dir, '.claude/skills/public-ai-ux/verifiers'), { recursive: true });
  const template = readFileSync('.claude/skills/public-ai-ux/references/ledger-template.md', 'utf8');
  writeFileSync(join(dir, 'docs/public-ai-ux-compliance.md'), template); // 미충족만 있는 초안 = 작업 중 허용
  assert.equal(bash('git commit -m wip', dir).decision, 'pass');
  writeFileSync(join(dir, 'docs/public-ai-ux-compliance.md'), template.split('\n').filter((l) => !l.includes('UJ 5-4-c')).join('\n'));
  const r = bash('git commit -m wip', dir);
  assert.equal(r.decision, 'deny');
  assert.match(r.stderr, /UJ 5-4-c/);
  assert.equal(bash('git status', dir).decision, 'pass', 'only commits trigger the ledger check');
});

test('hardcoded secrets are blocked in source files without echoing the value', () => {
  const key = ['sk', 'ant', 'api03', synth(32)].join('-');
  const aws = 'AKIA' + synth(16);
  const gh = 'ghp' + '_' + synth(36);
  const pem = '-----BEGIN ' + 'RSA PRIVATE KEY-----';
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const serviceRole = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ iss: 'supabase', role: 'service_role' })}.c2lnbmF0dXJlc2lnbmF0dXJl`;
  for (const v of [key, aws, gh, pem, serviceRole]) {
    const r = write('/proj/src/client.ts', `const k = "${v}";`);
    assert.equal(r.decision, 'deny', v.slice(0, 8));
    assert.ok(!r.stderr.includes(v), 'secret value not echoed');
  }
  const r = run(WRITE, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: '/proj/a.js', old_string: 'x', new_string: `k=${aws}` } }), empty());
  assert.equal(r.decision, 'deny', 'Edit new_string is scanned');
});

test('placeholders, anon keys and env files are not treated as leaks', () => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const anon = `${b64({ alg: 'HS256' })}.${b64({ role: 'anon' })}.c2lnbmF0dXJlc2lnbmF0dXJl`;
  for (const v of ['AKIA' + 'IOSFODNN7EXAMPLE', 'sk-ant-' + 'x'.repeat(30), anon, 'process.env.ANTHROPIC_API_KEY']) {
    assert.equal(write('/proj/src/a.ts', `const k = "${v}";`).decision, 'pass', v.slice(0, 10));
  }
  const dir = empty();
  spawnSync('git', ['init', '-q'], { cwd: dir });
  const aws = 'AKIA' + synth(16);
  assert.equal(write(join(dir, '.env'), `AWS_KEY=${aws}`, dir).decision, 'ask', '.env not gitignored → ask');
  writeFileSync(join(dir, '.gitignore'), '.env\n.env.*\n!.env.example\n');
  assert.equal(write(join(dir, '.env'), `AWS_KEY=${aws}`, dir).decision, 'pass', 'gitignored .env is the right place');
  assert.equal(write(join(dir, '.env.example'), `AWS_KEY=${aws}`, dir).decision, 'deny', '.env.example is committed → scanned');
});

test('vendored Dryforge skills and append-only decisions ask before edits', () => {
  const dir = empty();
  mkdirSync(join(dir, 'scripts'));
  writeFileSync(join(dir, 'scripts/dryforge-manifest.json'), '{}');
  assert.equal(write(join(dir, '.claude/skills/go/SKILL.md'), 'x', dir).decision, 'ask');
  assert.equal(write(join(empty(), '.claude/skills/go/SKILL.md'), 'x').decision, 'pass', 'no manifest → not vendored');

  mkdirSync(join(dir, 'docs/decisions'), { recursive: true });
  writeFileSync(join(dir, 'docs/decisions/2026-01-01-a.md'), '# 결정 A\n');
  const edit = (old_string, new_string) => run(WRITE, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(dir, 'docs/decisions/2026-01-01-a.md'), old_string, new_string } }), dir);
  assert.equal(edit('# 결정 A', '# 결정 B').decision, 'ask');
  assert.equal(edit('# 결정 A', '> ⚠️ SUPERSEDED by 2026-02-01-b.md\n# 결정 A').decision, 'pass');
  assert.equal(write(join(dir, 'docs/decisions/2026-02-01-b.md'), '# 결정 B', dir).decision, 'pass', 'new decision file');
});

test('shell launcher is pinned to LF (CRLF checkout would silently disable the hooks)', () => {
  assert.match(readFileSync('.gitattributes', 'utf8'), /^\*\.sh\s+text\s+eol=lf$/m);
  assert.ok(!readFileSync('.claude/hooks/run-node.sh', 'utf8').includes('\r'), 'run-node.sh has CRLF');
});
test('commands that print the whole environment ask the user first; single-name checks and setting variables pass', () => {
  for (const c of ['printenv', 'env', 'env | sort', 'printenv | grep -i token', 'export -p', 'set', 'set | more', 'declare -x', 'railway variables', 'railway variables --kv', 'railway variables --json --service web',
    'railway variable', 'railway variable list', 'railway variable list -s web --json', 'railway run printenv', 'railway run env', 'railway run -- env', 'cd app && railway variables', 'Get-ChildItem Env:', 'gci env:', 'dir $env:', 'ls env:\\',
    'node -e "console.log(process.env)"', 'node -e "console.log(JSON.stringify(process.env))"', 'python -c "print(os.environ)"', 'cat /proc/self/environ',
    '[Environment]::GetEnvironmentVariables()']) {
    const r = bash(c);
    assert.equal(r.decision, 'ask', c);
    assert.match(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason, /환경변수 전체 출력/, c);
  }
  for (const c of ['printenv PORT', 'env NODE_ENV=test node app.js', 'env -i PATH=/usr/bin node app.js', 'set -e', 'set -euo pipefail', 'export PORT=3000', 'railway variables --set "PORT=3000"', 'railway variables --set X=1 --service web',
    'railway variable set PORT=3000', 'railway variable delete OLD_KEY -s web', 'railway variables PORT', 'railway variable list PORT NODE_ENV',
    'railway run node server.js', 'railway run env NODE_ENV=test node app.js', 'railway logs', 'Get-ChildItem src', 'ls env.example', 'Get-ChildItem Env:PATH', 'node -e "console.log(process.env.NODE_ENV)"', 'echo printenv', 'git commit -m "no printenv here"']) {
    assert.equal(bash(c).decision, 'pass', c);
  }
});
