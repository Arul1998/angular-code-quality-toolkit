/**
 * A small Model Context Protocol server over stdio: newline-delimited JSON-RPC
 * 2.0, tools only. It covers what clients use for tools (initialize, ping,
 * tools/list, tools/call, cancellation, progress, and asking the client for its
 * workspace roots). No vscode import and no dependencies, so the bundle runs
 * under any Node 18+.
 */

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

type Id = string | number;

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: Id | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolContent {
  type: 'text';
  text: string;
}

export interface ToolResult {
  content: ToolContent[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface ToolCallContext {
  signal: AbortSignal;
  /** Report progress (sent only when the client asked for it with a progress token). */
  progress(progress: number, total: number | undefined, message: string): void;
  /** The client's workspace roots as filesystem paths (empty when it has none or doesn't say). */
  roots(): Promise<string[]>;
}

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: ToolAnnotations;
  handler(args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolResult>;
}

export interface ServerInfo {
  name: string;
  title: string;
  version: string;
  instructions?: string;
}

/** JSON-RPC error codes. */
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

/** file:// URI → filesystem path (Windows drive letters and UNC handled). */
export function fileUriToPath(uri: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'file:') {
    return undefined;
  }
  let p = decodeURIComponent(parsed.pathname);
  if (/^\/[A-Za-z]:/.test(p)) {
    p = p.slice(1).replace(/\//g, '\\');
  } else if (parsed.host) {
    p = `\\\\${parsed.host}${p.replace(/\//g, '\\')}`;
  }
  return p;
}

export class McpServer {
  private buffer = '';
  private readonly running = new Map<string, AbortController>();
  private readonly pending = new Map<string, (msg: JsonRpcMessage) => void>();
  private nextRequestId = 1;
  private clientCapabilities: Record<string, unknown> = {};
  private negotiated: string = LATEST_PROTOCOL_VERSION;
  private rootsCache: Promise<string[]> | undefined;

  constructor(
    private readonly info: ServerInfo,
    private readonly tools: readonly ToolDefinition[],
    private readonly write: (line: string) => void,
    private readonly log: (message: string) => void = () => undefined
  ) {}

  /** The protocol version agreed in `initialize`. */
  get protocolVersion(): string {
    return this.negotiated;
  }

  /** Feed raw bytes from stdin. */
  receive(chunk: string): void {
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) {
        this.handleLine(line);
      }
    }
  }

  /** Abort every running tool call (stdin closed). */
  close(): void {
    for (const controller of this.running.values()) {
      controller.abort();
    }
  }

  private send(message: JsonRpcMessage): void {
    this.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  private error(id: Id | null, code: number, message: string): void {
    this.send({ id, error: { code, message } });
  }

  private handleLine(line: string): void {
    let data: unknown;
    try {
      data = JSON.parse(line);
    } catch {
      this.error(null, PARSE_ERROR, 'Parse error');
      return;
    }
    const messages = Array.isArray(data) ? data : [data];
    for (const message of messages) {
      void this.handleMessage(message as JsonRpcMessage);
    }
  }

  private async handleMessage(msg: JsonRpcMessage): Promise<void> {
    if (!msg || typeof msg !== 'object') {
      this.error(null, INVALID_REQUEST, 'Invalid request');
      return;
    }
    // A response to one of our requests (roots/list).
    if (msg.method === undefined && msg.id !== undefined && msg.id !== null) {
      this.pending.get(String(msg.id))?.(msg);
      return;
    }
    if (typeof msg.method !== 'string') {
      this.error(msg.id ?? null, INVALID_REQUEST, 'Invalid request');
      return;
    }
    const isRequest = msg.id !== undefined && msg.id !== null;
    const params = msg.params ?? {};
    if (!isRequest) {
      this.handleNotification(msg.method, params);
      return;
    }
    const id = msg.id as Id;
    try {
      switch (msg.method) {
        case 'initialize':
          this.send({ id, result: this.initialize(params) });
          return;
        case 'ping':
          this.send({ id, result: {} });
          return;
        case 'tools/list':
          this.send({ id, result: { tools: this.tools.map((t) => this.describe(t)) } });
          return;
        case 'tools/call':
          await this.callTool(id, params);
          return;
        default:
          this.error(id, METHOD_NOT_FOUND, `Method not found: ${msg.method}`);
      }
    } catch (err) {
      this.log(`Error handling ${msg.method}: ${String(err)}`);
      this.error(id, INTERNAL_ERROR, String(err instanceof Error ? err.message : err));
    }
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (method === 'notifications/cancelled') {
      const requestId = params.requestId;
      if (typeof requestId === 'string' || typeof requestId === 'number') {
        this.running.get(String(requestId))?.abort();
      }
    } else if (method === 'notifications/roots/list_changed') {
      this.rootsCache = undefined;
    }
    // notifications/initialized and anything else: nothing to do.
  }

  private initialize(params: Record<string, unknown>): Record<string, unknown> {
    const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
    this.negotiated = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
      ? requested
      : LATEST_PROTOCOL_VERSION;
    this.clientCapabilities =
      params.capabilities && typeof params.capabilities === 'object'
        ? (params.capabilities as Record<string, unknown>)
        : {};
    const client = params.clientInfo as { name?: string; version?: string } | undefined;
    this.log(`Client: ${client?.name ?? 'unknown'} ${client?.version ?? ''} (protocol ${this.negotiated})`);
    return {
      protocolVersion: this.negotiated,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: this.info.name, title: this.info.title, version: this.info.version },
      ...(this.info.instructions ? { instructions: this.info.instructions } : {}),
    };
  }

