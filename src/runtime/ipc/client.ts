import crypto from 'node:crypto';
import net from 'node:net';

import {
  parseResponse,
  SupervisorIpcError,
  SUPERVISOR_IPC_MAX_FRAME_BYTES,
  type SupervisorIpcMethod,
} from './protocol.js';

export const SUPERVISOR_IPC_TIMEOUT_MS = 2_000;

export function callSupervisorIpc(
  socketPath: string,
  token: string,
  method: SupervisorIpcMethod,
  params?: unknown,
  timeoutMs = method === 'golden.run' ? 600_000 : SUPERVISOR_IPC_TIMEOUT_MS,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const requestId = crypto.randomUUID();
    let buffered = '';
    let settled = false;
    let timer: NodeJS.Timeout;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    timer = setTimeout(() => finish(() => {
      socket.destroy();
      reject(new SupervisorIpcError('timeout', 'Supervisor IPC timed out'));
    }), timeoutMs);
    socket.setEncoding('utf8');
    socket.once('error', (error) => finish(() => reject(error)));
    socket.once('close', () => finish(() => reject(new SupervisorIpcError('protocol', 'Supervisor IPC closed before responding'))));
    socket.on('connect', () => socket.write(`${JSON.stringify({ id: requestId, token, method, ...(params === undefined ? {} : { params }) })}\n`));
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      if (Buffer.byteLength(buffered, 'utf8') > SUPERVISOR_IPC_MAX_FRAME_BYTES) {
        finish(() => {
          socket.destroy();
          reject(new SupervisorIpcError('protocol', 'Supervisor IPC response exceeded the frame limit'));
        });
        return;
      }
      const newline = buffered.indexOf('\n');
      if (newline < 0) return;
      socket.end();
      let response;
      try {
        response = parseResponse(buffered.slice(0, newline), requestId);
      } catch (error) {
        finish(() => reject(error));
        return;
      }
      if (!response.ok) finish(() => reject(new SupervisorIpcError(response.error.code, response.error.message)));
      else finish(() => resolve(response.result));
    });
  });
}

export async function authenticateSupervisorIpc(socketPath: string, token: string, timeoutMs = 2_000): Promise<void> {
  const nonce = crypto.randomBytes(32).toString('hex');
  const result = await callSupervisorIpc(socketPath, '', 'hello', { nonce }, timeoutMs);
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new SupervisorIpcError('protocol', 'Supervisor hello response is invalid');
  }
  const response = result as Record<string, unknown>;
  if (Object.keys(response).some((key) => !['nonce', 'proof'].includes(key)) ||
      response.nonce !== nonce || typeof response.proof !== 'string' || !/^[a-f0-9]{64}$/.test(response.proof)) {
    throw new SupervisorIpcError('protocol', 'Supervisor hello proof is invalid');
  }
  const expected = crypto.createHmac('sha256', token).update(`zigrix-supervisor-v1\0${nonce}`).digest();
  const actual = Buffer.from(response.proof, 'hex');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw new SupervisorIpcError('unauthorized', 'Supervisor hello proof mismatch');
  }
}
