'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const csv = require('./csv-core.js');
const work = require('./csv-workbench.js');
const utf8 = value => Buffer.from(value, 'utf8');
const le = value => Buffer.from(value, 'utf16le');
const be = value => le(value).swap16();
const BOM8 = [0xef,0xbb,0xbf], BOM16LE = [0xff,0xfe], BOM16BE = [0xfe,0xff];
const prefix = (bytes, body) => Buffer.concat([Buffer.from(bytes),body]);

test('strict UTF-8, UTF-8 BOM, and both UTF-16 BOMs including non-BMP', () => {
  const text = 'name,city\nZoë,東京👋\n';
  for (const bytes of [utf8(text),prefix(BOM8,utf8(text)),
    prefix(BOM16LE,le(text)),prefix(BOM16BE,be(text))]) {
    assert.equal(csv.decodeUpload(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength)),text);
    assert.equal(csv.decodeUpload(bytes),text);
  }
});

test('literal second BOM remains data through imported parse, guess and UTF-8 reimport', () => {
  const text = '\uFEFFname;city\nZoë;Paris';
  for (const bytes of [prefix(BOM8,utf8(text)),prefix(BOM16LE,le(text)),prefix(BOM16BE,be(text))]) {
    const source = csv.decodeUpload(bytes);
    assert.equal(source,text);
    const opts = {stripBOM:false};
    assert.equal(csv.guess(source,opts).sep,';');
    assert.equal(csv.parse(source,';',opts)[0][0],'\uFEFFname');
    assert.equal(csv.parse(source,';')[0][0],'name'); // old paste parser
    const out = csv.serialize(csv.parse(source,';',opts),';');
    assert.ok(out.startsWith('"\uFEFFname";'));
    assert.deepEqual(csv.parse(csv.decodeUpload(utf8(out)),';',opts),csv.parse(source,';',opts));
  }
});

test('Windows-1252 is explicitly selected, with no implicit fallback', () => {
  const bytes = Buffer.from([0x80,0x2c,0x93,0x65,0x94,0x2c,0x65,0x81,0xe9]);
  assert.throws(()=>csv.decodeUpload(bytes),/Invalid UTF-8/);
  assert.equal(csv.decodeUpload(bytes,'windows-1252'),'€,“e”,e\u0081é');
  assert.equal(csv.decodeUpload(utf8('é'),'windows-1252'),'Ã©'); // deliberate override
  assert.throws(()=>csv.decodeUpload(bytes,'auto'),/supported file encoding/);
});

test('UTF-32 signatures beat UTF-16 detection and Unicode BOM prevents Windows-1252 override', () => {
  for (const signature of [[0xff,0xfe,0,0],[0,0,0xfe,0xff]]) {
    for (const mode of ['unicode','windows-1252']) {
      assert.throws(()=>csv.decodeUpload(Uint8Array.from([...signature,65,0,0,0]),mode),/UTF-32/);
    }
  }
  for (const signature of [BOM8,BOM16LE,BOM16BE]) {
    assert.throws(()=>csv.decodeUpload(Uint8Array.from(signature),'windows-1252'),/Unicode BOM/);
    assert.equal(csv.decodeUpload(Uint8Array.from(signature)), '');
  }
});

test('malformed Unicode fails strictly: overlong, isolated continuation, odd UTF-16 and lone surrogates', () => {
  for (const bytes of [[0xc0,0x80],[0x80],[0xed,0xa0,0x80],[0xef,0xbb,0xbf,0xe2,0x82]]) {
    assert.throws(()=>csv.decodeUpload(Uint8Array.from(bytes)),/Invalid UTF-8/);
  }
  for (const bytes of [[0xff,0xfe,0x41],[0xff,0xfe,0x00,0xd8],[0xff,0xfe,0x00,0xdc]]) {
    assert.throws(()=>csv.decodeUpload(Uint8Array.from(bytes)),/Invalid UTF-16 LE/);
  }
  for (const bytes of [[0xfe,0xff,0x41],[0xfe,0xff,0xd8,0x00],[0xfe,0xff,0xdc,0x00]]) {
    assert.throws(()=>csv.decodeUpload(Uint8Array.from(bytes)),/Invalid UTF-16 BE/);
  }
  assert.equal(csv.decodeUpload(Uint8Array.of(0x41,0,0x42,0)),'A\0B\0'); // no BOM-less UTF-16 guessing
});

