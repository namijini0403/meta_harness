import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkExposure, exposureQuestions } from '../.claude/hooks/exposure-check.mjs';
import { discoverRoutes, probe } from '../.claude/tools/exposure-probe.mjs';

// 공개 노출 점검 회귀 테스트 — 2026-12 학교 앱 사고에서 실제로 문제가 된 구조를 배포 전·후에 잡는지.
const BASH = resolve('.claude/hooks/guard-bash.mjs');
const DEPLOY = resolve('.claude/hooks/guard-deploy.mjs');
const SERVER = 'import { createServer } from "node:http";\ncreateServer((req, res) => res.end("ok")).listen(8080);\n';
const ROBOTS = 'User-agent: *\nDisallow: /\n';
const GEMINI = 'const url = "https://generativelanguage.googleapis.com/v1beta/models/x:generateContent";\n';

function project(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'exposure-'));
  for (const [p, c] of Object.entries(files)) { mkdirSync(join(dir, p, '..'), { recursive: true }); writeFileSync(join(dir, p), c); }
  return dir;
}
const ledger = (answers = {}, publicRoutes = []) => '| 항목 | 질문 | 답 | 근거 |\n|---|---|---|---|\n' +
  exposureQuestions.map((q) => `| ${q.id} | ${q.label} | ${answers[q.id] ?? '모름'} | |`).join('\n') +
  '\n\n## 공개 목록\n\n' + publicRoutes.map((r) => `- ${r}`).join('\n') + '\n';
function deploy(dir, command = 'railway up') {
  const r = spawnSync(process.execPath, [BASH], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir }, cwd: dir });
  const decision = r.status === 2 ? 'deny' : r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : 'pass';
  return { ...r, decision, reason: r.status === 2 ? r.stderr : r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason : '' };
}

test('survey template asks exactly the exposure questions', () => {
  const tpl = readFileSync('.claude/tools/exposure-review-template.md', 'utf8');
  const ids = [...tpl.matchAll(/^\| ([a-zA-Z]+) \|/gm)].map((m) => m[1]);
  assert.deepEqual(ids, exposureQuestions.map((q) => q.id));
});

test('a web app without robots.txt cannot deploy; adding one unblocks it', () => {
  const bare = deploy(project({ 'server.mjs': SERVER }));
  assert.equal(bare.decision, 'deny');
  assert.match(bare.reason, /EXPOSURE_NO_ROBOTS/);
  const fixed = deploy(project({ 'server.mjs': SERVER, 'public/robots.txt': ROBOTS }));
  assert.equal(fixed.decision, 'ask');
  assert.match(fixed.reason, /공개 노출 확인표.*없음/);
  // 서버 코드가 /robots.txt 를 직접 답하는 경우와 Next.js app/robots.ts 도 인정
  assert.equal(deploy(project({ 'server.mjs': SERVER + 'const r = "/robots.txt";\n' })).decision, 'ask');
  assert.equal(deploy(project({ 'package.json': '{"dependencies":{"next":"15"}}', 'app/robots.ts': 'export default () => ({})' })).decision, 'ask');
});

test('a script-only project (no web surface) is not asked for robots.txt', () => {
  const r = checkExposure(project({ 'index.js': 'export const hello = () => "hi";\n' }));
  assert.equal(r.webApp, false);
  assert.deepEqual(r.details, []);
  assert.equal(r.note, '');
});

test('paid API calls block deploy until a daily cap is confirmed', () => {
  const files = { 'server.mjs': SERVER, 'public/robots.txt': ROBOTS, 'lib/translate.mjs': GEMINI };
  const none = deploy(project(files));
  assert.equal(none.decision, 'deny');
  assert.match(none.reason, /EXPOSURE_PAID_API_NO_CAP — lib\/translate\.mjs:1/);
  assert.match(none.reason, /Google Gemini/);
  assert.equal(deploy(project({ ...files, 'docs/exposure-review.md': ledger({ paidApiCap: '아니요' }) })).decision, 'deny');
  assert.equal(deploy(project({ ...files, 'docs/exposure-review.md': ledger({ paidApiCap: '모름' }) })).decision, 'deny', 'unknown is not a cap');
  assert.equal(deploy(project({ ...files, 'docs/exposure-review.md': ledger({ paidApiCap: '예' }) })).decision, 'ask');
  assert.equal(deploy(project({ ...files, 'docs/exposure-review.md': ledger({ paidApiCap: '해당없음' }) })).decision, 'ask');
});

test('paid API detection covers the SDKs and ignores tests, docs and harness files', () => {
  for (const src of ['import OpenAI from "openai";\n', 'import Anthropic from "@anthropic-ai/sdk";\n', 'fetch("https://api-free.deepl.com/v2/translate")\n', 'import { GoogleGenAI } from "@google/genai";\n']) {
    assert.equal(checkExposure(project({ 'src/ai.js': src })).details.some((d) => d.id === 'EXPOSURE_PAID_API_NO_CAP'), true, src);
  }
  const quiet = checkExposure(project({ 'tests/ai.test.js': GEMINI, 'docs/notes.js': GEMINI, '.claude/x.js': GEMINI, 'node_modules/openai/index.js': GEMINI }));
  assert.deepEqual(quiet.details, []);
});

