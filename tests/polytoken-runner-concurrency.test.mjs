import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RUNNER = join(ROOT, 'batch', 'polytoken-runner.mjs');
const PROMPT = join(ROOT, 'batch', 'batch-prompt.md');

function row(id, url) { return `${id}\t${url}\tpending\t-\t-\t-\t-\t-\t0`; }

test('native runner enforces bounded concurrency and coordinator-owned state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'co-polytoken-concurrency-'));
  const reports = join(dir, 'reports');
  const additions = join(dir, 'additions');
  const logs = join(dir, 'logs');
  const jdCache = join(dir, 'jd-cache');
  const input = join(dir, 'input.tsv');
  const state = join(dir, 'state.tsv');
  const preflight = join(dir, 'preflight.tsv');
  const fake = join(dir, 'fake-polytoken.mjs');
  const fakeBin = join(dir, 'fake-polytoken');
  const metrics = join(dir, 'metrics.json');
  mkdirSync(reports); mkdirSync(additions); mkdirSync(logs);
  const urls = [1, 2, 3, 4].map((id) => `https://example.test/jobs/${id}`);
  writeFileSync(input, `id\turl\tsource\tnotes\n${urls.map((url, i) => row(i + 1, url).replace(/\tpending\t.*/, `\t${url}\tSource\t`)).join('\n')}\n`);
  writeFileSync(state, 'id\turl\tstatus\tstarted_at\tcompleted_at\treport_num\tscore\terror\tretries\n' + urls.map((url, i) => `${i + 1}\t${url}\tpending\t-\t-\t-\t-\t-\t0`).join('\n') + '\n');
  writeFileSync(preflight, 'url_key\tstatus\tfetched_at\tbody_file\treason\n' + urls.map((url, i) => `https://example.test/jobs/${i + 1}\tusable\t${new Date().toISOString()}\t${i + 1}.txt\tcached`).join('\n') + '\n');
  mkdirSync(jdCache);
  urls.forEach((_, i) => writeFileSync(join(jdCache, `${i + 1}.txt`), 'Cached JD body '.repeat(60)));
  writeFileSync(metrics, '');
  const fakeSource = [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    `const m = ${JSON.stringify(metrics)};`,
    "const prompt = process.argv.at(-1);",
    "const report = prompt.match(/Report number: (\\d+)/)?.[1];",
    "const id = prompt.match(/Batch ID: (\\d+)/)?.[1];",
    "const url = 'https://example.test/jobs/' + id;", 
    "fs.appendFileSync(m,'start\\n');",
    "await new Promise(r=>setTimeout(r,120));",
    "fs.appendFileSync(m,'end\\n');",
    `const root=${JSON.stringify(dir)};`,
    "fs.writeFileSync(path.join(root,'reports',report+'-fake.md'), '**URL:** '+url+'\\n**Batch ID:** '+id+'\\n');",
    "fs.writeFileSync(path.join(root,'additions',report+'-fake.tsv'), report+'\\t2026-08-20\\tFake Co '+id+'\\tPlatform Engineer\\tEvaluated\\t4.0/5\\t❌\\t['+report+'](reports/'+report+'-fake.md)\\tfixture\\t'+url+'\\n');",
    "console.log('```json\\n{\\\"status\\\":\\\"completed\\\",\\\"score\\\":4.0}\\n```');",
  ].join('\n');
  writeFileSync(fake, fakeSource);
  writeFileSync(fakeBin, `#!/usr/bin/env bash\nif [ "$1" = "--help" ]; then echo fake; exit 0; fi\nexec ${process.execPath} ${fake} "$@"\n`);
  chmodSync(fakeBin, 0o755);
  const env = { ...process.env, CAREER_OPS_BATCH_INPUT: input, CAREER_OPS_BATCH_STATE: state, CAREER_OPS_REPORTS_DIR: reports, CAREER_OPS_ADDITIONS: additions, CAREER_OPS_BATCH_LOGS_DIR: logs, CAREER_OPS_PREFLIGHT_CACHE: preflight, CAREER_OPS_JD_CACHE_DIR: jdCache, CAREER_OPS_SKIP_POSTPROCESS: '1', CAREER_OPS_TRACKER: join(dir, 'applications.md'), CAREER_OPS_REPORTS_DIR: reports };
  const result = spawnSync(process.execPath, [RUNNER, '--limit', '4', '--concurrency', '2', '--polytoken-bin', fakeBin], { cwd: ROOT, env, encoding: 'utf8', timeout: 30000 });
  try {
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const events = readFileSync(metrics, 'utf8').trim().split(/\s+/).filter(Boolean);
    let active = 0; let max = 0;
    for (const event of events) { active += event === 'start' ? 1 : -1; max = Math.max(max, active); }
    assert.equal(active, 0, `worker events=${events.join(',')} stdout=${result.stdout} stderr=${result.stderr}`);
    assert.equal(max, 2, `expected overlap capped at 2, got ${max}; stdout=${result.stdout}; stderr=${result.stderr}`);
    const stateLines = readFileSync(state, 'utf8').trim().split(/\r?\n/);
    assert.equal(stateLines.length, 5);
    assert.equal(stateLines.slice(1).filter((line) => line.split('\t')[2] === 'completed').length, 4);
    assert.equal([...Array(4)].filter((_, i) => existsSync(join(reports, `${String(i + 1).padStart(3, '0')}-fake.md`))).length, 4);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
