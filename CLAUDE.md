<!-- TASK-TOOL-CONTEXT:BEGIN -->
## 작업문서의 시작 도구·현재 담당·적용 절차 (2026-11-05)

새 작업문서 작성·기존 작업 재개·주 작업 인수 시 `execution_context`와 본문의 `실행 도구·절차 이력`을 확인·기록한다. 필드는 `schema_version: 1`, `origin_tool`, `current_tool`, `current_procedure`, `current_scope`, `last_event_id`다. 도구 값은 `codex | claude | unknown`, 절차 값은 `codex_scoped | claude_standard | unknown`이다.

- `origin_tool`은 최초 시작 도구로 보존한다. `current_tool`은 현재 주 작업을 실제 인수한 도구이며, 현재 절차는 최초 도구만이 아니라 **현재 주 작업 담당과 인수 범위**로 판단한다.
- 현재 Codex 담당이면 `codex_scoped`: 분석·설계와 명시적으로 맡긴 작은 구현, 필요한 구현·최종 테스트·검증·배포는 Claude에 인계한다. 현재 Claude 담당이면 `claude_standard`: 기존 Claude의 분석부터 배포까지 작업 방식을 유지한다. Claude 시작 → Codex 주 작업 인수 → Claude 재인수도 최초 시작값은 바꾸지 않고 단계별로 기록한다.
- 인계 요청·문서 열람·다른 도구의 검토/서브에이전트 호출만으로 현재 담당을 바꾸지 않는다. 실제 주 작업 인수 때 현재 메타데이터를 갱신하고 시각·이전/현재 도구·적용 절차·맡은 범위·사용자 지시/수신 근거·남은 일을 이력에 append한다. 이미 허용된 인수를 재승인받지 않으며, 실제 범위가 불명확할 때만 질문한다.
- 과거 시작 도구를 추측하지 않는다. 확인 불가하면 `origin_tool: unknown`과 이유를 남기고 현재 담당은 실제 근거대로 기록한다. 나중에 근거를 찾으면 정정 이력을 추가한다. 과거 task 전체 일괄 수정이나 완료/승인 상태 변경은 하지 않는다.
- 공통 실행 메타데이터와 전환 이력은 현재 메인 세션/조율 역할이 관리한다. 자식 역할은 자기 기록의 실제 실행 도구만 밝히며 다른 역할 기록을 대리 작성하지 않는다. 기존 승인·데모·운영·회사 자료 전송 제한을 이 필드로 대체하거나 우회하지 않는다.

정본: 워크스페이스 루트의 `docs/task-tool-context.md` 및 `docs/agent-vault-protocol.md`. 이 기록 규칙은 적용하되, 상세 역할 재정의·자동 인계 실행기의 변경은 기존처럼 사용자 초안 검토 후 진행한다.
<!-- TASK-TOOL-CONTEXT:END -->

# 코인 자동매매 프로젝트

**주식·암호화폐 분석·매매·수익화 웹앱 — "주식으로 돈벌자"**

암호화폐(코인원 실매매)로 시작 → 미국주식(한국투자증권 KIS API)으로 확장. 업비트는 이후 어댑터를 추가해 코인원과 병행·전환 가능하도록 구조만 준비. 분석·실매매·수익 분석을 통해 실질 수익 창출을 목적으로 한다.

## 기술 스택

| 영역 | 기술 |
|------|------|
| 프론트엔드·API | Next.js 14 (App Router) + TypeScript |
| 데이터베이스 | MariaDB (NAS 호스팅, mysql2/promise) |
| 거래소·증권사 | 코인원 REST(현재) → 업비트(확장) → 바이낸스(선택) → KIS OpenAPI |
| 지표 | 자체 구현 (순수 함수) — TA-Lib 값과 대조 |

## 디렉토리 구조

