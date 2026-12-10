#!/usr/bin/env node
// 배포 후 공개 노출 확인 — 실제 주소를 "로그인하지 않은 남"의 눈으로 열어 본다.
// 정적 검사는 "권한 코드를 넣었다"까지만 본다. 이 도구는 "실제로 막혔다"를 본다.
// (2026-12 학교 앱 전수 조사에서 나온 열린 주소 7곳은 모두 화면은 로그인 뒤, API는 그대로 열린 형태였다.)
//
// 사용:  node .claude/tools/exposure-probe.mjs https://내앱주소 [https://다른주소 ...] [--project <폴더>] [--route /api/x]... [--public-site]
//   주소는 여러 개를 줄 수 있다. 커스텀 도메인만 막고 *.up.railway.app 기본 주소나 preview(PR) 주소는 열려 있는 경우가 있어서,
//   운영에 걸린 주소를 전부 넣는다. docs/exposure-review.md 의 "점검할 주소" 목록에 적어 두면 인자 없이도 함께 점검한다.
//   --project      API 주소를 찾을 소스 폴더 (기본: 현재 폴더)
//   --route        소스에서 못 찾는 주소를 직접 추가
//   --public-site  검색에 나와야 하는 공개 사이트 (robots.txt가 전체 차단이 아니어도 실패로 보지 않음)
// 종료코드: 2 = 실패(고쳐야 함) · 1 = 확인 필요 · 0 = 이번에 본 범위에서 문제 없음
// 보내는 요청은 GET뿐이고, 쿠키·로그인 정보 없이 보낸다. 응답 내용은 출력하지 않는다(상태·크기·최상위 키 이름만).
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', 'coverage', '.claude', '.dryforge', 'vendor', '.venv', 'venv', '__pycache__', 'target', 'tests', 'test', '__tests__', 'docs']);
const CODE = /\.(m?js|cjs|jsx|tsx?|py|java|kt|go|rb|php|html?)$/i;
const ROUTE = /['"`](\/[\w\-./]*api\/[\w\-./:[\]]*)/g;
const SENSITIVE = ['/.env', '/.env.production', '/.git/config', '/.git/HEAD'];
const UA = 'harness-exposure-probe/1.0';

export function discoverRoutes(projectDir, limit = 80) {
  const found = new Set();
  const stack = [''];
  let seen = 0;
  while (stack.length && seen < 5000) {
    const rel = stack.pop();
    let entries;
    try { entries = readdirSync(join(projectDir, rel), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) stack.push(p); continue; }
      if (!e.isFile() || !CODE.test(e.name)) continue;
      seen += 1;
      let text;
      try { if (statSync(join(projectDir, p)).size > 1.5 * 1024 * 1024) continue; text = readFileSync(join(projectDir, p), 'utf8'); } catch { continue; }
      for (const m of text.matchAll(ROUTE)) {
        // :id · [id] 같은 자리표시자는 1로 채운다. 막혀 있어야 할 주소는 어떤 값이든 401이어야 한다.
        const route = m[1].replace(/:\w+/g, '1').replace(/\[\w+\]/g, '1').replace(/\/+$/, '');
        if (route.length > 1 && !route.includes('..')) found.add(route);
      }
    }
  }
  return [...found].sort().slice(0, limit);
}

