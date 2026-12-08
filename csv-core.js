(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CSVFirstAid = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';
  const separators = [',', ';', '\t', '|'];
  const maxCells = 300000;
  function parse(text, separator = ',') {
    return parseRecords(text, separator);
  }
  function parseRecords(text, separator, sampleLimit = 0) {
    if (!separators.includes(separator)) throw new Error('Choose a supported delimiter.');
    text = String(text).replace(/^\uFEFF/, '');
    if (!text) return [];
    if (text.length > 5 * 1024 * 1024) throw new Error('Input exceeds the 5 Mi-character limit.');
    const rows = [];
    let row = [], value = '', state = 0, line = 1, cells = 0, pending = false;
    let sampleWidth = 0, sampleNonblank = false;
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
        rows.push({width: sampleWidth, nonblank: sampleNonblank});
        sampleWidth = 0; sampleNonblank = false;
      } else { rows.push(row); row = []; }
      pending = false;
    }
    for (let i = 0; i < text.length; i++) {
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
        if (sampleLimit && rows.length === sampleLimit) return rows;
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
    return rows;
  }
  function guess(text) {
    const candidates = separators.map(sep => {
      try {
        const rows = parseRecords(text, sep, 150).filter(r => r.nonblank);
        const counts = new Map();
        for (const {width} of rows) if (width > 1) counts.set(width, (counts.get(width) || 0) + 1);
        const common = Math.max(0, ...counts.values());
        return { sep, score: rows.length ? common / rows.length * 100 + common : 0, valid: true };
      } catch { return { sep, score: -1, valid: false }; }
    }).sort((a, b) => b.score - a.score);
    return { sep: candidates[0].sep, uncertain: candidates[0].score <= 0 || candidates[0].score === candidates[1].score };
  }
  const blank = row => row.every(v => !v.trim());
  const dangerous = v => /^[\u0000-\u0020\u00A0\uFEFF]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/u.test(v) || /^[\t\r\n]/.test(v);
  function inspect(rows) {
    const width = rows[0]?.length || 0;
    const result = { width, ragged: 0, blanks: 0, whitespace: 0, formulas: 0, examples: [] };
    rows.forEach((row, index) => {
      if (row.length !== width && !blank(row)) {
        result.ragged++;
        if (result.examples.length < 8) result.examples.push((index + 1) + ' (' + row.length + ')');
      }
      if (blank(row)) result.blanks++;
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
    if (options.removeBlank) output = output.filter(row => {
      if (!blank(row)) return true;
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
  function serialize(rows, separator = ',') {
    if (!separators.includes(separator)) throw new Error('Choose a supported delimiter.');
    const escaped = v => v.includes(separator) || /["\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
    return rows.length ? rows.map(row => row.map(escaped).join(separator)).join('\r\n') + '\r\n' : '';
  }
  return { parse, guess, inspect, repair, serialize };
});

