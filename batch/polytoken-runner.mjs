#!/usr/bin/env node
/**
 * career-ops Polytoken-native batch runner.
 *
 * Unlike batch-runner.sh, this launches one worker with `polytoken exec` and
 * therefore does not require Claude Code, Codex, or an API key. The Polytoken
 * binary is resolved from POLYTOKEN_BIN first, then the standard Polytoken host
 * path `/opt/polytoken-bin/polytoken`, then PATH.
 *
 * The worker still follows batch/batch-prompt.md and writes the report, optional
 * PDF, and tracker TSV. This adapter owns batch-state.tsv and the final merge.
 * Report allocation and state writes stay coordinator-owned while workers run
 * asynchronously behind a bounded concurrency limit.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalizeUrl } from '../url-key.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BATCH = path.join(ROOT, 'batch');
const INPUT = process.env.CAREER_OPS_BATCH_INPUT
  ? path.resolve(process.env.CAREER_OPS_BATCH_INPUT)
  : path.join(BATCH, 'batch-input.tsv');
const STATE = process.env.CAREER_OPS_BATCH_STATE
  ? path.resolve(process.env.CAREER_OPS_BATCH_STATE)
  : path.join(BATCH, 'batch-state.tsv');
const PROMPT_FILE = process.env.CAREER_OPS_BATCH_PROMPT
  ? path.resolve(process.env.CAREER_OPS_BATCH_PROMPT)
  : path.join(BATCH, 'batch-prompt.md');
const LOGS = process.env.CAREER_OPS_BATCH_LOGS_DIR
  ? path.resolve(process.env.CAREER_OPS_BATCH_LOGS_DIR)
  : path.join(BATCH, 'logs');
const REPORTS = process.env.CAREER_OPS_REPORTS_DIR
  ? path.resolve(process.env.CAREER_OPS_REPORTS_DIR)
  : path.join(ROOT, 'reports');
const TRACKER = process.env.CAREER_OPS_ADDITIONS
  ? path.resolve(process.env.CAREER_OPS_ADDITIONS)
  : path.join(BATCH, 'tracker-additions');
const PREFLIGHT_CACHE = process.env.CAREER_OPS_PREFLIGHT_CACHE
  ? path.resolve(process.env.CAREER_OPS_PREFLIGHT_CACHE)
  : path.join(BATCH, 'jd-preflight-cache.tsv');
const CIRCUIT_BREAKER_THRESHOLD = 3;
const CIRCUIT_BREAKER_WINDOW = 5;
const PREFLIGHT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const JD_CACHE_DIR = process.env.CAREER_OPS_JD_CACHE_DIR
  ? path.resolve(process.env.CAREER_OPS_JD_CACHE_DIR)
  : path.join(BATCH, 'jd-cache');
const HOST_POLYTOKEN_BIN = '/opt/polytoken-bin/polytoken';
const POLYTOKEN_BIN = process.env.POLYTOKEN_BIN
  || (fs.existsSync(HOST_POLYTOKEN_BIN) ? HOST_POLYTOKEN_BIN : 'polytoken');

const HEADER = 'id\turl\tstatus\tstarted_at\tcompleted_at\treport_num\tscore\terror\tretries';

function usage() {
  console.log(`Usage: node batch/polytoken-runner.mjs [options]

Options:
  --dry-run                 List eligible offers without running workers
  --status                  Show state counts and eligible offers
  --resume-paused           Process only paused_rate_limit offers
  --retry-failed            Process failed offers below --max-retries
  --start-from N            Ignore offer IDs below N
  --limit N                 Process at most N offers
  --max-retries N           Maximum attempts for failed offers (default: 2)
  --concurrency N           Maximum concurrent Polytoken workers (default: 1)
  --skip-pdf                Ask workers not to generate PDFs (default)
  --with-pdf                 Allow workers to generate PDFs above the configured gate
  --model MODEL             Pass --model to polytoken exec
  --facet FACET             Pass --facet to polytoken exec (default: execute)
  --max-tool-turns N        Maximum tool turns per worker (default: 200)
  --timeout-seconds N       Worker timeout in seconds (default: 900)
  --polytoken-bin PATH      Override the Polytoken executable (alternative to POLYTOKEN_BIN)

Environment overrides for tests/sandboxes: CAREER_OPS_REPORTS_DIR, CAREER_OPS_ADDITIONS,
CAREER_OPS_BATCH_INPUT, CAREER_OPS_BATCH_STATE, CAREER_OPS_BATCH_LOGS_DIR,
CAREER_OPS_PREFLIGHT_CACHE, CAREER_OPS_JD_CACHE_DIR

Examples:
  node batch/polytoken-runner.mjs --start-from 113 --limit 1
  node batch/polytoken-runner.mjs --resume-paused
`);
}

function parseArgs(argv) {
  const opts = {
    dryRun: false, status: false, resumePaused: false, retryFailed: false,
    startFrom: 0, limit: 0, maxRetries: 2, concurrency: 1, skipPdf: true,
    model: '', facet: 'execute', maxToolTurns: 200, timeoutSeconds: 900,
    polytokenBin: POLYTOKEN_BIN,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${arg} requires a value`);
      return argv[++i];
    };
    switch (arg) {
      case '--dry-run': opts.dryRun = true; break;
      case '--status': opts.status = true; break;
      case '--resume-paused': opts.resumePaused = true; break;
      case '--retry-failed': opts.retryFailed = true; break;
      case '--skip-pdf': opts.skipPdf = true; break;
      case '--with-pdf': opts.skipPdf = false; break;
      case '--start-from': opts.startFrom = Number(value()); break;
      case '--limit': opts.limit = Number(value()); break;
      case '--max-retries': opts.maxRetries = Number(value()); break;
      case '--concurrency': opts.concurrency = Number(value()); break;
      case '--model': opts.model = value(); break;
      case '--facet': opts.facet = value(); break;
      case '--max-tool-turns': opts.maxToolTurns = Number(value()); break;
      case '--timeout-seconds': opts.timeoutSeconds = Number(value()); break;
      case '--polytoken-bin': opts.polytokenBin = value(); break;
      case '-h': case '--help': usage(); process.exit(0); break;
      default: throw new Error(`Unknown option: ${arg}`);
    }
  }
  for (const [name, number] of Object.entries({
    startFrom: opts.startFrom, limit: opts.limit, maxRetries: opts.maxRetries,
    maxToolTurns: opts.maxToolTurns, timeoutSeconds: opts.timeoutSeconds,
  })) {
    if (!Number.isInteger(number) || number < 0) throw new Error(`${name} must be a non-negative integer`);
  }
  if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1) {
    throw new Error('concurrency must be a positive integer');
  }
  return opts;
}

function now() { return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'); }
function today() { return new Date().toISOString().slice(0, 10); }
function sanitize(value) { return String(value ?? '-').replace(/[\t\r\n]+/g, ' ').trim() || '-'; }
function isScore(value) { return /^\d+(?:\.\d+)?$/.test(String(value)); }

function ensureFiles() {
  for (const dir of [LOGS, TRACKER, REPORTS]) fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(INPUT)) throw new Error(`Missing ${path.relative(ROOT, INPUT)}`);
  if (!fs.existsSync(PROMPT_FILE)) throw new Error(`Missing ${path.relative(ROOT, PROMPT_FILE)}`);
  if (!fs.existsSync(STATE)) fs.writeFileSync(STATE, `${HEADER}\n`);
}

function readInput() {
  return fs.readFileSync(INPUT, 'utf8').split(/\r?\n/).filter(Boolean).slice(1).map((line) => {
    const [id, url, source = '', notes = ''] = line.split('\t');
    return { id: Number(id), url, source, notes };
  }).filter((row) => Number.isInteger(row.id) && row.id >= 0 && row.url);
}

function readPreflightCache() {
  const cache = new Map();
  if (!fs.existsSync(PREFLIGHT_CACHE)) return cache;
  for (const line of fs.readFileSync(PREFLIGHT_CACHE, 'utf8').split(/\r?\n/).filter(Boolean).slice(1)) {
    const [key, status, fetchedAt, bodyFile, reason = '-'] = line.split('\t');
    if (key && status && bodyFile) cache.set(key, { key, status, fetchedAt, bodyFile, reason });
  }
  return cache;
}

function writePreflightCache(cache) {
  const lines = ['url_key\tstatus\tfetched_at\tbody_file\treason'];
  for (const entry of cache.values()) {
    lines.push([entry.key, entry.status, entry.fetchedAt, entry.bodyFile, sanitize(entry.reason)].join('\t'));
  }
  const temp = `${PREFLIGHT_CACHE}.tmp-${process.pid}`;
  fs.writeFileSync(temp, `${lines.join('\n')}\n`);
  fs.renameSync(temp, PREFLIGHT_CACHE);
}

function htmlToText(value) {
  return String(value || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&#39;/g, "'").replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ').trim();
}

function preflightProvider(url) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    if (u.hostname === 'jobs.ashbyhq.com' && parts.length >= 2) return { kind: 'ashby', org: parts[0], jobId: parts[1] };
    if (/greenhouse\.io$/i.test(u.hostname) && parts.length >= 3) return { kind: 'greenhouse', board: parts[0], jobId: parts[2] };
    if (/lever\.co$/i.test(u.hostname) && parts.length >= 2) return { kind: 'lever', company: parts[0], jobId: parts[1] };
  } catch { /* generic fetch below */ }
  return { kind: 'generic' };
}

