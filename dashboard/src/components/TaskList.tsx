'use client';

import { useMemo, useState } from 'react';
import type { TaskListItem } from '@/types/dashboard';
import { useLocale } from '@/i18n/LocaleProvider';
import type { MessageKey } from '@/i18n/messages';
import { StatusBadge } from './StatusBadge';
import { ScaleBadge } from './ScaleBadge';
import { RelativeTime } from './RelativeTime';
import styles from './TaskList.module.css';

type StatusFilter = 'ALL' | 'OPEN' | 'IN_PROGRESS' | 'BLOCKED' | 'DONE_PENDING_REPORT' | 'REPORTED';
type SortMode = 'newest' | 'oldest' | 'taskId';

type Props = {
  tasks: TaskListItem[];
  selectedTaskId: string | null;
  onSelectTask: (taskId: string) => void;
};

const FILTERS: StatusFilter[] = ['ALL', 'OPEN', 'IN_PROGRESS', 'BLOCKED', 'DONE_PENDING_REPORT', 'REPORTED'];
const SORT_MODES: SortMode[] = ['newest', 'oldest', 'taskId'];
const PAGE_SIZE = 12;

export function TaskList({ tasks, selectedTaskId, onSelectTask }: Props) {
  const { t } = useLocale();
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('ALL');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<SortMode>('newest');
  const [page, setPage] = useState(1);

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const rows = tasks.filter((task) => {
      if (statusFilter !== 'ALL' && (task.status || '') !== statusFilter) return false;
      if (!needle) return true;
      return [task.taskId, task.title || '', task.actor || ''].some((v) => v.toLowerCase().includes(needle));
    });

    const sorted = [...rows].sort((a, b) => {
      if (sort === 'taskId') return a.taskId.localeCompare(b.taskId);
      const ta = Date.parse(a.updatedAt || '') || 0;
      const tb = Date.parse(b.updatedAt || '') || 0;
      return sort === 'newest' ? tb - ta : ta - tb;
    });

    return sorted;
  }, [tasks, search, sort, statusFilter]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageItems = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  return (
    <section className={styles.wrap}>
      <div className={styles.filters}>
        <div className={styles.tabs} role="group" aria-label={t('taskList.filterLabel')}>
          {FILTERS.map((filter) => (
            <button
              key={filter}
              type="button"
              className={`${styles.tab} ${statusFilter === filter ? styles.tabActive : ''}`}
              aria-pressed={statusFilter === filter}
              title={filter}
              data-status-filter={filter}
              onClick={() => {
                setStatusFilter(filter);
                setPage(1);
              }}
            >
              {t(`status.${filter}` as MessageKey)}
            </button>
          ))}
        </div>

        <input
          className={styles.input}
          aria-label={t('taskList.searchLabel')}
          placeholder={t('taskList.searchPlaceholder')}
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(1);
          }}
        />

        <select
          className={styles.select}
          aria-label={t('taskList.sortLabel')}
          value={sort}
          onChange={(e) => {
            setSort(e.target.value as SortMode);
            setPage(1);
          }}
        >
          {SORT_MODES.map((mode) => (
            <option key={mode} value={mode}>{t(`taskList.sort.${mode}` as MessageKey)}</option>
          ))}
        </select>
      </div>

      {pageItems.length === 0 ? <p className={styles.empty}>{t('taskList.empty')}</p> : null}
      <ul className={styles.list}>
        {pageItems.map((task) => (
          <li key={task.taskId}>
            <button
              type="button"
              className={`${styles.card} ${selectedTaskId === task.taskId ? styles.cardSelected : ''}`}
              aria-pressed={selectedTaskId === task.taskId}
              onClick={() => onSelectTask(task.taskId)}
            >
              <div className={styles.cardTop}>
                <code className={styles.taskId}>{task.taskId}</code>
                <StatusBadge status={task.status} />
              </div>
              <p className={styles.title}>{task.title || t('taskList.untitled')}</p>
              <div className={styles.metaRow}>
                <ScaleBadge scale={task.scale} />
                <span>{task.actor || '-'}</span>
                <span className={styles.dot} aria-hidden="true">•</span>
                <RelativeTime value={task.updatedAt} />
              </div>
            </button>
          </li>
        ))}
      </ul>

      <nav className={styles.pagination} aria-label={t('taskList.paginationLabel')}>
        <button type="button" disabled={safePage <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
          {t('taskList.previous')}
        </button>
        <span>{t('taskList.pageOf', { page: safePage, total: totalPages })}</span>
        <button type="button" disabled={safePage >= totalPages} onClick={() => setPage((p) => Math.min(totalPages, p + 1))}>
          {t('taskList.next')}
        </button>
      </nav>
    </section>
  );
}
