import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';

import {
  isSupervisorIpcErrorCode,
  parseRequest,
  SUPERVISOR_IPC_MAX_FRAME_BYTES,
  type SupervisorIpcFailure,
  type SupervisorIpcMethod,
  type SupervisorIpcResponse,
} from './protocol.js';

export type SupervisorIpcServer = {
  readonly socketIdentity: { dev: number; ino: number };
  close(): Promise<void>;
};

function helloProof(token: string, params: unknown): { nonce: string; proof: string } {
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw Object.assign(new Error('hello requires params'), { code: 'invalid_request' });
  const value = params as Record<string, unknown>;
  if (Object.keys(value).some((key) => key !== 'nonce') || typeof value.nonce !== 'string' || !/^[a-f0-9]{64}$/.test(value.nonce)) {
    throw Object.assign(new Error('hello requires a 64-character nonce'), { code: 'invalid_request' });
  }
  return {
    nonce: value.nonce,
    proof: crypto.createHmac('sha256', token).update(`zigrix-supervisor-v1\0${value.nonce}`).digest('hex'),
  };
}

function failureResponse(id: string, error: unknown): SupervisorIpcFailure {
  const code = error instanceof Error && 'code' in error && isSupervisorIpcErrorCode(error.code) ? error.code : 'internal';
  const message = error instanceof Error ? error.message : 'Supervisor IPC failure';
  return { id, ok: false, error: { code, message } };
}

function serializeResponse(response: SupervisorIpcResponse): string {
  try {
    return `${JSON.stringify(response)}\n`;
  } catch {
    return `${JSON.stringify({ id: response.id, ok: false, error: { code: 'internal', message: 'Supervisor IPC response is not serializable' } })}\n`;
  }
}

export function startSupervisorIpcServer(
  socketPath: string,
  token: string,
  dispatch: (method: SupervisorIpcMethod, params: unknown) => unknown | Promise<unknown>,
): Promise<SupervisorIpcServer> {
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    let buffered = '';
    let handled = false;

    socket.on('data', (chunk: string) => {
      if (handled) {
        socket.destroy();
        return;
      }
      buffered += chunk;
      if (Buffer.byteLength(buffered, 'utf8') > SUPERVISOR_IPC_MAX_FRAME_BYTES) {
        handled = true;
        socket.destroy();
        return;
      }
      const newline = buffered.indexOf('\n');
      if (newline < 0) return;
      handled = true;
      const line = buffered.slice(0, newline);
      const trailing = buffered.slice(newline + 1);
      void (async () => {
        let response: SupervisorIpcResponse;
        let requestId = '';
        try {
          if (trailing.trim().length > 0) throw Object.assign(new Error('Only one IPC request is allowed per connection'), { code: 'invalid_request' });
          const request = parseRequest(line);
          requestId = request.id;
          if (request.method === 'hello') {
            if (request.token !== '') throw Object.assign(new Error('hello must not carry a bearer token'), { code: 'invalid_request' });
            response = { id: request.id, ok: true, result: helloProof(token, request.params) };
          } else if (request.token !== token) {
            response = { id: request.id, ok: false, error: { code: 'unauthorized', message: 'Supervisor token mismatch' } };
          } else {
            response = { id: request.id, ok: true, result: await dispatch(request.method, request.params) };
          }
        } catch (error) {
          if (error instanceof Error && 'requestId' in error && typeof error.requestId === 'string') requestId = error.requestId;
          response = failureResponse(requestId, error);
        }
        if (!socket.destroyed) socket.end(serializeResponse(response));
      })();
    });
  });
  return new Promise((resolve, reject) => {
    const failStartup = (error: Error) => reject(error);
    server.once('error', failStartup);
    server.listen(socketPath, () => {
      server.off('error', failStartup);
      try {
        const stat = fs.lstatSync(socketPath);
        if (!stat.isSocket() || stat.isSymbolicLink()) throw new Error(`Supervisor socket is unsafe: ${socketPath}`);
        fs.chmodSync(socketPath, 0o600);
        resolve({
          socketIdentity: { dev: stat.dev, ino: stat.ino },
          close: () => new Promise((done, failed) => server.close((error) => error ? failed(error) : done())),
        });
      } catch (error) {
        server.close(() => {
          try { if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath); } catch { /* preserve startup error */ }
          reject(error);
        });
      }
    });
  });
}
