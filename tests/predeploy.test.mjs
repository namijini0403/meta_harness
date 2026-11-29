import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { segments, isDeploy } from '../.claude/hooks/guard-bash.mjs';
import { questionnaire } from '../.claude/tools/school-app-guard/src/policy.mjs';

// 배포 전 보안 점검 게이트 회귀 테스트 — 배포 명령이면 반드시 점검이 돌고, 구조 차단·실제 비밀값만 막고, 나머지는 사용자 확인.
// 가짜 키·URL은 실행 시에만 조립한다(소스에 고엔트로피 리터럴 금지 — Gitleaks·쓰기 가드 오탐 방지).
const BASH = resolve('.claude/hooks/guard-bash.mjs');
const DEPLOY = resolve('.claude/hooks/guard-deploy.mjs');
const synth = (n) => Array.from({ length: n }, (_, i) => (i % 2 ? String((i * 7) % 10) : String.fromCharCode(65 + ((i * 11) % 26)))).join('');

function project(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-gate-'));
  writeFileSync(join(dir, 'index.js'), 'export const hello = () => "hi";\n');
  for (const [p, c] of Object.entries(files)) { mkdirSync(join(dir, p, '..'), { recursive: true }); writeFileSync(join(dir, p), c); }
  return dir;
}
function hook(script, input, dir) {
  const r = spawnSync(process.execPath, [script, ...(input.args ?? [])], { input: input.stdin ?? '', encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir }, cwd: dir });
  const isHook = !input.args;
  const decision = r.status === 2 ? 'deny' : r.status === 0 && isHook ? (r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : 'pass') : `exit ${r.status}`;
  return { ...r, decision };
}
const bash = (command, dir) => hook(BASH, { stdin: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }) }, dir);
const review = (answers) => '| 항목 | 질문 | 답 | 근거 |\n|---|---|---|---|\n' + questionnaire.map((q) => `| ${q.id} | ${q.label} | ${answers[q.id] ?? '모름'} | |`).join('\n') + '\n';

test('vendored school-app-guard matches its pinned upstream hashes', () => {
  const up = JSON.parse(readFileSync('.claude/tools/school-app-guard/UPSTREAM.json', 'utf8'));
  assert.match(up.commit, /^[0-9a-f]{40}$/);
  assert.equal(up.files.length, 5);
  for (const { path: f, sha256: h } of up.files) {
    const got = createHash('sha256').update(readFileSync(`.claude/tools/school-app-guard/${f}`, 'utf8').replace(/\r\n/g, '\n')).digest('hex');
    assert.equal(got, h, `${f} differs from upstream ${up.commit.slice(0, 7)}`);
  }
});

test('survey template asks exactly the upstream questionnaire', () => {
  const tpl = readFileSync('.claude/tools/school-app-review-template.md', 'utf8');
  const ids = [...tpl.matchAll(/^\| ([a-zA-Z]+) \|/gm)].map((m) => m[1]);
  assert.deepEqual(ids, questionnaire.map((q) => q.id));
});

test('settings route MCP deploy tools through the gate', () => {
  const pre = JSON.parse(readFileSync('.claude/settings.json', 'utf8')).hooks.PreToolUse;
  const mcp = pre.find((h) => h.matcher.startsWith('mcp__'));
  assert.ok(mcp && new RegExp(mcp.matcher).test('mcp__railway__create-deployment'));
  assert.match(mcp.hooks[0].command, /run-node\.sh" guard-deploy\.mjs$/);
});

test('deploy commands are recognised, everyday commands are not', () => {
  const dep = (c, t) => segments(c).some((s) => isDeploy(s, t));
  for (const c of ['vercel', 'vercel --prod', 'npx vercel deploy --yes', 'netlify deploy --prod', 'firebase deploy --only hosting', 'railway up',
    'fly deploy', 'npx wrangler pages deploy dist', 'npx gh-pages -d dist', 'gcloud run deploy app', 'supabase functions deploy x',
    'supabase db push', 'npm run deploy', 'pnpm deploy:prod', 'git push heroku main', 'npm test && vercel --prod']) assert.ok(dep(c), c);
  for (const c of ['vercel dev', 'vercel env ls', 'vercel --version', 'netlify status', 'firebase emulators:start', 'railway logs',
    'npm run dev', 'npm install', 'git push origin main', 'echo deploy', 'supabase start']) assert.ok(!dep(c), c);
  assert.ok(dep('git push origin main', [/^git push( -u)? origin main$/]), 'custom trigger (auto-deploy on push)');
});

test('a clean project still asks before deploy — no APPROVED state', () => {
  const r = bash('vercel --prod', project());
  assert.equal(r.decision, 'ask');
  const reason = JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /배포 전 보안 점검/); assert.match(reason, /설문.*없음/); assert.match(reason, /승인이 아닙니다/);
});

