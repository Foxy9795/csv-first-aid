'use strict';
const api = window.CSVFirstAid;
const work = window.CSVWorkbench;
const $ = id => document.getElementById(id);
const limit = 5 * 1024 * 1024;
let result = null, filename = 'cleaned', readVersion = 0, reading = false, decodedSource = false;
let pendingReplacement = null, uploadedSource = null;
let generation = 0, binding = null;
const delimiter = value => value === 'tab' ? '\t' : value;
const nameDelimiter = value => ({ ',': 'comma', ';': 'semicolon', '\t': 'tab', '|': 'pipe' })[value];
function status(message, failed = false) { $('status').textContent = message; $('status').dataset.error = String(failed); }
function dirty(message = 'Changes made. Analyze again to refresh the preview.') {
  generation++; result = null; $('download').disabled = true; $('save-report').disabled = true; $('omit-confirm').checked = false; $('results').hidden = true; status(message);
}
function element(tag, value) { const el = document.createElement(tag); el.textContent = value; return el; }
function setReading(value) {
  reading = value;
  $('analyze').disabled = value;
}
function cancelRead() {
  pendingReplacement = null;
  readVersion++;
  setReading(false);
  $('file').value = '';
}
function capture() {
  const editorSource = $('source').value;
  // A textarea folds CR and CRLF to LF. Use the decoded file until the first edit.
  const source = uploadedSource?.display === editorSource ? uploadedSource.text : editorSource;
  return {generation, readVersion, decodedSource, encoding:$('file-encoding').value,
    source, editorSource, settings:getSettings(), binding, filename};
}
function isCurrent(c) {
  return !reading && c && c.generation === generation && c.readVersion === readVersion &&
    c.decodedSource === decodedSource && c.encoding === $('file-encoding').value &&
    c.editorSource === $('source').value &&
    JSON.stringify(c.settings) === JSON.stringify(getSettings()) && c.binding === binding && c.filename === filename;
}
function parseCurrent(current) {
  const options = {stripBOM: !current.decodedSource};
  const selected = current.settings.separator;
  const {sep, uncertain} = selected === 'auto'
    ? api.guess(current.source, options) : {sep:delimiter(selected), uncertain:false};
  return {sep, uncertain, raw:api.parse(current.source, sep, options)};
}
function showBinding() {
  $('binding-state').textContent = binding ? 'Schema binding active.' : 'No active schema binding.';
  $('detach-recipe').disabled = !binding;
}
async function run() {
  if (reading) return;
  dirty('');
  const current = capture();
  const {source, settings} = current;
  if (!source) { status('Add data to analyze first.', true); return; }
  try {
    if (current.binding) status('Checking the recipe input header…');
    const {sep, uncertain, raw} = parseCurrent(current);
    if (current.binding) {
      const digest = await work.headerDigest(raw, settings);
      if (!isCurrent(current)) return;
      if (digest !== current.binding) throw Error('Input header does not match the schema-bound recipe.');
    }
    const info = api.inspect(raw);
    const plan = work.analyze(raw, {header:$('header').checked, keys:$('keys').value, order:$('order').value,
      rename:$('rename').value, checks:settings.checks, removeDuplicates:$('duplicates').checked});
    const {output, changes} = api.repair(plan.output, {
      header: settings.header, trim: $('trim').checked, removeBlank: $('blank').checked, pad: $('pad').checked, spreadsheet: $('safe').checked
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
    const {output: unused, ...audit} = plan;
    result = { current, output, sep: outSep, report: { version:1, inputRows:raw.length, outputRows:output.length,
      inputDelimiter:nameDelimiter(sep), outputDelimiter:nameDelimiter(outSep), delimiterUncertain:uncertain, input:info, repairs:changes, ...audit } };
    $('work-stats').textContent = audit.duplicateGroups + ' duplicate-key groups; ' + audit.conflictingGroups +
      ' conflicting groups kept; ' + audit.exactDuplicates + ' exact repeats found and ' + audit.removedDuplicates +
      ' removed; ' + audit.missingKeys + ' records with incomplete keys kept by duplicate review. Output headers: ' +
      audit.emptyHeaders + ' blank, ' + audit.duplicateHeaders + ' repeated. ' + audit.omittedColumns + ' columns and ' +
      audit.omittedCells + ' nonempty input cells excluded by projection.';
    $('work-issues').replaceChildren(...audit.issues.map(issue => element('li', issue.type + ': input records ' +
      issue.rows.join(', ') + (issue.count > issue.rows.length ? ' (sample)' : '') + '.')));
    const check = audit.columnChecks;
    $('check-summary').textContent = check.columns.length ? check.mismatches + ' column check mismatches in ' +
      check.affectedRows + ' original records. Values are not changed.' : '';
    $('check-issues').replaceChildren(...check.columns.filter(rule => rule.count).map(rule => element('li',
      'Original column ' + rule.column + ' (' + rule.format + '): ' + rule.count + ' mismatches; records ' +
      rule.rows.join(', ') + (rule.count > rule.rows.length ? ' (sample).' : '.'))));
    $('work-report').hidden = false;
    $('omit-review').hidden = !audit.omittedColumns;
    updateExport();
  } catch (err) { if (isCurrent(current)) status(err.message, true); }
}
function fullEditorSelection() {
  const editor = $('source');
  return editor.selectionStart === 0 && editor.selectionEnd === editor.value.length;
}
// Capture the selection before native editing: by input it has collapsed.
// Paste is also observed for browsers that don't emit a paste beforeinput.
$('source').addEventListener('paste', event => {
  pendingReplacement = fullEditorSelection() ? {event,type:'insertFromPaste'} : null;
});
$('source').addEventListener('beforeinput', event => {
  pendingReplacement = event.inputType?.startsWith('insert') && fullEditorSelection()
    ? {event,type:event.inputType} : null;
});
$('source').addEventListener('input', event => {
  uploadedSource = null;
  const replacement = pendingReplacement && !pendingReplacement.event.defaultPrevented &&
    event.inputType === pendingReplacement.type;
  if (decodedSource && (replacement || !$('source').value)) {
    decodedSource = false;
    filename = 'cleaned';
  }
  cancelRead();
  dirty();
});
$('file-encoding').addEventListener('change', () => {
  cancelRead();
  dirty('File encoding changed. Reopen a file to apply it. Text already in the editor is unchanged.');
});
for (const id of Object.keys(work.schema)) $(id).addEventListener(
  ['keys','order','rename','checks'].includes(id) ? 'input' : 'change', () => dirty());
function updateExport() {
  $('save-report').disabled = !isCurrent(result?.current);
  $('download').disabled = !isCurrent(result?.current) || !result.output.length ||
    (result.report.omittedColumns > 0 && !$('omit-confirm').checked);
}
$('omit-confirm').addEventListener('change', updateExport);
function getSettings() {
  const o={version:1};
  for (const [id,type] of Object.entries(work.schema)) o[id]=type === 'boolean' ? $(id).checked : $(id).value;
  return o;
}
function setSettings(o) {
  for (const [id,type] of Object.entries(work.schema)) if (type === 'boolean') $(id).checked=o[id]; else $(id).value=o[id];
  dirty();
}
$('make-recipe').addEventListener('click', () => {
  $('recipe').value=JSON.stringify(getSettings(),null,2);
  $('recipe-status').textContent='Unbound version 1 recipe created. This does not change any active binding.';
});
let recipeRequest = 0;
$('recipe').addEventListener('input', () => { recipeRequest++; });
$('make-recipe').addEventListener('click', () => { recipeRequest++; });
$('make-bound-recipe').addEventListener('click', async () => {
  const request = ++recipeRequest;
  if (reading) return;
  const current = capture();
  const stillCurrent = () => request === recipeRequest && isCurrent(current);
  try {
    if (!current.source) throw Error('Add data before creating a schema-bound recipe.');
    const {raw} = parseCurrent(current);
    const headerSha256 = await work.headerDigest(raw, current.settings);
    if (!stillCurrent()) return;
    $('recipe').value = JSON.stringify({...current.settings, version:2, headerSha256}, null, 2);
    $('recipe-status').textContent = 'Version 2 recipe created; apply it to activate its schema binding.';
  } catch (err) {
    if (stillCurrent()) $('recipe-status').textContent = err.message;
  }
});
$('apply-recipe').addEventListener('click', () => {
  recipeRequest++;
  try {
    const recipe = work.parseRecipe($('recipe').value);
    binding = recipe.version === 2 ? recipe.headerSha256 : null;
    setSettings(recipe);
    showBinding();
    $('recipe-status').textContent = binding ? 'Schema-bound recipe applied. Analyze to verify the input header.' :
      'Unbound version 1 recipe applied. Analyze the new input and review any exclusions.';
  } catch (err) { $('recipe-status').textContent = err.message; }
});
$('detach-recipe').addEventListener('click', () => {
  recipeRequest++;
  binding = null;
  showBinding();
  dirty('Schema binding removed; analyze again for unbound output.');
});
showBinding();
$('work-example').addEventListener('click', () => {
  cancelRead(); uploadedSource = null; decodedSource = false; filename='workbench-demo-cleaned';
  $('source').value='order_id,customer,status,notes\n0007,Amira,Queued,Priority\n0007,Amira,Queued,Priority\n0008,Omar,Queued,Review\n0008,Omar,Shipped,Review\n,Unknown,Queued,No key\n';
  setSettings({separator:'auto',out:'same',trim:false,blank:false,pad:false,safe:true,header:true,
    duplicates:true,keys:'1',order:'1,3,2',rename:'3=Order status',checks:''});
  run();
});
$('analyze').addEventListener('click', run);
$('clear').addEventListener('click', () => {
  cancelRead(); uploadedSource = null; decodedSource = false; filename = 'cleaned'; $('source').value = '';
  dirty('Data cleared.'); $('source').focus();
});
$('example').addEventListener('click', () => {
  cancelRead(); uploadedSource = null; decodedSource = false; filename = 'sample-cleaned';
  $('source').value = 'item;notes;qty\nPencils;" blue; green ";2\nErasers;Needs reorder\n;;\nLabels;"line one\nline two";=1+1\n';
  $('separator').value = 'auto'; run();
});
$('file').addEventListener('change', async () => {
  const file = $('file').files[0]; if (!file) return;
  pendingReplacement = null;
  const version = ++readVersion;
  const mode = $('file-encoding').value;
  // Remember the current text and source metadata so a replacement that
  // fails to decode can restore them instead of leaving the editor empty.
  const previous = { value: $('source').value, uploadedSource, decodedSource, filename };
  filename = 'cleaned';
  uploadedSource = null;
  decodedSource = false;
  $('source').value = '';
  dirty('Reading file…');
  setReading(true);
  try {
    if (file.size > limit) throw new Error('File exceeds 5 MiB. Split it before opening.');
    const bytes = await file.arrayBuffer();
    if (version !== readVersion) return;
    if (bytes.byteLength > limit) throw new Error('File exceeds 5 MiB. Split it before opening.');
    const source = api.decodeUpload(bytes, mode);
    $('source').value = source;
    uploadedSource = {text:source, display:$('source').value};
    decodedSource = true;
    filename = (file.name.replace(/\.[^.]*$/, '').slice(0,100) || 'file').replace(/[^\p{L}\p{N}._ -]/gu, '_') + '-cleaned';
    setReading(false);
    run();
  } catch (err) {
    if (version === readVersion) {
      $('source').value = previous.value;
      uploadedSource = previous.uploadedSource;
      decodedSource = previous.decodedSource;
      filename = previous.filename;
      status(err.message, true);
    }
  } finally { if (version === readVersion) setReading(false); }
});
$('download').addEventListener('click', () => {
  if (!isCurrent(result?.current) || $('download').disabled ||
      (result.report.omittedColumns > 0 && !$('omit-confirm').checked)) return;
  const tsv = result.sep === '\t';
  const blob = new Blob([api.serialize(result.output, result.sep, {header:result.current.settings.header})], {type: tsv ? 'text/tab-separated-values;charset=utf-8' : 'text/csv;charset=utf-8'});
  const url = URL.createObjectURL(blob), link = document.createElement('a');
  link.href = url; link.download = result.current.filename + (tsv ? '.tsv' : '.csv');
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
});


$('save-report').addEventListener('click', () => {
  if (!isCurrent(result?.current)) return;
  const blob = new Blob([JSON.stringify(result.report, null, 2) + '\n'], {type:'application/json'});
  const url=URL.createObjectURL(blob), link=element('a','');
  link.href=url; link.download='csv-quality-report.json';
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
});
