(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CSVFirstAid = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';
  const separators = [',', ';', '\t', '|'];
  const maxCells = 300000;
  function decodeUpload(buffer, mode = 'unicode') {
    if (mode !== 'unicode' && mode !== 'windows-1252') throw new Error('Choose a supported file encoding.');
    const bytes = new Uint8Array(buffer);
    const starts = (...prefix) => prefix.every((v,i) => bytes[i] === v);
    if (starts(0x00,0x00,0xfe,0xff) || starts(0xff,0xfe,0x00,0x00)) {
      throw new Error('UTF-32 is not supported. Re-export the file as UTF-8.');
    }
    let encoding = 'utf-8', skip = 0;
    if (starts(0xef,0xbb,0xbf)) skip = 3;
    else if (starts(0xff,0xfe)) { encoding = 'utf-16le'; skip = 2; }
    else if (starts(0xfe,0xff)) { encoding = 'utf-16be'; skip = 2; }
    if (mode === 'windows-1252') {
      if (skip) throw new Error('The file starts with a Unicode BOM. Choose UTF-8 / Unicode BOM instead.');
      encoding = mode;
    }
    try {
      // Remove the detected byte signature once. Preserve any following
      // literal U+FEFF instead of letting TextDecoder strip it again.
      return new TextDecoder(encoding,{fatal:true,ignoreBOM:true}).decode(bytes.subarray(skip));
    } catch {
      const name = {'utf-8':'UTF-8','utf-16le':'UTF-16 LE','utf-16be':'UTF-16 BE',
        'windows-1252':'Windows-1252'}[encoding];
      throw new Error('Invalid ' + name + ' data. Re-export the file as UTF-8.' +
        (encoding === 'utf-8' && !skip
          ? ' If you know the file is Windows-1252, select that encoding and reopen it.' : ''));
    }
  }
  function parse(text, separator = ',', {stripBOM = true} = {}) {
    return parseRecords(text, separator, 0, stripBOM);
  }
  function parseRecords(text, separator, sampleLimit = 0, stripBOM = true) {
    if (!separators.includes(separator)) throw new Error('Choose a supported delimiter.');
    text = String(text);
    if (stripBOM) text = text.replace(/^\uFEFF/, '');
    if (!text) return sampleLimit ? {rows: [], incomplete: false} : [];
    if (text.length > 5 * 1024 * 1024) throw new Error('Input exceeds the 5 Mi-character limit.');
    const rows = [];
    let row = [], value = '', state = 0, line = 1, cells = 0, pending = false;
    let sampleWidth = 0, sampleNonblank = false, sampledRecords = 0;
    // Skip blank records without making auto-detection scan an unbounded preamble.
    const sampleRecordBudget = 4096;
    const sampleExtendedCharacterBudget = 64 * 1024;
    function field() {
      if (sampleLimit) {
        // The detector needs only record shape, not one stored value per cell.
        sampleWidth++;
        if (!sampleNonblank && value.trim()) sampleNonblank = true;
      } else {
        if (++cells > maxCells) throw new Error('Input exceeds the 300,000-cell limit.');
        row.push(value);
      }
      value = ''; state = 0;
    }
    function record() {
      field();
      if (sampleLimit) {
        if (sampleNonblank) rows.push({width: sampleWidth});
        sampleWidth = 0; sampleNonblank = false;
      } else { rows.push(row); row = []; }
      pending = false;
    }
    for (let i = 0; i < text.length; i++) {
      // Retain the original first-150-record behavior for wide valid rows.
      // Only extra scanning caused by skipped blanks gets the character cap.
      if (sampleLimit && sampledRecords >= sampleLimit && i >= sampleExtendedCharacterBudget) {
        return {rows, incomplete: true};
      }
      let ch = text[i];
      const eol = ch === '\r' || ch === '\n';
      if (eol && ch === '\r' && text[i + 1] === '\n') { i++; ch = '\r\n'; }
      if (state === 2) {
        if (ch === '"') {
          if (text[i + 1] === '"') { value += '"'; i++; }
          else state = 3;
        } else value += ch;
      } else if (ch === separator) { field(); pending = true; }
      else if (eol) {
        record();
        if (sampleLimit) {
          if (rows.length === sampleLimit) return {rows, incomplete: false};
          if (++sampledRecords === sampleRecordBudget) {
            return {rows, incomplete: i + 1 < text.length};
          }
        }
      }
      else if (ch === '"' && state === 0) { state = 2; pending = true; }
      else {
        if (state === 3 || ch === '"') {
          throw new Error('Unexpected character near line ' + line + '. Check for stray or unescaped quotes.');
        }
        state = 1; pending = true; value += ch;
      }
      if (eol) line++;
    }
    if (state === 2) throw new Error('Unclosed quoted field at end of input (line ' + line + ').');
    if (pending) record();
    return sampleLimit ? {rows, incomplete: false} : rows;
  }
  function guess(text, {stripBOM = true} = {}) {
    const candidates = separators.map(sep => {
      try {
        const {rows, incomplete} = parseRecords(text, sep, 150, stripBOM);
        const counts = new Map();
        for (const {width} of rows) if (width > 1) counts.set(width, (counts.get(width) || 0) + 1);
        const common = Math.max(0, ...counts.values());
        return { sep, score: rows.length ? common / rows.length * 100 + common : 0, incomplete };
      } catch { return { sep, score: -1, incomplete: false }; }
    }).sort((a, b) => b.score - a.score);
    return { sep: candidates[0].sep, uncertain: candidates.some(c => c.incomplete) || candidates[0].score <= 0 || candidates[0].score === candidates[1].score };
  }
  const blank = row => row.every(v => !v.trim());
  const dangerous = v => /^[\u0000-\u0020\u00A0\uFEFF]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/u.test(v) || /^[\t\r\n]/.test(v);
  function inspect(rows) {
    const width = rows[0]?.length || 0;
    const result = { width, ragged: 0, blanks: 0, whitespace: 0, formulas: 0, examples: [] };
    rows.forEach((row, index) => {
      const isBlank = blank(row);
      // Delimiters still define a row's shape when every field is blank.
      if (row.length !== width && (row.length > 1 || !isBlank)) {
        result.ragged++;
        if (result.examples.length < 8) result.examples.push((index + 1) + ' (' + row.length + ')');
      }
      if (isBlank) result.blanks++;
      for (const value of row) {
        if (value !== value.trim()) result.whitespace++;
        if (dangerous(value)) result.formulas++;
      }
    });
    return result;
  }
  function repair(rows, options = {}) {
    let output = rows.map(row => row.map(v => options.trim ? v.trim() : v));
    const changes = { removed: 0, padded: 0, protected: 0 };
    if (options.removeBlank) output = output.filter((row, index) => {
      if ((options.header === true && index === 0) || !blank(row)) return true;
      changes.removed++; return false;
    });
    if (options.pad) {
      const width = output.reduce((max, row) => Math.max(max, row.length), 0);
      if (width * output.length > maxCells) throw new Error('Padding would exceed 300,000 cells. Turn off padding and try again.');
      for (const row of output) while (row.length < width) { row.push(''); changes.padded++; }
    }
    if (options.spreadsheet) output = output.map(row => row.map(v => {
      if (!dangerous(v)) return v;
      changes.protected++; return "'" + v;
    }));
    return { output, changes };
  }
  function serialize(rows, separator = ',', {header = false} = {}) {
    if (!separators.includes(separator)) throw new Error('Choose a supported delimiter.');
    const escaped = (v, first) => (first && v.startsWith('\uFEFF')) || v.includes(separator) || /["\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
    return rows.length ? rows.map((row,i) => row.map((v,j) => header === true && i === 0 && row.length === 1 && v === ''
      ? '""' : escaped(v,i === 0 && j === 0)).join(separator)).join('\r\n') + '\r\n' : '';
  }
  return { decodeUpload, parse, guess, inspect, repair, serialize };
});

