# Zigrix Dashboard — Product Requirements Document

_Created: 2026-03-16_
_Updated: 2026-03-16_

## Overview
Zigrix 전용 웹 대시보드. `zigrix.config.json`이 가리키는 runtime state(`paths.*`)를 실시간 시각화하고, 태스크 오케스트레이션 흐름을 모니터링한다. 과거 내부 대시보드의 유용한 패턴은 참고하되, Zigrix 독립 제품으로 구현한다.

## Tech Stack
- **Framework**: Next.js 15+ (App Router, SPA)
- **Language**: TypeScript
- **Styling**: CSS Modules
- **Realtime**: SSE (Server-Sent Events), WebSocket은 확장 시 검토
- **Auth**: 자체 세션 토큰 (HMAC-SHA256, httpOnly cookie)
- **Data**: `zigrix.config.json`의 `paths.*`가 가리키는 파일 읽기 + fs.watch
- **DB**: 초기 파일 기반, 확장 시 SQLite/Redis 검토
- **Package**: `zigrix-dashboard` (별도 npm 패키지 또는 zigrix monorepo)

## Layout (SPA)

```
┌─────────────────────────────────────────────────┐
│  Header: 로고 + SSE 상태 + 새로고침 + 사용자 메뉴 │
│  Status Bar: OPEN(n) IN_PROGRESS(n) BLOCKED(n)   │
│             DONE_PENDING_REPORT(n) REPORTED(n)   │
├──────────┬──────────────────────────────────────┤
│          │  [태스크 상세] [이벤트 로그] [대화 내역] │
│  Task    │──────────────────────────────────────│
│  List    │                                      │
│          │  선택된 탭 컨텐츠                      │
│  ・상태별 │                                      │
│   필터   │                                      │
│  ・검색   │                                      │
│  ・정렬   │                                      │
│  ・페이지 │                                      │
│   네이션  │                                      │
│          │                                      │
└──────────┴──────────────────────────────────────┘
```

## Pages / Views

### Task List (좌측 사이드바 — 항상 표시)
- 태스크 카드 목록 (taskId, status 뱃지, actor)
- 상태별 필터: ALL / OPEN / IN_PROGRESS / BLOCKED / DONE_PENDING_REPORT / REPORTED
- 정렬: 최신순 / 오래된순 / taskId순
- 페이지네이션 (12건/페이지)
- 클릭 시 우측 패널 업데이트
- 실시간: 새 태스크/상태 변경 자동 반영

### 우측 패널 — 탭 UI (클릭 전환)

#### Tab 1: 태스크 상세 (Task Detail)
- 상태 뱃지 (icon + 한글 라벨)
- title, scale, created, updated
- Execution Units (있을 경우):
  - unitId, title, status, workerAgent
  - workPackage별 진행률 (체크/미체크)
  - 진행률 퍼센트 바
- Spec 요약 (meta.json 기반)
- Evidence 요약 (에이전트별 제출 상태)

#### Tab 2: 이벤트 로그 (Event Log)
- tasks.jsonl 기반 이벤트 스트림
- 시간순 (최신 위)
- 포맷: `[시간] event_name task=taskId status=status actor=actor`
- worker_dispatched는 `actor → targetAgent` 표시
- 실시간 push

