# Zigrix 오케스트레이터/역할 설정 가이드

## 개요

Zigrix는 6가지 표준 에이전트 역할을 정의하고, 태스크 디스패치 시 역할 기반으로 에이전트를 자동 선택한다.
더 이상 `orchestrator-agent`, `qa-agent` 같은 agent id가 코드에 하드코딩되어 있지 않다.
설정을 통해 어떤 에이전트가 어떤 역할을 맡을지 제어할 수 있다.

## 표준 역할 (6종)

| 역할 | 별칭 | 용도 |
|------|------|------|
| `orchestrator` | `pro`, `orchestrate` | 조율 / 실행 계획 |
| `qa` | `quality`, `test`, `testing` | QA / 회귀 검증 |
| `security` | `sec` | 보안 감사 |
| `frontend` | `front`, `ui`, `client` | UI / 클라이언트 |
| `backend` | `back`, `server`, `api` | API / DB / 서버 |
| `system` | `sys`, `infra`, `infrastructure`, `architecture` | 시스템 아키텍처 / 플랫폼 |

역할 값은 자동 정규화된다. `"infra"` → `"system"`, `"front"` → `"frontend"` 등.

## 설정 방법

### 1. 초기 설정 (onboard)

```bash
zigrix onboard --yes
```

에이전트는 네이티브 레지스트리에서 관리한다. 각 에이전트는 id, 역할, provider runtime을 명시적으로 등록한다:

```bash
zigrix agent add --id my-orch-agent --role orchestrator --runtime codex
zigrix agent add --id my-qa-agent --role qa --runtime claude
```

`zigrix onboard`은 등록된 에이전트에서 역할을 선택하고, orchestrator 역할의 에이전트를 `orchestratorId`로 설정한다.

인터랙티브 모드 (`--yes` 없이):
```bash
zigrix onboard
```
각 에이전트의 역할을 직접 선택할 수 있다.

### 2. orchestratorId 지정

```bash
zigrix onboard --orchestrator-id my-orch-agent --yes
zigrix configure --section agents --orchestrator-id my-orch-agent --yes
```

또는 설정 파일 직접 편집:
```json
{
  "agents": {
    "orchestration": {
      "orchestratorId": "my-orch-agent"
    }
  }
}
```

### 3. 에이전트 역할 변경

```bash
zigrix agent set-role backend-agent --role system
```

## 태스크 디스패치 흐름

```bash
zigrix task dispatch \
  --title "새 기능 구현" \
  --description "..." \
  --scale normal \
  --json
```

디스패치 시 Zigrix가 자동으로:

1. **스케일 정책 확인**: `rules.scales.normal` → `requiredRoles: ["orchestrator", "qa"]`
2. **역할별 에이전트 매핑**: 레지스트리에서 각 역할에 해당하는 enabled 에이전트 검색
3. **필수 에이전트 선택**: requiredRoles의 에이전트 확정 (orchestrator 역할 → `orchestratorId` 우선)
4. **후보 에이전트 식별**: optionalRoles + `CANDIDATE_ROLE_ORDER`에서 추가 가능한 에이전트 제시
5. **실행 유닛 생성**: `orchestratorId`와 `qaAgentId`를 owner로 설정

### 출력 예시 (JSON)
```json
{
  "ok": true,
  "taskId": "ZIG-20260319-001",
  "orchestratorId": "orchestrator-agent",
  "qaAgentId": "qa-agent",
  "baselineRequiredAgents": ["orchestrator-agent", "qa-agent"],
  "candidateAgents": ["frontend-agent", "backend-agent"],
  "requiredRoles": ["orchestrator", "qa"],
  "optionalRoles": ["frontend", "backend"],
  "roleAgentMap": {
    "orchestrator": ["orchestrator-agent"],
    "qa": ["qa-agent"],
    "frontend": ["frontend-agent"],
    "backend": ["backend-agent"]
  }
}
```

## 검증 규칙

| 규칙 | 설명 |
|------|------|
| 역할 정규화 | 등록/변경 시 별칭이 표준 역할로 자동 변환 |
| 미지원 역할 거부 | `"wizard"` 같은 비표준 역할 → 에러 |
| orchestratorId 검증 | orchestrator 역할 에이전트가 있을 때, orchestratorId는 반드시 레지스트리에 존재 |
| orchestratorId 제외 금지 | orchestratorId가 excluded 목록에 있으면 → 에러 |
| 스케일 역할 검증 | `rules.scales`의 역할이 표준 역할 목록에 없으면 → 경고 |

## FAQ

### Q: 기존에 하드코딩된 `orchestrator-agent` / `qa-agent`는 어떻게 되나?
A: 기본값으로 남아 있지만, 설정으로 오버라이드 가능. `orchestratorId`를 변경하면 실행 유닛의 owner, 부트 프롬프트, 필수 에이전트 목록이 모두 연동 변경된다.

### Q: 에이전트 하나가 여러 역할을 가질 수 있나?
A: 현재는 에이전트당 하나의 역할만 지원. 한 에이전트가 여러 역할을 수행해야 하면 별도 에이전트로 등록.

### Q: 새로운 역할을 추가할 수 있나?
A: 표준 역할 6종은 코드에 정의됨. 새 역할 추가는 `src/agents/roles.ts`의 `STANDARD_AGENT_ROLES` 수정 필요 (설정만으로는 불가).
