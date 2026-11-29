/**
 * The Keln Sandbox API's shapes. The `*Data` types are what the API sends, snake_case, as `raw` holds them; a field
 * added later is reachable through the index signature.
 */

/** Every call takes one. Aborting it ends the call with the signal's reason. */
export type CallOptions = { signal?: AbortSignal };

/** `starting`, `running`, `paused`, `stopped`, or a state added later, passed through as a string. */
export type SandboxState = 'starting' | 'running' | 'paused' | 'stopped' | (string & {});
/** `running`, `exited`, or a state added later, passed through as a string. */
export type CommandState = 'running' | 'exited' | (string & {});
export type TerminalState = 'running' | 'exited' | (string & {});

export type Network = {
  /** Outbound internet access, DNS included. `false` blocks everything not in `allow`. Default `true`. */
  internet?: boolean;
  /** Domains, IPv4 addresses or IPv4 CIDRs reachable even with `internet` false. */
  allow?: string[];
  /** Domains, IPv4 addresses or IPv4 CIDRs always blocked. Wins over `allow`. */
  deny?: string[];
};

export type Port = {
  port: number;
  public: boolean;
  /** `https://<port>-<id without sbx_>.<preview domain>`. */
  url: string;
};

export type SandboxData = {
  id: string;
  object: string;
  state: SandboxState;
  template: string;
  image?: string | null;
  cpu: number;
  memory_mb: number;
  disk_mb: number;
  created_at: number;
  started_at?: number | null;
  expires_at: number;
  ended_at?: number | null;
  paused_at?: number | null;
  end_reason?: string | null;
  metadata: Record<string, string>;
  network: Network;
  ports?: Port[];
  port_token?: string | null;
  [field: string]: unknown;
};

export type SandboxListData = {
  object: string;
  data: SandboxData[];
  has_more: boolean;
  next_cursor?: string | null;
  [field: string]: unknown;
};

export type SandboxTemplateData = {
  object: string;
  name: string;
  cpu: number;
  memory_mb: number;
  disk_mb: number;
  [field: string]: unknown;
};

/**
 * `creating`, `ready`, `failed`, or a state added later, passed through as a string. `deleted` comes only in the answer
 * to a delete.
 */
export type SandboxImageState = 'creating' | 'ready' | 'failed' | 'deleted' | (string & {});

/** Why a `failed` image failed. A code added later passes through as a string. */
export type SandboxImageError = {
  code: 'snapshot_failed' | 'sandbox_stopped' | (string & {});
  message: string;
  [field: string]: unknown;
};

export type SandboxImageData = {
  id: string;
  object: string;
  state: SandboxImageState;
  sandbox_id: string;
  template: string;
  cpu: number;
  memory_mb: number;
  disk_mb: number;
  size_bytes: number | null;
  created_at: number;
  ready_at: number | null;
  error: SandboxImageError | null;
  metadata: Record<string, string>;
  [field: string]: unknown;
};

export type SandboxImageListData = {
  object: string;
  data: SandboxImageData[];
  has_more: boolean;
  next_cursor?: string | null;
  [field: string]: unknown;
};

export type CommandData = {
  id: string;
  object: string;
  sandbox_id: string;
  state: CommandState;
  argv: string[];
  exit_code?: number | null;
  signal?: number | null;
  oom_killed?: boolean;
  stdin: boolean;
  started_at: number;
  ended_at?: number | null;
  [field: string]: unknown;
};

export type TerminalData = {
  id: string;
  object: string;
  sandbox_id: string;
  state: TerminalState;
  cols: number;
  rows: number;
  exit_code?: number | null;
  created_at: number;
  ended_at?: number | null;
  [field: string]: unknown;
};

export type FileWrittenData = { object: string; path: string; size: number; [field: string]: unknown };

export type FileEntryData = {
  name: string;
  path: string;
  type: string;
  size?: number | null;
  modified_at?: number | null;
  [field: string]: unknown;
};

export type FileStatData = {
  object: string;
  path: string;
  type: string;
  size?: number | null;
  modified_at?: number | null;
  [field: string]: unknown;
};

export type ListData<T> = { object: string; data: T[]; [field: string]: unknown };

export type SandboxTemplate = {
  object: string;
  name: string;
  /** The default vCPUs. */
  cpu: number;
  /** The default memory in MiB. */
  memoryMb: number;
  diskMb: number;
  raw: SandboxTemplateData;
};

export type FileWritten = {
  object: string;
  path: string;
  /** Bytes written. */
  size: number;
  raw: FileWrittenData;
};

export type FileEntry = {
  name: string;
  path: string;
  /** `file` or `dir`. A symbolic link lists as `file`. */
  type: string;
  size: number | null;
  modifiedAt: number | null;
  raw: FileEntryData;
};

export type FileStat = {
  object: string;
  path: string;
  /** `file`, `dir` or `other` (a device, socket or pipe). */
  type: string;
  size: number | null;
  modifiedAt: number | null;
  raw: FileStatData;
};

/** What a command ended with. A non-zero exit is a result, not an exception. */
export type CommandResult = {
  /** The command's id, `cmd_…`. */
  id: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** The signal that ended it, if one did. */
  exitSignal: number | null;
  oomKilled: boolean;
};

export type StartedEvent = {
  type: 'started';
  /** The event's position in the command's stream, the value of `lastEventId`. */
  id: string;
  commandId: string;
  pid: number;
  raw: Record<string, unknown>;
};

export type OutputEvent = {
  type: 'stdout' | 'stderr';
  id: string;
  /** The output bytes. */
  data: Uint8Array;
  /** When the output was captured, Unix milliseconds. */
  ts: number | undefined;
  raw: Record<string, unknown>;
};

export type ExitEvent = {
  type: 'exit';
  id: string;
  exitCode: number | null;
  signal: number | null;
  oomKilled: boolean;
  raw: Record<string, unknown>;
};

/**
 * One event of a command's stream. A type added to the API later is passed through too, with its name in `type`, its
 * id in `id` and its data in `raw`. It is not in this union, which keeps `event.type === 'stdout'` narrowing.
 */
export type CommandEvent = StartedEvent | OutputEvent | ExitEvent;
