import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalizeModel, validateAliasMap } from '../src/lib/model-aliases.js';
import { generateAdapter } from '../src/generate-model-aliases.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const map = JSON.parse(readFileSync(`${root}/.github/scripts/data/model-aliases.json`, 'utf8')) as {aliases: Record<string, string>; synonyms: Record<string, string>};
const classes = JSON.parse(readFileSync(`${root}/.github/scripts/data/model-classes.json`, 'utf8')) as {modelToClass: Record<string, string>};
describe('model aliases', () => {
  it('validates targets and resolves every alias, synonym and fixed id in both adapters', () => {
    validateAliasMap(map);
    for (const [alias, target] of Object.entries({...map.aliases, ...Object.fromEntries(Object.entries(map.synonyms).map(([k, v]) => [k, map.aliases[v]]))})) {
      expect(classes.modelToClass[target]).toBeTruthy();
      expect(normalizeModel(alias, map)).toBe(target);
      expect(normalizeModel(target, map)).toBe(target);
      for (const path of ['docker/scripts/lib/model-aliases.cjs', 'docker/reviewer/lib/model-aliases.cjs']) {
        expect(execFileSync('node', [`${root}/${path}`, alias], {encoding: 'utf8'}).trim()).toBe(target);
      }
    }
  });
  it('keeps generated adapters identical to the authored source', () => {
    for (const path of ['docker/scripts/lib/model-aliases.cjs', 'docker/reviewer/lib/model-aliases.cjs']) expect(readFileSync(`${root}/${path}`, 'utf8')).toBe(generateAdapter());
  });
  it('rejects unknown latest names and malformed maps or chains', () => {
    expect(() => normalizeModel('claude-unknown-latest', map)).toThrow('Unknown model alias');
    for (const bad of [null, {}, {aliases: {'x-latest': 'y-latest'}, synonyms: {}}, {aliases: {'x-latest': ''}, synonyms: {}}, {aliases: {}, synonyms: {x: 'missing-latest'}}, {aliases: {'x-latest': 'fixed'}, synonyms: {x: 'x'}}]) expect(() => validateAliasMap(bad)).toThrow();
  });
});