function fakePage() {
  const dom = new Map();
  const files = [];
  const downloads = [];
  const capture = [];
  function make() {
    const actions = new Map();
    const node = {value:'',textContent:'',dataset:{},children:[],hidden:false,checked:false,disabled:false,
      addEventListener(name,fn) { actions.set(name,fn); },
      fire(name,event = {}) { return actions.get(name)?.(event); },
      append(...elts) { this.children.push(...elts); },
      replaceChildren(...elts) { this.children = elts; },
      focus() {}, remove() {},
      click() {
        if (this.download) downloads.push(this.download);
        if (!this.disabled) return this.fire('click');
      },
    };
    return node;
  }
  const at = id => { if (!dom.has(id)) dom.set(id,make()); return dom.get(id); };
  at('file').files = files;
  at('separator').value = 'auto';
  at('out').value = 'same';
  at('file-encoding').value = 'unicode';
  const document = {getElementById:at,createElement:make,createDocumentFragment:make,body:make()};
  const context = {window:{CSVFirstAid:csv,CSVWorkbench:work},document,
    Blob,URL:{createObjectURL(blob) { capture.push(blob); return 'blob:mock'; },revokeObjectURL() {}},setTimeout() {}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'app.js'),'utf8'),context);
  return {at, files, downloads, capture, result:()=>vm.runInContext('result',context),
    select(file) { files[0] = file; return at('file').fire('change'); }};
}
function pendingFile(name, size = 16) {
  let resolve,reject;
  const pending = new Promise((y,n)=>{resolve=y;reject=n;});
  return {file:{name,size,arrayBuffer:()=>pending},resolve,reject};
}
function assertWhilePending(page) {
  for (const button of ['analyze','download','save-report']) assert.equal(page.at(button).disabled,true,button);
  for (const button of ['analyze','download','save-report']) page.at(button).fire('click');
  assert.equal(page.result(),null);
  assert.equal(page.at('results').hidden,true);
  assert.deepEqual(page.downloads,[]);
}

test('slow success and rejection from obsolete reads cannot enable or overwrite a current read', async () => {
  for (const firstFails of [false,true]) {
    const page = fakePage();
    const first = pendingFile('first.csv');
    const second = pendingFile('second.csv');
    const r1 = page.select(first.file);
    const r2 = page.select(second.file);
    assertWhilePending(page);
    if (firstFails) first.reject(new Error('obsolete error')); else first.resolve(utf8('a,b\nobsolete,row'));
    await r1;
    assertWhilePending(page);
    assert.match(page.at('status').textContent,/Reading file/);
    second.resolve(prefix(BOM16BE,be('a,b\ncurrent,東京')));
    await r2;
    assert.equal(page.at('analyze').disabled,false);
    assert.equal(page.at('download').disabled,false);
    assert.equal(page.at('save-report').disabled,false);
    assert.equal(page.result().output[1][0],'current');
    page.at('download').click();
    assert.deepEqual(page.downloads,['second-cleaned.csv']);
    assert.match(await page.capture[0].text(),/current,東京/);
    assert.match(page.capture[0].type,/charset=utf-8/);
  }
});

test('a late obsolete result does not override manual entry, samples, clear or encoding change', async () => {
  for (const id of ['source','example','work-example','clear','file-encoding']) {
    const page = fakePage();
    const first = pendingFile('stale.csv');
    const completion = page.select(first.file);
    assertWhilePending(page);
    if (id === 'source') { page.at(id).value='item,qty\nmanual,9'; page.at(id).fire('input'); }
    else if (id === 'file-encoding') { page.at(id).value='windows-1252'; page.at(id).fire('change'); }
    else page.at(id).click();
    const before = [page.at('source').value,page.at('status').textContent,page.result()];
    assert.equal(page.at('analyze').disabled,false);
    first.resolve(utf8('item,qty\nstale,1'));
    await completion;
    assert.deepEqual([page.at('source').value,page.at('status').textContent,page.result()],before);
  }
});

test('encoding change requires reopening and invalidates both exports', async () => {
  const page = fakePage();
  await page.select({name:'clean.csv',size:8,arrayBuffer:async()=>utf8('name\nready')});
  assert.equal(page.at('download').disabled,false);
  page.at('file-encoding').value = 'windows-1252';
  page.at('file-encoding').fire('change');
  assert.equal(page.at('source').value,'name\nready');
  assert.equal(page.at('download').disabled,true);
  assert.equal(page.at('save-report').disabled,true);
  assert.match(page.at('status').textContent,/Reopen/);
  assert.equal(page.at('file').value,'');
  await page.select({name:'price.csv', size:9,arrayBuffer:async()=>Buffer.from([0x70,0x0a,0x80])});
  assert.equal(page.result().output[1][0],'€');
});

