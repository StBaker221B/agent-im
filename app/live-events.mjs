/** Small in-process ring buffer for SSE reconnects (Last-Event-ID). */
export class LiveEventBuffer {
  constructor({ limit = 200 } = {}) {
    this.limit = Math.max(1, Number(limit) || 200);
    this.events = [];
    this.nextId = 1;
  }

  push(event) {
    const id = this.nextId;
    this.nextId += 1;
    this.events.push({ id, event });
    if (this.events.length > this.limit) this.events.shift();
    return id;
  }

  since(id) {
    const after = Number(id) || 0;
    return this.events.filter((item) => item.id > after);
  }
}