#### Tab 3: 대화 내역 (Conversation)
- 태스크에 연결된 room의 네이티브 로그 프로젝션을 시간순으로 표시
- 응답은 `ZigrixRoomConversationData`(`generatedAt`, `taskId`, `rooms`)이며, 각 room은 `roomId`, `taskId`, `leaseEpoch`, 이벤트(`seq`, `phase`, `timestamp`), steer 목록을 제공
- 데이터는 supervisor IPC `room.project`에 `{ roomId }`를 전달해 읽으며, 태스크의 room 목록은 `rooms/*/manifest.json`에서 `taskId`로 읽기 전용 매칭
- 이벤트는 room별 `seq`를 기준으로 정렬하고 roomId와 phase를 함께 표시
- steer 상태는 `queued → delivered → consumed` 순서로 표시
- `diagnostic` 상태는 `rejected` 또는 `delivery_unknown` 사유를 표시
- `assumed` steer에는 assumed 뱃지를 표시하고, `in_flight` steer에는 전달 진행 상태를 표시
- 사용자는 supervisor IPC `room.steer`로만 steer를 전송한다:
  - `interrupt`: roomId, taskId, leaseEpoch, action, transport, idempotencyKey, payload[, turnId]
  - `redirect`: roomId, taskId, leaseEpoch, action, interruptIdempotencyKey, inputIdempotencyKey, payload
  - `assume_delivered`: roomId, taskId, leaseEpoch, action, steerId
  - `resend`: roomId, taskId, leaseEpoch, action, transport, steerId
- IPC 응답 후 room projection을 다시 읽어 확정 상태를 반영하며, 클라이언트는 전달 성공을 추정하지 않는다

### Status Bar (헤더 하단)
- 상태별 태스크 수 (OPEN, IN_PROGRESS, BLOCKED, DONE_PENDING_REPORT, REPORTED)

## Authentication

### 위협 모델
- 외부 노출 시 오케스트레이션 데이터 전체 노출 위험
- 태스크 데이터에 내부 프로젝트 정보 포함 가능
- 대화 내역에 민감 코드/토큰 포함 가능

### 최초 Setup Flow
1. 서버 시작 후 첫 접속 → 관리자 계정 존재 여부 확인
2. 계정 없음 → Setup 화면 표시
   - 관리자 username 입력
   - password 입력 (최소 8자)
   - password 확인
3. bcrypt 해시 + JWT secret(crypto.randomBytes(64)) 생성
4. `path.join(paths.baseDir, "dashboard.json")`에 저장 (파일 권한 600)
5. 자동 로그인 → 대시보드 진입
6. Setup 화면은 관리자 존재 시 404

### 인증 흐름
- POST `/api/auth/login` → username + password → bcrypt 검증
- 성공: HMAC-SHA256 세션 토큰 발급 (httpOnly cookie)
- 세션 TTL: 12시간
- 로그아웃: cookie 삭제
- SSE 연결 시 cookie 기반 인증
- 미인증 접근: `/login` 리다이렉트

### 보안 체크리스트
- [ ] bcrypt cost factor ≥ 12
- [ ] 세션 secret은 파일 권한 600
- [ ] CORS origin 제한 (기본 localhost, 설정 확장 가능)
- [ ] Rate limit on login: 5회/분
- [ ] Setup endpoint는 관리자 존재 시 404 반환
- [ ] SSE handshake에서 cookie 토큰 검증
- [ ] 에러 메시지에 내부 정보 노출 금지
- [ ] 타이밍 안전 비교 (timingSafeEqual)

## Realtime (SSE)

### 서버
- `paths.baseDir` 디렉토리 fs.watch (recursive)
- 변경 감지 시 변경 유형 판별 → 해당 클라이언트에 이벤트 push

### 이벤트 타입
| SSE Event | 내용 |
|-----------|------|
| `update` | 초기 로드 시 overview 전체 |
| `event_update` | recentEvents, taskHistory, bucketCounts 변경 |
| `conversation_update` | 특정 태스크 대화 스트림 변경 |
| `task_detail_update` | 특정 태스크 상세 변경 |

### 재연결 정합성
- 클라이언트 재연결 시 `lastEventTs` 쿼리 파라미터 전달
- 서버: 해당 timestamp 이후 누락 이벤트 보충 push
- fallback: `lastEventTs` 없으면 전체 overview 재전송 (기존 `update` 이벤트)

### 클라이언트
- 수신 시 해당 영역만 업데이트 (전체 새로고침 X)
- 머지 로직으로 중복 제거
- SSE 연결 끊김 시 자동 재연결 (EventSource 기본 동작)

## Data Sources

