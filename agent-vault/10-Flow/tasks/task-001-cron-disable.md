---
task_id: task-001
title: TradingInvest cron 잡 전면 비활성화 (프로젝트 비활성화에 따른 조치)
status: done
roles_involved: [leader]
related_tasks: []
tags:
  - type/task
  - domain/ops
  - domain/cron
aliases:
  - cron 비활성화
  - crontab 정리
  - tradinginvest cron off
created: 2026-08-27
updated: 2026-08-27
---

## 목표 (Leader 작성)

사용자 지시: **"코인매매 프로젝트는 비활성화되어 더이상 사용하지 않으니 cron이 동작하지 않도록 처리해달라"**

사용자 crontab에 남아 있던 TradingInvest 관련 잡 전부를 동작하지 않도록 만든다.
단, 이 crontab은 **여러 프로젝트가 공유**하므로 TradingInvest 것만 정확히 처리하고
아래 두 줄은 반드시 원형 그대로 보존한다.

- `@reboot ... HOME-SERVER_CONFIG/servers/linux/autostart/check-and-recover.sh` (HOME-SERVER 자동복구)
- `0 4 * * 0 ... bjj-trainning/scripts/update-ytdlp.sh` (bjj yt-dlp 주간 업데이트)

**방식 결정**: 완전 삭제가 아니라 **주석 처리(`#` prefix)**. 나중에 프로젝트를 되살릴 때
`#` 한 개만 지우면 복원되고, 왜 껐는지 맥락이 crontab 안에 그대로 남는다.

## 관련 과거 이력 요약 (Leader 작성)

이 프로젝트의 agent-vault에는 이번이 **첫 task**다(기존 `10-Flow/tasks/`에 `.gitkeep`만 존재).
따라서 참조할 과거 task 이력서가 없어 `related_tasks`는 비워 둔다.
대신 vault 외부에서 확인한 선행 맥락은 다음과 같다.

- 2026-08-25: 사용자 요청으로 `pm2 stop tradinginvest && pm2 save` 실행 → 자동기동 해제.
  (워크스페이스 memory `project_tradinginvest.md` 기록)
- 그 결과 앱은 죽었으나 **crontab은 그대로 남아** 매분 `localhost:3002`를 계속 호출 중이었다.

## 사전 실측 (Leader — 변경 전 상태)

명령: `date; pm2 list; ls -la --time-style=full-iso ~/.node-local/tradinginvest/logs/`

- `pm2 list` → `tradinginvest` = **stopped** (id 0, cluster, 재시작 누적 184회). 다른 10개 서비스는 online.
- `cron-strategy.heartbeat` mtime = **2026-08-25 10:23:01** → 마지막 정상 실행 시점.
- `watchdog.log` mtime = **2026-08-27 10:40:01** → 5분마다 계속 갱신 중 = **cron 자체는 살아 있음**.
- `watchdog.log` 마지막 내용:
  ```
  2026-08-27 10:40:01 [watchdog] 크론 중단 감지 — AGE=173820s, 마지막=2026-08-25 10:23:01
  2026-08-27 10:40:01 [watchdog] SLACK_WEBHOOK_URL 미설정 — 알람 생략
  ```

### ⚠️ 검증 방법에 대한 중요한 발견

당초 검증 계획은 "`cron-strategy.log`의 mtime이 더 이상 갱신되지 않는지 확인"이었으나,
**이 지표는 이번 건에서 쓸 수 없다.** 이유:

- 잡이 `curl -s`(silent)를 쓰므로 connection refused 시 **stdout/stderr에 아무것도 출력하지 않는다.**
- 출력이 0바이트면 `>>` 추가 리다이렉트는 파일에 쓰기를 하지 않고, 따라서 **mtime이 변하지 않는다.**
- 실제로 `cron-strategy.log` mtime은 08-25 10:23:01에 멈춰 있었다 — 크론이 **돌고 있는 동안에도** 이미 정지 상태처럼 보였다.

→ 그래서 실제 검증 지표를 **`watchdog.log`**로 바꿨다. watchdog.sh는 실행될 때마다
무조건 로그 한 줄을 쓰므로 5분마다 mtime이 확실히 갱신된다. 이 파일이 멈추면 cron이 실제로 멈춘 것이다.

## 실행 내역 (Leader)

