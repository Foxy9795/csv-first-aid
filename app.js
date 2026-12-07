'use strict';
const api = window.CSVFirstAid;
const $ = id => document.getElementById(id);
const limit = 5 * 1024 * 1024;
let result = null, filename = 'cleaned', readVersion = 0;
const delimiter = value => value === 'tab' ? '\t' : value;
const nameDelimiter = value => ({ ',': 'comma', ';': 'semicolon', '\t': 'tab', '|': 'pipe' })[value];
function status(message, failed = false) { $('status').textContent = message; $('status').dataset.error = String(failed); }
function dirty(message = 'Changes made. Analyze again to refresh the preview.') {
  result = null; $('download').disabled = true; $('results').hidden = true; status(message);
}
function element(tag, value) { const el = document.createElement(tag); el.textContent = value; return el; }
function run() {
  dirty('');
  const source = $('source').value;
  if (!source) { status('Add data to analyze first.', true); return; }
  try {
    const selected = $('separator').value;
    const {sep, uncertain} = selected === 'auto' ? api.guess(source) : {sep: delimiter(selected), uncertain: false};
    const raw = api.parse(source, sep);
    const info = api.inspect(raw);
    const {output, changes} = api.repair(raw, {
      trim: $('trim').checked, removeBlank: $('blank').checked, pad: $('pad').checked, spreadsheet: $('safe').checked
    });
    const outSep = $('out').value === 'same' ? sep : delimiter($('out').value);
    const cols = output.reduce((n,row) => Math.max(n,row.length),0);
    const stats = [raw.length + ' input rows', info.width + ' first-row columns', info.ragged + ' uneven rows',
      info.blanks + ' blank rows', info.whitespace + ' cells with outer whitespace', info.formulas + ' formula-like cells'];
    $('stats').replaceChildren(...stats.map(x => element('span', x)));
    $('changes').textContent = (info.examples.length ? 'Uneven row numbers (width): ' + info.examples.join(', ') + '. ' : '') +
      'Output: ' + output.length + ' rows, up to ' + cols + ' columns. ' + changes.removed + ' rows removed, ' +
      changes.padded + ' cells added, ' + changes.protected + ' cells prefixed.';
    $('caption').textContent = 'Showing up to 25 rows and 20 columns. Long cell text is shortened in the preview only.';
    const header = element('tr', '');
    const index = element('th', 'Row'); index.scope = 'col'; header.append(index);
    for (let i = 0; i < Math.min(cols,20); i++) { const h = element('th','Col ' + (i+1)); h.scope = 'col'; header.append(h); }
    $('head').replaceChildren(header);
    const fragment = document.createDocumentFragment();
    output.slice(0,25).forEach((row,i) => {
      const tr = element('tr', ''); const n = element('th',i+1); n.scope = 'row'; tr.append(n);
      for (let j = 0; j < Math.min(cols,20); j++) {
        const v = row[j] ?? ''; tr.append(element('td', v.length > 180 ? v.slice(0,179) + '…' : v));
      }
      fragment.append(tr);
    });
    $('body').replaceChildren(fragment);
    const uncertainMessage = ' Could not identify a delimiter confidently. If the preview looks wrong, choose a delimiter manually.';
    status('Analyzed as ' + nameDelimiter(sep) + '-delimited.' + (uncertain ? uncertainMessage : ''));
    $('results').hidden = false;
    result = { output, sep: outSep };
    $('download').disabled = !output.length;
  } catch (err) { status(err.message, true); }
}
$('source').addEventListener('input', () => { readVersion++; dirty(); });
for (const id of ['separator','out','trim','blank','pad','safe']) $(id).addEventListener('change', () => dirty());
$('analyze').addEventListener('click', run);
$('clear').addEventListener('click', () => {
  readVersion++; filename = 'cleaned'; $('file').value = ''; $('source').value = '';
  dirty('Data cleared.'); $('source').focus();
});
$('example').addEventListener('click', () => {
  readVersion++; $('file').value = ''; filename = 'sample-cleaned';
  $('source').value = 'item;notes;qty\nPencils;" blue; green ";2\nErasers;Needs reorder\n;;\nLabels;"line one\nline two";=1+1\n';
  $('separator').value = 'auto'; run();
});
$('file').addEventListener('change', async () => {
  const file = $('file').files[0]; if (!file) return;
  const version = ++readVersion;
  filename = 'cleaned';
  $('source').value = '';
  dirty('Reading file…');
  $('analyze').disabled = true;
  try {
    if (file.size > limit) throw new Error('File exceeds 5 MiB. Split it before opening.');
    const bytes = await file.arrayBuffer();
    if (version !== readVersion) return;
    let source;
    try { source = new TextDecoder('utf-8',{fatal:true}).decode(bytes); }
    catch { throw new Error('This file is not UTF-8. Save or export it as UTF-8, then try again.'); }
    // A textarea normalizes input newlines to LF. Record this in the README.
    $('source').value = source;
    filename = (file.name.replace(/\.[^.]*$/, '').slice(0,100) || 'file').replace(/[^\p{L}\p{N}._ -]/gu, '_') + '-cleaned';
    run();
  } catch (err) { if (version === readVersion) status(err.message, true); }
  finally { $('analyze').disabled = false; }
});
$('download').addEventListener('click', () => {
  if (!result) return;
  const tsv = result.sep === '\t';
  const blob = new Blob([api.serialize(result.output, result.sep)], {type: tsv ? 'text/tab-separated-values;charset=utf-8' : 'text/csv;charset=utf-8'});
  const url = URL.createObjectURL(blob), link = document.createElement('a');
  link.href = url; link.download = filename + (tsv ? '.tsv' : '.csv');
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
});

