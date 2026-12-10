// 공개 노출 점검 — 배포 전 보안 점검(guard-deploy.mjs)이 함께 돌린다. 하네스 자체 코드(편입 엔진 아님).
// 근거: 2026-12-09 학교 앱 사고. 크롤러가 공개 목록을 따라 GET만으로 유료 번역을 한 달간 일으켰고,
//       전수 조사에서 "화면은 로그인 뒤, API는 그대로 열림"인 주소가 7곳 나왔다.
// 여기서 보는 것은 파일만 보고 기계로 판정할 수 있는 것뿐이다:
//   차단: 웹 앱인데 robots.txt가 없음 / 유료 API를 부르는데 하루 상한 확인이 없음
//   확인: 없는 주소에도 첫 화면을 주는 구조, 확인표(docs/exposure-review.md)의 '아니요'·미응답
// 실제로 로그인 없이 자료가 나오는지는 배포 뒤 .claude/tools/exposure-probe.mjs가 주소를 직접 열어 확인한다.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const EXPOSURE_FILE = 'docs/exposure-review.md';

// 확인표 질문. 템플릿(.claude/tools/exposure-review-template.md)과 tests/exposure.test.mjs가 이 목록과 대조된다.
export const exposureQuestions = [
  ['robotsTxt', '검색·AI 수집 봇을 막는 robots.txt가 있나요?', '공개가 목적인 앱도 파일은 둔다(허용 범위를 적는다).'],
  ['apiNeedsLogin', '자료를 돌려주는 주소(API)가 화면과 별개로 로그인을 검사하나요?', '화면만 로그인 뒤에 두고 API는 열려 있는 경우가 가장 흔한 사고다.'],
  ['publicRoutesListed', '로그인 없이 열리는 주소를 아래 "공개 목록"에 전부 적었나요?', '적지 않은 주소가 로그인 없이 자료를 주면 배포 후 점검이 실패로 본다.'],
  ['listsBehindLogin', '목록·이력·검색 화면이 로그인 뒤에 있나요?', '추측하기 어려운 주소도 목록이 공개되면 전부 따라 들어온다.'],
  ['unknownPathNotFound', '없는 주소는 404로 답하나요?', '어떤 주소든 첫 화면을 200으로 주면 접속 기록에서 유출과 탐색을 구분할 수 없다.'],
  ['noCostOnGet', '주소를 여는 것(GET)만으로 유료 API나 무거운 변환이 시작되지 않나요?', '미리 만들어 두거나, 로그인한 사람의 버튼(POST)으로만 시작한다.'],
  ['paidApiCap', '유료 API마다 하루 호출 상한과 넘었을 때의 동작이 있나요?', '이름을 숨긴 수집기는 봇 차단으로 못 막는다. 상한이 마지막 안전판이다.'],
  ['heavyWorkLimited', '무거운 작업의 동시 처리 수와 대기 수에 상한이 있나요?', '없으면 요청이 몰릴 때 작업이 끝없이 쌓여 앱 전체가 멈춘다.'],
  ['failureRemembered', '실패한 결과도 잠시 기억해서 같은 요청을 곧바로 다시 돌리지 않나요?', '실패가 저장되지 않으면 방문마다 처음부터 다시 비용이 든다.'],
  ['usageAlert', '접속이나 호출이 평소의 몇 배가 되면 알림이 오나요?', '알림이 없으면 한 달 뒤 청구서로 알게 된다.'],
].map(([id, label, help]) => ({ id, label, help }));

const ANSWER = { '예': 'yes', '아니요': 'no', '아니오': 'no', '모름': 'unknown', '해당없음': 'na', yes: 'yes', no: 'no', unknown: 'unknown', na: 'na' };
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', '.svelte-kit', 'coverage', '.claude', '.dryforge', 'vendor', '.venv', 'venv', '__pycache__', 'target', '.cache', '.turbo']);
const NOT_APP_DIRS = /^(docs?|tests?|__tests__|e2e|examples?|fixtures|storybook|\.storybook|playwright-report|coverage)\//i;
const CODE = /\.(m?js|cjs|jsx|tsx?|py|java|kt|go|rb|php)$/i;
const MAX_FILE = 1.5 * 1024 * 1024;
const MAX_FILES = 6000;

