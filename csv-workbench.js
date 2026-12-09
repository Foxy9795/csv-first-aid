(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CSVWorkbench = api;
})(globalThis, function () {
  'use strict';
  const valueOf = (row, column) => row[column - 1] ?? '';
  function columns(text, label, width) {
    if (!text.trim()) return [];
    const seen = new Set();
    return text.split(',').map(piece => {
      const token = piece.trim();
      if (!/^[1-9]\d{0,5}$/.test(token) || +token > width)
        throw Error(label + ': use comma-separated column numbers between 1 and ' + width + '.');
      if (seen.has(+token)) throw Error(label + ': column ' + token + ' is listed twice.');
      seen.add(+token);
      return +token;
    });
  }
  function date(value) {
    const m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(value);
    if (!m) return false;
    const [year, month, day] = m.slice(1).map(Number);
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return year > 0 && month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1];
  }
  const formats = {
    integer: value => /^[+-]?[0-9]+$/.test(value),
    decimal: value => /^[+-]?[0-9]+(?:\.[0-9]+)?$/.test(value),
    date
  };
  function contract(rows, start, width, text) {
    if (text.length > 4000) throw Error('Column checks exceed 4,000 characters.');
    const rules = new Map();
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const m = /^([1-9][0-9]{0,5})\s*=\s*(integer|decimal|date)(!?)$/.exec(line.trim());
      if (!m || +m[1] > width || rules.has(+m[1]))
        throw Error('Column checks: use a different original column number per line, e.g. 2=date! or 3=decimal.');
      rules.set(+m[1], {column:+m[1], format:m[2], required:m[3] === '!', count:0, rows:[]});
      if (rules.size > 20) throw Error('Choose at most 20 column checks.');
    }
    const dataRows = rows.length - start;
    if (dataRows * rules.size > 1000000) throw Error('Column checks would exceed one million cells.');
    let affectedRows = 0, mismatches = 0;
    for (let i = start; rules.size && i < rows.length; i++) {
      let affected = false;
      for (const rule of rules.values()) {
        const v = valueOf(rows[i], rule.column).trim();
        if (v === '' ? !rule.required : formats[rule.format](v)) continue;
        rule.count++; mismatches++; affected = true;
        if (rule.rows.length < 8) rule.rows.push(i + 1);
      }
      if (affected) affectedRows++;
    }
    return { affectedRows, mismatches, columns:[...rules.values()] };
  }
  function analyze(rows, config = {}) {
    const width = rows.reduce((n, row) => Math.max(n, row.length), 0);
    const keys = columns(config.keys || '', 'Duplicate keys', width);
    const order = columns(config.order || '', 'Output columns', width);
    const rename = new Map();
    for (const line of (config.rename || '').split(/\r?\n/)) {
      if (!line.trim()) continue;
      const i = line.indexOf('=');
      const col = line.slice(0, Math.max(0, i)).trim();
      const name = line.slice(i+1).trim();
      if (i < 1 || !/^[1-9]\d{0,5}$/.test(col) || +col > width || !name || name.length > 200 || /[\u0000-\u001f]/.test(name))
        throw Error('Header renames: use one column=Name per line, with a nonempty name of up to 200 characters.');
      if (rename.has(+col)) throw Error('Header renames: column ' + col + ' occurs twice.');
      if (order.length && !order.includes(+col)) throw Error('Header rename points to an omitted output column.');
      rename.set(+col, name);
    }
    const start = config.header && rows.length ? 1 : 0;
    const columnChecks = contract(rows, start, width, config.checks || '');
    if (rename.size && !start) throw Error('Mark the first row as headers before renaming columns.');
    if (config.removeDuplicates && !keys.length) throw Error('Choose key columns before removing exact duplicates.');
    if (keys.length && (rows.length-start)*keys.length > 1000000)
      throw Error('Duplicate review would exceed one million key checks. Choose fewer key columns or a smaller input.');
    const groups = new Map();
    let missingKeys = 0;
    for (let i = start; keys.length && i < rows.length; i++) {
      const row = rows[i], values = keys.map(k => valueOf(row,k));
      if (values.some(v => !v.trim())) { missingKeys++; continue; }
      const signature = JSON.stringify(values);
      const body = JSON.stringify(row);
      const group = groups.get(signature);
      if (!group) { groups.set(signature, { first: i, body, count: 1, examples: [i+1], conflict: false }); continue; }
      group.count++;
      if (group.examples.length < 5) group.examples.push(i+1);
      if (group.body !== body) group.conflict = true;
    }
    const issues = [], pending = new Set();
    let duplicateGroups=0, conflictingGroups=0, exactDuplicates=0;
    for (const [signature, group] of groups) {
      if (group.count < 2) { groups.delete(signature); continue; }
      duplicateGroups++;
      if (group.conflict) conflictingGroups++;
      else exactDuplicates += group.count-1;
      if (issues.length < 20) issues.push({type:group.conflict ? 'Conflict (kept)' : 'Exact repeat', rows:group.examples, count:group.count});
    }
    if (config.removeDuplicates) for (let i = start; i < rows.length; i++) {
      const group = groups.get(JSON.stringify(keys.map(k => valueOf(rows[i], k))));
      if (group && !group.conflict && group.first !== i) pending.add(i);
    }
    let omittedCells = 0;
    const keep = new Set(order);
    const omittedColumns = order.length ? width-order.length : 0;
    if (order.length && (rows.length-pending.size)*order.length > 300000)
      throw Error('Column selection would exceed the 300,000-cell limit.');
    const retained = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (order.length) for (let j=0; j<row.length; j++) if (!keep.has(j+1) && row[j] !== '') omittedCells++;
      if (pending.has(i)) continue;
      const changed = order.length ? order.map(key => i === 0 && rename.has(key) ? rename.get(key) : valueOf(row, key)) : row.slice();
      if (i === 0 && !order.length) for (const [key, name] of rename) {
        while (changed.length < key) changed.push('');
        changed[key-1] = name;
      }
      retained.push(changed);
    }
    let emptyHeaders=0, duplicateHeaders=0;
    if (start && retained.length) {
      const actualWidth = order.length || width;
      const names=new Set();
      for (let i=0; i<actualWidth; i++) {
        const v=(retained[0][i] ?? '').trim().toLowerCase();
        if (!v) emptyHeaders++;
        else if (names.has(v)) duplicateHeaders++;
        else names.add(v);
      }
    }
    return {output:retained, columnChecks, issues, duplicateGroups, conflictingGroups, exactDuplicates,
      removedDuplicates:pending.size, missingKeys, omittedColumns, omittedCells, emptyHeaders, duplicateHeaders};
  }
  const schema = {
    separator:['auto',',',';','tab','|'], out:['same',',',';','tab','|'],
    trim:'boolean', blank:'boolean', pad:'boolean', safe:'boolean', header:'boolean', duplicates:'boolean',
    keys:'string', order:'string', rename:'string', checks:'string'
  };
  function parseRecipe(json) {
    if (json.length > 20000) throw Error('Recipe exceeds the 20,000-character limit.');
    let o;
    try { o=JSON.parse(json); } catch { throw Error('Recipe is not valid JSON.'); }
    const bound = o?.version === 2;
    if (o && (bound || o.version === 1) && !Object.hasOwn(o, 'checks')) o.checks = '';
    if (!o || (!bound && o.version !== 1) || Object.keys(o).length !== Object.keys(schema).length + (bound ? 2 : 1))
      throw Error('Expected a complete CSV First Aid recipe (version 1 or 2).');
    for (const [name, type] of Object.entries(schema))
      if (Array.isArray(type) ? !type.includes(o[name]) : typeof o[name] !== type || (name === 'checks' && o[name].length > 4000))
        throw Error('Recipe has an invalid or missing setting: ' + name + '.');
    if (bound && (!o.header || o.separator === 'auto' || typeof o.headerSha256 !== 'string' ||
        !/^[0-9a-f]{64}$/.test(o.headerSha256)))
      throw Error('A version 2 recipe requires an explicit delimiter, a header, and a valid header digest.');
    return o;
  }
  async function headerDigest(rows, config, cryptoProvider = globalThis.crypto) {
    if (!config.header || !schema.separator.includes(config.separator) || config.separator === 'auto')
      throw Error('Choose an explicit delimiter and enable the header before using a schema-bound recipe.');
    const header = rows[0];
    if (!header?.length || header.some(name => typeof name !== 'string' || !name.trim()) ||
        new Set(header.map(name => name.trim().toLowerCase())).size !== header.length)
      throw Error('Schema-bound recipes require nonblank, distinct input headers.');
    if (rows.slice(1).some(row => row.length > header.length))
      throw Error('A data row has more fields than the schema-bound input header.');
    if (!cryptoProvider?.subtle || typeof TextEncoder === 'undefined')
      throw Error('Schema binding is unavailable here (Web Crypto is required).');
    try {
      const encoded = new TextEncoder().encode(JSON.stringify(['csv-first-aid:ordered-input-header:v2', header]));
      const digest = await cryptoProvider.subtle.digest('SHA-256', encoded);
      return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
    } catch {
      throw Error('Could not compute the schema-bound input header digest.');
    }
  }
  return {analyze, parseRecipe, schema, headerDigest};
});
