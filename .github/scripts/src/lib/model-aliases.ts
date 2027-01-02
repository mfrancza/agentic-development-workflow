/** Validate the authored map before resolving any input. */
export function validateAliasMap(value: unknown): asserts value is { aliases: Record<string, string>; synonyms: Record<string, string> } {
  const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!record(value) || Object.keys(value).sort().join(',') !== 'aliases,synonyms' || !record(value.aliases) || !record(value.synonyms)) throw new Error('Malformed model alias map');
  const { aliases, synonyms } = value;
  if (Object.keys(aliases).length === 0 || Object.keys(synonyms).length === 0) throw new Error('Empty model alias map');
  for (const [key, target] of Object.entries(aliases)) {
    if (!/^[a-z0-9][a-z0-9.-]*-latest$/.test(key) || typeof target !== 'string' || !/^[a-z0-9][a-z0-9.-]*$/.test(target) || target.endsWith('-latest') || Object.hasOwn(aliases, target) || Object.hasOwn(synonyms, target)) throw new Error(`Invalid alias: ${key}`);
  }
  for (const [key, target] of Object.entries(synonyms)) {
    if (!/^[a-z0-9][a-z0-9.-]*$/.test(key) || key.endsWith('-latest') || Object.hasOwn(aliases, key) || typeof target !== 'string' || !Object.hasOwn(aliases, target)) throw new Error(`Invalid synonym: ${key}`);
  }
}

export function normalizeModel(input: string, map: unknown): string {
  validateAliasMap(map);
  if (!input || input.trim() !== input) throw new Error('Invalid model name');
  if (Object.hasOwn(map.synonyms, input)) return map.aliases[map.synonyms[input]];
  if (Object.hasOwn(map.aliases, input)) return map.aliases[input];
  if (input.endsWith('-latest')) throw new Error(`Unknown model alias: ${input}`);
  return input;
}