const SERVER = /\b(createServer\s*\(|express\s*\(|fastify\s*\(|new\s+Hono\b|new\s+Elysia\b|\.listen\s*\(|FastAPI\s*\(|Flask\s*\(|SpringApplication\.run|http\.ListenAndServe|Bun\.serve\s*\()/;
const WEB_DEPS = /"(next|nuxt|vite|react-scripts|@sveltejs\/kit|astro|express|fastify|hono|koa|@remix-run\/[\w-]+)"\s*:/;
const PAID = [
  ['Google Gemini', /generativelanguage\.googleapis\.com|@google\/(generative-ai|genai)|aiplatform\.googleapis\.com/],
  ['OpenAI', /api\.openai\.com|from\s+['"]openai['"]|require\(\s*['"]openai['"]\s*\)|^\s*(import|from)\s+openai\b/m],
  ['Anthropic', /api\.anthropic\.com|@anthropic-ai\/sdk|^\s*(import|from)\s+anthropic\b/m],
  ['DeepL', /api(-free)?\.deepl\.com|deepl-node|^\s*import\s+deepl\b/m],
  ['기타 유료 AI API', /openrouter\.ai\/api|api\.x\.ai|api\.elevenlabs\.io|clovastudio|api\.upstage\.ai|api\.mistral\.ai|api\.perplexity\.ai/],
];
const CATCH_ALL = /\.(get|use|all)\(\s*['"`](\*|\/\*|\/\(\.\*\)|\/\{\*\w+\}|\/:\w+\(\.\*\))['"`]|historyApiFallback|try_files\s+\$uri[^;]*\/index\.html/;

function walk(root, skip) {
  const files = [];
  const stack = [''];
  while (stack.length && files.length < MAX_FILES) {
    const rel = stack.pop();
    let entries;
    try { entries = readdirSync(join(root, rel), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !skip(`${p}/`)) stack.push(p); continue; }
      if (e.isFile() && !skip(p)) files.push(p);
    }
  }
  return files;
}

export function readExposureAnswers(projectDir) {
  const p = join(projectDir, EXPOSURE_FILE);
  if (!existsSync(p)) return { answers: {}, publicRoutes: [], present: false };
  const answers = {};
  const publicRoutes = [];
  for (const raw of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('|')) {
      const cells = line.replace(/^\||\|$/g, '').split('|').map((c) => c.replace(/[`*]/g, '').trim());
      if (!/^[a-zA-Z]+$/.test(cells[0] ?? '') || cells[0] === '항목') continue;
      const a = ANSWER[(cells[2] ?? '').replace(/\s+/g, '')];
      if (a) answers[cells[0]] = a;
    } else {
      const m = line.match(/^[-*]\s+`?(\/[^\s`#]*)`?/);
      if (m) publicRoutes.push(m[1]);
    }
  }
  return { answers, publicRoutes, present: true };
}

/**
 * @returns {{ webApp: boolean, deny: string[], details: object[], note: string }}
 * details: { id, severity: 'high'|'review', where, title, remediation, hard }
 */
export function checkExposure(projectDir, { skip = () => false } = {}) {
  const files = walk(projectDir, skip);
  const appFiles = files.filter((f) => !NOT_APP_DIRS.test(f));
  let webApp = appFiles.some((f) => /\.html?$/i.test(f));
  let hasRobots = files.some((f) => /(^|\/)robots\.txt$/i.test(f) || /(^|\/)app\/robots\.(ts|js|mjs)$/.test(f));
  let catchAll = null;
  const paid = new Map();

  for (const f of appFiles) {
    const isPkg = /(^|\/)package\.json$/.test(f);
    if (!CODE.test(f) && !isPkg && !/\.(conf|toml)$/i.test(f)) continue;
    let text;
    try { if (statSync(join(projectDir, f)).size > MAX_FILE) continue; text = readFileSync(join(projectDir, f), 'utf8'); } catch { continue; }
    if (isPkg) { if (WEB_DEPS.test(text)) webApp = true; }
    else if (SERVER.test(text)) webApp = true;
    if (!hasRobots && /\/robots\.txt/.test(text)) hasRobots = true;
    const lineOf = (re) => { const i = text.search(re); return i < 0 ? 0 : text.slice(0, i).split('\n').length; };
    if (!catchAll && !isPkg && CATCH_ALL.test(text)) catchAll = `${f}:${lineOf(CATCH_ALL)}`;
    if (!isPkg) for (const [name, re] of PAID) if (!paid.has(name) && re.test(text)) paid.set(name, `${f}:${lineOf(re)}`);
  }

  const { answers, present } = readExposureAnswers(projectDir);
  const answer = (id) => answers[id] ?? 'unknown';
  const details = [];
  const add = (id, severity, where, title, remediation, hard = false) => details.push({ id, severity, where, title, remediation, hard });

  if (webApp && !hasRobots) {
    add('EXPOSURE_NO_ROBOTS', 'high', '(프로젝트 전체)', '웹 앱인데 robots.txt가 없습니다',
      '공개 폴더(public/ 등)에 robots.txt를 만드세요. 기본은 전체 차단 두 줄입니다: "User-agent: *" / "Disallow: /". 검색에 나와야 하는 공개 사이트만 허용 범위를 적습니다. 이름을 숨긴 수집기는 이 파일로 못 막으므로 로그인·호출 상한을 대신하지 않습니다.', true);
  }
  if (paid.size > 0 && !['yes', 'na'].includes(answer('paidApiCap'))) {
    const [name, where] = [...paid][0];
    add('EXPOSURE_PAID_API_NO_CAP', 'high', where, `유료 API(${[...paid.keys()].join(', ')})를 부르는데 하루 호출 상한 확인이 없습니다`,
      `호출 수를 세어 하루 상한을 넘으면 멈추고 안내하는 코드를 넣은 뒤, ${EXPOSURE_FILE}의 paidApiCap을 '예'로 적고 근거(상한 값·코드 위치·시험)를 남기세요. 이 코드가 배포되지 않는 도구라면 '해당없음'과 사유를 적습니다. 처음 찾은 곳: ${name} — ${where}`, true);
  }
  if (webApp && catchAll && answer('unknownPathNotFound') !== 'yes') {
    add('EXPOSURE_CATCH_ALL', 'review', catchAll, '없는 주소에도 첫 화면을 200으로 돌려줄 수 있는 구조입니다',
      '/api/ 아래, 점(.)으로 시작하는 경로(.env·.git), 확장자가 있는 경로는 첫 화면 대신 404로 답하게 하세요. 그래야 접속 기록에서 실제 유출과 탐색을 구분할 수 있습니다.');
  }
  if (webApp && present) {
    for (const q of exposureQuestions) {
      if (answer(q.id) !== 'no') continue;
      if (q.id === 'paidApiCap' && paid.size > 0) continue; // 위에서 차단으로 다뤘다
      if (q.id === 'robotsTxt' && !hasRobots) continue;
      add(`EXPOSURE_${q.id}`, 'high', `(${EXPOSURE_FILE})`, `공개 노출 확인표: "${q.label}" → 아니요`, q.help);
    }
  }
  const missing = webApp ? exposureQuestions.filter((q) => answer(q.id) === 'unknown').length : 0;
  const note = !webApp ? '' : !present ? ` · 공개 노출 확인표(${EXPOSURE_FILE}) 없음` : missing ? ` · 공개 노출 확인표 미응답 ${missing}개` : '';
  return { webApp, deny: details.filter((d) => d.hard).map((d) => `${d.id} — ${d.where}: ${d.title}`), details, note };
}
