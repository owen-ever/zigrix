'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type {
  CanonicalOverviewData,
  DashboardCommandKind,
  DashboardIntervention,
  GoalRecord,
  JsonValue,
} from '@/types/dashboard';
import { useLocale } from '@/i18n/LocaleProvider';
import { isMessageKey } from '@/i18n/messages';
import type { Translator } from '@/i18n/format';
import { classifyCapabilityReason, describeCapabilityReason, describeCleanupBlock } from '@/i18n/reasons';
import styles from './DashboardClient.module.css';

export type DashboardCommandSubmission = {
  goalId: string;
  taskId: string | null;
  expectedRevision: number;
  kind: DashboardCommandKind;
  payload: JsonValue;
};

/** Command feedback is stored as data and rendered in the current locale. */
export type DashboardCommandFeedback =
  | { tone: 'success' | 'error' | 'pending'; kind: DashboardCommandKind; status: string }
  | { tone: 'error'; code: string | null };

type Props = {
  canonical: CanonicalOverviewData;
  submittingKind: DashboardCommandKind | null;
  feedback: DashboardCommandFeedback | null;
  onSubmitCommand: (submission: DashboardCommandSubmission) => Promise<void>;
};

/**
 * A disabled reason as rendered: localized text for the operator plus the raw
 * server diagnostic (never rewritten) for `data-reason`.
 */
type DisabledReasonValue = { text: string; raw: string | null; code: string | null };

/**
 * Server-provided capability reasons are Zigrix-owned presentation: they are
 * mapped to catalog text through the reason registry while the raw string is
 * preserved verbatim. Client-side validation reasons are plain catalog text.
 */
function capabilityReason(
  canonical: CanonicalOverviewData,
  kind: DashboardCommandKind,
  t: Translator,
  localReason: string | null = null,
): DisabledReasonValue | null {
  const capability = canonical.capabilities?.[kind];
  if (!capability?.enabled) {
    const raw = capability?.reason || null;
    if (raw === null) return { text: t('canonical.capabilityUnavailable'), raw: null, code: null };
    return {
      text: describeCapabilityReason(t, raw, capability?.reasonCode),
      raw,
      code: classifyCapabilityReason(raw, capability?.reasonCode)?.code ?? null,
    };
  }
  return localReason === null ? null : { text: localReason, raw: null, code: null };
}

/** Localized description keyed by the raw lifecycle code; unknown lifecycles show the raw server reason. */
function describeIntervention(item: DashboardIntervention, t: Translator): string {
  if (item.lifecycle === 'cleanup_blocked' && item.reasonCode) return describeCleanupBlock(t, item.reasonCode, item.reason);
  if (['command_conflict', 'command_intervention'].includes(item.lifecycle) && item.reasonCode) return describeCapabilityReason(t, item.reason, item.reasonCode);
  const key = `intervention.${item.lifecycle}`;
  return isMessageKey(key) ? t(key) : item.reason;
}

function describeFeedback(feedback: DashboardCommandFeedback, t: Translator): string {
  if ('kind' in feedback) {
    return t('canonical.commandResult', { kind: feedback.kind, status: feedback.status });
  }
  const key = feedback.code ? `error.code.${feedback.code}` : null;
  const description = key && isMessageKey(key) ? t(key) : t('error.command');
  return feedback.code ? `${description} (${feedback.code})` : description;
}

function DisabledReason({ id, reason }: { id: string; reason: DisabledReasonValue | null }) {
  if (!reason) return null;
  return (
    <span
      id={id}
      className={styles.controlReason}
      data-reason={reason.raw ?? undefined}
      data-reason-code={reason.code ?? undefined}
    >
      {reason.text}
    </span>
  );
}

