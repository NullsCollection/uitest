export interface LogLine {
  /** ms since epoch */
  t: number;
  stream: "out" | "err";
  text: string;
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g;

/** Keeps the last N lines of a dev server's output. */
export class LogBuffer {
  private lines: LogLine[] = [];
  private partial: Record<LogLine["stream"], string> = { out: "", err: "" };

  constructor(private readonly max = 1000) {}

  write(stream: LogLine["stream"], chunk: Buffer | string): void {
    const text = this.partial[stream] + chunk.toString().replace(ANSI, "");
    const parts = text.split(/\r?\n/);
    this.partial[stream] = parts.pop() ?? "";
    for (const line of parts) this.push(stream, line);
  }

  /** Flush any unterminated last line (e.g. when the process exits). */
  flush(): void {
    for (const stream of ["out", "err"] as const) {
      if (this.partial[stream]) this.push(stream, this.partial[stream]);
      this.partial[stream] = "";
    }
  }

  private push(stream: LogLine["stream"], text: string): void {
    if (!text.trim()) return;
    this.lines.push({ t: Date.now(), stream, text: text.trimEnd() });
    if (this.lines.length > this.max) this.lines.splice(0, this.lines.length - this.max);
  }

  /** Lines written at or after `since` (ms since epoch). */
  since(since: number): LogLine[] {
    return this.lines.filter((l) => l.t >= since);
  }

  tail(n: number): LogLine[] {
    return this.lines.slice(-n);
  }

  all(): LogLine[] {
    return [...this.lines];
  }
}
