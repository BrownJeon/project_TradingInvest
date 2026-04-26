# 코인 자동매매 (TradingInvest)

> 암호화폐(코인원 실매매) 자동매매 웹앱. 분석가 AI 시그널 기반 자동 진입·청산. KIS API 미국주식·업비트 확장 가능 구조.

> **자동매매 프로그램**입니다 — 사용자는 가격·수량을 직접 입력하지 않습니다. AI 분석가가 산출한 매매 시그널을 안전장치 통과 후 자동 제출하거나 사용자 승인 큐에 담습니다.

## Phase 진행 현황

| Phase | 내용 | 상태 |
|-------|------|------|
| 01 | 기본 골격 구성 | ✅ 완료 |
| 02 | 코인원 시세·포트폴리오 조회 | ✅ 완료 |
| 03 | 코인원 실매매 + 안전장치 (Kill Switch / 한도 / 모의 주문 모드(DRY_RUN) / 급락 보호) | ✅ 완료 |
| 04 | 기술 지표 엔진 (RSI / EMA / MACD / Bollinger / ATR) | ✅ 완료 |
| 05 | 지표 기반 자동매매 (전략 룰 7종) | ✅ 완료 |
| 06 | 백테스팅·수익 분석 (분석 메뉴 7개 탭) | ✅ 완료 |
| 07 | AI 필터·알림 (Slack / Telegram) | ✅ 완료 |

상세 로드맵은 [`phases/`](./phases/) 디렉토리.

## 운영 현황 (2026-04-25 기준)

- **실행 환경**: PM2 cluster mode, port **3002**, NAS MariaDB
- **빌드/재시작**: `npm run build && pm2 restart tradinginvest`
- **NFS bind mount**: `~/.node-local/tradinginvest/{node_modules,.next}` (fstab 등록됨)
- **분석가 cron**: `POST /api/cron/strategy-eval` 5분 주기

### 등록된 매매 전략 (7개)
| ID | 이름 | 활성 조건 |
|----|------|-----------|
| `rsi-oversold-v1` | RSI 역추세 | 모든 성향 |
| `ma-cross-v1` | MA 골든크로스 | 모든 성향 |
| `bb-breakout-v1` | 볼린저 돌파 | 모든 성향 |
| `rsi-macd-reversal-v1` | RSI+MACD 반전 | **공격적투자 전용** |
| `bb-squeeze-expansion-v1` | 볼린저 Squeeze 확장 | 모든 성향 |
| `rsi-divergence-v1` | RSI 다이버전스 | **공격적투자 전용** |
| `triple-confirmation-v1` | 3중 확인 | **공격적투자 전용** |

### AI 필터 — 3단계 파이프라인 (시간당 호출 ~94% 절감)
```
[후보 수집] → 1. rule pre-filter → 2. 30분 dedup 캐시 → 3. 배치 AI 1회 → 결과 분배
  TOP 20+보유   (0크레딧 스킵)      (0크레딧 스킵)         (1회/tick)
```
- **pre-filter** ([src/lib/strategy/ai-prefilter.ts](src/lib/strategy/ai-prefilter.ts)): 유동성 0, ATR 0, RSI 극단 등 명백 거절
- **dedup** ([src/lib/strategy/ai-dedup.ts](src/lib/strategy/ai-dedup.ts)): 같은 (심볼×전략×side×regime bucket) 최근 30분 결정 재사용
- **배치 호출** ([src/lib/strategy/ai-filter.ts](src/lib/strategy/ai-filter.ts) `aiSelectSignalBatch`): 다중 심볼을 단일 LLM 호출로 통합
- **손절 AI 우회** ([src/lib/strategy/engine.ts](src/lib/strategy/engine.ts) `processStopLossBypass`): 평균 진입가 -2% 또는 ATR×stopMult 이탈 시 즉시 매도

### 매수/매도 비대칭 평가
- **매수 conf 임계** (aggressive 35 / neutral 55 / stable 70), EV > 0 (floor 제거)
- **매도 conf 임계** (aggressive 30 / neutral 40 / stable 50) — 익절·손절 타이밍 놓침 방지
- 매도용 별도 EV 공식 (단방향 수수료 0.1%, 거절 비용 명시), 매도 few-shot 예시 포함

### LLM Provider 전환
설정 페이지에서 런타임 변경 가능:
- **Claude CLI** (기본) — `~/.claude` 구독 인증, 추가 비용 없음
- **Local LLM (Ollama)** — 다른 서버 HTTP API 연동 (`/api/chat`, format=json)

API: `GET/POST /api/settings/llm-provider` · UI: `/settings` "AI 제공자 (LLM)" 섹션 · 연결 테스트 버튼 제공

