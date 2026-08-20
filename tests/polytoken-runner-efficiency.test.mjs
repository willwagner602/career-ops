import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const native = join(ROOT, 'batch', 'polytoken-runner.mjs');
const shell = readFileSync(join(ROOT, 'batch', 'batch-runner.sh'), 'utf8');

test('native runner parses and exposes report-only default with explicit PDF opt-in', () => {
  const check = spawnSync(process.execPath, ['--check', native], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  const help = spawnSync(process.execPath, [native, '--help'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--with-pdf/);
  assert.match(help.stdout, /--concurrency N/);
  assert.match(readFileSync(native, 'utf8'), /skipPdf: true/);
  assert.match(readFileSync(native, 'utf8'), /concurrency: 1/);
});

test('native runner contains zero-token preflight cache and artifact identity checks', () => {
  const source = readFileSync(native, 'utf8');
  assert.match(source, /jd-preflight-cache\.tsv/);
  assert.match(source, /normalizeUrl\(offer\.url\)/);
  assert.match(source, /report URL does not match batch URL/);
  assert.match(source, /report Batch ID does not match offer ID/);
  assert.match(source, /expected one tracker TSV/);
});

test('Claude shell runner defaults to skip-PDF and supports explicit opt-in', () => {
  assert.match(shell, /SKIP_PDF=true/);
  assert.match(shell, /--with-pdf\) SKIP_PDF=false/);
  assert.match(shell, /--skip-pdf\s+Skip PDF generation entirely \(default/);
});

test('native runner has conditional post-processing and a provider circuit breaker', () => {
  const source = readFileSync(native, 'utf8');
  assert.match(source, /if \(changedArtifacts && !process\.env\.CAREER_OPS_SKIP_POSTPROCESS\) scripts\.push\('merge-tracker\.mjs'\)/);
  assert.match(source, /concurrency: 1/);
  assert.match(source, /await runWorker\(/);
  assert.match(source, /Provider circuit breaker opened/);
  assert.match(source, /CIRCUIT_BREAKER_THRESHOLD/);
});