function usableJd(text) {
  const value = String(text || '').trim();
  return value.length >= 500 && /(responsibilit|requirement|qualifications|experience|about the role|salary|compensation|what you will do)/i.test(value)
    ? value : '';
}

async function fetchPreflight(offer, cache) {
  const key = normalizeUrl(offer.url);
  if (!key) return { status: 'unavailable', reason: 'invalid posting URL' };
  const cached = cache.get(key);
  if (cached && Number.isFinite(Date.parse(cached.fetchedAt)) && Date.now() - Date.parse(cached.fetchedAt) < PREFLIGHT_CACHE_TTL_MS) {
    const bodyPath = path.join(JD_CACHE_DIR, cached.bodyFile);
    const body = cached.status === 'usable' && fs.existsSync(bodyPath) ? fs.readFileSync(bodyPath, 'utf8') : '';
    return { status: cached.status, reason: cached.reason, body };
  }
  const provider = preflightProvider(offer.url);
  let endpoint = offer.url;
  if (provider.kind === 'ashby') endpoint = `https://api.ashbyhq.com/posting-api/job-board/${provider.org}?includeCompensation=true`;
  if (provider.kind === 'greenhouse') endpoint = `https://boards-api.greenhouse.io/v1/boards/${provider.board}/jobs/${provider.jobId}`;
  if (provider.kind === 'lever') endpoint = `https://api.lever.co/v0/postings/${provider.company}/${provider.jobId}`;
  let status = 'unavailable'; let reason = 'no usable JD body'; let body = '';
  try {
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(12000), headers: { accept: 'application/json,text/html' } });
    if (response.status === 429 || response.status >= 500) {
      status = 'transient'; reason = `HTTP ${response.status}`;
    } else if (response.ok) {
      const raw = await response.text();
      let text = raw;
      if (provider.kind !== 'generic') {
        try {
          const json = JSON.parse(raw);
          const jobs = Array.isArray(json.jobs) ? json.jobs : [json];
          const job = jobs.find((item) => String(item.jobUrl || item.url || item.id || '').includes(provider.jobId));
          text = job?.descriptionHtml || job?.descriptionPlain || job?.description || job?.content || '';
        } catch { /* HTML or non-JSON response */ }
      }
      body = usableJd(htmlToText(text));
      if (body) { status = 'usable'; reason = 'preflight fetched usable JD'; }
      else reason = `HTTP ${response.status}; no usable JD body`;
    } else reason = `HTTP ${response.status}`;
  } catch (error) {
    status = /timeout|abort|network|fetch|socket|econn/i.test(String(error.message)) ? 'transient' : 'unavailable';
    reason = error.message || 'preflight fetch failed';
  }
  fs.mkdirSync(JD_CACHE_DIR, { recursive: true });
  const bodyFile = `${Buffer.from(key).toString('base64url').slice(0, 80)}.txt`;
  if (body) fs.writeFileSync(path.join(JD_CACHE_DIR, bodyFile), `${body}\n`);
  cache.set(key, { key, status, fetchedAt: now(), bodyFile, reason });
  writePreflightCache(cache);
  return { status, reason, body };
}