export function CanonicalControlPanel({
  canonical,
  submittingKind,
  feedback,
  onSubmitCommand,
}: Props) {
  const { t } = useLocale();
  const [selectedGoalId, setSelectedGoalId] = useState(canonical.goals[0]?.goalId || '');
  const [taskTarget, setTaskTarget] = useState('');
  const [ownerTaskId, setOwnerTaskId] = useState('');
  const [ownerUnitId, setOwnerUnitId] = useState('');
  const [runtimeTaskId, setRuntimeTaskId] = useState('');
  const [interventionFilter, setInterventionFilter] = useState('all');
  const [followUpMessage, setFollowUpMessage] = useState('');
  const [ownerId, setOwnerId] = useState('');
  const [runtimeId, setRuntimeId] = useState('');
  const [gateId, setGateId] = useState('');
  const [gateResolution, setGateResolution] = useState<'approved' | 'rejected'>('approved');
  const [gateNote, setGateNote] = useState('');

  useEffect(() => {
    if (!canonical.goals.some((goal) => goal.goalId === selectedGoalId)) {
      setSelectedGoalId(canonical.goals[0]?.goalId || '');
    }
  }, [canonical.goals, selectedGoalId]);

  const selectedGoal = useMemo<GoalRecord | null>(
    () => canonical.goals.find((goal) => goal.goalId === selectedGoalId) || null,
    [canonical.goals, selectedGoalId],
  );
  const ownerMembership = useMemo(
    () => selectedGoal?.taskMemberships.find((membership) => membership.taskId === ownerTaskId) || null,
    [ownerTaskId, selectedGoal],
  );

  useEffect(() => {
    const memberships = selectedGoal?.taskMemberships || [];
    if (taskTarget && !memberships.some((membership) => membership.taskId === taskTarget)) {
      setTaskTarget('');
    }
    if (ownerTaskId && !memberships.some((membership) => membership.taskId === ownerTaskId)) {
      setOwnerTaskId('');
    }
    if (runtimeTaskId && !memberships.some((membership) => membership.taskId === runtimeTaskId)) {
      setRuntimeTaskId('');
    }
  }, [ownerTaskId, runtimeTaskId, selectedGoal, taskTarget]);

  useEffect(() => {
    if (ownerUnitId && !ownerMembership?.requiredUnitIds.includes(ownerUnitId)) {
      setOwnerUnitId('');
    }
  }, [ownerMembership, ownerUnitId]);

  const lifecycleFilters = useMemo(
    () => [...new Set(canonical.interventions.map((item) => item.lifecycle))].sort(),
    [canonical.interventions],
  );

  const interventions = useMemo(
    () => canonical.interventions.filter((item) => (
      item.goalId === selectedGoalId
      && (interventionFilter === 'all' || item.lifecycle === interventionFilter)
    )),
    [canonical.interventions, interventionFilter, selectedGoalId],
  );

  const worktrees = useMemo(
    () => canonical.worktrees.filter((worktree) => worktree.ownership.goalId === selectedGoalId),
    [canonical.worktrees, selectedGoalId],
  );

  const dagEdges = selectedGoal?.dagEdges || [];

  const commands = useMemo(
    () => canonical.commands.filter((command) => command.request.goalId === selectedGoalId),
    [canonical.commands, selectedGoalId],
  );

  const submit = async (
    event: FormEvent,
    kind: DashboardCommandKind,
    payload: JsonValue,
    taskId: string | null,
  ) => {
    event.preventDefault();
    const taskScoped = kind === 'retry'
      || kind === 'reassign_owner'
      || kind === 'reassign_runtime'
      || kind === 'resolve_gate';
    const goalScoped = kind === 'pause' || kind === 'resume';
    if (
      !selectedGoal
      || submittingKind !== null
      || !canonical.capabilities?.[kind]?.enabled
      || (taskScoped && taskId === null)
      || (goalScoped && taskId !== null)
    ) {
      return;
    }
    await onSubmitCommand({
      goalId: selectedGoal.goalId,
      taskId,
      expectedRevision: selectedGoal.revision,
      kind,
      payload,
    });
  };

  if (!selectedGoal) {
    return (
      <section className={styles.canonicalPanel} aria-labelledby="canonical-panel-title">
        <div className={styles.canonicalHeading}>
          <h1 id="canonical-panel-title">{t('canonical.title')}</h1>
          <span>{t('canonical.highWatermark')}: <code>{canonical.highWatermarkEventId}</code></span>
        </div>
        <p role="status" aria-live="polite">{t('canonical.noGoals')}</p>
      </section>
    );
  }

  const pauseState = canonical.goalControls?.find((state) => state.goalId === selectedGoal.goalId)?.pause.state
    ?? (selectedGoal.status === 'paused' ? 'paused' : 'running');
  const busy = submittingKind !== null;
  const followUpReason = capabilityReason(
    canonical,
    'follow_up',
    t,
    followUpMessage.length > 0 ? null : t('canonical.requiredValue'),
  );
  const pauseReason = capabilityReason(canonical, 'pause', t);
  const resumeReason = capabilityReason(canonical, 'resume', t);
  const retryReason = capabilityReason(canonical, 'retry', t, taskTarget ? null : t('canonical.requiredTask'));
  const ownerLocalReason = !ownerTaskId
    ? t('canonical.requiredTask')
    : !ownerUnitId
      ? t('canonical.requiredUnit')
      : ownerId.length > 0
        ? null
        : t('canonical.requiredValue');
  const ownerReason = capabilityReason(canonical, 'reassign_owner', t, ownerLocalReason);
  const runtimeReason = capabilityReason(
    canonical,
    'reassign_runtime',
    t,
    !runtimeTaskId ? t('canonical.requiredTask') : runtimeId.length > 0 ? null : t('canonical.requiredValue'),
  );
  const gateReason = capabilityReason(
    canonical,
    'resolve_gate',
    t,
    !taskTarget ? t('canonical.requiredTask') : gateId.length > 0 ? null : t('canonical.requiredValue'),
  );
  const describedReason = (reason: DisabledReasonValue | null): DisabledReasonValue | null => (
    busy ? { text: t('canonical.busyReason'), raw: null, code: null } : reason
  );
  const followUpDisabledReason = describedReason(followUpReason);
  const pauseDisabledReason = describedReason(pauseReason);
  const resumeDisabledReason = describedReason(resumeReason);
  const retryDisabledReason = describedReason(retryReason);
  const ownerDisabledReason = describedReason(ownerReason);
  const runtimeDisabledReason = describedReason(runtimeReason);
  const gateDisabledReason = describedReason(gateReason);

  return (
    <section className={styles.canonicalPanel} aria-labelledby="canonical-panel-title">
      <div className={styles.canonicalHeading}>
        <h1 id="canonical-panel-title">{t('canonical.title')}</h1>
        <span>{t('canonical.highWatermark')}: <code>{canonical.highWatermarkEventId}</code></span>
      </div>

      <div className={styles.canonicalGrid}>
        <section className={styles.canonicalCard} aria-labelledby="canonical-goals-title">
          <h2 id="canonical-goals-title">{t('canonical.goals')}</h2>
          <div className={styles.goalList}>
            {canonical.goals.map((goal) => (
              <button
                type="button"
                key={goal.goalId}
                className={goal.goalId === selectedGoalId ? styles.goalActive : styles.goalButton}
                aria-pressed={goal.goalId === selectedGoalId}
                onClick={() => setSelectedGoalId(goal.goalId)}
              >
                <code>{goal.goalId}</code>
                <span><code>{goal.status}</code> · {t('canonical.goalRevision')} {goal.revision}</span>
              </button>
            ))}
          </div>
          <dl className={styles.factList}>
            <div><dt>{t('canonical.coordinator')}</dt><dd><code>{selectedGoal.coordinatorBinding.coordinatorAgentId || 'null'}</code></dd></div>
            <div><dt>{t('canonical.pauseState')}</dt><dd data-pause-state={pauseState}>{t(`canonical.pauseState.${pauseState}`)}</dd></div>
          </dl>
        </section>

        <section className={styles.canonicalCard} aria-labelledby="canonical-tasks-title">
          <h2 id="canonical-tasks-title">{t('canonical.tasks')}</h2>
          <ul className={styles.compactList}>
            {selectedGoal.taskMemberships.map((membership) => (
              <li key={membership.taskId}>
                <code>{membership.taskId}</code><span>{membership.lifecycle}</span>
              </li>
            ))}
            {selectedGoal.taskMemberships.length === 0 ? <li>{t('canonical.noItems')}</li> : null}
          </ul>
          <h3>{t('canonical.dag')}</h3>
          <ul className={styles.compactList}>
            {dagEdges.map((edge) => (
              <li key={`${edge.prerequisiteTaskId}:${edge.dependentTaskId}`}>
                <code>{edge.prerequisiteTaskId}</code><span aria-hidden="true">→</span><code>{edge.dependentTaskId}</code>
              </li>
            ))}
            {dagEdges.length === 0 ? <li>{t('canonical.noItems')}</li> : null}
          </ul>
        </section>

        <section className={styles.canonicalCard} aria-labelledby="canonical-worktrees-title">
          <h2 id="canonical-worktrees-title">{t('canonical.worktrees')}</h2>
          <ul className={styles.worktreeList}>
            {worktrees.map((worktree) => (
              <li key={worktree.worktreeId}>
                <div><code>{worktree.worktreeId}</code><span>{worktree.lifecycle}</span></div>
                <small>{t('canonical.taskIdentity')}: <code>{worktree.ownership.taskId}</code></small>
                <small>{t('canonical.repositoryIdentity')}: <code>{worktree.ownership.repositoryId}</code></small>
                <small>{t('canonical.path')}: <code>{worktree.worktreePath}</code></small>
                <small>{t('canonical.branch')}: <code>{worktree.branchName}</code></small>
                {worktree.cleanupBlock ? (
                  <small
                    className={styles.controlReason}
                    data-cleanup-block={`${worktree.cleanupBlock.code}: ${worktree.cleanupBlock.detail}`}
                    data-cleanup-code={worktree.cleanupBlock.code}
                  >
                    {describeCleanupBlock(t, worktree.cleanupBlock.code, worktree.cleanupBlock.detail)} <code>{worktree.cleanupBlock.code}</code>
                  </small>
                ) : null}
              </li>
            ))}
            {worktrees.length === 0 ? <li>{t('canonical.noItems')}</li> : null}
          </ul>
        </section>

        <section className={styles.canonicalCard} aria-labelledby="canonical-interventions-title">
          <div className={styles.cardHeadingRow}>
            <h2 id="canonical-interventions-title">{t('canonical.interventions')}</h2>
            <label>
              <span className={styles.srOnly}>{t('canonical.interventionFilter')}</span>
              <select value={interventionFilter} onChange={(event) => setInterventionFilter(event.target.value)}>
                <option value="all">{t('canonical.allInterventions')}</option>
                {lifecycleFilters.map((lifecycle) => {
                  const key = `intervention.${lifecycle}`;
                  return <option key={lifecycle} value={lifecycle}>{isMessageKey(key) ? t(key) : lifecycle}</option>;
                })}
              </select>
            </label>
          </div>
          <ul className={styles.compactList}>
            {interventions.map((item, index) => (
              <li key={`${item.taskId}:${item.reason}:${index}`} data-reason={item.reason} data-reason-code={item.reasonCode}
                data-intervention-kind={item.lifecycle} data-gate-id={item.gateId}>
                <code>{item.taskId}</code>{item.gateId ? <code>{item.gateId}</code> : null}<span>{item.lifecycle}</span><strong>{describeIntervention(item, t)}</strong>
              </li>
            ))}
            {interventions.length === 0 ? <li>{t('canonical.noItems')}</li> : null}
          </ul>
        </section>
      </div>

      <section className={styles.commandSection} aria-labelledby="canonical-controls-title">
        <h2 id="canonical-controls-title">{t('canonical.controls')}</h2>
        <label className={styles.commandTarget}>
          <span>{t('canonical.taskTarget')}</span>
          <select value={taskTarget} onChange={(event) => setTaskTarget(event.target.value)}>
            <option value="">{t('canonical.goalTarget')}</option>
            {selectedGoal.taskMemberships.map((membership) => (
              <option key={membership.taskId} value={membership.taskId}>{membership.taskId}</option>
            ))}
          </select>
        </label>

        <div className={styles.commandGrid}>
          <form className={styles.commandForm} onSubmit={(event) => void submit(event, 'follow_up', { message: followUpMessage }, taskTarget || null)}>
            <label><span>{t('canonical.followUpMessage')}</span><textarea value={followUpMessage} onChange={(event) => setFollowUpMessage(event.target.value)} /></label>
            <button type="submit" disabled={busy || followUpReason !== null} aria-describedby={followUpDisabledReason ? 'follow-up-disabled-reason' : undefined}>{submittingKind === 'follow_up' ? t('canonical.submitting') : t('canonical.followUp')}</button>
            <DisabledReason id="follow-up-disabled-reason" reason={followUpDisabledReason} />
          </form>

          <form className={styles.commandForm} onSubmit={(event) => void submit(event, 'pause', {}, null)}>
            <button type="submit" disabled={busy || pauseReason !== null} aria-describedby={pauseDisabledReason ? 'pause-disabled-reason' : undefined}>{submittingKind === 'pause' ? t('canonical.submitting') : t('canonical.pause')}</button>
            <DisabledReason id="pause-disabled-reason" reason={pauseDisabledReason} />
          </form>

          <form className={styles.commandForm} onSubmit={(event) => void submit(event, 'resume', {}, null)}>
            <button type="submit" disabled={busy || resumeReason !== null} aria-describedby={resumeDisabledReason ? 'resume-disabled-reason' : undefined}>{submittingKind === 'resume' ? t('canonical.submitting') : t('canonical.resume')}</button>
            <DisabledReason id="resume-disabled-reason" reason={resumeDisabledReason} />
          </form>

          <form className={styles.commandForm} onSubmit={(event) => void submit(event, 'retry', {}, taskTarget || null)}>
            <button type="submit" disabled={busy || retryReason !== null} aria-describedby={retryDisabledReason ? 'retry-disabled-reason' : undefined}>{submittingKind === 'retry' ? t('canonical.submitting') : t('canonical.retry')}</button>
            <DisabledReason id="retry-disabled-reason" reason={retryDisabledReason} />
          </form>

          <form className={styles.commandForm} onSubmit={(event) => void submit(event, 'reassign_owner', { unitId: ownerUnitId, ownerId }, ownerTaskId || null)}>
            <label>
              <span>{t('canonical.ownerTask')}</span>
              <select value={ownerTaskId} onChange={(event) => setOwnerTaskId(event.target.value)}>
                <option value="">{t('canonical.taskTarget')}</option>
                {selectedGoal.taskMemberships.map((membership) => (
                  <option key={membership.taskId} value={membership.taskId}>{membership.taskId}</option>
                ))}
              </select>
            </label>
            <label>
              <span>{t('canonical.ownerUnit')}</span>
              <select value={ownerUnitId} onChange={(event) => setOwnerUnitId(event.target.value)}>
                <option value="">{t('canonical.ownerUnit')}</option>
                {(ownerMembership?.requiredUnitIds || []).map((unitId) => (
                  <option key={unitId} value={unitId}>{unitId}</option>
                ))}
              </select>
            </label>
            <label><span>{t('canonical.ownerId')}</span><input value={ownerId} onChange={(event) => setOwnerId(event.target.value)} /></label>
            <button type="submit" disabled={busy || ownerReason !== null} aria-describedby={ownerDisabledReason ? 'owner-disabled-reason' : undefined}>{submittingKind === 'reassign_owner' ? t('canonical.submitting') : t('canonical.reassignOwner')}</button>
            <DisabledReason id="owner-disabled-reason" reason={ownerDisabledReason} />
          </form>

          <form className={styles.commandForm} onSubmit={(event) => void submit(event, 'reassign_runtime', { runtimeId }, runtimeTaskId || null)}>
            <label>
              <span>{t('canonical.runtimeTask')}</span>
              <select value={runtimeTaskId} onChange={(event) => setRuntimeTaskId(event.target.value)}>
                <option value="">{t('canonical.taskTarget')}</option>
                {selectedGoal.taskMemberships.map((membership) => (
                  <option key={membership.taskId} value={membership.taskId}>{membership.taskId}</option>
                ))}
              </select>
            </label>
            <label><span>{t('canonical.runtimeId')}</span><input value={runtimeId} onChange={(event) => setRuntimeId(event.target.value)} /></label>
            <button type="submit" disabled={busy || runtimeReason !== null} aria-describedby={runtimeDisabledReason ? 'runtime-disabled-reason' : undefined}>{submittingKind === 'reassign_runtime' ? t('canonical.submitting') : t('canonical.reassignRuntime')}</button>
            <DisabledReason id="runtime-disabled-reason" reason={runtimeDisabledReason} />
          </form>

          <form className={styles.commandForm} onSubmit={(event) => void submit(event, 'resolve_gate', { gateId, resolution: gateResolution, note: gateNote.length > 0 ? gateNote : null }, taskTarget || null)}>
            <label><span>{t('canonical.gateId')}</span><input value={gateId} onChange={(event) => setGateId(event.target.value)} /></label>
            <label><span>{t('canonical.gateResolution')}</span><select value={gateResolution} onChange={(event) => setGateResolution(event.target.value as 'approved' | 'rejected')}><option value="approved">{t('canonical.approve')}</option><option value="rejected">{t('canonical.reject')}</option></select></label>
            <label><span>{t('canonical.gateNote')}</span><input value={gateNote} onChange={(event) => setGateNote(event.target.value)} /></label>
            <button type="submit" disabled={busy || gateReason !== null} aria-describedby={gateDisabledReason ? 'gate-disabled-reason' : undefined}>{submittingKind === 'resolve_gate' ? t('canonical.submitting') : t('canonical.resolveGate')}</button>
            <DisabledReason id="gate-disabled-reason" reason={gateDisabledReason} />
          </form>
        </div>
        {feedback ? (
          <p
            role="status"
            aria-live="polite"
            className={feedback.tone === 'error' ? styles.error : feedback.tone === 'success' ? styles.success : undefined}
          >
            {describeFeedback(feedback, t)}
          </p>
        ) : null}
      </section>

      <section className={styles.commandHistory} aria-labelledby="canonical-command-history-title">
        <h2 id="canonical-command-history-title">{t('canonical.commandHistory')}</h2>
        <div className={styles.tableScroll}>
          <table>
            <thead><tr><th>{t('canonical.commandIdColumn')}</th><th>{t('canonical.kindColumn')}</th><th>{t('canonical.taskIdColumn')}</th><th>{t('canonical.statusColumn')}</th><th>{t('canonical.eventIdColumn')}</th></tr></thead>
            <tbody>
              {commands.map((command) => (
                <tr key={command.request.commandId} data-command-id={command.request.commandId}
                  data-command-kind={command.request.kind} data-command-status={command.status}>
                  <td><code>{command.request.commandId}</code></td>
                  <td>{command.request.kind}</td>
                  <td><code>{command.request.taskId || 'null'}</code></td>
                  <td>{command.status}{command.diagnostic ? (
                    <span data-reason-code={command.diagnostic.errorCode} data-reason={command.diagnostic.rawMessage}>
                      {' '}{describeCapabilityReason(t, command.diagnostic.rawMessage, command.diagnostic.errorCode)}
                    </span>
                  ) : null}</td>
                  <td><code>{command.eventId || 'null'}</code></td>
                </tr>
              ))}
              {commands.length === 0 ? <tr><td colSpan={5}>{t('canonical.noItems')}</td></tr> : null}
            </tbody>
          </table>
        </div>
      </section>
    </section>
  );
}
