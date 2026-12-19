export class BrowserError extends Error {
  readonly code: string;
  constructor(message: string, code = 'BROWSER_ERROR') { super(message); this.code = code; }
}

type Message = { id?: number; method?: string; sessionId?: string; params?: Record<string, any>; result?: any; error?: { message: string } };
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void; dispose: () => void };

/** One bounded connection multiplexes commands for this instance's browser tabs. */
export class CdpConnection {
  private nextId = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(message: Message) => void>();
  private readonly socket: WebSocket;
  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.addEventListener('message', event => {
      if (typeof event.data !== 'string' || event.data.length > 24 * 1024 * 1024) {
        this.close();
        return;
      }
      let message: Message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.id !== undefined) {
        const call = this.pending.get(message.id);
        if (call === undefined) return;
        this.pending.delete(message.id);
        call.dispose();
        if (message.error) call.reject(new BrowserError(message.error.message, 'BROWSER_PROTOCOL'));
        else call.resolve(message.result ?? {});
      } else {
        for (const listener of this.listeners) listener(message);
      }
    });
    socket.addEventListener('close', () => this.failPending());
    socket.addEventListener('error', () => this.failPending());
  }

  static async connect(url: string, signal: AbortSignal): Promise<CdpConnection> {
    signal.throwIfAborted();
    const socket = new WebSocket(url);
    const connection = new CdpConnection(socket);
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error): void => {
        socket.removeEventListener('open', opened);
        socket.removeEventListener('error', failed);
        signal.removeEventListener('abort', aborted);
        if (error) { connection.close(); reject(error); }
        else resolve();
      };
      const opened = (): void => finish();
      const failed = (): void => finish(new BrowserError('无法连接浏览器调试接口。', 'BROWSER_DISCONNECTED'));
      const aborted = (): void => finish(new BrowserError('浏览器连接已取消。', 'E_ABORTED'));
      socket.addEventListener('open', opened, { once: true });
      socket.addEventListener('error', failed, { once: true });
      signal.addEventListener('abort', aborted, { once: true });
      if (signal.aborted) aborted();
    });
    return connection;
  }

  onEvent(listener: (message: Message) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string,
    signal: AbortSignal = AbortSignal.timeout(15_000)): Promise<any> {
    signal.throwIfAborted();
    if (this.socket.readyState !== WebSocket.OPEN) return Promise.reject(new BrowserError('浏览器连接已断开。', 'BROWSER_DISCONNECTED'));
    if (this.pending.size >= 128) return Promise.reject(new BrowserError('浏览器等待命令过多。', 'BROWSER_BUSY'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const abort = (): void => {
        this.pending.delete(id);
        reject(new BrowserError('浏览器命令已取消或超时。', signal.reason?.name === 'TimeoutError' ? 'E_TIMEOUT' : 'E_ABORTED'));
      };
      signal.addEventListener('abort', abort, { once: true });
      this.pending.set(id, { resolve, reject, dispose: () => signal.removeEventListener('abort', abort) });
      try { this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); }
      catch { this.pending.get(id)?.dispose(); this.pending.delete(id); reject(new BrowserError('浏览器发送失败。', 'BROWSER_DISCONNECTED')); }
    });
  }

  close(): void { this.socket.close(); this.failPending(); this.listeners.clear(); }

  private failPending(): void {
    for (const call of this.pending.values()) {
      call.dispose();
      call.reject(new BrowserError('浏览器连接已断开。', 'BROWSER_DISCONNECTED'));
    }
    this.pending.clear();
  }
}
