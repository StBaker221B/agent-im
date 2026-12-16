// Transport adapters for the gateway IPC channel.
//
// The child handler and the parent facade only depend on a tiny transport
// interface, which lets tests run both sides in one process with an in-memory
// pair and no Matrix homeserver:
//
//   { send(message), onMessage(handler), onClose(handler), close() }

export function createMemoryTransportPair() {
  const listeners = [new Set(), new Set()];
  const closeListeners = [new Set(), new Set()];
  let closed = false;

  const makeSide = (index) => {
    const other = 1 - index;
    return {
      send(message) {
        if (closed) return false;
        let copy;
        try {
          copy = structuredClone(message);
        } catch {
          return false;
        }
        queueMicrotask(() => {
          if (closed) return;
          for (const handler of [...listeners[other]]) handler(copy);
        });
        return true;
      },
      onMessage(handler) {
        listeners[index].add(handler);
        return () => listeners[index].delete(handler);
      },
      onClose(handler) {
        closeListeners[index].add(handler);
        return () => closeListeners[index].delete(handler);
      },
      close() {
        if (closed) return;
        closed = true;
        listeners.forEach((set) => set.clear());
        for (const handler of [...closeListeners[0], ...closeListeners[1]]) {
          try {
            handler(0, null);
          } catch {
            // best effort
          }
        }
        closeListeners.forEach((set) => set.clear());
      },
    };
  };

  return { a: makeSide(0), b: makeSide(1) };
}

// Child side: `process.send` / `process.on("disconnect")`.
export function childSideTransport(proc = process) {
  if (typeof proc.send !== "function") {
    throw new Error("gateway child requires a Node IPC channel (run it via child_process.fork)");
  }
  return {
    pid: proc.pid ?? null,
    send(message) {
      if (typeof proc.connected === "boolean" && !proc.connected) return false;
      try {
        proc.send(message);
        return true;
      } catch {
        return false;
      }
    },
    onMessage(handler) {
      proc.on("message", handler);
      return () => proc.off("message", handler);
    },
    onClose(handler) {
      proc.once("disconnect", handler);
      return () => proc.off("disconnect", handler);
    },
    close() {
      try {
        proc.disconnect?.();
      } catch {
        // already gone
      }
    },
  };
}

// Parent side: a child_process ChildProcess with an IPC channel.
export function parentSideTransport(child) {
  if (!child || typeof child.send !== "function") {
    throw new Error("gateway client requires a forked child process");
  }
  return {
    pid: child.pid ?? null,
    send(message) {
      if (typeof child.connected === "boolean" && !child.connected) return false;
      try {
        child.send(message);
        return true;
      } catch {
        return false;
      }
    },
    onMessage(handler) {
      child.on("message", handler);
      return () => child.off("message", handler);
    },
    onClose(handler) {
      child.once("exit", handler);
      return () => child.off("exit", handler);
    },
    close() {
      try {
        child.disconnect?.();
      } catch {
        // already gone
      }
    },
  };
}