### Universe (평가 대상 종목)
- 코인원 KRW 메이저 30개 중 **거래대금 TOP 20** + 보유 종목
- **liveness 필터**: 최근 1시간(15m × 4봉) 거래량 0 종목 자동 제외
- 15분 TTL, 강제 갱신은 `force=true` cron 파라미터

## 빠른 시작

```bash
cp .env.example .env
# .env 값 입력 (NAS MariaDB / 코인원 API / 안전장치 / Slack·Telegram)
npm install
npm run build
pm2 start ecosystem.config.js
```

접속:
- 홈/대시보드: <http://localhost:3002>
- 분석 메뉴: <http://localhost:3002/analytics> (포트폴리오/분석이력/거래이력/거래로그/변동폭/놓친기회/전략성과 7개 탭, 페이지당 20개 페이징 + 검색)
- 설정: <http://localhost:3002/settings>
- 헬스체크: <http://localhost:3002/api/health>

## 안전장치

`.env` 또는 `/settings` UI에서 관리. DB(`system_config`)가 env보다 우선:

| 변수 / 설정 | 기본 | 역할 |
|------------|------|------|
| `DRY_RUN` (UI: **실거래여부**) | true (실거래 OFF) | OFF면 모의 주문, ON면 실거래소 API 송신 |
| `KILL_SWITCH` | false | true면 모든 주문 즉시 차단 |
| `ORDER_MAX_KRW` / `ORDER_MAX_COINONE_KRW` | 10,000 | 1회 주문 최대 |
| `DAILY_ORDER_MAX_KRW` / `DAILY_ORDER_MAX_COINONE_KRW` | 50,000 | 일일 누적 |
| `ALLOWED_SYMBOLS` | KRW-BTC,KRW-ETH | 화이트리스트 |
| `VOL_GUARD_*` | window 60분 / -2% (1단계 주의) / -4% (2단계 정지) / -7% (3단계 긴급) | **급락 보호** (UI 라벨: "급락 보호") |

**모든 주문은 [src/lib/safety/dry-run.ts](src/lib/safety/dry-run.ts) `submitOrder()` 경유 필수** — 거래소 어댑터의 `createOrder` 직접 호출 금지.

## 실매매 경고

이 프로젝트는 **실제 자금을 다룹니다**. [`docs/trading-strategy.md`](./docs/trading-strategy.md)의 단계적 도입 원칙 준수:

```
모의 주문(DRY_RUN) 검증 (1주+) → 소액 실매매 (1주+) → 자동화
```

각 단계 미검증 상태로 다음 단계 진입 금지. 백테스트 미검증 전략의 실매매 운용 금지.

## 알림

Slack + Telegram 동시 발송 ([src/lib/notify/index.ts](src/lib/notify/index.ts) `sendAlert()`):

| 레벨 | 트리거 |
|------|--------|
| 🚨 CRITICAL | Kill Switch 발동, 급락 보호 긴급 매도 권고(-7%, 3단계) |
| ⚠️ WARNING | 급락 보호 자동 매수 정지(-4%, 2단계), 주문 차단(안전장치) |
| 📩 INFO | pending 시그널 (승인 요청), 자동 제출 완료 |

## 디렉토리 개요

- [`CLAUDE.md`](./CLAUDE.md) — 프로젝트 지침 (에이전트 필수)
- [`docs/`](./docs/) — 아키텍처·DB 스키마·매매 전략·API 연동·UI 화면 매핑
- [`src/`](./src/) — Next.js 14 App Router 코드
  - `lib/strategy/` — 전략 룰 / AI 필터 / prefilter / dedup
  - `lib/llm/` — LLM Provider 추상화 (claude-cli, ollama, provider)
  - `lib/safety/` — Kill Switch / 한도 / 모의 주문 모드(DRY_RUN) / 급락 보호
  - `lib/exchanges/` — 코인원 / 업비트(확장) / 바이낸스(선택) / KIS 어댑터
  - `app/` — 페이지·API Route
- [`phases/`](./phases/) — 단계별 로드맵
- [`.claude/agents/`](./.claude/agents/) — 에이전트 팀 정의 (leader Sonnet / developer Opus / qa Haiku / analyst Opus)

## 모니터링 & 운영 명령

```bash
# 로그 모니터링
pm2 logs tradinginvest | grep -E "(quality|ai-batch|prefilter|dedup|stop_loss)"

# 신호 품질 24시간 집계
curl http://localhost:3002/api/analytics/signal-quality?hours=24 | python3 -m json.tool

# 강제 universe + strategy 평가 (cron 안 기다리고 즉시)
CRON_SECRET=$(grep CRON_SECRET .env | cut -d= -f2)
curl -s -X POST http://localhost:3002/api/cron/strategy-eval \
  -H "x-cron-secret: $CRON_SECRET" -H "Content-Type: application/json" \
  -d '{"force":true}' | python3 -m json.tool
```
