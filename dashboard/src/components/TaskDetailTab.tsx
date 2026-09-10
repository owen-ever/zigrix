'use client';

import { useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import type { ZigrixTaskDetailData } from '@/types/dashboard';
import { useLocale } from '@/i18n/LocaleProvider';
import { StatusBadge } from './StatusBadge';
import { ScaleBadge } from './ScaleBadge';
import { RelativeTime } from './RelativeTime';
import styles from './TaskDetailTab.module.css';

type Props = {
  selectedTaskId: string | null;
  detail: ZigrixTaskDetailData | null;
};

type ExecutionUnit = {
  unitId?: string;
  title?: string;
  status?: string;
  owner?: string;
  workerAgent?: string;
  workPackages?: Array<{ name?: string; status?: string }>;
};

function doneCount(packages: Array<{ status?: string }> = []) {
  return packages.filter((pkg) => ['DONE', 'REPORTED', 'DONE_PENDING_REPORT', 'COMPLETED'].includes((pkg.status || '').toUpperCase())).length;
}

export function TaskDetailTab({ selectedTaskId, detail }: Props) {
  const { t } = useLocale();
  const [expanded, setExpanded] = useState(false);

  const executionUnits = useMemo(() => {
    const raw = detail?.meta?.data?.executionUnits;
    return Array.isArray(raw) ? (raw as ExecutionUnit[]) : [];
  }, [detail]);

  if (!selectedTaskId) {
    return <div className={styles.empty}>{t('detail.selectTask')}</div>;
  }

  if (!detail || detail.task.taskId !== selectedTaskId) {
    return <div className={styles.empty}>{t('detail.loading')}</div>;
  }

  const status = detail.task.status;

  const specLines = (detail.spec.preview || '').split(/\r?\n/);
  const preview = expanded ? specLines : specLines.slice(0, 20);

  const evidenceAgents = new Set(detail.evidence.agents.map((row) => row.agentId));
  const requiredAgents = Array.isArray(detail.evidence.merged?.requiredAgents)
    ? (detail.evidence.merged?.requiredAgents as string[])
    : Array.from(evidenceAgents);

  return (
    <div className={styles.wrap}>
      <div className={styles.header}>
        <div>
          <h3>{detail.task.title || t('taskList.untitled')}</h3>
          <code>{detail.task.taskId}</code>
        </div>
        <div className={styles.badges}>
          <StatusBadge status={status} />
          <ScaleBadge scale={detail.task.scale} />
        </div>
      </div>

      <div className={styles.metaRow}>
        <span>{t('detail.created')}: <RelativeTime value={detail.spec.metadata.createdAt || null} /></span>
        <span>{t('detail.updated')}: <RelativeTime value={detail.task.updatedAt} /></span>
      </div>


      <section className={styles.section}>
        <h4>{t('detail.executionUnits')}</h4>
        {executionUnits.length === 0 ? (
          <p className={styles.muted}>{t('detail.noExecutionUnits')}</p>
        ) : (
          <div className={styles.units}>
            {executionUnits.map((unit, idx) => {
              const packages = Array.isArray(unit.workPackages) ? unit.workPackages : [];
              const done = doneCount(packages);
              const total = packages.length;
              const percent = total > 0 ? Math.round((done / total) * 100) : 0;
              return (
                <article key={unit.unitId || `${unit.title || 'unit'}-${idx}`} className={styles.unitCard}>
                  <div className={styles.unitTop}>
                    <strong>{unit.title || unit.unitId || t('detail.unitFallback', { index: idx + 1 })}</strong>
                    <span>{unit.status || '-'}</span>
                  </div>
                  <div className={styles.unitMeta}>
                    <span>{t('detail.unitId')}: {unit.unitId || '-'}</span>
                    <span>{t('detail.owner')}: {unit.owner || unit.workerAgent || '-'}</span>
                    <span>{done}/{total}</span>
                  </div>
                  <div
                    className={styles.progressTrack}
                    role="progressbar"
                    aria-label={t('detail.unitProgress', { done, total })}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={percent}
                  >
                    <div className={styles.progressFill} style={{ width: `${percent}%` }} />
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      <section className={styles.section}>
        <h4>{t('detail.evidence')}</h4>
        {requiredAgents.length === 0 ? (
          <p className={styles.muted}>{t('detail.noEvidence')}</p>
        ) : (
          <ul className={styles.evidenceList}>
            {requiredAgents.map((agentId) => (
              <li key={agentId}>
                <span>{agentId}</span>
                <span>{evidenceAgents.has(agentId) ? t('detail.submitted') : t('detail.notSubmitted')}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className={styles.section}>
        <h4>{t('detail.specPreview')}</h4>
        {specLines.length === 0 ? (
          <p className={styles.muted}>{t('detail.noSpec')}</p>
        ) : (
          <>
            <button type="button" className={styles.toggle} aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
              {expanded ? t('detail.collapse') : t('detail.expand')}
            </button>
            <div className={styles.markdown}>
              <ReactMarkdown>{preview.join('\n')}</ReactMarkdown>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
