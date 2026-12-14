import { createHmac, randomBytes } from "node:crypto";
import { ConnectorError } from "../../types.js";

type Request = {
  run: () => Promise<Response>;
  signal: AbortSignal | null | undefined;
  interval: number;
  resolve: (response: Response) => void;
  reject: (error: unknown) => void;
  abort: () => void;
};
type Queue = {
  active: boolean;
  lastStarted: number;
  high: Request[];
  low: Request[];
  timer?: ReturnType<typeof setTimeout>;
};

const key = randomBytes(32);
const queues = new Map<string, Queue>();
const MAX_QUEUES = 1_024;
const MAX_WAITING = 64;

export function paceBuildium(
  account: string,
  clientId: string,
  highPriority: boolean,
  interval: number,
  signal: AbortSignal | null | undefined,
  run: () => Promise<Response>,
): Promise<Response> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const hash = createHmac("sha256", key)
    .update(account)
    .update("\0")
    .update(clientId)
    .digest("hex");
  let queue = queues.get(hash);
  if (!queue) {
    if (queues.size >= MAX_QUEUES) {
      for (const [id, item] of queues) {
        if (
          !item.active &&
          item.high.length === 0 &&
          item.low.length === 0 &&
          Date.now() - item.lastStarted >= 60_000
        )
          queues.delete(id);
      }
    }
    if (queues.size >= MAX_QUEUES)
      return Promise.reject(new ConnectorError("rate_limited", "Buildium request queue is full"));
    queue = { active: false, lastStarted: 0, high: [], low: [] };
    queues.set(hash, queue);
  }
  const target = queue;
  if (target.high.length + target.low.length >= MAX_WAITING)
    return Promise.reject(new ConnectorError("rate_limited", "Buildium request queue is full"));
  return new Promise((resolve, reject) => {
    const list = highPriority ? target.high : target.low;
    const request: Request = {
      run,
      signal,
      interval,
      resolve,
      reject,
      abort: () => {
        const index = list.indexOf(request);
        if (index < 0) return;
        list.splice(index, 1);
        reject(signal?.reason);
        pump(target);
      },
    };
    list.push(request);
    signal?.addEventListener("abort", request.abort, { once: true });
    pump(target);
  });
}

function pump(queue: Queue): void {
  if (queue.active) return;
  const next = queue.high[0] ?? queue.low[0];
  if (!next) {
    if (queue.timer) clearTimeout(queue.timer);
    delete queue.timer;
    return;
  }
  const wait = Math.max(0, queue.lastStarted + next.interval - Date.now());
  if (wait > 0) {
    if (!queue.timer)
      queue.timer = setTimeout(() => {
        delete queue.timer;
        pump(queue);
      }, wait);
    return;
  }
  if (queue.timer) clearTimeout(queue.timer);
  delete queue.timer;
  const request = queue.high.shift() ?? queue.low.shift();
  if (!request) return;
  request.signal?.removeEventListener("abort", request.abort);
  if (request.signal?.aborted) {
    request.reject(request.signal.reason);
    pump(queue);
    return;
  }
  queue.active = true;
  queue.lastStarted = Date.now();
  Promise.resolve()
    .then(request.run)
    .then(request.resolve, request.reject)
    .finally(() => {
      queue.active = false;
      pump(queue);
    });
}
