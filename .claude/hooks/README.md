# 하네스 가드 훅 (.claude/hooks)

문서 규칙은 컨텍스트에서 밀리면 잊히지만, 훅은 **AI가 아니라 Claude Code가 실행**하므로 잊혀도 안전하다. 여기엔 하네스 규칙 중 **명령·파일 내용만 보고 기계로 판정할 수 있는 것**만 둔다. `.claude/settings.json`에 연결돼 있어 복사하면 바로 켜진다.

| 훅 | 언제 | 차단 (AI에게 사유 전달, 실행 안 됨) | 사용자 확인 (사유가 사용자에게 보임) |
|---|---|---|---|
| `guard-bash.mjs` | Bash·PowerShell 실행 직전 | `git add -A`/`.`/`-u`/와일드카드 · `--no-verify`·`core.hooksPath` 훅 우회 · **AI 기능 프로젝트에서 원장 형식이 깨진 커밋**(`docs/public-ai-ux-compliance.md`가 있을 때 `check-ledger --draft` 실패) · **올리는 배포(`railway up` 등) 직전 커밋 안 된 변경·push 안 된 커밋·원격 없는 브랜치**, `--no-gitignore`인데 `docs/deploy-assets.md` 없음 · 해석 불가 입력 | 강제 푸시·원격 삭제 · `reset --hard`·`clean -f`·`checkout/restore .`·`stash clear`·`branch -D`·`filter-repo` · 폴더 전체·홈·드라이브·`.git` 재귀 삭제 · DROP/TRUNCATE/WHERE 없는 DELETE·UPDATE/컬럼 타입 변경·`prisma migrate reset`·`supabase db reset` 등 · **환경변수 통째 출력**(`printenv`·맨 `env`·`set`·`export -p`·`railway variables`/`railway variable list` 전체·`railway run env`·`Get-ChildItem env:`·`node -e "console.log(process.env)"` — 변수 이름을 지정한 조회·값 넣기는 통과) |
| `guard-write.mjs` | Write·Edit·MultiEdit·NotebookEdit 직전 | 소스 파일에 실제 비밀값(개인 키·AWS·Anthropic·OpenAI·GitHub·Slack·Stripe·Google OAuth·Supabase 비밀 키·service_role JWT) — 값은 출력하지 않음 | `.gitignore`에 안 걸린 `.env` 작성 · 감사된 편입 스킬(`ready`·`go`·`migration`, manifest 있을 때) 수정 · `docs/decisions/` 기존 결정 고쳐 쓰기(SUPERSEDED 한 줄 추가는 통과) |
| `guard-deploy.mjs` | **배포 직전** — guard-bash가 배포 명령을 감지했을 때, MCP 배포 도구(`mcp__…deploy…`)를 부를 때 | 구조 차단: 실제 상담·건강·가정사 원문 × AI 분석, 학생 정보 공개 접근(설문 `docs/school-app-review.md` 기준) · 실제 비밀값(키 형태 재확인·실서버 접속 URL 비밀번호·공개 변수에 서버 키) · 점검 엔진 없음 · **공개 노출**: 웹 앱인데 robots.txt 없음·확인표 `docs/exposure-review.md` 없음, 유료 API(AI·번역)를 부르는데 하루 상한 확인 없음, 비밀 성격 환경변수의 코드 속 대체값(`process.env.ADMIN_PIN || "0143"`), 환경변수 통째 출력 코드(`exposure-check.mjs`) | 그 밖의 모든 결과(원문 로깅·HTML 삽입·셸 실행·학생 식별정보·설문 미응답 등) — **승인 상태는 없다**, 검출 0건이어도 확인을 받는다 |
| `run-node.sh` | 위 셋의 런처 | node를 못 찾으면 차단 + 이유 안내 | — |

### 배포 전 보안 점검 (guard-deploy)

