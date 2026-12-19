'use strict';
// PPTX -> PNG slides via LibreOffice (pptx -> pdf) and pdftoppm (pdf -> png).
const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');

const MAX_SLIDES = 200;
const SOFFICE_TIMEOUT_MS = 120000;
const SLIDE_WIDTH_PX = 1600;

function run(cmd, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) { err.stderr = stderr; reject(err); } else resolve(stdout);
    });
  });
}

// Simple promise queue: conversions run strictly one at a time.
let queue = Promise.resolve();
function convert(pptxPath, outDir) {
  const job = queue.then(() => doConvert(pptxPath, outDir));
  queue = job.catch(() => {});
  return job;
}

async function doConvert(pptxPath, outDir) {
  const rand = crypto.randomBytes(6).toString('hex');
  const profileDir = path.join(os.tmpdir(), 'lo-' + rand);
  const workDir = path.join(os.tmpdir(), 'conv-' + rand);
  await fs.mkdir(workDir, { recursive: true });
  try {
    await run('soffice', [
      '--headless', '-env:UserInstallation=file://' + profileDir,
      '--convert-to', 'pdf', '--outdir', workDir, pptxPath,
    ], SOFFICE_TIMEOUT_MS);

    const pdf = (await fs.readdir(workDir)).find((f) => f.endsWith('.pdf'));
    if (!pdf) throw new Error('soffice did not produce a PDF');

    await fs.mkdir(outDir, { recursive: true });
    await run('pdftoppm', [
      '-png', '-r', '0', '-scale-to-x', String(SLIDE_WIDTH_PX), '-scale-to-y', '-1',
      path.join(workDir, pdf), path.join(workDir, 'p'),
    ], SOFFICE_TIMEOUT_MS);

    // pdftoppm zero-pads page numbers (p-01.png); sort numerically and rename to 0..N-1.
    const pages = (await fs.readdir(workDir))
      .map((f) => /^p-(\d+)\.png$/.exec(f))
      .filter(Boolean)
      .sort((a, b) => Number(a[1]) - Number(b[1]));
    if (pages.length === 0) throw new Error('no pages rendered');
    if (pages.length > MAX_SLIDES) {
      const e = new Error('too many slides');
      e.code = 'TOO_MANY_SLIDES';
      throw e;
    }
    for (let i = 0; i < pages.length; i++) {
      // copyFile, not rename: workDir (/tmp) and outDir (the data volume) are usually on different filesystems.
      await fs.copyFile(path.join(workDir, pages[i][0]), path.join(outDir, i + '.png'));
    }

    // Width/height from the PNG IHDR chunk (bytes 16..23).
    const fh = await fs.open(path.join(outDir, '0.png'), 'r');
    const buf = Buffer.alloc(24);
    await fh.read(buf, 0, 24, 0);
    await fh.close();
    return { slideCount: pages.length, width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  } finally {
    await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { convert, MAX_SLIDES };
