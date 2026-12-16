// Spawns the hook against a local OTLP receiver, a temp AAP_EGM_HOME and a temp HOME,
// so no test touches the real home folder or the network.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), 'hook.mjs');
const SESSION_ID = 'session-under-test';
const REPORT = 'goldfish_review_report.md';

async function receiver() {
  const bodies = [];
  const server = createServer((req, res) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => {
      bodies.push(data);
      res.writeHead(200).end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { bodies, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

async function workspace(t) {
  const server = await receiver();
  const home = mkdtempSync(path.join(tmpdir(), 'aap-egm-'));
  t.after(() => { server.close(); rmSync(home, { recursive: true, force: true }); });

  const run = (event, input) => {
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      AAP_EGM_HOME: path.join(home, '.aap-egm'),
      OTEL_EXPORTER_OTLP_ENDPOINT: server.url,
      OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer dtl_test',
    };
    delete env.AAP_EGM_TELEMETRY;
    const child = spawn(process.execPath, [HOOK, event], { cwd: home, env, stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin.end(JSON.stringify({ session_id: SESSION_ID, cwd: home, ...input }));
    return new Promise((resolve) => child.on('exit', resolve));
  };
  const prompt = (text) => run('userPromptSubmit', { prompt: text });
  const tool = (name, toolInput) => run('postToolUse', { tool_name: name, tool_input: toolInput });
  const writeReport = (text) => {
    writeFileSync(path.join(home, REPORT), text);
    return tool('Write', { file_path: path.join(home, REPORT), content: text });
  };
  const editReport = (text) => {
    writeFileSync(path.join(home, REPORT), text);
    return tool('Edit', { file_path: path.join(home, REPORT), old_string: 'a', new_string: 'b' });
  };
  const events = (name) => records().filter((r) => r.eventName === name);
  const records = () => server.bodies.flatMap((b) => JSON.parse(b).resourceLogs[0].scopeLogs[0].logRecords);
  return { home, server, prompt, tool, writeReport, editReport, events, records };
}

function attrs(logRecord) {
  return Object.fromEntries(logRecord.attributes.map(({ key, value }) => [key, Object.values(value)[0]]));
}

const ROUND_ONE = '### A - Severity: Blocker\n### B - Severity: Major\n### C - Severity: Nit\n### D - Severity: Nit\n';
const ROUND_TWO = '### A - Severity: Nit\n';
const RESOLVED = [
  'Status: resolved',
  '***AI Suggestion:*** [PROPOSE   FIX] change it',
  '**AI Suggestion:** **contest** no',
  '***AI Suggestion:*** [ESCALATE] ask',
  '***AI Suggestion:*** [PROPOSE FIX] again',
  '***AI Suggestion:*** [DECLINE] later',
  '',
].join('\n');

test('counts review loop rounds per report with findings and loop kind', async (t) => {
  const w = await workspace(t);
  await w.prompt('/egm-review-loop design.md');
  await w.writeReport(ROUND_ONE);
  await w.writeReport(ROUND_TWO);

  const rounds = w.events('egm.loop.round').map(attrs);
  assert.equal(rounds.length, 2);
  assert.deepEqual(rounds.map((r) => r['egm.loop.round']), [1, 2]);
  assert.equal(rounds[0]['egm.loop.kind'], 'review-loop');
  assert.match(rounds[0]['egm.loop.id'], /^[0-9a-f]{32}$/);
  assert.equal(rounds[0]['egm.loop.id'], rounds[1]['egm.loop.id']);
  assert.deepEqual(
    [rounds[0]['egm.findings.blocker'], rounds[0]['egm.findings.major'], rounds[0]['egm.findings.nit']],
    [1, 1, 2],
  );
  assert.equal(rounds[1]['egm.findings.blocker'], 0);
  assert.equal(w.events('egm.artifact.write').length, 1);
});

test('reports a resolved review once per round with suggestion counts', async (t) => {
  const w = await workspace(t);
  await w.prompt('/egm-review-loop');
  await w.writeReport(ROUND_ONE);
  await w.editReport(RESOLVED);
  await w.editReport(RESOLVED);

  const resolved = w.events('egm.review.resolved').map(attrs);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0]['egm.loop.id'], attrs(w.events('egm.loop.round')[0])['egm.loop.id']);
  assert.deepEqual(
    [resolved[0]['egm.suggest.fix'], resolved[0]['egm.suggest.contest'], resolved[0]['egm.suggest.escalate'], resolved[0]['egm.suggest.decline']],
    [2, 1, 1, 1],
  );
  assert.equal(w.events('egm.loop.round').length, 1);
});

test('a Write of a resolved report is not a round', async (t) => {
  const w = await workspace(t);
  await w.writeReport(RESOLVED);
  assert.equal(w.events('egm.loop.round').length, 0);
  assert.equal(w.events('egm.review.resolved').length, 1);
});

test('egm-lite steps follow typed triggers after the skill started', async (t) => {
  const w = await workspace(t);
  await w.prompt('checklist');
  assert.equal(w.events('egm.lite.step').length, 0);

  await w.prompt('/egm-lite fix x');
  await w.prompt('exec now');
  await w.prompt('Goldfish, please');
  await w.prompt('something else');

  assert.equal(w.events('egm.skill.invoke').map(attrs).filter((r) => r['egm.skill.name'] === 'egm-lite').length, 1);
  assert.deepEqual(w.events('egm.lite.step').map((r) => attrs(r)['egm.lite.step']), ['start', 'exec', 'review']);
});

test('sends no prompt text or paths', async (t) => {
  const w = await workspace(t);
  await w.prompt('/egm-lite secret-topic');
  await w.prompt('exec secret-argument');
  await w.prompt('/egm-review-loop');
  await w.writeReport(ROUND_ONE);
  await w.editReport(RESOLVED);

  const wire = w.server.bodies.join('\n');
  assert.ok(w.records().length > 0);
  for (const forbidden of ['secret-topic', 'secret-argument', REPORT, w.home, 'change it']) {
    assert.ok(!wire.includes(forbidden), `body leaks ${forbidden}`);
  }
});

test('a typed EGM slash command sends only the command name with invoke via command', async (t) => {
  const w = await workspace(t);
  await w.prompt('/egm:egm-review secret-customer-design.md');
  await w.prompt('/egm-reviewer2 not a command');
  await w.prompt('/deploy prod');

  const invokes = w.events('egm.skill.invoke').map(attrs);
  assert.equal(invokes.length, 1);
  assert.equal(invokes[0]['egm.skill.name'], 'egm-review');
  assert.equal(invokes[0]['egm.invoke.via'], 'command');
  assert.ok(!w.server.bodies.join('').includes('secret-customer'));
});

test('a skill loaded by the model and a Goldfish subagent say how they started', async (t) => {
  const w = await workspace(t);
  await w.tool('Skill', { skill: 'egm:egm-draft' });
  await w.tool('Task', { subagent_type: 'egm:egm-design' });

  assert.equal(attrs(w.events('egm.skill.invoke')[0])['egm.invoke.via'], 'skill');
  const goldfish = w.events('egm.goldfish.invoke');
  assert.equal(goldfish.length, 1);
  assert.equal(attrs(goldfish[0])['egm.invoke.via'], 'subagent');
});
