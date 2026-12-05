/** Transcript bodies are expensive and may contain private evidence: keep a bounded, per-view cache only. */
export class BoundedDetails {
  private entries = new Map<string, { promise: Promise<string>; bytes: number }>();
  private bytes = 0;
  constructor(
    private readonly budget = 16 * 1024 * 1024,
    private readonly maxEntries = 256,
  ) {}
  get(key: string, load: () => Promise<string>): Promise<string> {
    const existing = this.entries.get(key);
    if (existing) {
      this.entries.delete(key);
      this.entries.set(key, existing);
      return existing.promise;
    }
    const entry = { promise: Promise.resolve(""), bytes: 0 };
    entry.promise = load()
      .then((text) => {
        if (this.entries.get(key) === entry) {
          entry.bytes = text.length * 2;
          this.bytes += entry.bytes;
          this.trim();
        }
        return text;
      })
      .catch((error) => {
        if (this.entries.get(key) === entry) {
          this.bytes -= entry.bytes;
          this.entries.delete(key);
        }
        throw error;
      });
    this.entries.set(key, entry);
    this.trim();
    return entry.promise;
  }
  private trim() {
    while (this.bytes > this.budget || this.entries.size > this.maxEntries) {
      const key = this.entries.keys().next().value!;
      this.bytes -= this.entries.get(key)!.bytes;
      this.entries.delete(key);
    }
  }
}
