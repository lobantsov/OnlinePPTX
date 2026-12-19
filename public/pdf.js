/* Minimal PDF 1.4 writer: one JPEG (DCTDecode) page per entry.
   window.makePdf(pages) -> Blob ; pages: [{jpegBytes:Uint8Array,width,height,pageW,pageH}] */
(function (root) {
  'use strict';
  function ascii(s) {
    var u = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 0xff;
    return u;
  }
  function num(n) { return String(Math.round(n * 100) / 100); }

  function makePdfBytes(pages) {
    var chunks = [], offset = 0, offsets = [];
    function push(u) { chunks.push(u); offset += u.length; }
    function pushStr(s) { push(ascii(s)); }
    function beginObj(n) { offsets[n] = offset; pushStr(n + ' 0 obj\n'); }
    function endObj() { pushStr('\nendobj\n'); }

    var count = pages.length;
    // object numbers: 1 catalog, 2 pages tree, then per page i: 3+3i page, 4+3i content, 5+3i image
    pushStr('%PDF-1.4\n');
    push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
    beginObj(1); pushStr('<< /Type /Catalog /Pages 2 0 R >>'); endObj();
    var kids = [];
    for (var i = 0; i < count; i++) kids.push((3 + 3 * i) + ' 0 R');
    beginObj(2); pushStr('<< /Type /Pages /Count ' + count + ' /Kids [' + kids.join(' ') + '] >>'); endObj();

    for (var p = 0; p < count; p++) {
      var pg = pages[p];
      var pw = num(pg.pageW), ph = num(pg.pageH);
      var po = 3 + 3 * p, co = po + 1, io = po + 2;
      beginObj(po);
      pushStr('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + pw + ' ' + ph + '] /Resources << /XObject << /Im0 ' + io + ' 0 R >> /ProcSet [/PDF /ImageC] >> /Contents ' + co + ' 0 R >>');
      endObj();
      var content = 'q ' + pw + ' 0 0 ' + ph + ' 0 0 cm /Im0 Do Q';
      beginObj(co);
      pushStr('<< /Length ' + content.length + ' >>\nstream\n' + content + '\nendstream');
      endObj();
      beginObj(io);
      pushStr('<< /Type /XObject /Subtype /Image /Width ' + pg.width + ' /Height ' + pg.height +
        ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + pg.jpegBytes.length + ' >>\nstream\n');
      push(pg.jpegBytes);
      pushStr('\nendstream');
      endObj();
    }

    var total = 3 + 3 * count;
    var xrefPos = offset;
    var x = 'xref\n0 ' + total + '\n0000000000 65535 f \n';
    for (var n = 1; n < total; n++) x += ('0000000000' + offsets[n]).slice(-10) + ' 00000 n \n';
    x += 'trailer\n<< /Size ' + total + ' /Root 1 0 R >>\nstartxref\n' + xrefPos + '\n%%EOF\n';
    pushStr(x);

    var out = new Uint8Array(offset), pos = 0;
    for (var c = 0; c < chunks.length; c++) { out.set(chunks[c], pos); pos += chunks[c].length; }
    return out;
  }

  function makePdf(pages) {
    return new Blob([makePdfBytes(pages)], { type: 'application/pdf' });
  }

  root.makePdfBytes = makePdfBytes;
  root.makePdf = makePdf;
})(typeof window !== 'undefined' ? window : globalThis);