  private describe(tool: ToolDefinition): Record<string, unknown> {
    return {
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      ...(tool.annotations ? { annotations: tool.annotations } : {}),
    };
  }

  private async callTool(id: Id, params: Record<string, unknown>): Promise<void> {
    const tool = this.tools.find((t) => t.name === params.name);
    if (!tool) {
      this.error(id, INVALID_PARAMS, `Unknown tool: ${String(params.name)}`);
      return;
    }
    const args =
      params.arguments && typeof params.arguments === 'object' ? (params.arguments as Record<string, unknown>) : {};
    const meta = params._meta as { progressToken?: string | number } | undefined;
    const progressToken = meta?.progressToken;
    const controller = new AbortController();
    this.running.set(String(id), controller);
    try {
      const result = await tool.handler(args, {
        signal: controller.signal,
        progress: (progress, total, message) => {
          if (progressToken !== undefined && !controller.signal.aborted) {
            this.send({
              method: 'notifications/progress',
              params: { progressToken, progress, ...(total !== undefined ? { total } : {}), message },
            });
          }
        },
        roots: () => this.roots(),
      });
      if (controller.signal.aborted) {
        return; // Canceled: the client no longer expects a response.
      }
      const supportsStructured = this.negotiated >= '2025-06-18';
      this.send({
        id,
        result: {
          content: result.content,
          ...(supportsStructured && result.structuredContent ? { structuredContent: result.structuredContent } : {}),
          isError: result.isError ?? false,
        },
      });
    } catch (err) {
      if (!controller.signal.aborted) {
        this.send({
          id,
          result: { content: [{ type: 'text', text: `Tool failed: ${String(err instanceof Error ? err.message : err)}` }], isError: true },
        });
      }
    } finally {
      this.running.delete(String(id));
    }
  }

  /** Ask the client for its roots (once; refreshed when it says they changed). */
  private roots(): Promise<string[]> {
    if (!this.clientCapabilities.roots) {
      return Promise.resolve([]);
    }
    this.rootsCache ??= new Promise<string[]>((resolve) => {
      const requestId = `acq-${this.nextRequestId++}`;
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        this.rootsCache = undefined; // ask again next time
        resolve([]);
      }, 3000);
      this.pending.set(requestId, (msg) => {
        clearTimeout(timer);
        this.pending.delete(requestId);
        const roots = (msg.result as { roots?: { uri?: string }[] } | undefined)?.roots ?? [];
        resolve(roots.map((r) => (typeof r.uri === 'string' ? fileUriToPath(r.uri) : undefined)).filter((p): p is string => Boolean(p)));
      });
      this.send({ id: requestId, method: 'roots/list' });
    });
    return this.rootsCache;
  }
}
