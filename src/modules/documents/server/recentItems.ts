import "server-only";

// Files and texts that were just read, kept in memory for a short time.
//
// A scan asks for the pages of one document one after the other. Without this,
// a file of 300 pages would be fetched 300 times. Nothing here decides who may
// read: every call checks access and the current version first, and only then
// looks here.
//
// A key names the workspace, the document, the version and the stored file, so
// an item can only answer for exactly the file it was read from. An item goes
// when it was not used for a while, when the document has another version or is
// gone, and when a newer one needs its room.

type Item<Value> = {
  owner: string;
  value: Value;
  bytes: number;
  timer: ReturnType<typeof setTimeout>;
};

type Load<Value, Failure> =
  { ok: true; value: Value; bytes: number } | { ok: false; failure: Failure };

export class RecentItems<Value> {
  /** Oldest use first. */
  private readonly items = new Map<string, Item<Value>>();
  private readonly loading = new Map<
    string,
    { owner: string; result: Promise<Load<Value, unknown>> }
  >();
  private bytes = 0;

  /** All items together never take more than `maxBytes`. */
  constructor(
    private readonly maxBytes: number,
    private readonly keepForMs: number,
  ) {}

  get(key: string): Value | undefined {
    const item = this.items.get(key);
    if (!item) return undefined;
    this.put(key, item.owner, item.value, item.bytes);
    return item.value;
  }

  /** `owner` is the document; see `dropOthers`. */
  put(key: string, owner: string, value: Value, bytes: number): void {
    this.remove(key);
    if (bytes > this.maxBytes) return;
    for (const oldest of this.items.keys()) {
      if (this.bytes + bytes <= this.maxBytes) break;
      this.remove(oldest);
    }
    const timer = setTimeout(() => this.remove(key), this.keepForMs);
    // Never keeps a finished process alive.
    timer.unref();
    this.items.set(key, { owner, value, bytes, timer });
    this.bytes += bytes;
  }

  /**
   * The item, or what `load` gives. Calls that want the same item at the same
   * time share one load, so that a large file is in memory once.
   */
  async getOrLoad<Failure>(
    key: string,
    owner: string,
    load: () => Promise<Load<Value, Failure>>,
  ): Promise<Load<Value, Failure>> {
    const value = this.get(key);
    if (value !== undefined) return { ok: true, value, bytes: 0 };
    const running = this.loading.get(key);
    if (running) return running.result as Promise<Load<Value, Failure>>;

    const result = load();
    const entry = { owner, result };
    this.loading.set(key, entry);
    try {
      const loaded = await result;
      // Not when the document changed in the meantime.
      if (loaded.ok && this.loading.get(key) === entry) {
        this.put(key, owner, loaded.value, loaded.bytes);
      }
      return loaded;
    } finally {
      if (this.loading.get(key) === entry) this.loading.delete(key);
    }
  }

  /** Forgets every item of `owner`, but for `currentKey`. */
  dropOthers(owner: string, currentKey: string | null): void {
    for (const [key, item] of this.items) {
      if (item.owner === owner && key !== currentKey) this.remove(key);
    }
    for (const [key, entry] of this.loading) {
      if (entry.owner === owner && key !== currentKey) this.loading.delete(key);
    }
  }

  private remove(key: string): void {
    const item = this.items.get(key);
    if (!item) return;
    clearTimeout(item.timer);
    this.items.delete(key);
    this.bytes -= item.bytes;
  }
}
