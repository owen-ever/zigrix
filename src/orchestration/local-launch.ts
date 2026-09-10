import fs from 'node:fs';
import path from 'node:path';
import { RuntimeAdapterError } from '../runtime/adapter.js';

/** Product admission mirrors the broker's Darwin policy; the broker still rechecks at exec. */
export function admitLocalExecutable(requestedPath: string): string {
  const executable = fs.realpathSync(requestedPath);
  if (process.platform !== 'darwin') return executable;
  const descriptor = fs.openSync(executable, 'r');
  const header = Buffer.alloc(4);
  try { fs.readSync(descriptor, header, 0, 4, 0); } finally { fs.closeSync(descriptor); }
  if (header.toString('hex') === '7f454c46') {
    throw new RuntimeAdapterError('unsafe_invocation', 'ELF executables require the Linux local runtime');
  }
  if (!new Set(['feedface', 'cefaedfe', 'feedfacf', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca']).has(header.toString('hex'))) return executable;
  for (let current = executable; ; current = path.dirname(current)) {
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink() || stat.uid !== 0 || (stat.mode & 0o022) !== 0) {
      throw new RuntimeAdapterError('unsafe_invocation', 'Darwin Mach-O execution requires a root-owned executable and root-owned, non-group/world-writable ancestors');
    }
    if (path.dirname(current) === current) break;
  }
  return executable;
}
