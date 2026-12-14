export type ConversationEvent =
  | { type: "typing" }
  | { type: "delta"; text: string }
  | { type: "message"; turnId: string; text: string }
  | { type: "interrupted" }
  | { type: "error"; code: string; message: string }
  | { type: "closed" };

type StoredEvent = { id: number; event: ConversationEvent };
type Subscriber = (event: { id: number; event: ConversationEvent }) => void;

type Stream = { nextId: number; buffer: StoredEvent[]; subscribers: Set<Subscriber> };

export class ConversationHub {
  private readonly streams = new Map<string, Stream>();

  private stream(callId: string): Stream {
    let stream = this.streams.get(callId);
    if (!stream) {
      stream = { nextId: 1, buffer: [], subscribers: new Set() };
      this.streams.set(callId, stream);
    }
    return stream;
  }

  publish(callId: string, event: ConversationEvent): number {
    const stream = this.stream(callId);
    const id = stream.nextId++;
    stream.buffer.push({ id, event });
    if (stream.buffer.length > 100) stream.buffer.splice(0, stream.buffer.length - 100);
    for (const subscriber of stream.subscribers) subscriber({ id, event });
    return id;
  }

  subscribe(callId: string, lastEventId: number, send: Subscriber): () => void {
    const stream = this.stream(callId);
    for (const item of stream.buffer) {
      if (item.id > lastEventId) send(item);
    }
    stream.subscribers.add(send);
    return () => {
      stream.subscribers.delete(send);
      if (stream.subscribers.size === 0) this.streams.delete(callId);
    };
  }

  lastEventId(callId: string): number {
    return this.stream(callId).nextId - 1;
  }

  drop(callId: string): void {
    const stream = this.streams.get(callId);
    if (!stream) return;
    stream.buffer.length = 0;
  }
}