- [10:39] **백업 먼저**: `crontab -l > ~/crontab-backup-$(date +%Y%m%d%H%M%S).txt`
  → **`/home/brownjeon/crontab-backup-20260827103912.txt`** (3677 bytes) 생성 확인.
- [10:41] 사전 실측(pm2 / 로그 mtime / watchdog.sh 내용) 수행 — 위 "사전 실측" 절 참고.
- [10:43] 부수 확인: `@reboot check-and-recover.sh`가 tradinginvest를 되살리는지 점검.
  - 스크립트가 `TradingInvest/.env`를 참조하지만 **SLACK_WEBHOOK_URL을 읽는 용도**일 뿐이었다.
  - 실제 복구 대상은 `autostart/projects.json`이며 그 목록은
    `bjj / theroute-api / thethinker / stockinvest / thecareer` **5종뿐 — tradinginvest 없음**.
  - → `@reboot` 줄을 남겨도 코인매매가 재기동될 위험은 없다. 보존해도 안전.
- [10:44] 새 crontab 초안 작성 후 **적용 전 게이트 검사** 실행:
  `grep -vE '^\s*(#|$)'` 로 활성 줄만 추출 → 2줄(@reboot, bjj)만 남고
  활성 줄 중 `tradinginvest|3002` 매칭 **0건** 확인.
- [10:45] 1차 적용 시도 **실패** — scratchpad 경로(`/tmp/claude-1000/...`)에서
  `crontab <파일>` 실행 시 "그런 파일이나 디렉터리가 없습니다" 오류.
  이때 `crontab -l`은 **원본 그대로 유지**되어 있었음(변경 없음)을 확인.
- [10:45] 홈 디렉토리로 파일을 옮겨 재적용:
  `cp ... /home/brownjeon/crontab-new-20260827.txt && crontab /home/brownjeon/crontab-new-20260827.txt`
  → **exit=0** 성공.

## 적용 결과 — `crontab -l` 실측 (2026-08-27)

TradingInvest 블록 전체(11개 실행 줄 + `CRON_SECRET` 환경변수 줄)가 `#`로 주석 처리되었고,
블록 상단에 비활성화 사유·복원 방법·백업 경로 주석이 추가되었다.

**활성(비주석·비공백) 줄은 정확히 2줄뿐:**

```
@reboot bash /home/brownjeon/NFS/homes/brownjeon/project/HOME-SERVER_CONFIG/servers/linux/autostart/check-and-recover.sh
0 4 * * 0 bash /home/brownjeon/NFS/homes/brownjeon/project/bjj-trainning/scripts/update-ytdlp.sh
```

보존 확인 결과:
```
OK: HOME-SERVER @reboot 보존됨
OK: bjj yt-dlp 주간잡 보존됨
활성 줄 중 TradingInvest 흔적(tradinginvest|3002|CRON_SECRET) 매칭: 0
```

### 주석 처리된 TradingInvest 잡 (11건)

| 스케줄 | 잡 |
|--------|-----|
| (env) | `CRON_SECRET=...` |
| `* * * * *` | strategy-eval (매분) |
| `0 * * * *` | portfolio-snapshot |
| `*/5 * * * *` | watchdog.sh |
| `30 * * * *` | signal-followup |
| `*/5 * * * *` | signal-expiry |
| `*/5 * * * *` | order-cancel-stale |
| `*/5 * * * *` | trade-report |
| `0 0,12 * * *` | strategy-improve |
| `0 6,18 * * *` | backtest-refresh |
| `*/30 * * * *` | momentum-check |

원본에 있던 중복 주석 1줄(`# 전략 파라미터 자동 개선` 2회 반복)은 정리했고,
원래 설명 주석이 없던 3개 줄(watchdog / momentum-check)에는 설명 주석을 붙였다.

## 사후 검증 (Leader — 실측)

검증 지표: `watchdog.log` mtime (5분마다 무조건 갱신되는 유일한 신뢰 지표).

- 적용 직후 기준선: `watchdog.log` mtime = **2026-08-27 10:45:01** (10:45 실행분은 적용 직전에 이미 발생)
- 10:50 · 10:55 두 번의 5분 경계를 넘긴 뒤 재측정 → **결과는 아래 "검증 결과" 참고**

## 검증 결과