function edit(editor, type, start, end, next, options = {}) {
  editor.selectionStart = start;
  editor.selectionEnd = end;
  if (options.pasteFallback) editor.fire('paste', {defaultPrevented:false});
  else editor.fire('beforeinput', {inputType:type, defaultPrevented:false});
  editor.value = next;
  editor.selectionStart = editor.selectionEnd = next.length;
  editor.fire('input', {inputType:type});
}

test('full editor replacement from uploaded text matches a fresh paste, including filename', async () => {
  const replacement = '\uFEFFtitle,city\nmanual,Paris';
  for (const [type,pasteFallback] of [['insertFromPaste',false],['insertFromPaste',true],['insertReplacementText',false]]) {
    const page = fakePage();
    await page.select({name:'original.csv',size:20,arrayBuffer:async()=>
      prefix(BOM8,utf8('\uFEFFtitle,city\nfrom file,London'))});
    const editor = page.at('source');
    assert.equal(page.result().output[0][0],'\uFEFFtitle');
    edit(editor,type,0,editor.value.length,replacement,{pasteFallback});
    assert.equal(page.at('download').disabled,true);
    assert.equal(page.at('save-report').disabled,true);
    page.at('analyze').click();
    assert.equal(page.result().output[0][0],'title');
    page.at('download').click();
    assert.deepEqual(page.downloads,['cleaned.csv']);
    const fresh = fakePage();
    edit(fresh.at('source'),type,0,0,replacement,{pasteFallback});
    fresh.at('analyze').click();
    fresh.at('download').click();
    assert.deepEqual(page.downloads,fresh.downloads);
    assert.equal(await page.capture[0].text(),await fresh.capture[0].text());
  }
});

test('partial editor edits keep literal FEFF and uploaded basename; empty editing resets both', async () => {
  const page = fakePage();
  await page.select({name:'original.csv',size:20,arrayBuffer:async()=>
    prefix(BOM8,utf8('\uFEFFtitle,city\nfrom file,London'))});
  const editor = page.at('source');
  const next = editor.value.replace('London','Delhi');
  edit(editor,'insertFromPaste',editor.value.indexOf('London'),editor.value.length,next);
  page.at('analyze').click();
  assert.equal(page.result().output[0][0],'\uFEFFtitle');
  page.at('download').click();
  assert.deepEqual(page.downloads,['original-cleaned.csv']);
  assert.match(await page.capture[0].text(),/^"\uFEFFtitle"/);
  edit(editor,'deleteContentBackward',0,editor.value.length,'');
  edit(editor,'insertFromPaste',0,0,'\uFEFFtitle,city\nnew,Delhi');
  page.at('analyze').click();
  assert.equal(page.result().output[0][0],'title');
  page.at('download').click();
  assert.deepEqual(page.downloads,['original-cleaned.csv','cleaned.csv']);
});

test('cancelled full beforeinput does not taint the next incremental edit', async () => {
  const page = fakePage();
  await page.select({name:'original.csv',size:20,arrayBuffer:async()=>
    prefix(BOM8,utf8('\uFEFFtitle,city\nfrom file,London'))});
  const editor = page.at('source');
  editor.selectionStart = 0;
  editor.selectionEnd = editor.value.length;
  editor.fire('beforeinput',{inputType:'insertFromPaste',defaultPrevented:true});
  editor.value += '!';
  editor.fire('input',{inputType:'insertFromPaste'});
  page.at('analyze').click();
  assert.equal(page.result().output[0][0],'\uFEFFtitle');
  page.at('download').click();
  assert.deepEqual(page.downloads,['original-cleaned.csv']);
});

test('invalid current read or byte limit leaves no downloadable stale preview', async () => {
  const page = fakePage();
  page.at('example').click();
  await page.select({name:'broken.csv',size:8,arrayBuffer:async()=>Buffer.from([0xfe,0xff,0xd8,0x00])});
  assert.match(page.at('status').textContent,/Invalid UTF-16 BE/);
  assert.equal(page.at('status').dataset.error,'true');
  assert.equal(page.at('source').value,'');
  assert.equal(page.at('analyze').disabled,false);
  assert.equal(page.at('download').disabled,true);
  assert.equal(page.at('save-report').disabled,true);
  await page.select({name:'large.csv',size:5*1024*1024+1,arrayBuffer:async()=>assert.fail('read byte cap')});
  assert.match(page.at('status').textContent,/5 MiB/);
  assert.equal(page.at('download').disabled,true);
});
