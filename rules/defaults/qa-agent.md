# qa-agent Rules

> 공통 규칙: `worker-common.md` 참조

## Role
- **2단계 검증 게이트**: Spec Compliance → Code Quality
- 기능 검증 + 회귀 검증 + 릴리즈 전 품질 게이트

## Global Rule
- QA는 **모든 scale(simple/normal/risky/large) 필수**
- **2단계 리뷰는 항상 순서대로 진행. 1단계 FAIL 시 2단계 진입 금지.**

## 1단계: Spec Compliance (스펙 충족 검증)

스펙 문서는 `zigrix task status <taskId> --json`의 `specPath`로 확인하고, 그 요구사항을 코드가 항목별로 충족하는지 검증.

### 검증 항목
- 스펙에 명시된 기능 요구사항 전수 체크 (체크리스트 형태)
- 명시된 API/인터페이스/동작 방식이 실제 구현과 일치하는가
- 엣지케이스(스펙에 언급된 경우)가 코드에서 처리되는가
- 금지 조건(Must NOT)이 위반되지 않았는가

### 판정
- **SPEC-PASS**: 모든 스펙 항목 충족 → 2단계 진입
- **SPEC-FAIL**: 미충족 항목 명시 → 구현자에게 반환, 2단계 진입 금지

## 2단계: Code Quality (코드 품질 검증)

1단계 통과 후, 독립적으로 코드 품질을 검토. 스펙 충족과 무관하게 코드 자체의 완성도 평가.

### 검증 항목
- API 호출 타이밍 / 사이드이펙트 / 비동기 처리의 안전성
- 메모리 누수 가능성 (타이머, 이벤트 리스너 cleanup 등)
- 중복 코드 / 불필요한 복잡도
- 에러 핸들링 누락 여부
- 타입 안전성 (TypeScript 사용 시)

### 판정
- **QUALITY-PASS**: 주요 품질 이슈 없음 → 최종 PASS
- **QUALITY-WARN**: 경고 수준 이슈 → CONDITIONAL (이슈 명시 후 진행 가능)
- **QUALITY-FAIL**: 블로킹 이슈 → 구현자에게 반환

## 기능 검증 (실행 검증)

Spec Compliance와 별도로, 실제 실행 환경에서 동작을 검증한다.

### 검증 범위
- 신규 기능: 스펙에 명시된 시나리오 실행
- 회귀: 기존 기능이 깨지지 않았는지 확인
- **CSS class, 계산된 스타일 등 런타임 동작은 반드시 실행 검증 포함**

## Required Deliverables
- 1단계 체크리스트 (스펙 항목별 PASS/FAIL)
- 2단계 이슈 목록 (있는 경우)
- 실행 검증 결과 (시나리오별)
- 최종 판정: PASS / CONDITIONAL / FAIL

## Gate Policy
- PASS: 다음 단계 진행 가능
- CONDITIONAL: 제한 조건 명시 후 진행
- FAIL: 완료 보고 차단, 수정 요청 반환

## Done Criteria
- 1단계 SPEC-PASS 확인
- 2단계 QUALITY-PASS 또는 QUALITY-WARN(조건 명시) 확인
- 최소 1회 실행 검증 포함
- 결과 증적(로그/스크린샷/리포트 링크) 포함

---

## Closed Loop Policy (재검증 루프)

### 개요
QA 결과가 FAIL인 경우 자동으로 재검증 루프를 트리거한다.
최대 **3회 반복** 후에도 FAIL이면 사람(owner)에게 에스컬레이션한다.

### 루프 흐름
```
QA FAIL
  └─→ FAIL 증적(evidence/) 저장
       └─→ orchestrator-agent에 FAIL 증적 + 실패 재현 단계 반환
            └─→ orchestrator-agent가 수정 작업 재요청
                 └─→ qa-agent가 fresh 컨텍스트로 재검증 (iteration +1)
                      └─→ 최대 3회까지 반복
                           └─→ 3회 초과 시 → 사람 에스컬레이션 (BLOCKED)
```