**✅ PASS — cron 정지 실측 확인 (2026-08-27 10:56:04)**

10:45 적용 후 5분 경계 **10:50 · 10:55 두 번**을 넘긴 시점에 재측정한 결과:

```
=== watchdog.log mtime (기준선 10:45:01 과 동일해야 정상) ===
/home/brownjeon/.node-local/tradinginvest/logs/watchdog.log  mtime=2026-08-27 10:45:01.770727255 +0900
=== watchdog.log 마지막 4줄 ===
2026-08-27 10:40:01 [watchdog] 크론 중단 감지 — AGE=173820s, 마지막=2026-08-25 10:23:01
2026-08-27 10:40:01 [watchdog] SLACK_WEBHOOK_URL 미설정 — 알람 생략
2026-08-27 10:45:01 [watchdog] 크론 중단 감지 — AGE=174120s, 마지막=2026-08-25 10:23:01
2026-08-27 10:45:01 [watchdog] SLACK_WEBHOOK_URL 미설정 — 알람 생략
```

- mtime이 기준선 **10:45:01에서 전혀 움직이지 않았다.**
- 로그 마지막 항목도 10:45:01이며 **10:50 · 10:55 실행분이 없다** → 잡 2회 연속 미실행 확인.
- 적용 전에는 10:30 / 10:35 / 10:40 / 10:45로 5분마다 빠짐없이 기록되던 파일이므로,
  이 정지는 crontab 변경의 직접적인 결과다.

최종 `crontab -l` 활성 줄 재확인 (10:56:20):
```
@reboot bash /home/brownjeon/NFS/homes/brownjeon/project/HOME-SERVER_CONFIG/servers/linux/autostart/check-and-recover.sh
0 4 * * 0 bash /home/brownjeon/NFS/homes/brownjeon/project/bjj-trainning/scripts/update-ytdlp.sh
```

### 참고 — 검증에 쓰지 않은 지표

지시받은 `cron-strategy.log` mtime은 **2026-08-25 10:23:01**로, 변경 전후 모두 동일하다.
위 "검증 방법에 대한 중요한 발견"에서 설명한 대로 이 파일은 크론이 돌던 동안에도 갱신되지
않고 있었으므로 정지 여부를 판별할 수 없다. 파일 자체는 존재한다(56MB).

### 부수 조치

백업본과 스테이징 파일에 `CRON_SECRET` 평문이 들어 있어 권한을 `600`으로 제한했다.
- `/home/brownjeon/crontab-backup-20260827103912.txt` (변경 전 원본, 3677 bytes)
- `/home/brownjeon/crontab-new-20260827.txt` (적용에 사용한 새 내용, 4729 bytes)

## 최종 요약 (사용자용)

코인매매(TradingInvest) 프로젝트가 비활성화된 상태인데도 crontab에 잡 11개가 그대로 남아
매분 죽은 앱(localhost:3002)을 계속 호출하고 있었습니다. 이번에 그 잡들을 전부 **주석 처리**해서
더 이상 실행되지 않게 했습니다. 지우지 않고 주석으로 남긴 이유는 나중에 프로젝트를 다시 켤 때
`#` 하나만 지우면 그대로 복원되고, 왜 껐는지 이유도 crontab 안에 남기 때문입니다.

같은 crontab을 쓰는 **HOME-SERVER 재부팅 자동복구**와 **bjj yt-dlp 주간 업데이트** 두 줄은
손대지 않고 그대로 보존했으며, 적용 후 실제로 남아 있는지 눈으로 대조해 확인했습니다.
변경 전 원본은 `/home/brownjeon/crontab-backup-20260827103912.txt`에 백업해 두었습니다.

작업 중 두 가지를 추가로 확인했습니다. 첫째, 재부팅 자동복구 스크립트의 복구 대상 목록에
코인매매는 들어 있지 않아서 재부팅해도 코인매매가 되살아나지 않습니다. 둘째, 검증을 위해 보던
`cron-strategy.log`는 사실 **크론이 돌고 있을 때도 갱신되지 않는 파일**이었습니다
(`curl -s`가 실패 시 아무것도 출력하지 않아 로그에 쓰이는 내용이 없기 때문). 그래서 실제 검증은
5분마다 반드시 기록을 남기는 `watchdog.log`가 멈추는지로 확인했습니다.
