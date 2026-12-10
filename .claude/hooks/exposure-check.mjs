// 공개 노출 점검 — 배포 전 보안 점검(guard-deploy.mjs)이 함께 돌린다. 하네스 자체 코드(편입 엔진 아님).
// 근거: 2026-12-09 학교 앱 사고. 크롤러가 공개 목록을 따라 GET만으로 유료 번역을 한 달간 일으켰고,
//       전수 조사에서 "화면은 로그인 뒤, API는 그대로 열림"인 주소가 7곳 나왔다.
// 여기서 보는 것은 파일만 보고 기계로 판정할 수 있는 것뿐이다:
//   차단: 웹 앱인데 robots.txt가 없음 / 웹 앱인데 확인표(docs/exposure-review.md)가 없음 / 유료 API를 부르는데 하루 상한 확인이 없음 /
//         비밀 성격 환경변수의 코드 속 대체값(process.env.ADMIN_PIN || "0143") / 환경변수 통째 출력(console.log(process.env))
//   확인: 없는 주소에도 첫 화면을 주는 구조, Node 버전 미고정, 개발용 패키지가 운영 의존성·운영 설치(Dockerfile·railway·nixpacks·빌드 스크립트)에 섞임,
//         확인표의 '아니요'·미응답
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
  ['railwayDomainCovered', 'Railway가 만든 기본 주소(*.up.railway.app)는 커스텀 도메인으로 넘겨 주거나(리디렉션) 커스텀 도메인과 똑같이 로그인·차단이 걸려 있나요?', '커스텀 도메인만 막고 기본 주소는 그대로 열린 경우가 있다. 기본 주소를 아래 "점검할 주소"에 넣어 exposure-probe로 확인한다. 쓰지 않는 기본 주소는 Railway 설정에서 지운다. 커스텀 도메인이 없으면 해당없음.'],
  ['previewNotDemo', 'preview·staging(시험용) 서비스가 실제 자료를 든 채 데모 모드나 로그인 없는 모드로 열려 있지 않나요?', '시험용 주소도 인터넷에 열려 있다. 실제 학생·교직원 자료가 있으면 운영과 같은 로그인을 걸고, 데모·로그인 생략 모드는 가짜 자료로만 쓴다. 시험용 서비스가 없으면 해당없음.'],
  ['schoolWatchRegistered', '비정상 접근 알림 서비스(school-watch)에 이 앱의 주소가 등록돼 있나요?', '등록하지 않은 앱은 몰림·로그인 뚫기가 생겨도 메일이 오지 않는다. 근거 칸에 확인한 날짜를 적는다.'],
  ['ownerNamed', '이 앱을 맡아 관리하는 담당자(직책·부서)가 정해져 있나요?', '담당자가 없으면 알림이 와도 아무도 움직이지 않는다. 근거 칸에 직책·부서를 적는다(실명·연락처는 적지 않는다).'],
  ['usageRecheck', '배포 약 50일 뒤에 사용량·접속 기록을 다시 점검할 날짜를 정했나요?', '한 번 점검하고 잊힌 앱이 몇 주 뒤 사고로 드러난다. 그때 쓰이지 않는 앱은 내리고, 저장된 개인정보는 파기할지 보관할지 정해 기록한다. 근거 칸에 점검 예정일을 적는다.'],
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
// ── 비밀 성격 환경변수의 코드 속 대체값: process.env.ADMIN_PIN || "0143" (사고 조사에서 실제로 나온 형태) ──
// 이름이 비밀 성격(PIN·PASSWORD·SECRET·TOKEN·KEY 등)일 때만 본다. PORT·HOST·NODE_ENV 같은 값은 대체값이 정상이다.
const SECRET_NAME = /(^|_)(PIN|PASS|PWD|PASSWD|PASSWORD|PASSCODE|SECRET|SECRETS|TOKEN|KEY|APIKEY|CREDENTIALS?|SALT)(_|$)|PASSWORD|PASSPHRASE|SECRET|TOKEN|APIKEY|PRIVATEKEY/;
const NOT_SECRET_NAME = /(^|_)(PUBLIC|PUBLISHABLE|ANON|PATH|FILE|DIR|NAME|HEADER|COOKIE|TTL|EXPIRES?|EXPIRY|MS|SEC|SECONDS|MINUTES|HOURS|DAYS|LENGTH|LEN|MAX|MIN|LIMIT|ATTEMPTS|TRIES|COUNT|ROUNDS|BYTES|SIZE|URL|URI|ENABLED|REQUIRED|MODE|TYPE|PREFIX|SUFFIX|FIELD|ID)(_|$)/;
export const isSecretName = (raw) => {
  const n = String(raw).replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[.-]/g, '_').toUpperCase();
  return SECRET_NAME.test(n) && !NOT_SECRET_NAME.test(n);
};
const LIT = /(?:"[^"\n]+"|'[^'\n]+'|`[^`$\n]+`|\d{3,})/.source;
const JS_ENV = /(?:process\.env|import\.meta\.env)(?:\.(\w+)|\[\s*['"`](\w+)['"`]\s*\])/.source;
const ENV_REF = new RegExp(JS_ENV, 'g');
const FALLBACK_JS = new RegExp(String.raw`${JS_ENV}(?:\s*(?:\|\||\?\?)\s*${JS_ENV})*\s*(?:\|\||\?\?)=?\s*${LIT}`, 'g');
const FALLBACK_OTHER = [
  new RegExp(String.raw`Deno\.env\.get\(\s*['"](\w+)['"]\s*\)\s*(?:\|\||\?\?)\s*${LIT}`, 'g'),
  new RegExp(String.raw`os\.(?:environ\.(?:get|setdefault)|getenv)\(\s*['"](\w+)['"]\s*(?:,\s*${LIT}\s*\)|\)\s*or\s+${LIT})`, 'g'),
  new RegExp(String.raw`getOrDefault\(\s*"(\w+)"\s*,\s*${LIT}`, 'g'),
];
const SPRING_DEFAULT = /\$\{([\w.-]+):([^}\s]+)\}/g; // @Value("${admin.pin:0143}") — java·kt만
const DESTRUCTURE = /\{([^{}]*)\}\s*=\s*(?:process\.env|import\.meta\.env)\b/g;
const MEMBER_DEFAULT = new RegExp(String.raw`(\w+)\s*(?::\s*\w+\s*)?=\s*${LIT}`, 'g');
const COMMENT_LINE = /^\s*(\/\/|#|\*|\/\*)/;

export function findSecretFallbacks(text, { spring = false } = {}) {
  const hits = [];
  const push = (name, index) => { if (name && isSecretName(name)) hits.push({ name: String(name), index }); };
  for (const m of text.matchAll(FALLBACK_JS)) for (const n of m[0].matchAll(ENV_REF)) push(n[1] ?? n[2], m.index);
  for (const re of FALLBACK_OTHER) for (const m of text.matchAll(re)) push(m[1], m.index);
  if (spring) for (const m of text.matchAll(SPRING_DEFAULT)) push(m[1], m.index);
  for (const m of text.matchAll(DESTRUCTURE)) for (const d of m[1].matchAll(MEMBER_DEFAULT)) push(d[1], m.index + m[0].indexOf(d[0]));
  return hits.filter((h) => {
    const start = text.lastIndexOf('\n', h.index - 1) + 1;
    return !COMMENT_LINE.test(text.slice(start, text.indexOf('\n', h.index) < 0 ? undefined : text.indexOf('\n', h.index)));
  });
}

// ── 환경변수 통째 출력: 로그·응답에 모든 비밀이 한꺼번에 실린다 ──
const ENV_DUMP = [
  // 로그 호출 인자 어디에든 환경변수 객체 통째(process.env 뒤에 .NAME·[NAME]이 없는 것): console.log(process.env), logger.info({ env: process.env }), console.log({ ...process.env })
  // Object.keys(process.env)는 이름만이라 제외
  /\b(?:console|logger|log)\.\w+\([^\n;]*?(?<!Object\.keys\(\s*)(?<![\w$])(?<![\w$)\]]\.)(?:process\.env|import\.meta\.env)(?![\w$]|\s*(?:\.|\[|\?\.))/,
  // 어디서든 직렬화: JSON.stringify(process.env) · util.inspect(process.env) · json.dumps(os.environ)
  /\b(?:JSON\.stringify|util\.inspect)\(\s*(?:\{\s*\.\.\.\s*)?(?:process\.env|import\.meta\.env)\s*[,)}]/,
  /\bjson\.dumps\(\s*(?:dict\(\s*)?os\.environ\s*[,)]/,
  /\b(?:res|response|reply|ctx)\.(?:json|send|end|body)\s*[(=]\s*(?:JSON\.stringify\(\s*)?(?:\{\s*\.\.\.\s*)?process\.env\b/,
  /\bprint\(\s*(?:dict\(\s*)?os\.environ\s*[,)]/,
  /\b(?:logging|logger)\.\w+\(\s*(?:['"][^'"]*['"]\s*,\s*)?(?:dict\(\s*)?os\.environ\s*[,)]/,
  /System\.out\.print(?:ln)?\(\s*System\.getenv\(\s*\)/,
];

// ── 운영 설치가 개발용 패키지까지 까는 경우: Dockerfile(마지막 단계) · railway.json/toml · nixpacks.toml · package.json 빌드 스크립트 ──
const BUILD_CFG = /(^|\/)(railway\.json|railway\.toml|nixpacks\.toml|railpack\.json)$/i;
const INSTALL_CMD = /\b(?:npm\s+(?:ci|install|i)\b|pnpm\s+(?:i|install)\b|yarn(?:\s+install)?(?=\s*(?:$|&&|;|\||["'`\],]|--)))[^\n"'`&;|]*/gm;
const PROD_ONLY = /--omit[= ]dev|--production\b|--prod\b|--only[= ]prod(uction)?\b/;
const PROD_ENV = /NODE_ENV["']?\s*[=:]?\s*["']?production\b|\b(?:npm|pnpm)\s+prune\b/;
export const devInstalls = (text) => (PROD_ENV.test(text) ? [] : [...text.matchAll(INSTALL_CMD)].map((m) => m[0].trim()).filter((c) => !PROD_ONLY.test(c) && !/\s(-g|--global)\b/.test(c)));
const BUILD_SCRIPTS = ['build', 'start', 'prestart', 'postbuild', 'heroku-postbuild', 'railway:build'];

// ── 개발용 패키지가 운영 의존성(dependencies)에 섞인 경우 ──
const DEV_ONLY_DEP = /^(nodemon|eslint(-[\w-]+)?|@eslint\/[\w-]+|prettier|jest|ts-jest|babel-jest|vitest|mocha|chai|supertest|@playwright\/test|playwright|cypress|ts-node-dev|husky|lint-staged|nyc|c8|storybook|@storybook\/[\w-]+|@testing-library\/[\w-]+|@types\/[\w.-]+)$/;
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
  const fallbacks = [];
  const envDumps = [];
  const pkgs = [];
  const dockerfiles = [];
  const buildCfgs = [];
  const readText = (f) => { try { return statSync(join(projectDir, f)).size > MAX_FILE ? null : readFileSync(join(projectDir, f), 'utf8'); } catch { return null; } };

  for (const f of appFiles) {
    const isPkg = /(^|\/)package\.json$/.test(f);
    const isDocker = /(^|\/)Dockerfile(\.[\w-]+)?$/.test(f);
    const isBuildCfg = BUILD_CFG.test(f);
    if (!CODE.test(f) && !isPkg && !isDocker && !isBuildCfg && !/\.(conf|toml)$/i.test(f)) continue;
    const text = readText(f);
    if (text === null) continue;
    if (isDocker) { dockerfiles.push({ f, text }); continue; }
    if (isBuildCfg) buildCfgs.push({ f, text });
    if (!hasRobots && /\/robots\.txt/.test(text)) hasRobots = true;
    if (isPkg) { if (WEB_DEPS.test(text)) webApp = true; pkgs.push({ f, text }); continue; }
    if (SERVER.test(text)) webApp = true;
    const lineAt = (i) => text.slice(0, i).split('\n').length;
    const lineOf = (re) => { const i = text.search(re); return i < 0 ? 0 : lineAt(i); };
    if (!catchAll && CATCH_ALL.test(text)) catchAll = `${f}:${lineOf(CATCH_ALL)}`;
    for (const [name, re] of PAID) if (!paid.has(name) && re.test(text)) paid.set(name, `${f}:${lineOf(re)}`);
    if (CODE.test(f)) {
      for (const h of findSecretFallbacks(text, { spring: /\.(java|kt)$/i.test(f) })) fallbacks.push({ name: h.name, where: `${f}:${lineAt(h.index)}` });
      for (const re of ENV_DUMP) { const m = re.exec(text); if (m) { envDumps.push(`${f}:${lineAt(m.index)}`); break; } }
    }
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
  for (const h of fallbacks.slice(0, 10)) {
    add('EXPOSURE_SECRET_FALLBACK', 'high', h.where, `비밀 성격 환경변수 ${h.name}에 코드 속 대체값이 있습니다 — 대체 비밀값 금지, 값이 없으면 서버가 시작을 거부하게(fail closed) 하세요 (값은 출력하지 않음)`,
      `환경변수가 없으면 대체값으로 돌아가므로, 설정이 빠진 배포는 누구나 아는 값으로 열립니다. 대체값을 지우고 값이 없으면 서버가 시작하지 않게 하세요(오류를 내고 종료). 학교 앱은 PIN·별도 비밀번호를 쓰지 않고 교직원 포털 구글 로그인(createPortalGuard)을 씁니다 — auth-basics 스킬. 이미 배포된 적이 있는 값이면 사용 중인 곳을 모두 교체하세요.`, true);
  }
  if (fallbacks.length > 10) add('EXPOSURE_SECRET_FALLBACK', 'high', '(프로젝트 전체)', `비밀 성격 환경변수 대체값이 ${fallbacks.length - 10}곳 더 있습니다`, '--check 출력의 처음 10곳을 고친 뒤 다시 실행하세요.', true);
  for (const where of envDumps.slice(0, 5)) {
    add('EXPOSURE_ENV_DUMP', 'high', where, '환경변수 전체를 로그·응답으로 내보내는 코드입니다',
      '환경변수에는 모든 비밀값이 들어 있어 한 번 출력되면 로그·화면·응답으로 새어 나갑니다. 필요한 변수 하나만, 값이 아니라 "설정됨/안 됨"이나 길이만 출력하세요.', true);
  }
  if (webApp && catchAll && answer('unknownPathNotFound') !== 'yes') {
    add('EXPOSURE_CATCH_ALL', 'review', catchAll, '없는 주소에도 첫 화면을 200으로 돌려줄 수 있는 구조입니다',
      '/api/ 아래, 점(.)으로 시작하는 경로(.env·.git), 확장자가 있는 경로는 첫 화면 대신 404로 답하게 하세요. 그래야 접속 기록에서 실제 유출과 탐색을 구분할 수 있습니다.');
  }
  // Node 버전 고정·운영 설치의 개발용 패키지 — 웹 앱(배포되는 서버)일 때만, 확인(confirm)으로 묻는다(빌드 도구가 devDependencies에 있어야 하는 정상 구조도 있어 차단하지 않는다)
  const DEV_INSTALL_FIX = '운영 설치는 개발용 패키지를 빼고 하세요: npm ci --omit=dev (또는 NODE_ENV=production). 빌드에 개발용 패키지가 필요하면 빌드 뒤 npm prune --omit=dev를 하거나 Dockerfile의 빌드 단계와 실행 단계를 나누세요. 운영 서버에 불필요한 코드가 많을수록 공격 면이 넓어집니다.';
  for (const { f, text } of webApp ? pkgs : []) {
    let pkg;
    try { pkg = JSON.parse(text); } catch { continue; }
    if (!pkg?.scripts?.start && !WEB_DEPS.test(text)) continue;
    const dir = f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '';
    const engine = String(pkg.engines?.node ?? pkg.volta?.node ?? '');
    const pinFile = ['.nvmrc', '.node-version', '.tool-versions'].some((n) => existsSync(join(projectDir, dir, n)) || existsSync(join(projectDir, n)));
    const loose = /^\s*(>=?|\*|latest|x\b)/i.test(engine) && !/</.test(engine);
    if (!pinFile && (!engine || loose)) {
      add('EXPOSURE_NODE_UNPINNED', 'review', f, engine ? `Node 버전이 범위로만 적혀 있습니다 (${engine})` : 'Node 버전이 고정돼 있지 않습니다 (engines.node·.nvmrc·.node-version 없음)',
        '배포 플랫폼이 알아서 고른 최신 Node로 바뀌면 어제 되던 앱이 오늘 멈출 수 있습니다. package.json에 "engines": { "node": "22.x" }를 적거나 .nvmrc에 주 버전 하나(예: 22)를 적으세요.');
    }
    const dev = Object.keys(pkg.dependencies ?? {}).filter((n) => DEV_ONLY_DEP.test(n));
    if (dev.length) {
      add('EXPOSURE_DEV_DEPS_IN_PROD', 'review', f, `개발·시험용 패키지가 운영 의존성(dependencies)에 들어 있습니다: ${dev.slice(0, 6).join(', ')}${dev.length > 6 ? ' 외' : ''}`,
        '시험·검사용 도구는 devDependencies로 옮기고 운영 설치는 개발용을 빼고(npm ci --omit=dev) 하세요. 운영 서버에 불필요한 코드가 많을수록 공격 면이 넓어집니다.');
    }
    const scripts = BUILD_SCRIPTS.filter((s) => typeof pkg.scripts?.[s] === 'string' && devInstalls(pkg.scripts[s]).length);
    if (scripts.length) {
      add('EXPOSURE_DEV_DEPS_IN_BUILD', 'review', f, `package.json 스크립트(${scripts.join(', ')})가 개발용 패키지까지 설치합니다`, DEV_INSTALL_FIX);
    }
  }
  for (const { f, text } of webApp ? dockerfiles : []) {
    // 실행 이미지 = 마지막 FROM 단계. 앞 단계(빌드 단계)의 설치는 이미지에 남지 않는다.
    const starts = [...text.matchAll(/^\s*FROM\s/gim)].map((m) => m.index);
    const last = starts.length ? text.slice(starts[starts.length - 1]) : text;
    if (devInstalls(last).length && !PROD_ENV.test(text)) {
      add('EXPOSURE_DEV_DEPS_IN_IMAGE', 'review', f, 'Dockerfile의 실행 단계가 개발용 패키지까지 설치합니다 (--omit=dev 없음)', DEV_INSTALL_FIX);
    }
  }
  for (const { f, text } of webApp ? buildCfgs : []) {
    const cmds = devInstalls(text);
    if (cmds.length) {
      add('EXPOSURE_DEV_DEPS_IN_BUILD', 'review', f, `배포 설정의 설치 명령이 개발용 패키지까지 설치합니다 (${cmds[0].slice(0, 60)})`, DEV_INSTALL_FIX);
    }
  }
  if (webApp && !present) {
    add('EXPOSURE_NO_REVIEW', 'high', `(${EXPOSURE_FILE})`, '웹 앱인데 공개 노출 확인표(docs/exposure-review.md)가 없습니다',
      `템플릿 .claude/tools/exposure-review-template.md를 ${EXPOSURE_FILE}로 복사하고 문항에 답하세요. 확인하지 못한 것은 '모름'으로 둡니다(추측으로 '예'를 적지 않습니다 — '모름'은 배포를 막지 않고 확인 창에 뜹니다). 로그인 없이 열리는 주소는 "공개 목록"에, 운영 주소(커스텀 도메인·*.up.railway.app·preview)는 "점검할 주소"에 적습니다.`, true);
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
  const note = !webApp || !present ? '' : missing ? ` · 공개 노출 확인표 미응답 ${missing}개` : '';
  return { webApp, deny: details.filter((d) => d.hard).map((d) => `${d.id} — ${d.where}: ${d.title}`), details, note };
}
