import { type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { NativeSessionBusyError } from "./ports.js";
import type { Launch } from "./runtime-launch.js";

export type RpcFrame = {
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};

const frameLimit = 16 * 1024 * 1024;
const requestLimit = 8;

export class CodexRpc {
  private readonly child: ChildProcessByStdio<Writable, Readable, null>;
  private readonly pending = new Map<number, (frame?: RpcFrame) => void>();
  private readonly closed: Promise<void>;
  private nextId = 0;
  private buffer = "";
  private stopped = false;
  private closing = false;
  onEvent: (frame: RpcFrame) => void = () => {};
  onFailure: () => void = () => {};

  constructor(launch: Launch, cwd: string, env: NodeJS.ProcessEnv) {
    this.child = spawn(launch.command, [...launch.args, "app-server", "--listen", "stdio://"], {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    this.closed = new Promise((resolve) => this.child.once("close", resolve));
    this.child.once("error", () => this.stop());
    this.child.once("close", () => this.stop());
    this.child.stdin.on("error", () => this.stop());
    this.child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      try {
        this.consume(chunk);
      } catch {
        this.stop();
      }
    });
  }

  private consume(chunk: string) {
    this.buffer += chunk;
    for (let end = this.buffer.indexOf("\n"); end >= 0; end = this.buffer.indexOf("\n")) {
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      if (Buffer.byteLength(line) > frameLimit) throw new Error("Oversize Codex frame");
      if (!line.trim()) continue;
      const frame = JSON.parse(line) as RpcFrame;
      if (frame.method) this.onEvent(frame);
      else if (typeof frame.id === "number") this.pending.get(frame.id)?.(frame);
    }
    if (Buffer.byteLength(this.buffer) > frameLimit) throw new Error("Oversize Codex frame");
  }

  private stop() {
    if (this.stopped) return;
    this.stopped = true;
    for (const settle of this.pending.values()) settle();
    if (!this.closing) {
      this.child.kill();
      this.onFailure();
    }
  }

  private async write(frame: RpcFrame): Promise<void> {
    if (this.stopped || this.closing) throw new Error("Codex is disconnected");
    await new Promise<void>((resolve, reject) => {
      this.child.stdin.write(`${JSON.stringify(frame)}\n`, (error) => {
        if (error) reject(new Error("Codex request delivery could not be confirmed"));
        else resolve();
      });
    });
  }

  request<T>(method: string, params: unknown, fatalTimeout = true): Promise<T> {
    if (this.pending.size >= requestLimit) return Promise.reject(new Error("Codex is busy"));
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const settle = (response?: RpcFrame) => {
        clearTimeout(timer);
        this.pending.delete(id);
        const error = response?.error;
        if (
          method === "thread/resume" &&
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === -32600 &&
          "message" in error &&
          typeof error.message === "string" &&
          /\balready has an active writer\.?$/i.test(error.message)
        ) {
          reject(new NativeSessionBusyError());
          return;
        }
        if (!response || response.error || !("result" in response)) {
          reject(new Error(`Codex did not complete ${method}`));
        } else resolve(response.result as T);
      };
      const timer = setTimeout(
        () => {
          settle();
          if (fatalTimeout) this.stop();
        },
        fatalTimeout ? 30_000 : 8_000,
      );
      this.pending.set(id, settle);
      void this.write({ id, method, params }).catch(() => this.stop());
    });
  }

  async initialize() {
    const initialized = await this.request<{ codexHome?: string }>("initialize", {
      clientInfo: { name: "remote_agent_console", version: "0.1.0" },
      capabilities: { experimentalApi: true },
    });
    await this.write({ method: "initialized" });
    return initialized;
  }

  reply(id: string | number, result: unknown) {
    return this.write({ id, result });
  }

  reject(id: string | number) {
    return this.write({ id, error: { code: -32601, message: "Unsupported client request" } });
  }

  async close() {
    if (!this.closing) {
      this.closing = true;
      this.child.stdin.end();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.closed,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            this.child.kill();
            resolve();
          }, 2_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