- 검사 엔진은 [school-app-guard](https://github.com/namijini0403/school-app-guard) 원문(`.claude/tools/school-app-guard/`, MIT, 무수정 편입 — 커밋·해시는 `UPSTREAM.json`, `tests/predeploy.test.mjs`가 대조). 대상 코드를 실행하거나 외부로 보내지 않는 로컬 정적 검사다.
- **공개 노출 점검**(`exposure-check.mjs`, 하네스 자체 규칙 — 편입 엔진이 아니라 고쳐도 된다): 서버 코드·HTML·웹 프레임워크가 있으면 웹 앱으로 보고 robots.txt(파일, `/robots.txt` 응답 코드, Next.js `app/robots.ts`)를 요구한다. Gemini·OpenAI·Anthropic·DeepL 등 유료 API 호출을 찾으면 확인표 `docs/exposure-review.md`의 `paidApiCap`이 `예`(또는 사유 있는 `해당없음`)여야 한다. robots.txt·웹 앱의 확인표 파일 자체·유료 API 상한·비밀 환경변수 대체값·환경변수 통째 출력은 차단이고, 확인표의 `아니요`·미응답(`모름`)·없는 주소에 200을 주는 구조·Node 버전 미고정(`engines.node`·`.nvmrc`·`.node-version` 없음)·개발용 패키지가 `dependencies`에 섞이거나 운영 설치(Dockerfile 마지막 단계·`railway.json`/`railway.toml`·`nixpacks.toml`·package.json 빌드 스크립트)가 `--omit=dev`·`NODE_ENV=production` 없이 개발용까지 까는 것은 확인으로 뜬다(빌드 도구가 devDependencies에 있어야 하는 정상 구조도 있어 막지 않는다). 확인표에는 Railway 기본 주소(`*.up.railway.app`)·preview/staging 보호와 운영 문항(school-watch 등록·담당자·약 50일 뒤 재점검)도 있다. 대체값 검사는 이름이 PIN·PASSWORD·SECRET·TOKEN·KEY 등 비밀 성격일 때만 본다(PORT·HOST·NODE_ENV 기본값은 정상). `tests/`·`docs/`·`node_modules/`와 `deploy-gate.conf`의 `ignore:` 경로는 보지 않는다. 근거: 2026-12 학교 앱 사고(수집 봇이 GET만으로 유료 번역을 한 달간 일으킴).
- **배포 뒤**에는 `node .claude/tools/exposure-probe.mjs <라이브 URL>`로 실제 주소를 비로그인으로 열어 본다(robots.txt·`.env`·`.git`·없는 주소·소스에서 찾은 API 주소). 주소는 여러 개 줄 수 있고(커스텀 도메인 + `*.up.railway.app` 기본 주소 + preview 주소) 확인표 "점검할 주소" 목록에 적어 두면 함께 점검한다. 없는 주소에 200을 주면 실패다. 정적 점검은 "검사 코드를 넣었다"까지만 보고, 이 도구가 "실제로 막혔다"를 본다.
- **저장소≠운영 방지**(`guard-deploy.mjs`의 `checkRepoState`, guard-bash가 호출): `railway up`·`vercel`·`fly deploy` 같은 "올리는" 배포 직전에 `git status`(추적 안 되는 새 파일 포함)·upstream 대비 push 안 된 커밋을 본다 → 있으면 **차단**(커밋·push한 뒤 그 커밋을 배포한다 — 우회 설정은 없다). git 저장소가 아니거나 `docs/deploy-assets.md`(git 밖 필수 파일 목록, 템플릿 `.claude/tools/deploy-assets-template.md` — 예전 이름 `DEPLOY.md`도 인정)가 없으면 확인 창. seed 자료·`data/`·참조용 SQLite DB처럼 git에서 뺀 파일이 함께 올라가야 하는 앱은 `railway up --no-gitignore`로 올리는데, 이때는 그 문서가 없거나 함께 올라가는 git 밖 파일이 하나도 적혀 있지 않으면 **차단**, 일부가 빠졌거나 `.env`가 `.railwayignore`로 빠지지 않았으면 확인 창. `git push`로 배포되는 `trigger:` 명령과 MCP 배포 도구에는 적용하지 않는다(push 자체가 배포).
- 감지하는 배포 명령: vercel·netlify deploy·firebase deploy·railway up·fly deploy·wrangler (pages) deploy·gh-pages·gcloud … deploy·eb deploy·amplify publish·serverless/cdk/sam deploy·pulumi up·terraform apply·supabase functions deploy / db push·`npm|pnpm|yarn|bun run deploy*`·`git push heroku`. **git push만으로 자동 배포되는 프로젝트는 `deploy-gate.conf`에 `trigger:` 줄을 꼭 추가**한다(명령에 배포 흔적이 없어서 못 잡는다).
- `.claude/`·`.dryforge/`(하네스 자체)는 검사에서 제외. 가짜 키가 든 테스트 픽스처 등은 `deploy-gate.conf`의 `ignore:`로 — 사유 주석 필수, 남용 금지.
- 직접 실행: `node .claude/hooks/guard-deploy.mjs --check`(위치·수정 방향 출력, 종료코드 2=차단 1=확인 필요, 0 없음). CI 배포 작업 앞에: `--ci`(차단만 실패).
- 한계: 대시보드 클릭 배포·CI 자동 배포는 이 훅이 보지 못한다 → CI 배포 작업에 `--ci` 단계를 넣고, 대시보드 배포 전엔 `--check`를 직접 돌린다. 운영 DB·권한·Git 이력·배포 URL은 정적 검사 범위 밖이다(GUIDELINES.md "검사 → 수정 → 재검토").

- **런처**: Claude Code가 훅을 띄우는 셸(Windows = Git Bash)엔 fnm·nvm·Volta로 설치한 node가 PATH에 없을 수 있다. `run-node.sh`가 PATH → fnm·Volta·nvm·기본 설치 경로 순으로 찾고, 그래도 없으면 `HARNESS_NODE=<node 경로>` 환경 변수를 쓴다. 못 찾으면 **차단**한다 — 안전 훅이 말없이 꺼진 상태(유령 자동화)보다 낫다.
- **오탐**: "사용자 확인"은 막는 게 아니라 묻는 것이다 — 의도한 작업이면 승인하면 된다. 반복 오탐은 패턴을 고치고 `tests/hooks.test.mjs`에 통과 사례로 박제한다.
- **한계**: 셸 파서도 보안 샌드박스도 아니다. 별칭·인코딩·스크립트 파일 경유 실행·셸 리디렉션(`echo > file`)은 못 본다. 훅이 못 본다고 규칙이 사라지는 게 아니다 — CLAUDE.md·스킬의 규칙은 그대로 유효하고, 원격 최종 방벽은 CI(Gitleaks 등).
- **끄기·약화는 사용자 승인 사항**이다(되돌리기 어려운 작업을 지키는 장치이므로). 프로젝트 특화 규칙(커밋 금지 경로 등)은 같은 방식으로 가드에 추가하고 테스트를 붙인다.
- 회귀 검증: `node --test tests/hooks.test.mjs tests/predeploy.test.mjs tests/exposure.test.mjs`

## 선택: git 자체 훅 예시 (`.git/hooks/` — 커밋되지 않으므로 사람이 설치)

대량 삭제 상태의 커밋 차단 (다른 세션의 git 조작으로 tracked 파일 수백 개가 지워진 실사고):

```sh
#!/bin/sh
# .git/hooks/pre-commit
DELETED=$(git diff --cached --diff-filter=D --name-only | wc -l)
if [ "$DELETED" -gt 50 ]; then
  echo "커밋 차단: 삭제 파일 $DELETED 개 — 의도한 삭제인지 확인 필요 (git ls-files -d)" >&2
  exit 1
fi
```

커밋 메시지 큰따옴표 검사 (PowerShell 인자 깨짐 예방):

```sh
#!/bin/sh
# .git/hooks/commit-msg
grep -q '"' "$1" && { echo '커밋 메시지에 큰따옴표 금지 (PowerShell 인자 깨짐)' >&2; exit 1; } || exit 0
```