export function readPublicRoutes(projectDir) {
  const p = join(projectDir, 'docs/exposure-review.md');
  if (!existsSync(p)) return [];
  const out = [];
  for (const raw of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = raw.trim().match(/^[-*]\s+`?(\/[^\s`#]*)`?/);
    if (m) out.push(m[1]);
  }
  return out;
}

// 확인표의 "점검할 주소" 목록: "- https://..." 줄. 커스텀 도메인·*.up.railway.app·preview 주소를 적어 둔다.
export function readProbeAddresses(projectDir) {
  const p = join(projectDir, 'docs/exposure-review.md');
  if (!existsSync(p)) return [];
  const out = [];
  for (const raw of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = raw.trim().match(/^[-*]\s+`?(https?:\/\/[^\s`#]+)`?/i);
    if (m) out.push(m[1]);
  }
  return out;
}

export function addressKind(base) {
  let host = '';
  try { host = new URL(base).hostname.toLowerCase(); } catch { return ''; }
  if (/(^|[-.])(pr-\d+|preview|deploy-preview-\d+)([-.]|$)|-git-[\w-]+\.vercel\.app$|^[\w-]+-[a-z0-9]{7,}-[\w-]+\.vercel\.app$/.test(host)) return 'preview';
  if (host.endsWith('.up.railway.app')) return '기본 주소(*.up.railway.app)';
  return '';
}

export function isPublic(route, publicRoutes) {
  return publicRoutes.some((p) => (p.endsWith('*') ? route.startsWith(p.slice(0, -1)) : route === p || route === `${p}/`));
}

const isHtml = (type, body) => /html/i.test(type || '') || /^\s*(<!doctype|<html|<head)/i.test(body.slice(0, 300));

export function looksLeaked(path, { status, type, body }) {
  if (status !== 200 || isHtml(type, body)) return false;
  if (/\.env(\.[\w.-]+)?$/.test(path)) return /^\s*(export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*\S/m.test(body);
  if (path.endsWith('.git/config')) return /\[core\]/i.test(body);
  if (path.endsWith('.git/HEAD')) return /^ref:\s*refs\//m.test(body) || /^[0-9a-f]{40}\s*$/m.test(body);
  return false;
}

// 로그인 없이 "자료"가 나왔는지: 200이고 HTML이 아니며 비어 있지 않은 JSON
export function looksLikeData({ status, type, body }) {
  if (status !== 200 || isHtml(type, body)) return null;
  const t = body.trim();
  if (!/json/i.test(type || '') && !/^[[{]/.test(t)) return null;
  let v;
  try { v = JSON.parse(t); } catch { return null; }
  if (v === null || typeof v !== 'object') return null;
  const keys = Array.isArray(v) ? (v.length ? ['(배열 ' + v.length + '개)'] : []) : Object.keys(v);
  if (keys.length === 0) return null;
  // 상태 확인 응답({ok:true}, {status:"ok"})은 자료가 아니다
  if (!Array.isArray(v) && keys.length <= 3 && keys.every((k) => /^(ok|status|healthy?|uptime|version|time|timestamp|message|role)$/i.test(k)) && t.length < 200) return null;
  return keys.slice(0, 8);
}

async function get(base, path, fetchImpl) {
  try {
    const res = await fetchImpl(new URL(path, base), { redirect: 'manual', headers: { 'user-agent': UA, accept: '*/*' }, signal: AbortSignal.timeout(10_000) });
    const body = res.status === 200 ? (await res.text()).slice(0, 200_000) : '';
    return { status: res.status, type: res.headers.get('content-type') || '', body };
  } catch (e) {
    return { status: 0, type: '', body: '', error: e.message };
  }
}

// 여러 주소를 차례로 점검한다. 주소가 둘 이상이면 각 결과 앞에 어느 주소인지 붙인다.
export async function probe(bases, opts = {}) {
  const list = [...new Set((Array.isArray(bases) ? bases : [bases]).map((b) => { try { return new URL(b).origin; } catch { return b; } }))];
  if (list.length <= 1) return probeOne(list[0], opts);
  const total = { fail: [], warn: [], ok: [], checked: 0 };
  for (const b of list) {
    const r = await probeOne(b, opts);
    const kind = addressKind(b);
    const tag = `[${new URL(b).host}${kind ? ` · ${kind}` : ''}]`;
    for (const k of ['fail', 'warn', 'ok']) total[k].push(...r[k].map((x) => `${tag} ${x}`));
    total.checked += r.checked;
  }
  return total;
}

async function probeOne(base, { projectDir = process.cwd(), routes = [], publicSite = false, fetchImpl = fetch } = {}) {
  const fail = [], warn = [], ok = [];
  const home = await get(base, '/', fetchImpl);
  if (home.status === 0) return { fail: [`주소에 접속하지 못했습니다(${home.error}) — 확인하지 못한 것은 통과가 아닙니다.`], warn, ok, checked: 0 };

  const robots = await get(base, '/robots.txt', fetchImpl);
  if (robots.status !== 200 || isHtml(robots.type, robots.body) || !/user-agent/i.test(robots.body)) fail.push('/robots.txt 가 없습니다 (규칙을 지키는 봇조차 막을 수 없습니다).');
  else if (!/^\s*disallow\s*:\s*\S/im.test(robots.body)) fail.push('/robots.txt 에 Disallow 규칙이 없습니다 (파일만 있고 아무것도 막지 않습니다).');
  else if (!/^\s*disallow:\s*\/\s*$/im.test(robots.body) && !publicSite) warn.push('/robots.txt 가 전체 차단(Disallow: /)이 아닙니다. 검색에 나와야 하는 공개 사이트면 --public-site 로 다시 실행하세요.');
  else ok.push('/robots.txt 있음');

  for (const p of SENSITIVE) {
    const r = await get(base, p, fetchImpl);
    if (looksLeaked(p, r)) fail.push(`${p} 가 로그인 없이 열립니다 — 즉시 내리고, 안에 든 비밀번호·키를 모두 새로 발급하세요.`);
  }
  if (!fail.some((x) => x.startsWith('/.'))) ok.push('.env · .git 이 밖에서 열리지 않음');

  const ghost = await get(base, `/__probe-${randomBytes(6).toString('hex')}`, fetchImpl);
  if (ghost.status === 200) fail.push('없는 주소에도 200으로 답합니다. 404로 답해야 접속 기록에서 유출과 탐색을 구분할 수 있고, 어떤 주소를 열어도 첫 화면이 나오면 수집기가 끝없이 따라 들어옵니다.');
  else ok.push(`없는 주소 → ${ghost.status}`);

  const publicRoutes = readPublicRoutes(projectDir);
  const all = [...new Set([...discoverRoutes(projectDir), ...routes])];
  let open = 0;
  for (const route of all) {
    const r = await get(base, route, fetchImpl);
    const keys = looksLikeData(r);
    if (!keys) continue;
    if (isPublic(route, publicRoutes)) { ok.push(`${route} 공개(목록에 있음)`); continue; }
    open += 1;
    fail.push(`${route} 가 로그인 없이 자료를 돌려줍니다 (${r.body.length.toLocaleString('ko-KR')}바이트, 키: ${keys.join(', ')}). 서버에서 로그인을 검사하게 하거나, 공개가 맞다면 docs/exposure-review.md 공개 목록에 적으세요.`);
  }
  if (all.length === 0) warn.push('소스에서 API 주소를 찾지 못했습니다. --route 로 자료 주소를 직접 넣어 확인하세요 — 확인하지 못한 것은 통과가 아닙니다.');
  else if (open === 0) ok.push(`API 주소 ${all.length}개: 로그인 없이 자료가 나오는 곳 없음`);
  return { fail, warn, ok, checked: all.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const take = (flag) => args.flatMap((a, i) => (a === flag && args[i + 1] ? [args[i + 1]] : []));
  const projectDir = take('--project')[0] || process.cwd();
  const bases = [...new Set([...args.filter((a) => /^https?:\/\//i.test(a)), ...readProbeAddresses(projectDir)])];
  if (!bases.length) { console.error('사용: node .claude/tools/exposure-probe.mjs https://내앱주소 [https://다른주소 ...] [--project <폴더>] [--route /api/x]... [--public-site]'); process.exit(2); }
  const r = await probe(bases, { projectDir, routes: take('--route'), publicSite: args.includes('--public-site') });
  for (const x of r.fail) console.log(`[실패] ${x}`);
  for (const x of r.warn) console.log(`[확인] ${x}`);
  for (const x of r.ok) console.log(`[정상] ${x}`);
  if (!bases.some((b) => addressKind(b))) console.log('[안내] 점검한 주소 중에 *.up.railway.app 기본 주소나 preview(PR) 주소가 없습니다. 커스텀 도메인만 막혀 있고 이쪽이 열려 있는 경우가 있으니, 운영에 걸린 주소를 전부 넣었는지 확인하세요(docs/exposure-review.md "점검할 주소").');
  console.log('본 범위: 로그인하지 않은 GET 요청뿐입니다. 다른 계정으로 남의 자료가 열리는지, POST·삭제가 막혀 있는지는 직접 시험해야 합니다.');
  process.exit(r.fail.length ? 2 : r.warn.length ? 1 : 0);
}
