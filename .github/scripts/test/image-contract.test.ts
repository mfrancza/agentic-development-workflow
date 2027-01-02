import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = new URL('../../../', import.meta.url).pathname;
const action = join(root, '.github/actions/run-agent');

describe('image contract and private pulls', () => {
  it('keeps source metadata and release validation aligned', () => {
    const version = readFileSync(join(action, 'contract-version'), 'utf8').trim();
    for (const [dir, kind] of [['docker', 'developer'], ['docker/reviewer', 'reviewer']]) {
      expect(readFileSync(join(root, dir, 'contract/version'), 'utf8').trim()).toBe(version);
      expect(readFileSync(join(root, dir, 'contract/kind'), 'utf8').trim()).toBe(kind);
      const dockerfile = readFileSync(join(root, dir, 'Dockerfile'), 'utf8');
      expect(dockerfile).toContain(`org.agentic-workflow.contract-version="${version}"`);
      expect(dockerfile).toContain(`org.agentic-workflow.image-kind="${kind}"`);
    }
    const release = readFileSync(join(root, '.github/workflows/release-images.yml'), 'utf8');
    expect(release.indexOf('Verify image contracts before publishing')).toBeLessThan(release.indexOf('docker push'));
  });

  it('isolates login, uses stdin, and removes config after success and failure', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pull-test-'));
    try {
      const docker = join(dir, 'docker');
      const record = join(dir, 'record');
      writeFileSync(docker, `#!/bin/bash\nprintf '%s|%s\\n' "$*" "${'${DOCKER_CONFIG:-}'}" >> "$RECORD"\nif [[ "$1" == login ]]; then cat >/dev/null; fi\nif [[ "$1" == pull && "${'${FAIL_PULL:-}'}" == yes ]]; then exit 1; fi\n`);
      chmodSync(docker, 0o755);
      for (const fail of ['', 'yes']) {
        const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir, RECORD: record, IMAGE: 'registry.example/test:1', REGISTRY_SERVER: 'registry.example', REGISTRY_USERNAME: 'user', REGISTRY_PASSWORD: 'synthetic%value', FAIL_PULL: fail };
        const run = spawnSync('bash', [join(action, 'pull-image.sh')], { env, encoding: 'utf8' });
        expect(run.status).toBe(fail ? 1 : 0);
        expect(run.stdout).toContain('::add-mask::synthetic%25value');
        const lines = readFileSync(record, 'utf8').trim().split('\n');
        const config = lines.at(-1)!.split('|')[1];
        expect(spawnSync('test', ['-e', config]).status).toBe(1);
        expect(lines.join('\n')).not.toContain('synthetic%value');
      }
      const invalid = spawnSync('bash', [join(action, 'pull-image.sh')], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, IMAGE: 'other.example/x', REGISTRY_SERVER: 'registry.example', REGISTRY_USERNAME: 'user', REGISTRY_PASSWORD: 'synthetic' }, encoding: 'utf8' });
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).not.toContain('synthetic');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects root before touching agent setup in either entrypoint', () => {
    const dir = mkdtempSync(join(tmpdir(), 'entrypoint-test-'));
    try {
      writeFileSync(join(dir, 'id'), '#!/bin/bash\necho 0\n');
      chmodSync(join(dir, 'id'), 0o755);
      for (const entry of ['docker/scripts/entrypoint.sh', 'docker/reviewer/entrypoint.sh']) {
        const result = spawnSync('bash', [join(root, entry)], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, encoding: 'utf8' });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('non-root');
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects metadata mismatches before launch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'image-test-'));
    try {
      const docker = join(dir, 'docker');
      writeFileSync(docker, '#!/bin/bash\nif [[ "$*" == *contract-version* ]]; then echo 1; else echo reviewer; fi\n');
      chmodSync(docker, 0o755);
      const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, ACTION_PATH: action, EFFECTIVE_IMAGE: 'image', IMAGE_KIND: 'developer' };
      expect(spawnSync('bash', [join(action, 'check-image.sh')], { env }).status).toBe(1);
      execFileSync('bash', [join(action, 'check-image.sh')], { env: { ...env, IMAGE_KIND: 'reviewer' } });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