function classifyFailure(error, output = '') {
  const text = `${error || ''} ${output}`;
  if (looksPaused(text) || /HTTP 429|\b5\d\d\b|timeout|temporar|network|ECONN|socket/i.test(text)) return 'transient';
  if (/404|not found|no usable JD|posting unavailable|empty|invalid posting URL|does not exist/i.test(text)) return 'terminal';
  return 'transient';
}

function looksPaused(output) {
  return /(session limit|usage limit|rate limit|resets \d{1,2}:\d{2}|limit reached)/i.test(output);
}

function readCircuit(circuit) {
  return circuit.slice(-CIRCUIT_BREAKER_WINDOW).filter((kind) => kind === 'provider').length >= CIRCUIT_BREAKER_THRESHOLD;
}

function recordCircuit(circuit, error, output) {
  circuit.push(/HTTP 429|\b5\d\d\b|timeout|temporar|network|ECONN|socket|provider|connector/i.test(`${error} ${output}`) ? 'provider' : 'other');
  if (circuit.length > CIRCUIT_BREAKER_WINDOW) circuit.shift();
}

function readState() {
  const rows = new Map();
  const lines = fs.readFileSync(STATE, 'utf8').split(/\r?\n/).filter(Boolean);
  for (const line of lines.slice(1)) {
    const fields = line.split('\t');
    if (!fields[0]) continue;
    const [id, url, status, started, completed, report, score, error, retries] = fields;
    rows.set(Number(id), {
      id: Number(id), url, status: status || 'pending', started: started || '-',
      completed: completed || '-', report: report || '-', score: score || '-',
      error: error || '-', retries: Number(retries || 0),
    });
  }
  return rows;
}

