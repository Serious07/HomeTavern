/**
 * SSE-хаб режима (§14).
 *
 * Буфер последних событий на чат нужен для переоткрываемого SSE (§12.1):
 * клиент, который зашёл в чат посреди бэкфилла, обязан получить и состояние,
 * и хвост ленты, иначе «лента процессов» выглядит как пропавшая работа.
 */

export type MemoryEventType =
  | 'job.started'
  | 'job.progress'
  | 'job.done'
  | 'job.failed'
  | 'job.paused'
  | 'seed.updated'
  | 'seed.locked'
  | 'memory.updated'
  | 'token'
  | 'phase';

export interface MemoryEvent {
  id: number;
  chatId: number;
  type: MemoryEventType;
  payload: Record<string, unknown>;
  ts: string;
}

type Listener = (event: MemoryEvent) => void;

const RING_SIZE = 60;

class MemoryEventHub {
  private listeners = new Map<number, Set<Listener>>();
  private ring = new Map<number, MemoryEvent[]>();
  private counter = 0;

  subscribe(chatId: number, listener: Listener): () => void {
    if (!this.listeners.has(chatId)) this.listeners.set(chatId, new Set());
    this.listeners.get(chatId)!.add(listener);
    return () => this.listeners.get(chatId)?.delete(listener);
  }

  emit(chatId: number, type: MemoryEventType, payload: Record<string, unknown> = {}): MemoryEvent {
    const event: MemoryEvent = {
      id: ++this.counter,
      chatId,
      type,
      payload,
      ts: new Date().toISOString(),
    };

    const buffer = this.ring.get(chatId) ?? [];
    buffer.push(event);
    if (buffer.length > RING_SIZE) buffer.shift();
    this.ring.set(chatId, buffer);

    for (const listener of this.listeners.get(chatId) ?? []) {
      try {
        listener(event);
      } catch {
        // Сдохший клиент не должен ронять фоновую задачу.
      }
    }

    return event;
  }

  recent(chatId: number, limit = RING_SIZE): MemoryEvent[] {
    const buffer = this.ring.get(chatId) ?? [];
    return buffer.slice(-limit);
  }

  listenerCount(chatId?: number): number {
    if (chatId !== undefined) return this.listeners.get(chatId)?.size ?? 0;
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }

  forget(chatId: number): void {
    this.ring.delete(chatId);
  }
}

export const memoryEventsHub = new MemoryEventHub();
