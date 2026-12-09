'use strict';
const {strict: assert} = require('node:assert');
const {test} = require('node:test');
const vm = require('node:vm');
const fs = require('node:fs');
const {webcrypto, createHash} = require('node:crypto');
const work = require('./csv-workbench.js');
const api = require('./csv-core.js');

const settings = {version:1, separator:',',out:'same',trim:false,blank:false,pad:false,safe:true,
  header:true,duplicates:false,keys:'',order:'1',rename:''};
const inputs = [['Secret', 'other'], ['alpha', '2']];
const known = createHash('sha256').update(JSON.stringify(['csv-first-aid:ordered-input-header:v2', inputs[0]])).digest('hex');
test('ordered parsed headers, not contents or repaired output, determine the exact digest', async () => {
  assert.equal(await work.headerDigest(inputs, settings, webcrypto), known);
  assert.equal(await work.headerDigest([inputs[0], ['changed']], settings, webcrypto), known);
  assert.notEqual(await work.headerDigest([['other','Secret'],inputs[1]], settings, webcrypto), known);
  assert.equal(await work.headerDigest(api.parse('"Secret",other\r\nnew,3', ','), settings, webcrypto), known);
  for (const rows of [[['x',' x ']], [['x',' ']], [['x'],['w','q']]])
    await assert.rejects(work.headerDigest(rows, settings, webcrypto));
  await assert.rejects(work.headerDigest(inputs,{...settings, separator:'auto'},webcrypto));
  await assert.rejects(work.headerDigest(inputs,settings,{}));
  assert.equal(work.parseRecipe(JSON.stringify(settings)).version, 1);
  const bound = {...settings, version:2, headerSha256:known};
  assert.deepEqual(work.parseRecipe(JSON.stringify(bound)), {...bound,checks:''});
  assert.deepEqual(work.parseRecipe(JSON.stringify({...bound, checks:'2=date!'})), {...bound, checks:'2=date!'});
  assert.throws(()=>work.parseRecipe(JSON.stringify({...bound, checks:'a'.repeat(4001)})),/checks/);
  for (const invalid of [{header:false}, {separator:'auto'}, {headerSha256:'x'}, {unknown:true}])
    assert.throws(() => work.parseRecipe(JSON.stringify({...bound,...invalid})));
});

function fixture() {
  const nodes = new Map(), requests = [], downloads = [];
  function node(id, value='', checked=false) {
    const listeners = {};
    return {id, value, checked, files:[], dataset:{}, hidden:false, disabled:false,
      addEventListener(k, cb) {(listeners[k]??=[]).push(cb);},
      async fire(k) { await Promise.all((listeners[k]??[]).map(cb=>cb())); },
      click() { if (this.download) downloads.push(this.download); },
      replaceChildren(){},append(){},remove(){},focus(){}};
  }
  const element = id => {
    if (!nodes.has(id)) nodes.set(id, node(id, settings[id] ?? '', settings[id] === true));
    return nodes.get(id);
  };
  const provider = {subtle:{digest(_alg, data) {
    return new Promise(resolve => requests.push(async () => resolve(await webcrypto.subtle.digest('SHA-256', data))));
  }}};
  const privateWorkbench = {...work, headerDigest:(rows, options)=>work.headerDigest(rows, options, provider)};
  const document = {getElementById:element, createElement:node, createDocumentFragment:node, body:node('body')};
  vm.runInNewContext(fs.readFileSync(require.resolve('./app.js'),'utf8'),{window:{CSVFirstAid:api,CSVWorkbench:privateWorkbench},
    document, TextDecoder, Blob, URL:{createObjectURL:()=>'',revokeObjectURL(){}}, setTimeout(){}});
  return {element, requests, downloads, fire:(id, k='click')=>element(id).fire(k)};
}