function writeState(rows) {
  const ordered = [...rows.values()].sort((a, b) => a.id - b.id);
  const text = [HEADER, ...ordered.map((row) => [
    row.id, row.url, row.status, row.started, row.completed, row.report,
    row.score, sanitize(row.error), row.retries,
  ].join('\t'))].join('\n') + '\n';
  const temp = `${STATE}.polytoken.tmp-${process.pid}`;
  fs.writeFileSync(temp, text);
  fs.renameSync(temp, STATE);
}

function setState(rows, row) { rows.set(row.id, row); writeState(rows); }

function reclaimStaleProcessing(rows, maxRetries) {
  const reclaimedAt = now();
  for (const row of rows.values()) {
    if (row.status !== 'processing') continue;
    const report = row.report;
    row.status = 'failed';
    row.completed = reclaimedAt;
    row.report = '-';
    row.score = '-';
    row.error = 'reclaimed stale processing row before native runner start';
    // Do not consume another retry here: the interrupted worker already
    // consumed the attempt represented by this state row.
    row.retries = Math.min(row.retries || 0, maxRetries);
    releaseReport(report);
    setState(rows, row);
  }
}

function reserveReport() {
  const output = execFileSync(process.execPath, [path.join(ROOT, 'reserve-report-num.mjs')], {
    cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  }).trim();
  if (!/^\d{3}$/.test(output)) throw new Error(`Invalid report reservation: ${output}`);
  return output;
}

function releaseReport(report) {
  if (report && report !== '-') {
    spawnSync(process.execPath, [path.join(ROOT, 'reserve-report-num.mjs'), '--release', report], {
      cwd: ROOT, stdio: 'ignore', env: process.env,
    });
  }
}

function hasReport(report) {
  return fs.readdirSync(REPORTS).some((name) => name.startsWith(`${report}-`) && name.endsWith('.md'));
}

function hasReservation(report) {
  return fs.existsSync(path.join(REPORTS, `${report}-RESERVED.md`));
}

function finalJson(output) {
  const matches = [...String(output).matchAll(/```json\s*\n?([\s\S]*?)\n?```/g)];
  if (matches.length === 0) return null;
  try { return JSON.parse(matches.at(-1)[1]); } catch { return null; }
}