test('real-looking secrets block deploy without echoing the value; public client keys only ask', () => {
  const aws = 'AKIA' + synth(16);
  const r = bash('vercel --prod', project({ 'src/config.js': `export const k = "${aws}";\n` }));
  assert.equal(r.decision, 'deny');
  assert.match(r.stderr, /SECRET_LITERAL — src\/config\.js:1/);
  assert.ok(!r.stderr.includes(aws));
  const firebase = 'AIza' + synth(35);
  assert.equal(bash('firebase deploy', project({ 'src/firebase.js': `export const cfg = { apiKey: "${firebase}" };\n` })).decision, 'ask');
});

test('credential URLs: real host blocks, local/example placeholders ask', () => {
  const real = ['postgres://', 'app', ':', synth(14), '@', 'db.prod-host.io/app'].join('');
  assert.equal(bash('railway up', project({ 'server/db.js': `const url = "${real}";\n` })).decision, 'deny');
  const local = ['postgres://', 'postgres', ':', 'postgres', '@', 'localhost:5432/app'].join('');
  assert.equal(bash('railway up', project({ 'docker-compose.yml': `DATABASE_URL: ${local}\n` })).decision, 'ask');
});

test('structural blockers from the survey block deploy (counselling text × AI, public student data)', () => {
  const r = bash('vercel --prod', project({ 'docs/school-app-review.md': review({ realStudentData: '예', sensitiveNarratives: '예', aiProcessing: '예' }) }));
  assert.equal(r.decision, 'deny');
  assert.match(r.stderr, /SENSITIVE_AI_ARCHITECTURE/);
  assert.equal(bash('vercel --prod', project({ 'docs/school-app-review.md': review({ realStudentData: '예', publicAccess: '예' }) })).decision, 'deny');
  const ok = bash('vercel --prod', project({ 'docs/school-app-review.md': review(Object.fromEntries(questionnaire.map((q) => [q.id, '아니요']))) }));
  assert.equal(ok.decision, 'ask', 'a fully answered low-risk survey still asks — the tool never approves');
});

test('harness files and declared ignores are excluded; custom triggers gate auto-deploy pushes', () => {
  const aws = 'AKIA' + synth(16);
  assert.equal(bash('vercel --prod', project({ '.claude/local/x.js': `k="${aws}"\n` })).decision, 'ask', '.claude/ is harness, not app');
  const dir = project({ 'tests/fixtures/k.js': `k="${aws}"\n`, '.claude/hooks/deploy-gate.conf': 'ignore: tests/fixtures/   # 합성값\ntrigger: ^git push origin main$\n' });
  assert.equal(bash('vercel --prod', dir).decision, 'ask');
  assert.equal(bash('git push origin main', dir).decision, 'ask', 'trigger makes the push a gated deploy');
  assert.equal(bash('git push origin feat/x', dir).decision, 'pass');
});

test('MCP deploy tools are gated, read-only MCP deployment tools pass', () => {
  const dir = project();
  const mcp = (tool_name) => hook(DEPLOY, { stdin: JSON.stringify({ tool_name, tool_input: {} }) }, dir);
  assert.equal(mcp('mcp__railway__create-deployment').decision, 'ask');
  assert.equal(mcp('mcp__railway__redeploy').decision, 'ask');
  assert.equal(mcp('mcp__railway__list-deployments').decision, 'pass');
  assert.equal(mcp('mcp__railway__get-deployment-diagnosis').decision, 'pass');
});

test('CLI: --check never exits 0, --ci fails only on blockers', () => {
  const clean = project();
  assert.equal(hook(DEPLOY, { args: ['--check'] }, clean).status, 1);
  assert.equal(hook(DEPLOY, { args: ['--ci'] }, clean).status, 0);
  const leaky = project({ 'src/k.js': `k="${'AKIA' + synth(16)}"\n` });
  assert.equal(hook(DEPLOY, { args: ['--ci'] }, leaky).status, 2);
});

test('a missing scan engine blocks deploy (unevaluated check = failure)', () => {
  const dir = project();
  cpSync('.claude/hooks', join(dir, '.claude/hooks'), { recursive: true }); // 엔진(.claude/tools) 없이
  const r = hook(join(dir, '.claude/hooks/guard-bash.mjs'), { stdin: JSON.stringify({ tool_input: { command: 'vercel --prod' } }) }, dir);
  assert.equal(r.decision, 'deny');
  assert.match(r.stderr, /평가 못 한 검증은 실패/);
});
