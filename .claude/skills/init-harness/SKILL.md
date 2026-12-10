---
name: init-harness
description: 하네스 초기 설치 — meta_harness를 복사한 직후 첫 세션에서 "하네스 설치해", "하네스 세팅", "init", "시작하자" 요청 시 사용. 프로젝트를 조사해 알 수 있는 것은 스스로 채우고, 코드로 알 수 없는 것만 쉬운 말로 묻는다. 설치 완료 후 이 스킬 폴더는 삭제한다.
---

# 하네스 초기 설치 (init-harness) v2

meta_harness 스타터킷을 실제 프로젝트 하네스로 전환한다. **목표: `{{...}}` 플레이스홀더 0, 안 쓰는 팩 0, 검증 명령 실동작 확인, 사용자 승인.**

**사용자는 코딩 초보일 수 있다.** 질문은 쉬운 말로, 꼭 필요한 것만, 한 번에 하나씩. "불변식이 뭔가요?" 같은 용어 질문 금지 — "이게 바뀌면 다른 것도 같이 바뀌어야 하나요?", "절대 잃어버리면 안 되는 데이터가 있나요?"로 번역해 묻는다.

## 0. 설치 유형 판별

- **새 프로젝트**: 킷이 곧 루트 → 1번부터.
- **기존 프로젝트 도입(레트로핏)**: 기존 `README.md`·`CLAUDE.md` **덮어쓰기 금지** — 기존 CLAUDE.md가 있으면 실전 기록이므로 킷의 절 구조와 대조해 빠진 절만 병합. `.claude/settings.json`은 permissions와 hooks를 병합(기존 훅은 유지하고 하네스 가드 훅 2개를 추가 — 덮어쓰기 금지). 기존 문서의 서술은 두 종류로 나눠 다룬다: **사용자 결정·불변 규칙으로 보이는 서술**(예: 채택하지 않기로 한 방식, 도메인 규칙, 이미 확정된 정책)은 보존하고 — 코드와 어긋나더라도 지우지 말고 사용자에게 여전히 유효한지 확인한다, 문서가 코드보다 의도를 더 정확히 담고 있을 수 있다. **단순 현황 설명**(스택·구조·명령 등 "지금 이렇게 되어 있다"는 서술)은 코드와 대조해 낡았으면 갱신한다.

## 1. 조사 먼저 (물어볼 것을 최소로 줄인다)

- 스택·구조: package.json / 빌드 설정 / 디렉터리 구조 → 머리말 초안.
- 검증 명령: 기존 test/build/typecheck 스크립트를 **실제 실행**해 동작 확인 → §3 초안. 테스트 수 = 기준선 초기값.
- git 로그·기존 문서에서 정체성·진행 중 작업 파악.
- **위험 표면 스캔**: DB/스키마 파일, 인증 코드, .env·비밀값, 배포 설정, 학생·개인정보 필드의 존재 여부 → §1 라우팅 표와 팩 선택의 근거.
- **공개 표면 스캔**: 서버·웹 화면이 있는지, 로그인 없이 열리는 주소와 목록 화면, 유료 API(AI·번역·음성) 호출, 무거운 변환(문서·이미지)이 있는지 → 있으면 공개 노출 확인표 설치(§3-7).
- **AI 기능 스캔**: LLM/AI API 호출(SDK 패키지·API 엔드포인트·시스템 프롬프트 파일), 챗봇·AI 답변/요약/추천 화면이 있거나 만들 계획인지 → 있으면 공공 AI UI/UX 원장 설치(§3-6).

## 2. 질문 규칙 (Dryforge 4분면 — 코드로 아는 것과 위험한 것을 구분)

| 코드로 유추 가능? | 틀리면 위험? | 행동 |
|---|---|---|
| 예 | 아니오 | 스스로 채우고, 마지막 요약에서 한 줄 확인만 |
| 예 | **예** | 유추 결과를 제시하고 **깊게 확인** ("코드를 보니 ○○인 것 같은데, 맞나요? 이게 틀리면 △△가 깨집니다") |
| 아니오 | **예** | **깊게 묻는다** (비즈니스 규칙·보안 정책·절대 잃으면 안 되는 데이터·이미 내려진 결정) |
| 아니오 | 아니오 | 합리적 기본값 적용, 질문 생략 |