function buildPrompt({ offer, report, jdFile, opts }) {
  let prompt = fs.readFileSync(PROMPT_FILE, 'utf8');
  const replacements = {
    '{{URL}}': offer.url, '{{JD_FILE}}': jdFile, '{{REPORT_NUM}}': report,
    '{{DATE}}': today(), '{{ID}}': String(offer.id),
  };
  for (const [needle, value] of Object.entries(replacements)) prompt = prompt.split(needle).join(value);
  const task = opts.skipPdf
    ? 'Process this offer using the full A-G evaluation, report, and tracker pipeline. Do not generate a PDF; use the required no-PDF output contract.'
    : 'Process this offer using the full A-G evaluation, report, optional PDF, and tracker pipeline.';
  return `${prompt}\n\n---\n\n## Worker task\n${task}\nURL: ${offer.url}\nJD file: ${jdFile}\nReport number: ${report}\nDate: ${today()}\nBatch ID: ${offer.id}\n`;
}

function eligible(offer, row, opts) {
  if (offer.id < opts.startFrom) return false;
  if (opts.resumePaused) return row?.status === 'paused_rate_limit';
  if (opts.retryFailed) return row?.status === 'failed' && (row.retries || 0) < opts.maxRetries;
  if (!row || row.status === 'pending' || row.status === 'rate_limited') return true;
  if (row.status === 'processing') return false;
  if (row.status === 'failed') return (row.retries || 0) < opts.maxRetries;
  return false;
}

function counts(rows) {
  const result = {};
  for (const row of rows.values()) result[row.status] = (result[row.status] || 0) + 1;
  return result;
}

function printStatus(rows, offers, opts) {
  const eligibleIds = offers.filter((offer) => eligible(offer, rows.get(offer.id), opts))
    .slice(0, opts.limit || offers.length)
    .map((offer) => offer.id);
  console.log(JSON.stringify({ counts: counts(rows), eligible: eligibleIds }, null, 2));
}

function assertPolytokenAvailable(binary) {
  const probe = spawnSync(binary, ['--help'], { cwd: ROOT, stdio: 'ignore' });
  if (probe.error || probe.status !== 0) {
    throw new Error(`Polytoken executable not found or unusable: ${binary}. Set POLYTOKEN_BIN or use --polytoken-bin PATH.`);
  }
}

function runWorker(prompt, opts) {
  const args = ['exec'];
  if (opts.model) args.push('--model', opts.model);
  if (opts.facet) args.push('--facet', opts.facet);
  args.push('--max-tool-turns', String(opts.maxToolTurns), prompt);
  return new Promise((resolve) => {
    const child = spawn(opts.polytokenBin, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let settled = false;
    let finish;
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish({ code: 1, output, spawnError: new Error(`polytoken exec timed out after ${opts.timeoutSeconds}s`), timedOut: true, signal: 'SIGTERM' });
    }, opts.timeoutSeconds * 1000);
    finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...result, output: String(result.output || output || '') });
    };
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('error', (error) => finish({ code: 1, output, spawnError: error, timedOut: false, signal: null }));
    child.on('close', (code, signal) => finish({ code: code ?? 1, output, spawnError: null, timedOut: false, signal: signal || null }));
  });
}

