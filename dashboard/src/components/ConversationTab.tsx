'use client';

import { useEffect, useRef, useState } from 'react';
import type { RoomProjectionData, RoomSteerAction, ZigrixRoomConversationData } from '@/types/dashboard';
import styles from './ConversationTab.module.css';

type Props = {
  selectedTaskId?: string | null;
  conversation?: ZigrixRoomConversationData | null;
  browserActorId?: string;
};

function statusLabel(status: 'queued' | 'delivered' | 'consumed' | 'diagnostic'): string {
  return { queued: '대기', delivered: '전달됨', consumed: '소비됨', diagnostic: '진단' }[status];
}

function diagnosticLabel(diagnostic: 'rejected' | 'delivery_unknown'): string {
  return diagnostic === 'rejected' ? '거부됨' : '전달 상태 불명';
}
function blockedLabel(reason: 'provider_auth' | 'provider_quota'): string {
  return reason === 'provider_auth' ? '인증 필요' : '할당량 또는 요청 제한';
}

function diagnosticSteers(room: RoomProjectionData) {
  return [...room.steers]
    .filter((steer) => steer.status === 'diagnostic' && steer.diagnostic)
    .sort((a, b) => b.seq - a.seq);
}

export function ConversationTab({ selectedTaskId, conversation, browserActorId }: Props) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [text, setText] = useState('');
  const [recipient, setRecipient] = useState('');
  const [selectedRecipient, setSelectedRecipient] = useState('');
  const [selectedDiagnosticId, setSelectedDiagnosticId] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const element = listRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [conversation?.rooms]);

  async function steer(room: RoomProjectionData, action: RoomSteerAction) {
    if (pending) return;
    const diagnostic = diagnosticSteers(room).find((entry) => entry.steerId === selectedDiagnosticId);
    const targetRecipient = recipient.trim() || selectedRecipient;
    if ((action === 'assume_delivered' || action === 'resend') && !diagnostic) return;
    if ((action === 'interrupt' || action === 'redirect') && !/^(codex|claude):[A-Za-z0-9._-]{1,128}$/.test(targetRecipient)) {
      setError('유효한 수신자를 입력하세요.');
      return;
    }
    setPending(`${room.roomId}:${action}`);
    setError(null);
    try {
      const response = await fetch(`/api/rooms/${encodeURIComponent(room.roomId)}/steer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          ...((action === 'interrupt' || action === 'redirect') ? {
            ...(text ? { text } : {}),
            recipient: targetRecipient,
            idempotencyKey: crypto.randomUUID(),
            ...(browserActorId ? { browserActorId } : {}),
          } : {}),
          ...((action === 'assume_delivered' || action === 'resend') && diagnostic ? { steerId: diagnostic.steerId } : {}),
        }),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(typeof payload.error === 'string' ? payload.error : `HTTP ${response.status}`);
      }
      setText('');
      setRecipient('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '조종 요청에 실패했습니다.');
    } finally {
      setPending(null);
    }
  }

  if (!conversation) {
    return selectedTaskId
      ? <div className={styles.notice}>룸 상태를 불러오는 중...</div>
      : <div className={styles.empty}>태스크를 선택해 주세요.</div>;
  }

  if (!conversation.rooms.length) {
    return <div className={styles.notice}>연결된 룸이 없습니다.</div>;
  }

  return (
    <div className={styles.wrap}>
      <div ref={listRef} className={styles.list}>
        {conversation.rooms.map((room) => {
          const diagnostics = diagnosticSteers(room);
          const diagnostic = diagnostics.find((entry) => entry.steerId === selectedDiagnosticId);
          const recipients = [...new Set(room.steers.map((entry) => entry.recipient))];
          return (
            <section key={room.roomId} className={styles.body}>
              <div className={styles.header}>
                <span className={styles.agent}>룸 {room.roomId}</span>
                <span className={styles.meta}>리스 {room.leaseEpoch}</span>
              </div>
              {room.blocked ? <div className={styles.notice}>공급자 차단: {blockedLabel(room.blocked.reason)} ({room.blocked.provider}, {room.blocked.stage})</div> : null}
              <label className={styles.meta}>
                수신자 선택
                <select
                  aria-label={`룸 ${room.roomId} 수신자 선택`}
                  value={selectedRecipient}
                  onChange={(event) => setSelectedRecipient(event.target.value)}
                >
                  <option value="">수신자를 선택하세요</option>
                  {recipients.map((entryRecipient) => <option key={entryRecipient} value={entryRecipient}>{entryRecipient}</option>)}
                </select>
              </label>
              <input
                aria-label={`룸 ${room.roomId} 수신자 입력`}
                value={recipient}
                maxLength={135}
                onChange={(event) => setRecipient(event.target.value)}
                placeholder="codex:agent 또는 claude:agent"
              />
              <textarea
                aria-label={`룸 ${room.roomId} 조종 메시지`}
                value={text}
                maxLength={32 * 1024}
                onChange={(event) => setText(event.target.value)}
                placeholder="중단 또는 리디렉션 지시를 입력하세요"
              />
              <div className={styles.header}>
                <button type="button" disabled={Boolean(pending) || !/^(codex|claude):[A-Za-z0-9._-]{1,128}$/.test(recipient.trim() || selectedRecipient)} onClick={() => void steer(room, 'interrupt')}>중단</button>
                <button type="button" disabled={Boolean(pending) || !text || !/^(codex|claude):[A-Za-z0-9._-]{1,128}$/.test(recipient.trim() || selectedRecipient)} onClick={() => void steer(room, 'redirect')}>리디렉션</button>
                <label className={styles.meta}>
                  진단 조종 선택
                  <select
                    aria-label={`룸 ${room.roomId} 진단 조종 선택`}
                    value={selectedDiagnosticId}
                    onChange={(event) => setSelectedDiagnosticId(event.target.value)}
                  >
                    <option value="">진단 조종을 선택하세요</option>
                    {diagnostics.map((entry) => <option key={entry.steerId} value={entry.steerId}>{entry.steerId}</option>)}
                  </select>
                </label>
                <button type="button" disabled={Boolean(pending) || !diagnostic} onClick={() => void steer(room, 'assume_delivered')}>전달로 처리</button>
                <button type="button" disabled={Boolean(pending) || !diagnostic} onClick={() => void steer(room, 'resend')}>다시 보내기</button>
              </div>
              <div className={styles.header}>
                <span className={styles.meta}>수명주기 이벤트</span>
              </div>
              {[...room.events].sort((a, b) => a.seq - b.seq).map((event) => (
                <article key={`${event.roomId}:${event.seq}`} className={styles.message}>
                  <header className={styles.header}>
                    <span className={styles.agent}>{event.phase}</span>
                    <span className={styles.meta}>{new Date(event.timestamp).toLocaleString('ko-KR')}</span>
                  </header>
                </article>
              ))}
              <div className={styles.header}>
                <span className={styles.meta}>조종 기록</span>
              </div>
              {[...room.steers].sort((a, b) => a.seq - b.seq).map((entry) => (
                <article key={entry.steerId} className={styles.message}>
                  <header className={styles.header}>
                    <span className={styles.agent}>{entry.kind}</span>
                    <span className={styles.meta}>{entry.status === 'diagnostic' && entry.diagnostic ? diagnosticLabel(entry.diagnostic) : statusLabel(entry.status)}</span>
                    {entry.in_flight ? <span className={styles.meta}>in-flight</span> : null}
                    {entry.assumed ? <span className={styles.meta}>assumed</span> : null}
                    <span className={styles.meta}>{entry.recipient}</span>
                    <span className={styles.meta}>{entry.transport}</span>
                  </header>
                  {entry.status === 'diagnostic' && entry.diagnostic ? <div className={styles.notice}>진단: {diagnosticLabel(entry.diagnostic)}</div> : null}
                </article>
              ))}
              {!room.events.length && !room.steers.length ? <div className={styles.notice}>룸 기록이 없습니다.</div> : null}
            </section>
          );
        })}
      </div>
      {error ? <div className={styles.notice}>{error}</div> : null}
    </div>
  );
}
