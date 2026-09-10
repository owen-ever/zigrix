import type {
  ChildProcess,
  ExecFileSyncOptionsWithStringEncoding,
  SpawnOptions,
  SpawnSyncOptionsWithStringEncoding,
  SpawnSyncReturns,
} from 'node:child_process';

// Next.js requires NODE_ENV on process.env. Node's subprocess APIs also accept
// independent environment dictionaries, including an intentionally empty one.
type IsolatedEnvironmentOptions<T> = Omit<T, 'env'> & {
  env: Readonly<Record<string, string | undefined>>;
};

declare module 'node:child_process' {
  function execFileSync(
    file: string,
    args: readonly string[],
    options: IsolatedEnvironmentOptions<ExecFileSyncOptionsWithStringEncoding>,
  ): string;

  function spawnSync(
    command: string,
    args: readonly string[],
    options: IsolatedEnvironmentOptions<SpawnSyncOptionsWithStringEncoding>,
  ): SpawnSyncReturns<string>;

  function spawn(
    command: string,
    args: readonly string[],
    options: IsolatedEnvironmentOptions<SpawnOptions>,
  ): ChildProcess;
}