### Primary: `zigrix.config.json`이 가리키는 runtime files
| 파일 | 용도 |
|------|------|
| `tasks/*.meta.json` | 태스크 메타데이터 |
| `tasks/*.md` | 태스크 스펙 (마크다운) |
| `tasks.jsonl` | 이벤트 로그 (append-only) |
| `evidence/<taskId>/*.json` | 에이전트별 증적 |
| `evidence/<taskId>/_merged.json` | 병합 증적 |
| `index.json` | 상태 프로젝션 (derived) |
| `zigrix.config.json` | 에이전트/규칙 설정 |

### Secondary: Native supervisor room projection (대화 내역)
- `room.project` IPC: `{ roomId }`로 `RoomProjectionData`를 조회
- `room.steer` IPC: interrupt, redirect, assume_delivered, resend의 closed request를 전송
- room manifest는 태스크와 room의 읽기 전용 연결에만 사용하며, 대시보드는 room 상태나 manifest를 직접 수정하지 않음

### Dashboard Config: `path.join(paths.baseDir, "dashboard.json")`
- 관리자 계정 해시
- 세션 secret
- CORS 설정
- 기타 대시보드 설정

## Implementation Notes

### 1. 에이전트 목록: 동적 로딩
대시보드는 `zigrix.config.json`의 `agents.registry`에서 동적으로 읽는다. 사용자마다 에이전트 구성이 다를 수 있으므로 하드코딩 금지.

### 2. 데이터 경로: 설정 기반
대시보드는 `zigrix.config.json`의 경로 계약을 따른다. 런타임 경로는 설정 기반으로 해석하고 직접 절대경로를 박지 않는다.

### 3. Task Status 추론: 우선순위 명확화
```
meta.json.status > events 기반 추론(inferTaskStatus) > index.json
```
meta.json에 status 필드가 있으면 그것이 SoT. 없거나 stale할 경우 이벤트 기반 추론 fallback.

### 4. 대화 프로젝션 머지 성능 개선
매 업데이트마다 전체 room projection을 JSON 직렬화 + 문자열 비교하면 room/steer가 커질수록 병목이 생길 수 있다.
→ roomId별 마지막 event `seq`와 steer 상태 기반 경량 비교로 교체. 전체 직렬화는 디버그 전용.

### 5. Rate Limit
IP 기반 윈도우 카운터, 5회/분 초과 시 429.

## CLI Integration (current)
```bash
# 대시보드 서버 시작 (foreground)
zigrix dashboard              # default: 3838
zigrix dashboard --port 3939  # explicit port override

# 종료: Ctrl+C
```

> Note: `start/stop/status` 서브커맨드는 아직 없음. 현재 v1은 foreground 실행 모델이다.

## Non-goals (v1)
- 대시보드에서 태스크 생성/수정 (읽기 전용, 중단만 가능)
- 멀티 유저 / RBAC
- 모바일 최적화 (데스크톱 우선)
- 다크 모드 (v2)
- 에이전트 카드 그리드 (v2 검토)

## 참고 구현 포인트
- `OrchestrationClient.tsx`: 레이아웃, 머지 로직, 스크롤 관리
- `orchestration-store.ts`: 데이터 로딩, 이벤트 파싱, 세션 해석
- `auth.ts`: HMAC 세션 토큰 패턴
- `auth-login-rate-limit.ts`: Rate limit 패턴
- `stream/route.ts`: SSE 구현 패턴
- CSS Modules: 스타일 패턴

## 구현 우선순위
1. 프로젝트 초기화 (Next.js + TypeScript)
2. 인증 (Setup + Login + 세션 + Rate Limit)
3. 데이터 로딩 레이어 (orchestration-store 포팅, 동적 에이전트/경로)
4. 좌측 Task List
5. 우측 태스크 상세 탭
6. 우측 이벤트 로그 탭
7. 우측 대화 내역 탭 (native room projection + supervisor steer)
8. SSE 실시간 (재연결 정합성 포함)
9. CLI 통합 (`zigrix dashboard [--port]` foreground 모델)
ound 모델)
nd 모델)
