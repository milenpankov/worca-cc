// src/core/requirements/staged-name.mjs
// The name a copied file takes on disk (plans/requirements-a8-design.md D14), without I/O: legal on Windows, macOS and
// Linux, and unique among the names already taken. A start's staged files (attachment-job.mjs) and the files a task
// source shares with a run (../task-attachments.mjs) are named by it.
import { displayName } from './attachments.mjs';
import { downloadFilename } from '../download-filename.mjs';

/** D14: a staged copy's file name, from the display name, by downloadFilename's rules: legal on Windows, macOS and Linux
 *  (`: * ? " < > |` become `_`, trailing dots and spaces go, a reserved device name such as CON, `CON .txt`, COM¹ or
 *  CONIN$ gets a leading `_`) and at most 200 code points and 255 UTF-8 bytes, the extension kept; 'file' when nothing
 *  is left. Only the copy is named so; the start row keeps the display name. */
export function stagedName(name) {
  const d = displayName(name);
  return d.replace(/[. ]+$/, '') ? downloadFilename(d) : 'file';
}

const STAGED_MAX_NAME = 200;     // code points, as downloadFilename
const STAGED_MAX_BYTES = 255;    // UTF-8 bytes: the name limit of ext4 and APFS
const utf8Size = (s) => Buffer.byteLength(s, 'utf8');

/** How a file system may compare two names: case-insensitively (Windows, macOS) and with Unicode normalised (macOS
 *  stores "café" composed or decomposed as one name). */
const nameKey = (s) => String(s).normalize('NFC').toLowerCase();

/** D14: `name` (a stagedName), else "<stem> (2)<ext>", "<stem> (3)<ext>" …: the first not in `taken` (ignoring case and
 *  Unicode normalisation, as Windows and macOS do). The stem is shortened so the name with its suffix stays within 200
 *  code points and 255 UTF-8 bytes; the suffix and the extension are never cut. */
export function uniqueStagedName(name, taken = []) {
  const used = new Set(taken.map(nameKey));
  if (!used.has(nameKey(name))) return name;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : '';   // downloadFilename's extension rule
  const stem = Array.from(ext ? name.slice(0, -ext.length) : name);
  for (let k = 2; ; k += 1) {
    const tail = ` (${k})${ext}`;
    const cut = stem.slice(0, Math.max(1, STAGED_MAX_NAME - Array.from(tail).length));
    while (cut.length > 1 && utf8Size(cut.join('') + tail) > STAGED_MAX_BYTES) cut.pop();
    const cand = `${cut.join('')}${tail}`;
    if (!used.has(nameKey(cand))) return cand;
  }
}