test('a "no" in the exposure survey shows as high risk in the confirmation, a catch-all route as a review item', () => {
  const dir = project({
    'server.mjs': SERVER + 'app.get("*", (req, res) => res.sendFile("index.html"));\n', 'public/robots.txt': ROBOTS,
    'docs/exposure-review.md': ledger({ apiNeedsLogin: '아니요', listsBehindLogin: '예' }),
  });
  const r = checkExposure(dir);
  assert.deepEqual(r.details.map((d) => d.id).sort(), ['EXPOSURE_CATCH_ALL', 'EXPOSURE_apiNeedsLogin']);
  assert.equal(r.deny.length, 0);
  const d = deploy(dir);
  assert.equal(d.decision, 'ask');
  assert.match(d.reason, /고위험.*EXPOSURE_apiNeedsLogin/);
  assert.match(d.reason, /미응답 \d+개/);
  // 404 처리를 확인했다고 답하면 catch-all 신호는 내려간다
  const ok = checkExposure(project({ 'server.mjs': SERVER + 'app.get("*", h);\n', 'public/robots.txt': ROBOTS, 'docs/exposure-review.md': ledger({ unknownPathNotFound: '예' }) }));
  assert.deepEqual(ok.details, []);
});

test('deploy-gate ignore paths apply to the exposure check too', () => {
  const dir = project({ 'server.mjs': SERVER, 'public/robots.txt': ROBOTS, 'scripts/one-off/ai.mjs': GEMINI, '.claude/hooks/deploy-gate.conf': 'ignore: scripts/one-off/   # 배포되지 않는 일회용 도구\n' });
  assert.equal(deploy(dir).decision, 'ask');
});

test('--check prints where and how to fix exposure blockers', () => {
  const dir = project({ 'server.mjs': SERVER });
  const r = spawnSync(process.execPath, [DEPLOY, '--check'], { encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir }, cwd: dir });
  assert.equal(r.status, 2);
  assert.match(r.stdout, /\[차단\] EXPOSURE_NO_ROBOTS/);
  assert.match(r.stdout, /Disallow: \//);
});

// ── 배포 후 확인 도구: 실제로 서버를 띄워 비로그인으로 열어 본다 ──
function serve(handler) {
  return new Promise((ok) => {
    const s = createServer(handler).listen(0, '127.0.0.1', () => ok({ base: `http://127.0.0.1:${s.address().port}`, close: () => new Promise((r) => s.close(r)) }));
  });
}
const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const APP_SRC = { 'src/app.js': 'fetch("/api/state"); fetch("/api/health"); fetch(`/api/members/:id`); fetch("/staffroom/api/state");\n' };

test('route discovery finds API paths in source and fills placeholders', () => {
  assert.deepEqual(discoverRoutes(project(APP_SRC)), ['/api/health', '/api/members/1', '/api/state', '/staffroom/api/state']);
});

test('probe fails on the incident shape: screen behind login, API wide open, no robots, every path 200', async () => {
  const s = await serve((req, res) => {
    if (req.url === '/api/state' || req.url === '/staffroom/api/state') return json(res, 200, { members: [{ id: 'kim', role: '교사' }], pinSet: true });
    if (req.url === '/api/health') return json(res, 200, { ok: true });
    res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><html><body>로그인</body></html>');
  });
  try {
    const r = await probe(s.base, { projectDir: project(APP_SRC) });
    const text = r.fail.join('\n');
    assert.match(text, /robots\.txt 가 없습니다/);
    assert.match(text, /\/api\/state 가 로그인 없이 자료를 돌려줍니다/);
    assert.match(text, /\/staffroom\/api\/state/);
    assert.match(text, /키: members, pinSet/);
    assert.ok(!text.includes('kim'), 'response content is never printed');
    assert.ok(!/\/api\/health/.test(text), 'a health check is not data');
    assert.ok(!/\.env/.test(text), 'an HTML first screen on /.env is not a leak');
    assert.match(r.warn.join('\n'), /없는 주소에도 200/);
  } finally { await s.close(); }
});

test('probe passes a guarded app and respects the public list', async () => {
  const s = await serve((req, res) => {
    if (req.url === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end(ROBOTS); }
    if (req.url === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<!doctype html>'); }
    if (req.url === '/api/health') return json(res, 200, { ok: true });
    if (req.url === '/api/menu') return json(res, 200, { today: ['밥', '국'] });
    if (req.url.startsWith('/api/') || req.url.startsWith('/staffroom/')) return json(res, 401, { error: 'login required' });
    res.writeHead(404); res.end('not found');
  });
  try {
    const src = { 'src/app.js': APP_SRC['src/app.js'] + 'fetch("/api/menu");\n' };
    const closed = await probe(s.base, { projectDir: project(src) });
    assert.equal(closed.fail.length, 1, 'an unlisted open data route fails');
    assert.match(closed.fail[0], /\/api\/menu/);
    const listed = await probe(s.base, { projectDir: project({ ...src, 'docs/exposure-review.md': ledger({}, ['/api/menu   # 급식 메뉴는 공개']) }) });
    assert.deepEqual(listed.fail, []);
    assert.deepEqual(listed.warn, []);
  } finally { await s.close(); }
});

test('probe reports a really served .env, and an unreachable site is a failure not a pass', async () => {
  const s = await serve((req, res) => {
    if (req.url === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end(ROBOTS); }
    if (req.url === '/.env') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('API_KEY=abc\nPORT=8080\n'); }
    res.writeHead(req.url === '/' ? 200 : 404); res.end('');
  });
  try {
    const r = await probe(s.base, { projectDir: project(APP_SRC) });
    assert.match(r.fail.join('\n'), /\/\.env 가 로그인 없이 열립니다/);
    assert.ok(!r.fail.join('\n').includes('abc'));
  } finally { await s.close(); }
  const dead = await probe('http://127.0.0.1:9', { projectDir: project(APP_SRC) });
  assert.equal(dead.fail.length, 1);
  assert.match(dead.fail[0], /접속하지 못했습니다/);
});
