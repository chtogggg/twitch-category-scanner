// Reads a scanner export in any of its forms: one-line JSON (before 0.6.1), a snapshot per line (0.6.1+), gzipped (0.6.3+).
const fs = require('fs');
const readline = require('readline');
const zlib = require('zlib');

// Snapshot by snapshot: the memory does not depend on the size of the file. Returns the head of the export
async function eachSnapshot(file, fn) {
  const fd = fs.openSync(file, 'r'), magic = Buffer.alloc(2);
  fs.readSync(fd, magic, 0, 2, 0); fs.closeSync(fd);
  let input = fs.createReadStream(file);
  if (magic[0] === 0x1f && magic[1] === 0x8b) input = input.pipe(zlib.createGunzip());
  let head = null, whole = null;
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    if (whole) { whole.push(line); continue; }
    if (!head) {
      if (/,"snapshots":\[$/.test(line)) head = JSON.parse(line.replace(/,"snapshots":\[$/, '}')); else whole = [line];
      continue;
    }
    const t = line.trim().replace(/^,/, '').replace(/,$/, '');
    if (t && t !== ']}') fn(JSON.parse(t));
  }
  if (whole) { const d = JSON.parse(whole.join('\n')); (d.snapshots || []).forEach(fn); delete d.snapshots; head = d; }
  return head;
}

// The whole export at once, for small files
async function readExport(file) {
  const snapshots = [], head = await eachSnapshot(file, s => snapshots.push(s));
  return { ...head, snapshots };
}

module.exports = { readExport, eachSnapshot };
