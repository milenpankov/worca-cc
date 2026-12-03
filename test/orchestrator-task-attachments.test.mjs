// test/orchestrator-task-attachments.test.mjs — a run started from a plugin task source gets the task's attachments
// (run-harness.mjs#_copyTaskAttachments): in <pipeline>/extras before the first agent starts, only for a source whose
// capabilities answer `attachments: true`, with the files left out named in the task and the run log. Mock engine and
// connector; the downloader's own rules are in task-attachments.test.mjs.
import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { useTempHome } from './helpers/temp-home.mjs';
import { stopAt, afterStarts, isBookend } from './helpers/engines.mjs';
import { createOrchestrator } from '../src/core/orchestrator.mjs';
import { setMockSourceResponses } from '../src/core/plugin-shim.mjs';
import { MOCK_DEFAULTS } from '../src/core/plugin-shim-mock.mjs';
import { worcaHome } from '../src/core/projects.mjs';
import { getDb } from '../src/core/db.mjs';

useTempHome(after, 'worca-orch-task-att-');
const prevMock = process.env.WORCA_MOCK;
process.env.WORCA_MOCK = '1';
const dirs = [];
afterEach(() => setMockSourceResponses(null));
after(async () => {
  if (prevMock === undefined) delete process.env.WORCA_MOCK; else process.env.WORCA_MOCK = prevMock;
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

// The ids, names and sizes of the mock connector's own attachments (plugin-shim-mock.mjs), so its download answers them.
const FILES = [
  { id: '10041', name: 'packing-slip.png', mime: 'image/png', bytes: 860160 },
  { id: '10043', name: 'support-macro.txt', mime: 'text/plain', bytes: 4096 },
  { id: '10045', name: 'pick-route-scan.pdf', mime: 'application/pdf', bytes: 32505856 },
];
const OPTED_IN = () => ({ writeBack: true, attachments: true });
const getTask = (attachments) => (a) => ({ id: a.id, title: 'T', url: 'https://t.test/1', state: 'open', updatedAt: 'x', body: 'b', meta: {}, attachments });

async function make(extra = {}) {
  const projectDir = await mkdtemp(join(tmpdir(), 'worca-cc-orch-task-att-'));
  dirs.push(projectDir);
  const orch = createOrchestrator({ projectDir, auto: true, claude: { mock: true },
    source: { type: 'plugin', plugin: 'jira-source', sourceId: 'jira', taskId: 'SHOP-124' }, ...extra });
  const logs = [];
  orch.on('log', (e) => logs.push(e));
  return { orch, projectDir, logs: () => logs.filter((l) => l.source === 'attachments').map((l) => [l.level, l.text]) };
}
const row = (orch) => getDb().prepare('SELECT status, prompt, extras_names FROM pipelines WHERE id = ?').get(orch.getState().id);
const promptMd = (orch) => readFileSync(join(orch.pipeline.dir, 'prompt.md'), 'utf8');
const extrasOf = (orch) => { const d = join(orch.pipeline.dir, 'extras'); return existsSync(d) ? readdirSync(d).sort() : null; };
const fetchFolders = () => { try { return readdirSync(join(worcaHome(), 'tmp', 'requirements')).filter((n) => n.startsWith('att-get-')); } catch { return []; } };

test('R1 opt-in: the ticket\'s files are in extras/ before the first agent, beside the user\'s own; the prompt names what was left out', async () => {
  setMockSourceResponses({ getTask: getTask(FILES), capabilities: OPTED_IN });
  const mine = await mkdtemp(join(tmpdir(), 'worca-cc-orch-task-att-mine-'));
  dirs.push(mine);
  await writeFile(join(mine, 'support-macro.txt'), 'the user\'s own');
  const extras = [join(mine, 'support-macro.txt')];
  const { orch, logs } = await make({ extras });
  const stages = [];
  orch.on('state', (s) => stages.push(s.setupStage));
  let atStart = null;
  orch.on('exec', (p) => {   // record only: a throw inside a listener is swallowed
    if (atStart || p.status !== 'start' || isBookend(p) || !p.agentKey) return;
    atStart = { onDisk: extrasOf(orch), seen: orch.extrasFiles.map((f) => f.name), task: orch._taskArtifact?.text || '' };
  });

  const res = await stopAt(orch, afterStarts(1));
  assert.equal(res.status, 'stopped');

  const names = ['packing-slip.png', 'support-macro (2).txt', 'support-macro.txt'];
  assert.deepEqual(atStart.onDisk, names);
  assert.deepEqual([...atStart.seen].sort(), names);
  assert.ok(atStart.task.includes('support-macro (2).txt'), 'the agents are told about the ticket\'s file');
  const extrasDir = join(orch.pipeline.dir, 'extras');
  assert.equal(readFileSync(join(extrasDir, 'support-macro.txt'), 'utf8'), 'the user\'s own');
  assert.equal(readFileSync(join(extrasDir, 'support-macro (2).txt'), 'utf8'), 'Mock text of support-macro.txt.\n');

  const note = 'Attachments not copied: pick-route-scan.pdf (over 25 MB).';
  assert.equal(promptMd(orch), `# T\n\nb\n\n${note}`);
  assert.equal(row(orch).prompt, `# T\n\nb\n\n${note}`);
  assert.deepEqual(JSON.parse(row(orch).extras_names).sort(), names);
  assert.deepEqual(logs(), [['info', 'Copied 2 of 3 attachment(s) of SHOP-124 into the run\'s files.'], ['warn', note]]);
  assert.ok(stages.includes('Copying the task\'s attachments'));
  assert.deepEqual(extras, [join(mine, 'support-macro.txt')], 'the caller\'s list is not changed');
  assert.deepEqual(fetchFolders(), [], 'no download or staging folder is left');
});

test('R2 opt-out: the default mock capabilities leave no extras/ and the plain task text; nothing is downloaded', async () => {
  let downloads = 0;
  setMockSourceResponses({ getTask: getTask(FILES), downloadAttachment: () => { downloads += 1; return { gone: true }; } });
  const { orch, logs } = await make();
  await stopAt(orch, afterStarts(1));
  assert.equal(downloads, 0);
  assert.equal(extrasOf(orch), null);
  assert.equal(promptMd(orch), '# T\n\nb');
  assert.equal(row(orch).extras_names, '[]');
  assert.deepEqual(logs(), []);
});

test('a capabilities probe that fails says so in the run log only; the run goes on with the plain task text', async () => {
  let probes = 0;
  setMockSourceResponses({ getTask: getTask(FILES), capabilities: () => {
    probes += 1;
    if (probes === 1) throw Object.assign(new Error('secret detail'), { kind: 'rate-limit' });
    return { writeBack: true };
  } });
  const { orch, logs } = await make();
  await stopAt(orch, afterStarts(1));
  assert.equal(promptMd(orch), '# T\n\nb');
  assert.deepEqual(logs(), [['warn', 'Could not ask jira-source whether to copy the task\'s attachments (rate-limit); 3 not copied.']]);
});

test('R3 a task without attachments never probes capabilities before its pipeline exists', async () => {
  const probes = [];
  let orch = null;
  setMockSourceResponses({ capabilities: () => { probes.push(Boolean(orch.pipeline)); return OPTED_IN(); } });
  ({ orch } = await make());
  await stopAt(orch, afterStarts(1));
  assert.equal(probes.includes(false), false, 'only write-back probes, after creation');
  assert.equal(extrasOf(orch), null);
});

test('R4 a stop during the downloads ends the run stopped, with its row, and leaves no download folder', async () => {
  let orch = null;
  let downloads = 0;
  setMockSourceResponses({
    getTask: getTask(FILES), capabilities: OPTED_IN,
    downloadAttachment: (args) => { downloads += 1; orch.stop(); return MOCK_DEFAULTS.downloadAttachment(args); },
  });
  ({ orch } = await make());

  const res = await orch.run();

  assert.equal(res.status, 'stopped');
  assert.equal(downloads, 1);
  assert.equal(row(orch).status, 'stopped');
  assert.deepEqual(extrasOf(orch), ['packing-slip.png']);
  assert.ok(promptMd(orch).endsWith('Attachments not copied: support-macro.txt (the run was stopped first); pick-route-scan.pdf (the run was stopped first).'),
    promptMd(orch));
  assert.deepEqual(fetchFolders(), []);
});