전형적 필수 질문 (쉬운 말 버전):
1. "이 앱은 한 줄로 뭐라고 소개하면 될까요? 앞으로 어디까지 키우실 생각인가요?"
2. "절대 잃어버리거나 깨지면 안 되는 데이터·규칙이 있나요?" (→ §2 위험 구역·§3 불변식)
3. "이미 정해서 바꾸면 안 되는 결정이 있나요?" (→ §4 불변 결정)
4. 커밋·배포 규약은 조사로 유추하고 확인만.

## 3. 조립

1. CLAUDE.md 플레이스홀더 전부 채움 (해당 없는 절은 삭제 — 빈 절 금지).
2. **팩 선택은 조사 근거로 스스로 결정**하고 사용자에게 결과만 요약 확인: DB·사용자 데이터 발견 → db-analytics / 민감 도메인(학생·의료 등) → security-privacy / 브라우저 앱·자동 배포 → e2e-deploy / 콘텐츠 대량 생산 → content-verification. **orchestration 팩은 보통 불필요** — 코어 `go`의 wave 실행이 상위 구현이다(둘 다 넣지 말 것, `docs/dryforge-bridge.md` §7). 순수 수동 병렬만 따로 필요할 때만 orchestration. 선택된 팩은 `INSTALL.md` 절차 실행, 미선택 팩은 폴더째 삭제.
   (기본 스킬 safe-db·auth-basics·secrets-basics·deploy-check·exposure-guard·student-privacy·public-ai-ux·risk-review·debug·tdd·verify와 **큰 빌드 파이프라인 ready·go·migration**(CLAUDE.md §8)은 팩이 아니라 **항상 유지** — 필요할 때만 로드되므로 비용이 없다. 단 학생·아동 사용자가 전혀 없는 프로젝트면 student-privacy는 삭제 가능.)
3. `docs/decisions-log-template.md` → `docs/decisions-log.md` 복사 후 §2 문답의 결정 기록.
4. **큰 빌드 파이프라인 delta 마커 생성 (코어 보호 — 필수)**: 프로젝트 루트에 `.dryforge/status.json`을 만들어 `{ "initialized": true }`를 넣고, `.gitignore`에 `.dryforge/` 한 줄을 추가한다. 이 마커가 있어야 ready/go가 delta 모드로 돌아 이 CLAUDE.md·docs/를 재생성하지 않는다(`docs/dryforge-bridge.md` §2).
5. 킷 메타 정리: 새 프로젝트면 README를 프로젝트 소개로 교체, HARNESS.md는 docs/로 이동 또는 삭제(원본은 repo).
6. **AI 기능이 있거나 계획돼 있으면 (공공 AI UI/UX)**: `.claude/skills/public-ai-ux/references/ledger-template.md` → `docs/public-ai-ux-compliance.md` 복사, CLAUDE.md §3 명령 블록에 `node .claude/skills/public-ai-ux/verifiers/check-ledger.mjs` 추가. 원장의 "서비스 정보"(운영 기관·AI 없이 이용하는 경로·담당자 연결·권리 구제 담당 기관)는 코드로 알 수 없으므로 쉬운 말로 묻는다: *"AI 대신 사람에게 문의하고 싶은 분을 위한 연락처나 경로가 있나요?"* 모르면 비워 두고 `미충족`으로 남긴다(지어내지 않는다 — 검증기가 완료를 막는다). AI 기능이 전혀 없으면 원장은 만들지 않고 §3의 해당 플레이스홀더 줄만 삭제한다(스킬은 유지 — 나중에 AI를 붙이면 그때 발동).

