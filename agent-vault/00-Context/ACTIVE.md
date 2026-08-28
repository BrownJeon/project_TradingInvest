---
project: TradingInvest
updated: 2026-08-27
tags:
  - type/context
---
# 현재 상태

## 지금 상태

**프로젝트 비활성화 상태 (운영 중지).**

- `pm2 tradinginvest` = **stopped** (2026-08-25 사용자 요청으로 중지 + `pm2 save`). 앱 포트 3002 응답 없음.
- **crontab의 TradingInvest 잡 11건 전부 주석 처리 완료** (2026-08-27, [[task-001-cron-disable]]).
  그 전까지는 앱이 죽은 채로 잡만 계속 돌며 매분 connection refused 를 내고 있었다.
- 재부팅 자동기동 대상(`HOME-SERVER_CONFIG/servers/linux/autostart/projects.json`)에도
  tradinginvest는 등록돼 있지 않다 → 재부팅해도 되살아나지 않는다.
- 즉 현재 이 프로젝트는 **어떤 자동 실행 경로도 남아 있지 않다.**

## 다음 할 일

없음 (프로젝트 비활성 유지). 재개 지시가 오면 [[task-001-cron-disable]]의 복원 절차를 따른다:
1. `pm2 start tradinginvest`
2. `crontab -e` 로 TradingInvest 블록 각 줄 앞 `#` 제거 (또는 백업본
   `/home/brownjeon/crontab-backup-20260827103912.txt` 의 해당 줄 참고)
3. `watchdog.log` 가 5분마다 갱신되는지로 재가동 확인

## 열린 결정

- 재개 시점·조건 미정 (사용자 판단 대기).
- 재개한다면 08-25 이전의 미조사 이슈(auto 주문 전부 blocked, holdings 3개월 미갱신)를
  먼저 규명해야 한다 — 원인 미상 상태로 중지되었다.

## 운영 gotcha (이 프로젝트 고유)

- `~/.node-local/tradinginvest/logs/cron-*.log` 의 mtime 은 **가동 여부 판단 근거로 쓸 수 없다.**
  잡들이 `curl -s` 를 쓰므로 실패 시 출력이 0바이트이고, 그러면 `>>` 가 파일에 쓰지 않아
  mtime 이 갱신되지 않는다. 크론이 돌고 있어도 "멈춘 것처럼" 보인다.
  → 가동 여부는 무조건 로그를 남기는 **`watchdog.log`** 로 판단한다.
