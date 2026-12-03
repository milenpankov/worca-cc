// test/task-attachments.test.mjs — the files a plugin task source shares with a run (src/core/task-attachments.mjs):
// the opt-in probe, the downloads, their checks, caps and names. In process, with an injected callSource: no connector.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { useTempHome } from './helpers/temp-home.mjs';
import { worcaHome } from '../src/core/projects.mjs';
import { TASK_ATTACH_LIMITS } from '../src/core/requirements/attachments.mjs';
import { attachmentsNote, fetchTaskAttachments, taskAttachmentName } from '../src/core/task-attachments.mjs';

useTempHome(after, 'worca-task-att-');
const scratch = mkdtempSync(join(tmpdir(), 'worca-task-att-base-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

const MB = 1024 * 1024;
const POSIX = process.platform !== 'win32';
const SRC = Object.freeze({ plugin: 'jira-source', sourceId: 'jira', taskId: 'SHOP-124', profile: 'client', inputs: { writeBack: 'yes' } });
const att = (id, name, bytes = 0) => ({ id, name, mime: 'text/plain', bytes });
const base = () => mkdtempSync(join(scratch, 'b-'));
const left = (dir) => { try { return readdirSync(dir); } catch { return []; } };
const failure = (kind, message = 'secret detail from the plugin') => Object.assign(new Error(message), { kind });
/** A download that streams `body` into dest, as a connector does. */
const sends = (body) => (args) => { writeFileSync(args.dest, body, { flag: 'wx' }); return { bytes: Buffer.byteLength(body) }; };

/** callSource with canned answers: `capabilities` (an Error is thrown) and `download(args)`, by default a small body. */
function fake({ capabilities = { attachments: true }, download = (args) => sends(`body of ${args.id}`)(args) } = {}) {
  const calls = [];
  return {
    calls,
    downloads: () => calls.filter((c) => c.op === 'downloadAttachment'),
    callSource: async (o) => {
      calls.push(o);
      if (o.op !== 'capabilities') return download(o.args);
      if (capabilities instanceof Error) throw capabilities;
      return capabilities;
    },
  };
}
const codes = (r) => r.skipped.map((s) => [s.name, s.code]);

test('the limits: 20 files, 25 MB each, 100 MB in all', () => {
  assert.deepEqual({ ...TASK_ATTACH_LIMITS }, { files: 20, fileBytes: 25 * MB, totalBytes: 100 * MB });
  assert.ok(Object.isFrozen(TASK_ATTACH_LIMITS));
});

test('T1 no attachments: no capabilities probe, no download, nothing staged', async () => {
  const f = fake();
  const dir = join(base(), 'never');
  const r = await fetchTaskAttachments(SRC, [], {}, { callSource: f.callSource, base: dir });
  assert.deepEqual([r.probe, r.optedIn, r.dir, r.copied, r.skipped, r.stopped], ['none', false, null, [], [], false]);
  assert.equal(f.calls.length, 0);
  assert.equal(existsSync(dir), false);
});

test('T2 opt-out: capabilities without attachments:true, or unimplemented, means no download call and optedIn false', async () => {
  for (const [capabilities, probe] of [
    [{ writeBack: true }, 'no'], [{ attachments: 'yes' }, 'no'], [{ attachments: 1 }, 'no'], [null, 'no'],
    [failure('unimplemented'), 'unimplemented'],
  ]) {
    const f = fake({ capabilities });
    const dir = join(base(), 'never');
    const r = await fetchTaskAttachments(SRC, [att('1', 'a.txt')], {}, { callSource: f.callSource, base: dir });
    assert.deepEqual([r.probe, r.optedIn, r.dir, r.copied, r.skipped], [probe, false, null, [], []], probe);
    assert.deepEqual(f.calls.map((c) => c.op), ['capabilities']);
    assert.equal(existsSync(dir), false);
  }
});

test('T3 a probe that fails (rate-limit) downloads nothing and reports probe failed with its kind', async () => {
  const f = fake({ capabilities: failure('rate-limit') });
  const r = await fetchTaskAttachments(SRC, [att('1', 'a.txt')], {}, { callSource: f.callSource, base: base() });
  assert.deepEqual([r.probe, r.probeKind, r.optedIn, r.copied, r.skipped], ['failed', 'rate-limit', false, [], []]);
  assert.equal(f.downloads().length, 0);
});

test('T4 opt-in: the run\'s own profile and inputs, key=taskId, maxBytes=25 MB, a fresh body.part, checked bytes staged 0600', async () => {
  const dests = [];
  const f = fake({ download: (args) => { dests.push(args.dest); return sends(`body of ${args.id}`)(args); } });
  const root = join(worcaHome(), 'tmp', 'requirements');   // the default fetch base, in this test's home
  const r = await fetchTaskAttachments(SRC, [att('10041', 'packing-slip.png', 5), att('10043', 'support-macro.txt')], {}, { callSource: f.callSource });

  assert.deepEqual([r.probe, r.optedIn, r.skipped, r.stopped], ['yes', true, [], false]);
  const [probe, ...gets] = f.calls;
  assert.deepEqual(probe, { plugin: 'jira-source', sourceId: 'jira', profile: 'client', op: 'capabilities', args: { inputs: { writeBack: 'yes' } } });
  assert.deepEqual(gets.map((c) => ({ ...c, args: { ...c.args, dest: basename(c.args.dest) } })), ['10041', '10043'].map((id) => ({
    plugin: 'jira-source', sourceId: 'jira', profile: 'client', op: 'downloadAttachment',
    args: { key: 'SHOP-124', id, maxBytes: 25 * MB, dest: 'body.part' }, timeoutMs: 120_000,
  })));
  assert.notEqual(dirname(dests[0]), dirname(dests[1]), 'each download gets its own folder');
  assert.ok(dests.every((d) => dirname(d) !== r.dir && !existsSync(dirname(d))), 'every download folder is gone');

  assert.deepEqual(r.copied, [
    { name: 'packing-slip.png', path: join(r.dir, 'packing-slip.png'), bytes: 13 },
    { name: 'support-macro.txt', path: join(r.dir, 'support-macro.txt'), bytes: 13 },
  ]);
  assert.equal(readFileSync(r.copied[0].path, 'utf8'), 'body of 10041');
  assert.equal(readFileSync(r.copied[1].path, 'utf8'), 'body of 10043');
  if (POSIX) assert.equal(statSync(r.copied[0].path).mode & 0o777, 0o600);
  assert.equal(dirname(r.dir), root);
  assert.match(basename(r.dir), /^att-get-[0-9a-f]{8}$/, 'the boot sweep removes a folder a crash left');
  assert.deepEqual(left(root), [basename(r.dir)]);
  r.cleanup();
  assert.deepEqual(left(root), []);

  // A source without a profile or inputs: none is invented (no legacy-default fallback).
  const bare = fake();
  const none = await fetchTaskAttachments({ plugin: 'p', sourceId: 's', taskId: 'T-1', profile: null, inputs: null }, [att('1', 'a')], {}, { callSource: bare.callSource });
  assert.deepEqual(bare.calls[0], { plugin: 'p', sourceId: 's', profile: undefined, op: 'capabilities', args: { inputs: {} } });
  assert.ok(bare.calls.every((c) => c.profile === undefined && !('allowLegacyDefault' in c)));
  none.cleanup();
});

test('T5 too large: over the cap as declared is never requested; a tooLarge answer and a body over the cap on disk are skipped', async () => {
  const f = fake({ download: (args) => (args.id === '2' ? { tooLarge: true, bytes: 999 } : args.id === '3' ? sends('x'.repeat(11))(args) : sends('ok')(args)) });
  const dir = base();
  const r = await fetchTaskAttachments(SRC, [att('1', 'declared.bin', 11), att('2', 'answered.bin'), att('3', 'lied.bin', 4), att('4', 'fine.txt', 2)], {},
    { callSource: f.callSource, base: dir, limits: { files: 20, fileBytes: 10, totalBytes: 100 } });
  assert.deepEqual(codes(r), [['declared.bin', 'too-large'], ['answered.bin', 'too-large'], ['lied.bin', 'too-large']]);
  assert.deepEqual(f.downloads().map((c) => c.args.id), ['2', '3', '4']);
  assert.deepEqual(r.copied.map((c) => c.name), ['fine.txt']);
  r.cleanup();
  assert.deepEqual(left(dir), []);

  const real = await fetchTaskAttachments(SRC, [att('1', 'scan.pdf', 32_505_856)], {}, { callSource: fake().callSource, base: dir });
  assert.deepEqual(real.skipped, [{ name: 'scan.pdf', code: 'too-large', reason: 'over 25 MB' }]);
  assert.equal(real.dir, null);
});

test('T6 failed download: each kind maps to a fixed reason, the plugin message never appears, the other files are still copied', async (t) => {
  const logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')));
  const kinds = { 1: 'timeout', 2: 'auth', 3: 'network', 4: 'rate-limit', 5: 'something-new' };
  const f = fake({ download: (args) => { if (kinds[args.id]) throw failure(kinds[args.id]); return sends('ok')(args); } });
  const dir = base();
  const r = await fetchTaskAttachments(SRC, [...Object.keys(kinds).map((id) => att(id, `f${id}.txt`)), att(null, 'lost.txt'), att('7', 'fine.txt')], {},
    { callSource: f.callSource, base: dir });
  assert.deepEqual(r.skipped, [
    { name: 'f1.txt', code: 'download', reason: 'the download failed: it did not answer within 2 minutes' },
    { name: 'f2.txt', code: 'download', reason: 'the download failed: the API token was refused' },
    { name: 'f3.txt', code: 'download', reason: 'the download failed: the network connection failed' },
    { name: 'f4.txt', code: 'download', reason: 'the download failed: it asked Worca to slow down' },
    { name: 'f5.txt', code: 'download', reason: 'the download failed: the task source answered with an error' },
    { name: 'lost.txt', code: 'no-id', reason: 'the task source did not identify it' },
  ]);
  assert.equal(JSON.stringify(r.skipped).includes('secret detail'), false);
  assert.equal(attachmentsNote(r.skipped).includes('secret detail'), false);
  assert.ok(logged.some((l) => l.includes('secret detail')), 'the server console keeps the detail');
  assert.deepEqual(r.copied.map((c) => c.name), ['fine.txt']);
  assert.equal(f.downloads().length, 6, 'a missing id is never requested');
  r.cleanup();
  assert.deepEqual(left(dir), []);

  // Something Worca's own side cannot do (here: no fetch folder) skips the file, it never rejects.
  const blocked = join(base(), 'a-file');
  writeFileSync(blocked, 'x');
  const s = await fetchTaskAttachments(SRC, [att('1', 'a.txt')], {}, { callSource: fake().callSource, base: blocked });
  assert.deepEqual(s.skipped, [{ name: 'a.txt', code: 'store', reason: 'Worca could not store it' }]);
  assert.equal(s.dir, null);
});

test('T7 gone, forbidden, not sent, empty, size mismatch and a link at dest are skipped', async () => {
  const outside = join(base(), 'outside.txt');
  writeFileSync(outside, 'not yours');
  const answers = {
    gone: () => ({ gone: true }),
    forbidden: () => ({ gone: true, forbidden: true }),
    unsent: () => ({ bytes: 3 }),
    nothing: () => undefined,
    empty: sends(''),
    mismatch: (args) => ({ ...sends('four')(args), bytes: 9 }),
    link: (args) => { symlinkSync(outside, args.dest); return { bytes: 9 }; },
  };
  const ids = Object.keys(answers).filter((id) => POSIX || id !== 'link');
  const dir = base();
  const r = await fetchTaskAttachments(SRC, ids.map((id) => att(id, `${id}.txt`)), {}, { callSource: fake({ download: (args) => answers[args.id](args) }).callSource, base: dir });
  assert.deepEqual(codes(r), [
    ['gone.txt', 'gone'], ['forbidden.txt', 'forbidden'], ['unsent.txt', 'unsent'], ['nothing.txt', 'unsent'],
    ['empty.txt', 'unsent'], ['mismatch.txt', 'refused'], ...(POSIX ? [['link.txt', 'refused']] : []),
  ]);
  assert.deepEqual([...new Set(r.skipped.map((s) => s.reason))], [
    'the task source no longer has it', 'this connection may not see it', 'the task source did not send it', 'it is not the file the task source described',
  ]);
  assert.deepEqual([r.copied, r.dir], [[], null]);
  assert.deepEqual(left(dir), []);
  assert.equal(readFileSync(outside, 'utf8'), 'not yours');
});

test('T8 unsafe names become safe unique names inside the staging folder', async () => {
  const names = ['../../etc/passwd', 'a\\b\\c.txt', 'CON.txt', 'x"y<z>|?.md', 'inv‮txt.exe', 'a`b`.md', '', '.', 'A.png', 'a.png', 'Notes.md'];
  const expected = ['passwd', 'c.txt', '_CON.txt', 'x_y_z___.md', 'invtxt.exe', "a'b'.md", 'file', 'file (2)', 'A.png', 'a (2).png', 'Notes (2).md'];
  const r = await fetchTaskAttachments(SRC, names.map((n, i) => att(String(i), n)), { taken: ['notes.md'] }, { callSource: fake().callSource, base: base() });
  assert.deepEqual(r.skipped, []);
  assert.deepEqual(r.copied.map((c) => c.name), expected);
  assert.ok(r.copied.every((c) => dirname(c.path) === r.dir && basename(c.path) === c.name));
  assert.deepEqual(readdirSync(r.dir).sort(), [...expected].sort());
  r.cleanup();
  assert.equal(taskAttachmentName(undefined), 'file');
  assert.equal(taskAttachmentName({ toString: 1 }), 'file');
});

test('T9 caps: only the first 20 entries are tried, the file that would pass the total is skipped, a later smaller one still fits', async () => {
  const many = Array.from({ length: 23 }, (_, i) => att(String(i), `f${i}.txt`));
  const f = fake();
  const r = await fetchTaskAttachments(SRC, many, {}, { callSource: f.callSource, base: base() });
  assert.equal(f.downloads().length, 20);
  assert.equal(r.copied.length, 20);
  assert.deepEqual(r.skipped, [20, 21, 22].map((i) => ({ name: `f${i}.txt`, code: 'count', reason: 'over the 20-file limit' })));
  r.cleanup();

  const sizes = { a: 60, b: 60, c: 30, d: 50, e: 10 };
  const g = fake({ download: (args) => sends('x'.repeat(sizes[args.id]))(args) });
  // `b` declares its size (skipped without a call); `d` declares nothing, so only the bytes themselves show it.
  const declared = { a: 60, b: 60, c: 30, d: 0, e: 10 };
  const s = await fetchTaskAttachments(SRC, Object.keys(sizes).map((id) => att(id, `${id}.txt`, declared[id])), {},
    { callSource: g.callSource, base: base(), limits: { files: 20, fileBytes: 80, totalBytes: 100 } });
  assert.deepEqual(codes(s), [['b.txt', 'total'], ['d.txt', 'total']]);
  assert.deepEqual(g.downloads().map((c) => c.args.id), ['a', 'c', 'd', 'e']);
  assert.deepEqual(s.copied.map((c) => [c.name, c.bytes]), [['a.txt', 60], ['c.txt', 30], ['e.txt', 10]]);
  s.cleanup();

  const t = await fetchTaskAttachments(SRC, [att('a', 'big.bin', 200 * MB)], {}, { callSource: fake().callSource, base: base(), limits: { files: 20, fileBytes: 300 * MB, totalBytes: 100 * MB } });
  assert.deepEqual(t.skipped, [{ name: 'big.bin', code: 'total', reason: 'over the 100 MB total' }]);
});

test('T10 a stop between files: no further download, every untried file named, what was copied is kept until cleanup', async () => {
  const f = fake();
  const dir = base();
  const r = await fetchTaskAttachments(SRC, ['a', 'b', 'c', 'd'].map((id) => att(id, `${id}.txt`)), {},
    { callSource: f.callSource, base: dir, aborted: () => f.downloads().length >= 1, limits: { files: 3, fileBytes: 100, totalBytes: 100 } });
  assert.equal(r.stopped, true);
  assert.equal(f.downloads().length, 1);
  assert.deepEqual(r.copied.map((c) => c.name), ['a.txt']);
  assert.deepEqual(r.skipped, [
    { name: 'b.txt', code: 'stopped', reason: 'the run was stopped first' },
    { name: 'c.txt', code: 'stopped', reason: 'the run was stopped first' },
    { name: 'd.txt', code: 'count', reason: 'over the 3-file limit' },
  ]);
  assert.ok(existsSync(r.copied[0].path));
  r.cleanup();
  assert.deepEqual(left(dir), []);
});

test('T11 attachmentsNote: empty without skips; "name (reason)" joined by "; "; at most 40 names then "and N more"', () => {
  assert.equal(attachmentsNote([]), '');
  assert.equal(attachmentsNote([{ name: 'a.pdf', reason: 'over 25 MB' }, { name: 'b.txt', reason: 'the run was stopped first' }]),
    'Attachments not copied: a.pdf (over 25 MB); b.txt (the run was stopped first).');
  assert.equal(attachmentsNote([{ name: 'x`<b>\u0007\ny.md', reason: 'r' }]), "Attachments not copied: x'‹b› y.md (r).");
  const many = Array.from({ length: 43 }, (_, i) => ({ name: `f${i}`, reason: 'r' }));
  const note = attachmentsNote(many);
  assert.ok(note.endsWith('f39 (r); and 3 more.'), note.slice(-60));
  assert.equal(note.includes('f40 '), false);
  assert.equal(attachmentsNote(many, { max: 1 }), 'Attachments not copied: f0 (r); and 42 more.');
});

test('T12 cleanup is idempotent and never throws, including when nothing was staged', async (t) => {
  const nothing = await fetchTaskAttachments(SRC, [], {}, { callSource: fake().callSource });
  assert.doesNotThrow(() => { nothing.cleanup(); nothing.cleanup(); });
  const dir = base();
  const r = await fetchTaskAttachments(SRC, [att('1', 'a.txt')], {}, { callSource: fake().callSource, base: dir });
  assert.ok(existsSync(r.dir));
  r.cleanup();
  assert.equal(existsSync(r.dir), false);
  assert.doesNotThrow(() => r.cleanup());
  // A folder that cannot be removed (POSIX, not root: its parent is read-only) is logged, never thrown.
  if (!POSIX || process.getuid() === 0) return;
  t.mock.method(console, 'error', () => {});
  const locked = base();
  const s = await fetchTaskAttachments(SRC, [att('1', 'a.txt')], {}, { callSource: fake().callSource, base: locked });
  chmodSync(locked, 0o500);
  try { assert.doesNotThrow(() => s.cleanup()); } finally { chmodSync(locked, 0o700); }
});