```
TradingInvest/
├── .claude/
│   ├── settings.json              # Agent Teams 활성화
│   ├── settings.local.json
│   └── agents/                    # leader(Opus) / developer(Opus) / qa(Haiku) / analyst(Fable)
├── docs/
│   ├── architecture.md
│   ├── db-schema.md
│   ├── trading-strategy.md
│   └── api-integrations.md
├── phases/
│   └── phase-01 ~ phase-07.md     # 단계별 로드맵
├── src/
│   ├── app/                       # Next.js 페이지·API Route
│   ├── components/
│   ├── lib/
│   │   ├── db.ts                  # MariaDB Pool + Retry
│   │   ├── exchanges/             # coinone / upbit(확장) / binance / kis 어댑터
│   │   └── safety/                # Kill Switch / 주문 한도 / DRY_RUN
│   └── types/
├── public/
├── .env.example
├── .gitignore
├── .claudignore
├── package.json
├── tsconfig.json
└── next.config.js
```

## 환경 설정

1. `.env.example`을 `.env`로 복사 후 값 채우기
2. DB 접속 정보 (NAS MariaDB), 거래소 API 키, 안전장치 변수 필수
3. `.env`는 절대 커밋하지 않는다 (`.gitignore` 등록 완료)

```bash
cp .env.example .env
# 값 입력 후
npm install
npm run dev   # http://localhost:3000
```

### 안전장치 환경변수 (필수)

| 변수 | 기본값 | 역할 |
|------|--------|------|
| `DRY_RUN` | `true` | `true`면 실제 거래소 API 호출 차단, 로그만 |
| `KILL_SWITCH` | `false` | `true`면 모든 주문 송신 즉시 차단 |
| `ORDER_MAX_KRW` | `100000` | 1회 주문 최대 KRW |
| `DAILY_ORDER_MAX_KRW` | `500000` | 1일 누적 주문 최대 KRW |
| `ALLOWED_SYMBOLS` | `KRW-BTC,KRW-ETH` | 허용 심볼 화이트리스트 |

## 에이전트 팀

Workspace의 `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`이 활성화되어 있다. 프로젝트 전용 팀은 **6인** (역할별 모델 차등):

| 역할 | 모델 | 담당 |
|------|------|------|
| leader | **Opus** | 요구사항 분석·구현 가이드·조율 |
| developer | **Opus** | Next.js·거래소 어댑터·DB 코드 구현 |
| qa | **Haiku** | **실매매 안전장치 전담 검증** (최우선) |
| analyst | **Fable** | 지표·전략·백테스트 설계, 수치 검증 |
| reviewer | **Sonnet** | 안전장치 우회 경로·아키텍처·보안 독립 감사 |
| deployer | **Haiku** | 운영 배포 실행·`RELEASE_RESULT` 판정·롤백 — 절차서 [`docs/deploy-order.md`](docs/deploy-order.md) |

자세한 역할은 `.claude/agents/*.md` 참고.

## Phase 로드맵

| Phase | 내용 | 상태 |
|-------|------|------|
| 01 | 기본 골격 구성 | ✅ |
| 02 | 코인원 시세·포트폴리오 조회 | ⬜ |
| 03 | 코인원 실매매(수동 주문) + 안전장치 | ⬜ |
| 04 | 기술 지표 엔진 (MA/RSI/MACD/볼린저) | ⬜ |
| 05 | 지표 기반 자동매매 실행 | ⬜ |
| 06 | 백테스팅·수익 분석 | ⬜ |
| 07 | KIS API 미국주식 확장 | ⬜ |

## 실매매 원칙 (중요)

1. **모든 주문 송신은 `src/lib/safety/dry-run.ts`의 `submitOrder()`를 경유**한다. 거래소 어댑터 `createOrder`를 직접 호출하지 않는다.
2. **단계적 도입**: DRY_RUN → 소액 실매매 → 자동화 순. 이전 단계 검증 없이 다음 단계로 가지 않는다.
3. **감사 로그 필수**: 성공·거부·에러 모두 `orders` / `trade_logs`에 남긴다.
4. **Kill Switch 발동 기준**은 `docs/trading-strategy.md` 참조. 발동 시 상황 리뷰 후 재개.

## UI 설계 원칙