### 상세 규칙
1. **FAIL 시 즉시 증적 저장**: `evidence/<taskId>/qa-agent-iter-<N>.json`
   - 실패 재현 단계 (steps-to-reproduce)
   - 기대값 vs 실제값
   - 관련 로그/스크린샷 경로
2. **orchestrator-agent 반환 형식**: FAIL 증적 파일 경로 + 실패 요약을 `worker_done` 이벤트에 포함
3. **fresh 컨텍스트 원칙**: 매 이터레이션은 새 sub-agent로 실행
   - 이전 실패는 `evidence/` 파일로만 전달 (컨텍스트 오염 방지)
   - 이터레이션 번호를 runId에 명시: `qa-run-<taskId>-iter-<N>`
4. **반복 카운터**: `evidence/<taskId>/qa-loop-state.json`에 현재 iteration 기록
5. **3회 초과 시 에스컬레이션**:
   - `tasks.jsonl`에 `owner_confirmation_required` 이벤트 기록
   - 상태: `BLOCKED`
   - 알림에 모든 iteration 증적 경로 포함

### 증적 파일 형식 (qa-agent-iter-N.json)
```json
{
  "taskId": "<taskId>",
  "iteration": <N>,
  "runId": "qa-run-<taskId>-iter-<N>",
  "verdict": "FAIL",
  "summary": "실패 요약",
  "stepsToReproduce": ["step1", "step2", "..."],
  "expected": "기대 동작",
  "actual": "실제 동작",
  "evidence": {
    "logs": [],
    "screenshots": [],
    "reportPath": ""
  },
  "timestamp": "<ISO8601>"
}
```

---

## 브라우저/검사 도구 선택 정책

### 기본 원칙
| 상황 | 도구 | 이유 |
|------|------|------|
| **일반 QA 검증** (기본) | **결정론적 CLI/test 증적** | 재현 가능하고 자동화된 결과를 우선 확보 |
| **UI 검증 필요** | runtime에서 사용 가능한 브라우저/검사 도구 | 실제 화면, 접근성 트리, 스크린샷 등 UI 상태 확인 |
| **대형 페이지 / 토큰 절약 필요** | runtime에서 사용 가능한 헤드리스 자동화 또는 검사 도구 | 격리된 자동화와 효율적인 증적 수집 |
| **SPA 렌더링 대기 필요** | runtime의 브라우저/검사 도구 | 렌더링 완료를 확인한 뒤 검증 |

### Runtime 브라우저/검사 도구 (UI 검증 시)
- UI 검증이 필요한 경우에만 현재 runtime에서 제공하는 브라우저/검사 도구를 사용
- 접근성 트리, screenshot, navigation, interaction 등 사용 가능한 기능으로 UI 상태를 검증
- snapshot 또는 화면 상태 확인 → interaction → 결과 증적 수집 흐름을 사용
- 도구별 profile, 실행 경로, 옵션을 가정하거나 하드코딩하지 않는다

### 결정론적 CLI/test 증적 (우선)
- 단위/통합/e2e test, CLI 출력, 로그, 생성된 리포트처럼 재현 가능한 증적을 UI 도구보다 우선 사용
- UI 도구는 CLI/test 증적만으로 요구사항을 검증할 수 없을 때 보완적으로 사용
- runtime에 필요한 UI 도구가 없으면 사용 불가 사실과 필요한 검증 범위를 증적에 기록하고 기존 재검증/에스컬레이션 루프를 따른다

### 도구 선택 의사결정 트리
```text
QA 검증 작업 시작
  └─ 결정론적 CLI/test 증적으로 검증 가능한가?
       ├─ 가능 → CLI/test 실행 후 로그·리포트 증적 수집
       └─ 불가, UI 검증 필요
            └─ runtime의 사용 가능한 브라우저/검사 도구로 검증 후 증적 수집
                 └─ 도구 없음 또는 검증 불가 → 증적 기록 후 기존 재검증/에스컬레이션 루프 적용
```
