// PostgreSQL jsonb cannot represent U+0000 or isolated UTF-16 surrogates.
// Keep an escaped display value, and retain the exact original JSON as an artifact.
export function prepareWindowsReceipt(input: Record<string, any>) {
  const changed: string[] = [];
  const text = (value: string, pointer: string) => {
    const safe = value.replace(/[\u0000\uD800-\uDFFF]/gu,
      char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
    if (safe !== value) changed.push(pointer);
    return safe;
  };
  const visit = (value: any, pointer: string): any => {
    if (typeof value === 'string') return text(value, pointer);
    if (Array.isArray(value)) return value.map((entry, i) => visit(entry, pointer + '/' + i));
    if (value && typeof value === 'object') {
      const entries: [string, any][] = [], keys = new Set<string>();
      for (const [key, entry] of Object.entries(value)) {
        const path = pointer + '/' + key.replace(/~/g, '~0').replace(/\//g, '~1');
        const escaped = text(key, pointer + '/<key>');
        let safeKey = escaped;
        for (let n = 2; keys.has(safeKey); n++) safeKey = escaped + '#' + n;
        keys.add(safeKey); entries.push([safeKey, visit(entry, path)]);
      }
      return Object.fromEntries(entries);
    }
    return value;
  };
  const value = visit(input, '');
  // Paths are diagnostics too: do not reintroduce an invalid object key in them.
  const paths = changed.map(path => path.replace(/[\u0000\uD800-\uDFFF]/gu,
    char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')));
  return { value: value as Record<string, any>, paths,
    original: changed.length ? Buffer.from(JSON.stringify(input), 'utf8') : undefined };
}
