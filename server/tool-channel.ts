import { clearTimeout, setTimeout } from "node:timers";
import type { ScriptContext, ScriptChannel } from "./capabilities";
import { Duplex } from "node:stream";
import { decoder, frame, maxCalls, named, need, requestLimit, resultLimit } from "./tool-frame";
export type ToolRequest = Readonly<{
  runId: string;
  step: string;
  attempt: string;
  check: number;
  index: number;
  name: string;
  input: unknown;
}>;
type Guard = () => boolean;
export type ToolPort = Readonly<{
  names: readonly string[];
  current(): boolean;
  // Validate exact input and atomically spend the original operation before invoke.
  // The owner retains uniqueness across restarts. Pipe indices cannot supply it.
  begin(q: ToolRequest, guard: Guard): boolean;
  invoke(q: ToolRequest, signal: AbortSignal): Promise<unknown>;
  settle(q: ToolRequest, result: unknown, guard: Guard): boolean;
  confirmed(q: ToolRequest, result: unknown): boolean;
  finish(success: boolean, line: string | null, guard: Guard): boolean;
  refuse(): void;
}>;

export function createToolChannel(ctx: ScriptContext, port: ToolPort): ScriptChannel {
  const names = [...port.names];
  need(names.length > 0 && names.length <= maxCalls && names.every(named) &&
    [port.current, port.begin, port.invoke, port.settle, port.confirmed, port.finish, port.refuse].every(f => typeof f === "function"));
  const runId = ctx.run.id, step = ctx.step, attempt = ctx.attempt;
  const last = ctx.run.steps[step]?.attempts.at(-1);
  need(last && last.agentId === attempt && Number.isSafeInteger(last.checks) && last.checks >= 0);
  const check = last.checks + 1;
  let pipe: Duplex | undefined, abortChild: (() => void) | undefined, timer: ReturnType<typeof setTimeout> | number | undefined;
  let busy = false, closed = false, released = false, ended = false, exit: number | undefined;
  const signal = new AbortController();
  const receipts: {
    q: ToolRequest;
    result: unknown;
  }[] = [];
  const current = () => {
    try {
      const r = ctx.current();
      const a = r?.steps[step]?.attempts.at(-1);
      return !closed && r?.id === runId && a?.agentId === attempt && a.checks + 1 === check &&
        names.length === port.names.length && names.every((n, i) => n === port.names[i]) && port.current() === true;
    }
    catch {
      return false;
    }
  };
  function stop() {
    if (closed)
      return;
    closed = true;
    clearTimeout(timer);
    signal.abort();
    pipe?.destroy();
    abortChild?.();
    try {
      port.refuse();
    }
    catch { }
  }
  function guarded(commit: (guard: Guard) => boolean) {
    let verified = false;
    need(current() && commit(() => verified = current()) === true && verified && current());
  }
  const confirmed = () => receipts.every(({ q, result }) => port.confirmed(structuredClone(q), structuredClone(result)) === true);
  need(current());
  return {
    // Do not pass the daemon environment, tokens, caller data or injected loader flags.
    env: { PATH: "/usr/bin:/bin" }, selected: true, current, stop,
    bind(stream, child, release) {
      need(!pipe && current() && stream instanceof Duplex && stream === child.stdio[3]);
      const io = pipe = stream;
      abortChild = () => { if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGTERM"); };
      const read = decoder(requestLimit);
      timer = setTimeout(stop, 60000);
      child.on("error", stop);
      child.once("exit", (code, sig) => {
        if (sig || code === null || busy || receipts.length !== names.length)
          return stop();
        exit = code;
      });
      child.once("close", (code, sig) => {
        if (closed || released)
          return;
        if (sig || code === null || code !== exit || !ended || !io.closed || busy || !current())
          return stop();
        released = true;
        clearTimeout(timer);
        try {
          release(code);
        }
        catch {
          stop();
        }
      });
      io.on("error", stop).once("end", () => {
        ended = true;
        if (busy || receipts.length !== names.length)
          stop();
      });
      io.on("data", async (chunk: Buffer) => {
        try {
          need(!busy && !ended && current() && receipts.length < names.length);
          const row = read(chunk);
          if (!row)
            return;
          const [index, name, input] = row;
          need(row.length === 3 && typeof index === "number" && index === receipts.length + 1 && named(name) && name === names[index - 1]);
          busy = true;
          const q = { runId, step, attempt, check, index, name, input };
          guarded(g => port.begin(structuredClone(q), g));
          const result = structuredClone(await port.invoke(structuredClone(q), signal.signal));
          need(!ended && current());
          const line = frame([index, true, result], resultLimit);
          guarded(g => port.settle(structuredClone(q), structuredClone(result), g));
          receipts.push({ q, result });
          need(confirmed() && current());
          busy = false;
          io.write(line, (err) => { if (err)
            stop(); });
        }
        catch {
          stop();
        }
      });
    },
    finish(success, line) {
      if (closed)
        return false;
      try {
        need(success && released && ended && !busy && receipts.length === names.length && current() && confirmed());
        guarded(g => port.finish(success, line ?? null, () => g() && confirmed()));
        need(confirmed() && current());
        closed = true;
        clearTimeout(timer);
        signal.abort();
        return true;
      }
      catch {
        stop();
        return false;
      }
    }
  };
}