async function processOffer(offer, rows, opts, preflight, circuit) {
  const previous = rows.get(offer.id) || {
    id: offer.id, url: offer.url, status: 'pending', started: '-', completed: '-',
    report: '-', score: '-', error: '-', retries: 0,
  };
  const retries = previous.retries || 0;
  const canReusePausedReport = previous.status === 'paused_rate_limit'
    && /^\d{3}$/.test(previous.report)
    && hasReservation(previous.report);
  if (preflight.status === 'unavailable') {
    setState(rows, { ...previous, id: offer.id, url: offer.url, status: 'skipped', started: now(), completed: now(), report: '-', score: '-', error: `terminal: preflight: ${preflight.reason}`, retries });
    console.log(`Skipped offer #${offer.id}: ${preflight.reason}`);
    return { changedArtifacts: false, stateChanged: true };
  }
  const report = canReusePausedReport ? previous.report : reserveReport();
  if (previous.status === 'paused_rate_limit' && previous.report !== report) {
    console.warn(`Offer #${offer.id}: previous reservation ${previous.report} is missing; allocated fresh report ${report}.`);
  }
  const started = now();
  const jdDir = fs.mkdtempSync(path.join(os.tmpdir(), `career-ops-jd-${offer.id}-`));
  const jdFile = path.join(jdDir, 'posting.txt');
  fs.writeFileSync(jdFile, preflight.body || '');
  const logFile = path.join(LOGS, `polytoken-${report}-${offer.id}.log`);
  setState(rows, { ...previous, id: offer.id, url: offer.url, status: 'processing', started, completed: '-', report, score: '-', error: '-', retries });
  console.log(`Processing offer #${offer.id} (report ${report}) with ${opts.polytokenBin}`);
  try {
    const result = await runWorker(buildPrompt({ offer, report, jdFile, opts }), opts);
    fs.writeFileSync(logFile, result.output);
    const finished = now();
    if (result.spawnError || result.code !== 0 || result.signal) {
      const error = result.timedOut
        ? `polytoken exec timed out after ${opts.timeoutSeconds}s`
        : result.signal
          ? `polytoken exec terminated by signal ${result.signal}`
          : result.spawnError?.message || `polytoken exec exited with code ${result.code}`;
      if (looksPaused(result.output)) {
        setState(rows, { ...previous, id: offer.id, url: offer.url, status: 'paused_rate_limit', started, completed: finished, report, score: '-', error, retries });
        console.log(`Paused offer #${offer.id}: ${error}`);
      } else {
        const kind = classifyFailure(error, result.output);
        setState(rows, { ...previous, id: offer.id, url: offer.url, status: kind === 'terminal' ? 'skipped' : 'failed', started, completed: finished, report: '-', score: '-', error: `${kind}: ${error}`, retries: kind === 'terminal' ? retries : Math.min(retries + 1, opts.maxRetries) });
        recordCircuit(circuit, error, result.output);
        releaseReport(report);
        console.log(`${kind === 'terminal' ? 'Skipped' : 'Failed'} offer #${offer.id}: ${error}`);
      }
      return { changedArtifacts: false, stateChanged: true };
    }
    const payload = finalJson(result.output);
    const reportPath = fs.readdirSync(REPORTS).find((name) => name.startsWith(`${report}-`) && name.endsWith('.md') && !name.endsWith('-RESERVED.md'));
    const trackerFiles = fs.readdirSync(TRACKER).filter((name) => name.endsWith('.tsv') && fs.readFileSync(path.join(TRACKER, name), 'utf8').includes(`[${report}](`));
    const reportText = reportPath ? fs.readFileSync(path.join(REPORTS, reportPath), 'utf8') : '';
    const reportUrl = reportText.match(/^\*\*URL:\*\*\s*(\S+)/m)?.[1] || '';
    const batchId = reportText.match(/^\*\*Batch ID:\*\*\s*(\d+)/m)?.[1] || '';
    const artifactError = !payload ? 'worker returned no valid success JSON'
      : payload.status === 'failed' ? (payload.error || 'worker reported failure')
        : !reportPath ? `worker produced no report for ${report}`
          : trackerFiles.length !== 1 ? `expected one tracker TSV for report ${report}, found ${trackerFiles.length}`
            : normalizeUrl(reportUrl) !== normalizeUrl(offer.url) ? 'report URL does not match batch URL'
              : batchId !== String(offer.id) ? 'report Batch ID does not match offer ID' : '';
    if (artifactError) {
      const kind = classifyFailure(artifactError, result.output);
      setState(rows, { ...previous, id: offer.id, url: offer.url, status: kind === 'terminal' ? 'skipped' : 'failed', started, completed: finished, report: '-', score: '-', error: `${kind}: ${artifactError}`, retries: kind === 'terminal' ? retries : Math.min(retries + 1, opts.maxRetries) });
      recordCircuit(circuit, artifactError, result.output);
      releaseReport(report);
      console.log(`${kind === 'terminal' ? 'Skipped' : 'Failed'} offer #${offer.id}: ${artifactError}`);
      return { changedArtifacts: false, stateChanged: true };
    }
    const score = isScore(payload.score) ? String(payload.score) : '-';
    setState(rows, { ...previous, id: offer.id, url: offer.url, status: 'completed', started, completed: finished, report, score, error: '-', retries });
    releaseReport(report);
    console.log(`Completed offer #${offer.id}: report ${report}, score ${score}`);
    return { changedArtifacts: true };
  } finally {
    fs.rmSync(jdDir, { recursive: true, force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  ensureFiles();
  const offers = readInput();
  const rows = readState();
  if (opts.status || opts.dryRun) {
    const selected = offers.filter((offer) => eligible(offer, rows.get(offer.id), opts));
    printStatus(rows, selected, opts);
    return;
  }
  assertPolytokenAvailable(opts.polytokenBin);
  if (!opts.dryRun) reclaimStaleProcessing(rows, opts.maxRetries);
  const selected = offers.filter((offer) => eligible(offer, rows.get(offer.id), opts));
  if (!selected.length) { console.log('No eligible offers.'); return; }
  let workerFailures = 0;
  let changedArtifacts = false;
  let stateChanged = false;
  const preflightCache = readPreflightCache();
  const circuit = [];
  const queue = selected.slice(0, opts.limit || selected.length);
  const active = new Set();
  const startOffer = async (offer) => {
    try {
      const preflight = await fetchPreflight(offer, preflightCache);
      if (preflight.status === 'transient') {
        recordCircuit(circuit, preflight.reason, 'provider preflight');
        setState(rows, { ...(rows.get(offer.id) || { id: offer.id, url: offer.url, retries: 0 }), id: offer.id, url: offer.url, status: 'rate_limited', started: now(), completed: now(), report: '-', score: '-', error: `transient preflight: ${preflight.reason}`, retries: rows.get(offer.id)?.retries || 0 });
        stateChanged = true;
        console.warn(`Transient preflight failure for offer #${offer.id}: ${preflight.reason}`);
        return;
      }
      const result = await processOffer(offer, rows, opts, preflight, circuit);
      changedArtifacts ||= Boolean(result?.changedArtifacts);
      stateChanged ||= Boolean(result?.stateChanged || result?.changedArtifacts);
    } catch (error) {
      workerFailures += 1;
      stateChanged = true;
      recordCircuit(circuit, error.message, 'runner exception');
      console.error(`Offer #${offer.id} failed unexpectedly: ${error.message}`);
    }
  };
  const schedule = () => {
    while (queue.length && active.size < opts.concurrency && !readCircuit(circuit)) {
      const offer = queue.shift();
      let promise;
      promise = startOffer(offer).finally(() => active.delete(promise));
      active.add(promise);
    }
  };
  try {
    schedule();
    while (active.size) {
      await Promise.race(active);
      schedule();
    }
    if (queue.length && readCircuit(circuit)) {
      console.warn(`Provider circuit breaker opened after ${CIRCUIT_BREAKER_THRESHOLD} correlated failures; leaving ${queue.length} remaining offers pending.`);
    }
  } finally {
    const scripts = [];
    if (changedArtifacts && !process.env.CAREER_OPS_SKIP_POSTPROCESS) scripts.push('merge-tracker.mjs');
    if (!process.env.CAREER_OPS_SKIP_POSTPROCESS && stateChanged) scripts.push('reconcile-pipeline.mjs');
    if ((changedArtifacts || stateChanged) && !process.env.CAREER_OPS_SKIP_POSTPROCESS) scripts.push('verify-pipeline.mjs');
    for (const script of scripts) {
      const result = spawnSync(process.execPath, [path.join(ROOT, script)], { cwd: ROOT, encoding: 'utf8' });
      process.stdout.write(`\n=== ${script} ===\n${result.stdout || ''}${result.stderr || ''}`);
      if (result.signal || result.status !== 0) {
        workerFailures += 1;
        console.error(`${script} did not complete successfully${result.signal ? ` (signal ${result.signal})` : ''}.`);
      }
    }
  }
  if (workerFailures > 0) process.exitCode = 1;
}

main().catch((error) => { console.error(`polytoken-runner: ${error.message}`); process.exitCode = 1; });