7. **배포 전 보안 점검 준비**: 학생·학교 데이터를 다루는 앱이면 `.claude/tools/school-app-review-template.md` → `docs/school-app-review.md` 복사 후 10문항을 쉬운 말로 묻는다(예: *"상담 내용이나 건강·가정 이야기 원문을 AI가 읽게 되나요?"*). 모르면 `모름`으로 둔다 — 지어내지 않는다. 배포가 git push로 자동 진행되는 프로젝트(Vercel·Netlify 연동 등)면 `.claude/hooks/deploy-gate.conf`에 `trigger:` 줄을 추가한다(안 하면 점검 없이 배포된다). `railway up` 같은 올리는 배포는 커밋·push된 상태에서만 통과한다. git에서 뺀 채 배포에 필요한 파일(seed 자료·`data/`·참조용 SQLite DB 등)이 있으면 `.claude/tools/deploy-assets-template.md` → `docs/deploy-assets.md`에 경로·보관 위치를 적고 배포 명령을 `railway up --no-gitignore`로 둔다(문서가 없으면 그 배포가 차단된다).
   **웹 앱이면 공개 노출 확인표도 만든다**: `.claude/tools/exposure-review-template.md` → `docs/exposure-review.md` 복사 후 문항을 코드로 확인해 채우고(확인 못 한 것은 `모름` — 웹 앱인데 이 파일이 없으면 배포가 차단된다), 로그인 없이 열려야 하는 주소를 "공개 목록"에, 운영 주소(커스텀 도메인·`*.up.railway.app`·preview)를 "점검할 주소"에 적는다. school-watch 등록·담당자(직책·부서)·약 50일 뒤 재점검 날짜는 사용자에게 묻는다. 공개 여부는 코드로 알 수 없으니 쉬운 말로 묻는다(예: *"이 화면은 주소만 알면 누구나 보게 할까요, 선생님만 보게 할까요?"*). robots.txt가 없으면 전체 차단으로 만들어 두고, 유료 API를 쓰면 하루 상한이 있는지 확인한다 — 둘 다 없으면 배포가 차단된다.

## 4. 설치 검증 (완료 선언 전)

- [ ] `node scripts/check-placeholders.mjs` → 0건
- [ ] CLAUDE.md §3 명령을 **실제 실행**해 전부 동작 (안 도는 명령을 규약에 박으면 첫 커밋부터 하네스 불신)
- [ ] 참조 무결성: CLAUDE.md가 가리키는 파일·스킬 전부 존재 (없는 자동화를 있다고 쓰지 않기)
- [ ] `.dryforge/status.json` = `{ "initialized": true }` 존재, `.gitignore`에 `.dryforge/` (큰 빌드 파이프라인 delta 보호)
- [ ] `node scripts/check-vendor.mjs` → 통과 (편입 스킬이 감사된 원문 그대로)
- [ ] 가드 훅이 이 컴퓨터에서 실제로 돈다: `echo '{"tool_input":{"command":"git add -A"}}' | bash .claude/hooks/run-node.sh guard-bash.mjs` → 차단 메시지 + 종료코드 2. "node를 찾지 못해" 메시지가 나오면 Node.js 설치(또는 `HARNESS_NODE` 설정)를 사용자에게 안내 — 훅이 꺼진 채 "설치 완료"라고 말하지 않는다
- [ ] `node --test tests/hooks.test.mjs tests/predeploy.test.mjs` 통과 (tests/를 지우지 않았다면 — 가드 훅·배포 전 점검 회귀 테스트)
- [ ] `node .claude/hooks/guard-deploy.mjs --check`가 끝까지 돈다(종료코드 1=확인 필요가 정상, 2=차단 항목 있음 — 차단 항목은 사용자에게 쉬운 말로 보고)
- [ ] AI 기능이 있으면: `docs/public-ai-ux-compliance.md` 존재, `check-ledger.mjs --draft`가 형식 오류 없이 돈다(미충족은 이후 구현으로 채움 — 사용자에게 "아직 채워야 할 법적 필수 화면 N개"로 쉽게 보고)
- [ ] 사용자에게 완성본을 **쉬운 말로 요약 보고** 후 승인 → 첫 커밋
- [ ] 이 스킬 폴더(`.claude/skills/init-harness/`) 삭제 (일회용)

## 합리화 방지 (정본: docs/rationalization-guardrails.md)

| 유혹 | 규율 |
|---|---|
| "플레이스홀더 몇 개는 나중에" | {{}} 잔존 = 다음 세션이 깨진 규약을 읽는다. 0건이 완료 조건. |
| "검증 명령은 문서만 맞으면" | 실행 안 해본 명령 규약화 금지. |
| "초보니까 다 물어보자" | 코드로 알 수 있는 건 묻지 않는다 — 질문 폭탄이 최대 이탈 원인. 4분면 준수. |