test('active binding survives clear and v1 creation, gates reorder and preserves omission approval', async () => {
  const f=fixture(), $=f.element;
  $('source').value='Secret,other\na,b';
  const making=f.fire('make-bound-recipe'); await f.requests.shift()(); await making;
  const recipe=$('recipe').value;
  assert.match(recipe, /headerSha256/);
  assert.doesNotMatch(recipe, /Secret|other|\ba,b\b/);
  await f.fire('apply-recipe');
  await f.fire('make-recipe');
  assert.equal(JSON.parse($('recipe').value).version, 1);
  await f.fire('clear');
  assert.match($('binding-state').textContent,/active/);
  $('source').value='other,Secret\na,b';
  let running=f.fire('analyze'); await f.requests.shift()(); await running;
  assert.match($('status').textContent,/does not match/);
  assert.equal($('save-report').disabled,true);
  $('source').value='Secret,other\nc,d';
  running=f.fire('analyze'); await f.requests.shift()(); await running;
  assert.equal($('download').disabled,true);
  $('omit-confirm').checked=true; await f.fire('omit-confirm','change');
  await f.fire('download');
  assert.equal(f.downloads.length,1);
  $('source').value='other,Secret\na,b';  // no event, export still checks the captured input.
  await f.fire('download');
  await f.fire('save-report');
  assert.equal(f.downloads.length,1);
  await f.fire('detach-recipe');
  assert.match($('binding-state').textContent,/No active/);
});

test('stale digest completion cannot override edits, approval or new recipe text', async () => {
  const f=fixture(), $=f.element;
  $('recipe').value=JSON.stringify({...settings, version:2, headerSha256:known});
  await f.fire('apply-recipe');
  $('source').value='Secret,other\na,b';
  const old=f.fire('analyze');
  $('source').value='other,Secret\na,b';
  await f.fire('source','input');
  const newer=f.fire('analyze');
  const [finishOld, finishNew]=f.requests;
  await finishNew(); await newer;
  await finishOld(); await old;
  assert.match($('status').textContent,/does not match/);
  assert.equal($('results').hidden,true);
  $('source').value='Secret,other\na,b';
  const pending=f.fire('make-bound-recipe');
  $('recipe').value='typed by user'; await f.fire('recipe','input');
  await f.requests.at(-1)(); await pending;
  assert.equal($('recipe').value,'typed by user');
});

test('decoded literal FEFF is identical for recipe mint and import analysis; stale reads and digests cannot commit', async () => {
  const f=fixture(), $=f.element;
  $('file-encoding').value='unicode';
  const upload = (name, bytes) => {
    $('file').files=[{name,size:bytes.length,arrayBuffer:async()=>bytes}];
    return f.fire('file','change');
  };
  const utf16 = text => Buffer.concat([Buffer.from([0xff,0xfe]),Buffer.from(text,'utf16le')]);
  await upload('unicode.tsv', utf16('\uFEFFSecret,other\na,b'));
  const made=f.fire('make-bound-recipe'); await f.requests.shift()(); await made;
  const recipe=$('recipe').value;
  const digest = await work.headerDigest([['\uFEFFSecret','other']],settings,webcrypto);
  assert.equal(JSON.parse(recipe).headerSha256,digest);
  await f.fire('apply-recipe');
  const first=f.fire('analyze'), finishOld=f.requests.shift();
  await upload('latest.CSV', utf16('\uFEFFSecret,other\nnew,2'));
  const finishNew=f.requests.shift();
  await finishOld(); await first;
  assert.equal($('save-report').disabled,true);
  await finishNew();
  await new Promise(resolve=>setImmediate(resolve));
  assert.match($('status').textContent,/Analyzed/);
  assert.equal($('download').disabled,true);
  $('omit-confirm').checked=true; await f.fire('omit-confirm','change');
  await f.fire('download');
  assert.deepEqual(f.downloads,['latest-cleaned.csv']);
  let reject;
  $('file').files=[{name:'obsolete.csv',size:6,arrayBuffer:()=>new Promise((_,fail)=>{reject=fail;})}];
  const pending=f.fire('file','change');
  await f.fire('clear');
  reject(new Error('obsolete read'));
  await pending;
  assert.equal($('status').textContent,'Data cleared.');
  assert.equal($('download').disabled,true);
  assert.equal($('save-report').disabled,true);
});
