import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkExposure, exposureQuestions, findSecretFallbacks } from '../.claude/hooks/exposure-check.mjs';
import { addressKind, discoverRoutes, probe, readProbeAddresses } from '../.claude/tools/exposure-probe.mjs';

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
// 웹 앱은 확인표가 있어야 배포 확인 단계까지 간다(없으면 차단). 전부 '모름'인 확인표는 막지 않고 확인 창에 뜬다.
const REVIEW = { 'docs/exposure-review.md': ledger() };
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
  const fixed = deploy(project({ 'server.mjs': SERVER, 'public/robots.txt': ROBOTS, ...REVIEW }));
  assert.equal(fixed.decision, 'ask');
  assert.match(fixed.reason, /공개 노출 확인표 미응답/);
  // 서버 코드가 /robots.txt 를 직접 답하는 경우와 Next.js app/robots.ts 도 인정
  assert.equal(deploy(project({ 'server.mjs': SERVER + 'const r = "/robots.txt";\n', ...REVIEW })).decision, 'ask');
  assert.equal(deploy(project({ 'package.json': '{"dependencies":{"next":"15"}}', 'app/robots.ts': 'export default () => ({})', ...REVIEW })).decision, 'ask');
});

test('a web app without docs/exposure-review.md cannot deploy; an unanswered one only asks', () => {
  const none = deploy(project({ 'server.mjs': SERVER, 'public/robots.txt': ROBOTS }));
  assert.equal(none.decision, 'deny');
  assert.match(none.reason, /EXPOSURE_NO_REVIEW — \(docs\/exposure-review\.md\)/);
  assert.ok(!/EXPOSURE_NO_ROBOTS/.test(none.reason));
  const check = spawnSync(process.execPath, [DEPLOY, '--check'], { encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: project({ 'server.mjs': SERVER, 'public/robots.txt': ROBOTS }) } });
  assert.match(check.stdout, /EXPOSURE_NO_REVIEW 수정 방향: 템플릿 \.claude\/tools\/exposure-review-template\.md/);
  assert.equal(deploy(project({ 'server.mjs': SERVER, 'public/robots.txt': ROBOTS, ...REVIEW })).decision, 'ask');
  // 웹 앱이 아니면 확인표를 요구하지 않는다
  assert.equal(checkExposure(project({ 'cli.js': 'console.log("hi");\n' })).deny.length, 0);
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
  const dir = project({ 'server.mjs': SERVER, 'public/robots.txt': ROBOTS, ...REVIEW, 'scripts/one-off/ai.mjs': GEMINI, '.claude/hooks/deploy-gate.conf': 'ignore: scripts/one-off/   # 배포되지 않는 일회용 도구\n' });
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
    assert.match(text, /없는 주소에도 200/, 'a 200 on an unknown path is a failure, not a warning');
    assert.ok(!r.warn.some((w) => /없는 주소에도 200/.test(w)));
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

// ── 비밀 성격 환경변수의 코드 속 대체값 ──
const FALLBACK_PIN = 'const pin = process.env.ADMIN_PIN || "0143";\n';
test('a secret-like env var with a literal fallback blocks deploy, without printing the value', () => {
  const files = { 'server.mjs': SERVER, 'public/robots.txt': ROBOTS, ...REVIEW };
  const r = deploy(project({ ...files, 'lib/auth.mjs': FALLBACK_PIN }));
  assert.match(r.reason, /대체 비밀값 금지, 값이 없으면 서버가 시작을 거부하게\(fail closed\)/, 'the message says: no fallback secrets, fail closed');
  assert.equal(r.decision, 'deny');
  assert.match(r.reason, /EXPOSURE_SECRET_FALLBACK — lib\/auth\.mjs:1/);
  assert.match(r.reason, /ADMIN_PIN/);
  assert.ok(!r.reason.includes('0143'), 'the fallback value is never printed');
  assert.equal(deploy(project({ ...files, 'lib/auth.mjs': 'const pin = process.env.ADMIN_PIN;\nif (!pin) throw new Error("ADMIN_PIN required");\n' })).decision, 'ask');
});

test('fallback detection covers ??, destructuring, bracket access, chains and Python/Java, and ignores non-secret names', () => {
  const names = (src, o) => findSecretFallbacks(src, o).map((h) => h.name);
  assert.deepEqual(names('const k = process.env.API_KEY ?? \'dev-key\';'), ['API_KEY']);
  assert.deepEqual(names('const { SESSION_SECRET = "x", PORT = 3000 } = process.env;'), ['SESSION_SECRET']);
  assert.deepEqual(names('const t = process.env["AUTH_TOKEN"] || `abc`;'), ['AUTH_TOKEN']);
  assert.deepEqual(names('const s = process.env.A_NAME || process.env.JWT_SECRET || "dev";'), ['JWT_SECRET']);
  assert.deepEqual(names('process.env.TEACHER_PIN ||= "1234";'), ['TEACHER_PIN']);
  assert.deepEqual(names('const s = import.meta.env.ADMIN_PASSWORD || "admin";'), ['ADMIN_PASSWORD']);
  assert.deepEqual(names('PIN = os.environ.get("ADMIN_PIN", "0143")'), ['ADMIN_PIN']);
  assert.deepEqual(names('KEY = os.getenv("SECRET_KEY") or "dev"'), ['SECRET_KEY']);
  assert.deepEqual(names('@Value("${admin.pin:0143}")', { spring: true }), ['admin.pin']);
  assert.deepEqual(names('System.getenv().getOrDefault("DB_PASSWORD", "root")'), ['DB_PASSWORD']);
  assert.deepEqual(names('const adminPin = process.env.adminPin || "0000";'), ['adminPin']);
  assert.deepEqual(names('const pin = process.env.ADMIN_PIN || "0143";'), ['ADMIN_PIN']);
  assert.deepEqual(names('const pin = process.env.ADMIN_PIN || 1234;'), ['ADMIN_PIN'], 'a number literal is a fallback too');
  assert.deepEqual(names("const pw = process.env.DELETE_PASSWORD ?? 'letmein-x';"), ['DELETE_PASSWORD']);
  assert.deepEqual(names('const { ADMIN_KEY = "abc" } = process.env;'), ['ADMIN_KEY']);
  assert.deepEqual(names('const { HASH_SALT = "s", TEACHER_PASS = \'p\' } = process.env;'), ['HASH_SALT', 'TEACHER_PASS']);
  assert.deepEqual(names('const s = process.env.session_secret || "dev";'), ['session_secret'], 'case-insensitive');
  // 비밀이 아닌 기본값은 정상
  assert.deepEqual(names('const port = process.env.PORT || "3000"; const host = process.env.HOST ?? "0.0.0.0"; const mode = process.env.NODE_ENV || "development";'), []);
  assert.deepEqual(names('const { PORT = 8080, LOG_LEVEL = "info" } = process.env;'), []);
  assert.deepEqual(names('const ttl = process.env.TOKEN_TTL || "3600"; const n = process.env.PIN_ATTEMPTS || "5"; const p = process.env.SECRET_FILE || "/run/secret";'), []);
  assert.deepEqual(names('const k = process.env.NEXT_PUBLIC_MAPS_KEY || "x"; const e = process.env.ADMIN_PIN || "";'), []);
  assert.deepEqual(names("const e = process.env.ADMIN_PIN ?? '';\nif (!e) throw new Error('ADMIN_PIN missing');"), [], 'empty fallback that then fails closed');
  assert.deepEqual(names('const { PORT = 3000, NODE_ENV = "development", PUBLIC_URL = "/" } = process.env;'), []);
  assert.deepEqual(names('const k = process.env.PUBLIC_KEY || "x"; const m = process.env.KEYBOARD_LAYOUT || "qwerty";'), []);
  assert.deepEqual(names('// const pin = process.env.ADMIN_PIN || "0143";\n# KEY = os.environ.get("SECRET_KEY", "x")\n'), [], 'comments are not code');
  assert.deepEqual(names('const pin = process.env.ADMIN_PIN;\nif (!pin) process.exit(1);'), []);
});

test('fallbacks are found in any project, not only web apps, and test folders are skipped', () => {
  assert.equal(checkExposure(project({ 'cli.js': FALLBACK_PIN })).deny.length, 1);
  assert.deepEqual(checkExposure(project({ 'tests/auth.test.js': FALLBACK_PIN, 'docs/a.js': FALLBACK_PIN })).details, []);
});

// ── 환경변수 통째 출력 ──
test('dumping the whole environment from code blocks deploy', () => {
  for (const src of ['console.log(process.env);\n', 'console.log("env", JSON.stringify(process.env, null, 2));\n', 'app.get("/debug", (req, res) => res.json(process.env));\n', 'print(os.environ)\n', 'logging.info("env %s", dict(os.environ))\n',
    'console.log({ ...process.env });\n', 'logger.info({ msg: "boot", env: process.env });\n', 'console.table(Object.entries(process.env));\n', 'const dump = JSON.stringify(process.env);\nfs.writeFileSync("env.json", dump);\n',
    'console.debug(util.inspect(process.env));\n', 'open("e.json","w").write(json.dumps(dict(os.environ)))\n']) {
    const r = checkExposure(project({ 'src/debug.js': src }));
    assert.deepEqual(r.details.map((d) => d.id), ['EXPOSURE_ENV_DUMP'], src);
    assert.equal(r.deny.length, 1);
  }
  for (const src of ['console.log(process.env.NODE_ENV);\n', 'console.log("set:", Boolean(process.env.ADMIN_TOKEN));\n', 'const { PORT } = process.env;\n',
    'console.log("vars:", Object.keys(process.env).length);\n', 'logger.info("port", process.env["PORT"]);\n', 'console.log(process.env?.NODE_ENV);\n', 'console.log("ok"); const env = process.env;\n']) {
    assert.deepEqual(checkExposure(project({ 'src/ok.js': src })).details, [], src);
  }
});

// ── Node 버전 고정 · 개발용 패키지 ──
test('web apps must pin Node, and dev-only packages must not sit in dependencies', () => {
  const ids = (files) => checkExposure(project({ 'public/robots.txt': ROBOTS, ...REVIEW, ...files })).details.map((d) => d.id).sort();
  const pkg = (o) => JSON.stringify({ scripts: { start: 'node server.mjs' }, ...o });
  assert.deepEqual(ids({ 'package.json': pkg({}), 'server.mjs': SERVER }), ['EXPOSURE_NODE_UNPINNED']);
  assert.deepEqual(ids({ 'package.json': pkg({ engines: { node: '22.x' } }), 'server.mjs': SERVER }), []);
  assert.deepEqual(ids({ 'package.json': pkg({}), '.nvmrc': '22\n', 'server.mjs': SERVER }), []);
  assert.deepEqual(ids({ 'package.json': pkg({ engines: { node: '>=18' } }), 'server.mjs': SERVER }), ['EXPOSURE_NODE_UNPINNED'], 'an open range is not a pin');
  assert.deepEqual(ids({ 'package.json': pkg({ engines: { node: '22.x' }, dependencies: { express: '4', nodemon: '3', '@types/node': '22', eslint: '9' } }), 'server.mjs': SERVER }), ['EXPOSURE_DEV_DEPS_IN_PROD']);
  assert.deepEqual(ids({ 'package.json': pkg({ engines: { node: '22.x' }, dependencies: { express: '4' }, devDependencies: { nodemon: '3' } }), 'server.mjs': SERVER }), []);
  // Dockerfile: 한 단계에서 개발용까지 설치하면 확인, 개발용을 빼거나 단계를 나누면 통과
  const docker = (body) => ids({ Dockerfile: body, 'server.mjs': SERVER });
  assert.deepEqual(docker('FROM node:22\nCOPY . .\nRUN npm ci\nCMD ["node","server.mjs"]\n'), ['EXPOSURE_DEV_DEPS_IN_IMAGE']);
  assert.deepEqual(docker('FROM node:22\nCOPY . .\nRUN npm ci --omit=dev\n'), []);
  assert.deepEqual(docker('FROM node:22 AS build\nRUN npm ci && npm run build\nFROM node:22\nCOPY --from=build /app /app\n'), []);
  assert.deepEqual(docker('FROM node:22 AS build\nRUN npm ci --omit=dev\nFROM node:22-slim\nCOPY . .\nRUN npm install\n'), ['EXPOSURE_DEV_DEPS_IN_IMAGE'], 'the final stage is what runs');
  assert.deepEqual(docker('FROM node:22\nENV NODE_ENV production\nRUN npm ci\n'), []);
  assert.deepEqual(docker('FROM node:22\nRUN npm ci --production\n'), []);
  assert.deepEqual(docker('FROM node:22\nRUN npm install -g pm2 && npm ci --omit=dev\n'), [], 'a global tool install is not the app install');
  // .node-version도 고정으로 인정
  assert.deepEqual(ids({ 'package.json': pkg({}), '.node-version': '22\n', 'server.mjs': SERVER }), []);
});

test('Railway/Nixpacks configs and build scripts that install dev packages ask; production installs pass', () => {
  const ids = (files) => checkExposure(project({ 'public/robots.txt': ROBOTS, ...REVIEW, 'server.mjs': SERVER, 'package.json': JSON.stringify({ engines: { node: '22.x' }, scripts: { start: 'node server.mjs' } }), ...files })).details.map((d) => d.id);
  assert.deepEqual(ids({ 'railway.json': JSON.stringify({ build: { buildCommand: 'npm ci && npm run build' } }) }), ['EXPOSURE_DEV_DEPS_IN_BUILD']);
  assert.deepEqual(ids({ 'railway.toml': '[build]\nbuildCommand = "npm install"\n' }), ['EXPOSURE_DEV_DEPS_IN_BUILD']);
  assert.deepEqual(ids({ 'nixpacks.toml': '[phases.install]\ncmds = ["yarn install"]\n' }), ['EXPOSURE_DEV_DEPS_IN_BUILD']);
  assert.deepEqual(ids({ 'railway.json': JSON.stringify({ build: { buildCommand: 'npm ci --omit=dev' } }) }), []);
  assert.deepEqual(ids({ 'railway.toml': '[build]\nbuildCommand = "npm ci && npm run build && npm prune --omit=dev"\n' }), []);
  assert.deepEqual(ids({ 'nixpacks.toml': '[variables]\nNODE_ENV = "production"\n[phases.install]\ncmds = ["npm ci"]\n' }), [], 'NODE_ENV=production makes npm ci skip dev packages');
  assert.deepEqual(ids({ 'railway.json': JSON.stringify({ deploy: { startCommand: 'node server.mjs' } }) }), [], 'no install command → nothing to ask');
  const pkg = (scripts) => JSON.stringify({ engines: { node: '22.x' }, scripts: { start: 'node server.mjs', ...scripts } });
  assert.deepEqual(ids({ 'package.json': pkg({ build: 'npm install && vite build' }) }), ['EXPOSURE_DEV_DEPS_IN_BUILD']);
  assert.deepEqual(ids({ 'package.json': pkg({ build: 'vite build', dev: 'npm install && vite' }) }), [], 'dev-only scripts are not deploy paths');
  // 웹 앱이 아니면(배포 서버 없음) Node 고정·운영 설치를 묻지 않는다
  assert.deepEqual(checkExposure(project({ 'package.json': JSON.stringify({ scripts: { start: 'node cli.js' } }), 'cli.js': 'console.log(1);\n', 'railway.json': JSON.stringify({ build: { buildCommand: 'npm ci' } }) })).details, []);
});

test('node/dev-package findings are confirmations, never blockers', () => {
  const dir = project({ 'package.json': JSON.stringify({ scripts: { start: 'node server.mjs', build: 'npm install' } }), 'server.mjs': SERVER, 'public/robots.txt': ROBOTS, Dockerfile: 'FROM node:22\nRUN npm ci\n', ...REVIEW });
  assert.equal(deploy(dir).decision, 'ask');
  assert.equal(checkExposure(dir).deny.length, 0);
});

// ── 운영 문항 ──
test('operations questions exist, and a "no" shows as high risk', () => {
  const ids = exposureQuestions.map((q) => q.id);
  for (const id of ['schoolWatchRegistered', 'ownerNamed', 'usageRecheck']) assert.ok(ids.includes(id), id);
  assert.match(exposureQuestions.find((q) => q.id === 'schoolWatchRegistered').label, /school-watch/);
  assert.match(exposureQuestions.find((q) => q.id === 'usageRecheck').label, /50일/);
  assert.match(exposureQuestions.find((q) => q.id === 'usageRecheck').help, /쓰이지 않는 앱은 내리고.*개인정보는 파기/);
  assert.match(exposureQuestions.find((q) => q.id === 'ownerNamed').help, /실명·연락처는 적지 않는다/);
  const base = { 'server.mjs': SERVER, 'public/robots.txt': ROBOTS };
  const r = checkExposure(project({ ...base, 'docs/exposure-review.md': ledger({ schoolWatchRegistered: '아니요', ownerNamed: '예', usageRecheck: '모름' }) }));
  assert.deepEqual(r.details.map((d) => d.id), ['EXPOSURE_schoolWatchRegistered']);
  assert.equal(r.deny.length, 0);
  assert.match(r.note, /미응답/);
});

test('Railway default domain and preview/staging questions exist; a "no" shows as high risk', () => {
  const q = (id) => exposureQuestions.find((x) => x.id === id);
  assert.match(q('railwayDomainCovered').label, /up\.railway\.app.*리디렉션.*로그인·차단/);
  assert.match(q('previewNotDemo').label, /preview·staging.*데모 모드.*로그인 없는/);
  const r = checkExposure(project({ 'server.mjs': SERVER, 'public/robots.txt': ROBOTS, 'docs/exposure-review.md': ledger({ railwayDomainCovered: '아니요', previewNotDemo: '아니요' }) }));
  assert.deepEqual(r.details.map((d) => d.id), ['EXPOSURE_railwayDomainCovered', 'EXPOSURE_previewNotDemo']);
  assert.ok(r.details.every((d) => d.severity === 'high' && !d.hard));
  assert.deepEqual(checkExposure(project({ 'server.mjs': SERVER, 'public/robots.txt': ROBOTS, 'docs/exposure-review.md': ledger({ railwayDomainCovered: '해당없음', previewNotDemo: '예' }) })).details, []);
});

// ── 저장소를 거치지 않는 배포 ──
const gitIn = (dir, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
function repo(files = {}, { push = true, assetsDoc = '# 배포 필수 파일\n' } = {}) {
  const dir = project({ 'server.mjs': SERVER, 'public/robots.txt': ROBOTS, ...REVIEW, ...(assetsDoc === null ? {} : { 'docs/deploy-assets.md': assetsDoc }), ...files });
  const remote = mkdtempSync(join(tmpdir(), 'remote-'));
  gitIn(remote, 'init', '-q', '--bare');
  gitIn(dir, 'init', '-q', '-b', 'main');
  gitIn(dir, 'add', '.');
  gitIn(dir, 'commit', '-qm', 'init');
  gitIn(dir, 'remote', 'add', 'origin', remote);
  if (push) gitIn(dir, 'push', '-q', '-u', 'origin', 'main');
  return dir;
}
test('railway up is blocked while changes are uncommitted or commits are unpushed; a clean pushed repo reaches the usual confirmation', () => {
  const clean = deploy(repo());
  assert.equal(clean.decision, 'ask');
  assert.ok(!/REPO_|deploy-assets\.md/.test(clean.reason), clean.reason);
  assert.ok(!/REPO_|deploy-assets\.md/.test(deploy(repo({ 'DEPLOY.md': '# 배포\n' }, { assetsDoc: null })).reason), 'an existing DEPLOY.md still counts');

  const dirtyDir = repo();
  writeFileSync(join(dirtyDir, 'server.mjs'), SERVER + '// edited\n');
  const dirty = deploy(dirtyDir);
  assert.equal(dirty.decision, 'deny');
  assert.match(dirty.reason, /REPO_UNCOMMITTED.*server\.mjs/);
  assert.match(dirty.reason, /커밋하고 push한 뒤 그 커밋을 배포/);
  writeFileSync(join(dirtyDir, 'new-file.txt'), 'x');
  assert.match(deploy(dirtyDir).reason, /REPO_UNCOMMITTED — 커밋하지 않은 변경 2건/, 'untracked files are uploaded too');

  const ahead = repo();
  writeFileSync(join(ahead, 'a.txt'), 'x'); gitIn(ahead, 'add', 'a.txt'); gitIn(ahead, 'commit', '-qm', 'more');
  const aheadR = deploy(ahead);
  assert.equal(aheadR.decision, 'deny');
  assert.match(aheadR.reason, /REPO_NOT_PUSHED — push하지 않은 커밋 1개/);

  const noUp = deploy(repo({}, { push: false }));
  assert.equal(noUp.decision, 'deny');
  assert.match(noUp.reason, /REPO_NOT_PUSHED — 브랜치 main/);

  const noRemote = project({ 'server.mjs': SERVER, 'public/robots.txt': ROBOTS });
  gitIn(noRemote, 'init', '-q', '-b', 'main'); gitIn(noRemote, 'add', '.'); gitIn(noRemote, 'commit', '-qm', 'i');
  assert.match(deploy(noRemote).reason, /원격 저장소.*연결돼 있지 않습니다/);
  // 같은 점검이 다른 올리는 배포 명령에도 걸린다
  assert.equal(deploy(dirtyDir, 'npx vercel --prod').decision, 'deny');
  assert.equal(deploy(dirtyDir, 'railway up --detach --service x').decision, 'deny');
});

test('outside git the upload deploy asks (cannot verify), a missing deploy-assets doc is mentioned, and push-triggered deploys are not blocked for being unpushed', () => {
  const none = deploy(project({ 'server.mjs': SERVER, 'public/robots.txt': ROBOTS, ...REVIEW }));
  assert.equal(none.decision, 'ask');
  assert.match(none.reason, /git 저장소가 아니/);
  assert.match(none.reason, /docs\/deploy-assets\.md.*deploy-assets-template\.md/);
  const withDoc = deploy(repo({}, { push: false }), 'railway logs');
  assert.equal(withDoc.decision, 'pass', 'non-deploy commands are untouched');
  // git push로 배포되는 프로젝트: push 안 된 커밋은 당연하다
  const dir = repo({ '.claude/hooks/deploy-gate.conf': 'trigger: ^git push\n' });
  writeFileSync(join(dir, 'b.txt'), 'x'); gitIn(dir, 'add', 'b.txt'); gitIn(dir, 'commit', '-qm', 'next');
  const push = deploy(dir, 'git push origin main');
  assert.ok(!/REPO_/.test(push.reason), push.reason);
});

// ── railway up --no-gitignore: git 밖 파일(seed·data/·참조 DB)까지 올라가므로 목록 문서가 있어야 한다 ──
test('railway up --no-gitignore needs docs/deploy-assets.md listing the git-ignored files it uploads', () => {
  const base = { '.gitignore': 'node_modules/\n.env\ndata/\n*.sqlite\n', 'data/seed.json': '[]', 'db/reference.sqlite': 'x', 'node_modules/x/index.js': '', '.env': 'PORT=1\n' };
  const up = 'railway up --no-gitignore --detach';
  // 문서 없음 → 차단 (--no-gitignore 없이 올리면 이전처럼 확인만)
  const noDoc = repo(base, { assetsDoc: null });
  const blocked = deploy(noDoc, up);
  assert.equal(blocked.decision, 'deny');
  assert.match(blocked.reason, /REPO_ASSETS_UNDOCUMENTED.*docs\/deploy-assets\.md/);
  const plain = deploy(noDoc, 'railway up');
  assert.equal(plain.decision, 'ask');
  assert.match(plain.reason, /deploy-assets\.md/);
  // 템플릿을 그대로 복사해 예시 줄만 있는 문서 → 하나도 적혀 있지 않으므로 차단
  const tplOnly = deploy(repo(base, { assetsDoc: readFileSync('.claude/tools/deploy-assets-template.md', 'utf8') }), up);
  assert.equal(tplOnly.decision, 'deny');
  assert.match(tplOnly.reason, /REPO_ASSETS_UNDOCUMENTED.*data.*하나도/);
  // 일부만 적힘 → 확인(빠진 파일 이름), node_modules는 목록 대상이 아니다
  const partial = deploy(repo(base, { assetsDoc: '| 파일 | 무엇 |\n|---|---|\n| `data/` | 초기 자료 |\n' }), up);
  assert.equal(partial.decision, 'ask');
  assert.match(partial.reason, /docs\/deploy-assets\.md에 없는 git 밖 파일: db\/reference\.sqlite/);
  assert.ok(!/node_modules/.test(partial.reason));
  assert.match(partial.reason, /\.env\(비밀값\)도 함께 올라갑니다/);
  // 전부 적고 .railwayignore로 .env를 빼면 이 점검의 말은 없다
  const done = deploy(repo({ ...base, '.railwayignore': '.env\n.env.*\nnode_modules/\n' }, { assetsDoc: '- `data/` 초기 자료\n- `db/reference.sqlite` 참조 DB\n' }), up);
  assert.equal(done.decision, 'ask');
  assert.ok(!/REPO_|git 밖 파일|\.env\(비밀값\)/.test(done.reason), done.reason);
  // 커밋 안 된 변경은 --no-gitignore여도 그대로 차단
  const dirty = repo(base, { assetsDoc: '- `data/`\n- `db/reference.sqlite`\n' });
  writeFileSync(join(dirty, 'server.mjs'), SERVER + '// edited\n');
  assert.match(deploy(dirty, up).reason, /REPO_UNCOMMITTED/);
});

test('the deploy-assets template lists what must be tracked outside git', () => {
  const t = readFileSync('.claude/tools/deploy-assets-template.md', 'utf8');
  for (const w of ['docs/deploy-assets.md', 'git 밖에서 따로 챙기는 파일', 'railway up --no-gitignore', 'data/', 'sqlite', '환경변수', '.railwayignore', '점검할 주소', '그 커밋을 배포']) assert.ok(t.includes(w), w);
  assert.ok(!/(sk-|AIza|ghp_)[A-Za-z0-9]{8}/.test(t));
});

// ── 배포 후 확인: 여러 주소 · 없는 주소 200 = 실패 ──
test('probe takes several addresses, labels them, and a leak on only one of them fails', async () => {
  const guarded = (req, res) => {
    if (req.url === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end(ROBOTS); }
    if (req.url.startsWith('/api/')) return json(res, 401, { error: 'login required' });
    res.writeHead(req.url === '/' ? 200 : 404, { 'content-type': 'text/html' }); res.end(req.url === '/' ? '<!doctype html>' : 'nf');
  };
  const leaky = (req, res) => {
    if (req.url === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end(ROBOTS); }
    if (req.url === '/api/state') return json(res, 200, { members: [1] });
    guarded(req, res);
  };
  const a = await serve(guarded), b = await serve(leaky);
  try {
    const both = await probe([a.base, b.base], { projectDir: project(APP_SRC) });
    assert.equal(both.fail.length, 1);
    assert.ok(both.fail[0].startsWith(`[${new URL(b.base).host}]`), both.fail[0]);
    assert.match(both.fail[0], /\/api\/state 가 로그인 없이/);
    assert.ok(both.ok.some((x) => x.startsWith(`[${new URL(a.base).host}]`)));
    const single = await probe(a.base, { projectDir: project(APP_SRC) });
    assert.deepEqual(single.fail, []);
    assert.ok(!single.ok.some((x) => x.startsWith('[')), 'single address output is unprefixed');
    // 한 주소가 죽어 있으면 그 주소만 실패
    const mixed = await probe([a.base, 'http://127.0.0.1:9'], { projectDir: project(APP_SRC) });
    assert.equal(mixed.fail.length, 1);
    assert.match(mixed.fail[0], /접속하지 못했습니다/);
  } finally { await a.close(); await b.close(); }
});

test('probe address list can come from the review doc; preview and railway default addresses are recognised', () => {
  const doc = ledger({}, ['/api/menu']) + '\n## 점검할 주소\n\n- https://app.example.kr\n- `https://my-app-production.up.railway.app`   # 기본 주소\n- https://my-app-pr-12.up.railway.app\n';
  assert.deepEqual(readProbeAddresses(project({ 'docs/exposure-review.md': doc })), ['https://app.example.kr', 'https://my-app-production.up.railway.app', 'https://my-app-pr-12.up.railway.app']);
  assert.deepEqual(readProbeAddresses(project()), []);
  assert.equal(addressKind('https://app.example.kr'), '');
  assert.match(addressKind('https://my-app-production.up.railway.app'), /up\.railway\.app/);
  assert.equal(addressKind('https://my-app-pr-12.up.railway.app'), 'preview');
  assert.equal(addressKind('https://deploy-preview-7--site.netlify.app'), 'preview');
});

test('probe CLI accepts several addresses and the review-doc list, and exits 2 on any failure', async () => {
  const bad = await serve((req, res) => { res.writeHead(req.url === '/robots.txt' ? 404 : 200, { 'content-type': 'text/html' }); res.end('<!doctype html>'); });
  const good = await serve((req, res) => {
    if (req.url === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end(ROBOTS); }
    res.writeHead(req.url === '/' ? 200 : 404, { 'content-type': 'text/html' }); res.end('x');
  });
  try {
    const dir = project({ 'docs/exposure-review.md': ledger() + '\n## 점검할 주소\n\n- ' + bad.base + '\n' });
    // 같은 프로세스의 서버가 응답해야 하므로 spawnSync(이벤트 루프를 막음)가 아니라 비동기로 실행한다
    const run = (...args) => new Promise((done) => {
      const p = spawn(process.execPath, [resolve('.claude/tools/exposure-probe.mjs'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      p.stdout.on('data', (c) => { stdout += c; });
      p.on('close', (status) => done({ status, stdout }));
    });
    const viaDoc = await run(good.base, '--project', dir);
    assert.equal(viaDoc.status, 2, 'the address from the doc was probed too');
    assert.match(viaDoc.stdout, new RegExp(`\\[실패\\] \\[${new URL(bad.base).host.replace('.', '\\.')}`));
    assert.match(viaDoc.stdout, /\[안내\].*up\.railway\.app/);
    assert.equal((await run('--project', dir)).status, 2, 'doc list alone is enough');
    const clean = await run(good.base, '--project', project());
    assert.equal(clean.status, 1, 'nothing failed; only the "no API route found" confirmation remains');
  } finally { await bad.close(); await good.close(); }
});