- **모바일 우선**: 주 사용 환경은 **갤럭시 S25+ + 크롬 모바일** (폭 ~412px). 모든 UI는 이 뷰포트에서 완결되게 설계·구현하고, `@media (min-width:900px)` 이상에서만 데스크탑 레이아웃 복원
- **네비게이션**: 하단 5-탭 고정 바 (🏠 대시보드 / 📝 주문 / 🎯 전략 / 📈 분석 / ⚙️ 설정). 탭별 라우트·화면 목록·Phase 매핑은 [`docs/screens.md`](./docs/screens.md) 참조
- **색상**: 한국 관습 — 상승 빨강 / 하락 파랑
- **차트 라이브러리**: lightweight-charts 표준
- 상세 규칙은 [`.claude/agents/developer.md`](./.claude/agents/developer.md) "화면 디자인 워크플로우" 참조

## 금기 사항

- API 키·패스워드 하드코딩 금지 (`.env`만 사용)
- safety 레이어 우회 코드 금지
- `.env` 커밋 금지
- 백테스트 미검증 전략의 실매매 운용 금지
- **UI 목업 합의 없이 화면을 즉흥 구현 금지** (developer.md 워크플로우 참조)

## Compact instructions

컴팩트 시에는 **변경된 파일 경로, Phase 진행 상태, 미해결 결정 사항, 실매매 안전장치 관련 이슈**를 우선 보존한다. 상세 탐색 결과와 중간 디버깅 출력은 버린다.

---

**현재 상태·다음 작업은 memory `project_tradinginvest.md` 참조**

## 배포

배포 절차의 **정본은 [`docs/deploy-order.md`](docs/deploy-order.md)** 다. 배포 전에 그 문서를 먼저 읽는다.

| 항목 | 값 |
|---|---|
| 배포 명령 | `scripts/deploy.sh TradingInvest` |
| 실행 주체 | `.claude/agents/deployer.md` (QA PASS 이후에만 기동) |
| 대상 프로세스 | tradinginvest |
| 현재 상태 | ✅ **blue/green 컷오버 완료 (2026-09-19, 릴리스 `20260919-224444-24913e08`)**. push 하면 webhook 이 release.sh 로 blue/green 배포한다 — NFS 트리에 빌드해도 운영에 반영되지 않는다 |

- 배포는 **`origin` 의 ref 기준**이다 — push 되지 않은 커밋은 나가지 않는다.
- `--with-migrate`(DB 마이그레이션)는 **사용자 승인 사항**이다. 개발과 운영이 같은 NAS MariaDB 를 보고, 롤백은 코드만 되돌린다.
- 배포 실패로 수정했다면 곧바로 재배포하지 않고 **Reviewer 부터 전체 재순환**한다.

워크스페이스 공통: [배포 메커니즘](../docs/dev-deploy-workflow.md) · [연계 정책](../docs/deployer-integration-procedure.md) · [롤아웃 순서](../docs/deploy-rollout-order.md)

## 에이전트 팀 세션 프로토콜

이 CLAUDE.md 로드 및 현재 상태 요약 완료 후, 아래 팀 소집 문구를 자동 출력한다.

```
---
🚀 에이전트 팀 소집
프로젝트: 코인 자동매매 (TradingInvest)
팀 구성:
  - leader   (Opus)   — 요구사항 분석·작업 분배·최종 보고
  - developer (Opus)   — Next.js·거래소 API·DB 코드 구현
  - analyst  (Fable)  — 지표·전략·백테스트 설계 및 실매매 시그널 실행
  - reviewer (Sonnet) — 안전장치 우회 경로·아키텍처·보안 독립 감사
  - qa       (Haiku)  — 실매매 안전장치·엣지케이스 전담 검증
  - deployer (Haiku)  — 운영 배포 실행(scripts/deploy.sh TradingInvest)·결과 판정·롤백

워크플로우: Leader → Analyst → Developer → Reviewer → QA → Deployer → Leader
작업 지시 방법:
  → leader에게 직접 요청하면 팀이 역할별로 분담해서 처리합니다.
  → 팀 정리 시: "팀 정리해줘" 또는 "Clean up the team"
---
```
