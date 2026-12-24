// Child-only helper. No discovery, alternate transport, caller fields or retries.
import { Socket } from "node:net";
import { decoder, frame, maxCalls, named, need, requestLimit, resultLimit } from "./tool-frame";
let socket: Socket | undefined, index = 0, stopped = false;
let pending: {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
} | undefined;

function stop() {
  stopped = true;
  const wait = pending;
  pending = undefined;
  socket?.destroy();
  wait?.reject(Error("Script tool unavailable"));
}

function connect() {
  const s = new Socket({ fd: 3, readable: true, writable: true });
  const read = decoder(resultLimit);
  s.on("error", stop).on("end", stop).on("close", stop).on("data", (chunk: Buffer) => {
    try {
      need(!stopped && pending);
      const row = read(chunk);
      if (!row)
        return;
      need(row.length === 3 && row[0] === index && row[1] === true);
      const wait = pending;
      pending = undefined;
      s.unref();
      wait.resolve(row[2]);
    }
    catch {
      stop();
    }
  });
  return s;
}

export async function callTool(name: string, input: unknown): Promise<unknown> {
  try {
    need(!stopped && !pending && index < maxCalls && named(name));
    const line = frame([++index, name, input], requestLimit);
    const s = socket ??= connect();
    s.ref();
    return await new Promise((resolve, reject) => {
      pending = { resolve, reject };
      s.write(line, (err) => { if (err)
        stop(); });
    });
  }
  catch {
    stop();
    throw Error("Script tool unavailable");
  }
}
