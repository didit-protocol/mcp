const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, delay, ...args) =>
  realSetTimeout(fn, typeof delay === "number" && delay >= 1000 ? Math.floor(delay / 20) : delay, ...args);
