'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {parse,guess,inspect,repair,serialize} = require('./csv-core.js');
test('quoted delimiters, escaped quotes, multiline data, BOM and CRLF',() => {
  assert.deepEqual(parse('\ufeffa;b\r\n"semi;colon";"say ""hi""\r\nagain"\r\n',';'), [['a','b'],['semi;colon','say "hi"\r\nagain']]);
});
test('trailing cells, blank rows, terminal line endings and empty input',() => {
  assert.deepEqual(parse('x,\r\ny\rz\n\n'),[['x',''],['y'],['z'],['']]);
  assert.deepEqual(parse(''),[]);
  assert.deepEqual(parse('""'),[['']]);
});
test('malformed quoting reports location and never repairs silently',() => {
  assert.throws(()=>parse('a,b\n"x,y'),/Unclosed.*line 2/);
  assert.throws(()=>parse('a,b\nx"y,z'),/line 2/);
  assert.throws(()=>parse('"a"spam,b'),/stray/);
});
test('delimiter detection handles four formats and warns on ties',() => {
  for (const d of [',',';','\t','|']) assert.deepEqual(guess('a'+d+'b\nc'+d+'d'),{sep:d,uncertain:false});
  assert.equal(guess('a\nb').uncertain,true);
  assert.equal(guess('a,b;c\nd,e;f').uncertain,true);
});
test('auto-detection does not fall back to the wrong delimiter at the import cap',() => {
  for (const sep of [',',';','\t','|']) {
    const text = ('a' + sep + 'b\n').repeat(150001);
    assert.deepEqual(guess(text),{sep,uncertain:false});
    assert.throws(()=>parse(text,guess(text).sep),/300,000-cell/);
  }
  const wide = 'x,'.repeat(300000) + 'x';
  assert.deepEqual(guess(wide),{sep:',',uncertain:false});
  assert.throws(()=>parse(wide,guess(wide).sep),/300,000-cell/);
  assert.deepEqual(guess(('a;"line one\nline two"\r\n').repeat(155)),{sep:';',uncertain:false});
});
test('diagnostics independently count rows and formula-like cells',() => {
  assert.deepEqual(inspect([['a','b'],['abc'],['',' '],[' +1','z']]),{width:2,ragged:1,blanks:1,whitespace:2,formulas:1,examples:['2 (1)']});
});
test('explicitly delimited blank records report uneven widths without changing repairs',() => {
  const rows = parse('id,name\r\n1,Ada\r\n,,\r\n');
  assert.deepEqual(inspect(rows),{width:2,ragged:1,blanks:1,whitespace:0,formulas:0,examples:['3 (3)']});
  assert.deepEqual(repair(rows,{pad:true}),{
    output:[['id','name',''],['1','Ada',''],['','','']],
    changes:{removed:0,padded:2,protected:0}
  });
  assert.deepEqual(repair(rows,{pad:true,removeBlank:true}),{
    output:[['id','name'],['1','Ada']],
    changes:{removed:1,padded:0,protected:0}
  });
});
test('blank and uneven counts are independent across record shapes',() => {
  const rows = parse('a,b,c\r\n,\r\n,,\r\n\r\n"",""\r\n"","",""\r\n"",,\r\n""\r\n1,2\r\n');
  assert.deepEqual(inspect(rows),{width:3,ragged:3,blanks:7,whitespace:0,formulas:0,examples:['2 (2)','5 (2)','9 (2)']});
});
test('repair makes deliberate changes without mutating input',() => {
  const original = [[' a ','b'],['  ',''],['\t＝1'],['@hello','q','z']];
  const fixed = repair(original,{trim:true,removeBlank:true,pad:true,spreadsheet:true});
  assert.deepEqual(fixed,{output:[['a','b',''],["'＝1",'',''],["'@hello",'q','z']],changes:{removed:1,padded:3,protected:2}});
  assert.equal(original[0][0],' a ');
  assert.deepEqual(repair(original).output,original);
});
test('round trips across separator conversions without changing cell values',() => {
  const data = [['-9','x,y','\u{1F603}'],['say "hi"','x\ry\nz','a\tb'],['a|b','a;b',''],['']];
  for (const d of [',',';','\t','|']) assert.deepEqual(parse(serialize(data,d),d),data);
});
test('padding does not remove extra data and large expansion is refused',() => {
  assert.deepEqual(repair([['x'],['y','z']],{pad:true}).output,[['x',''],['y','z']]);
  assert.throws(()=>repair([Array(1000).fill('x'), ...Array.from({length:300},()=>['x'])],{pad:true}),/Padding/);
  assert.throws(()=>parse(','.repeat(300000)),/300,000/);
});
test('formula mitigation is explicit and prefixes each risky value',() => {
  const row = ['=1+1',' +3','-12','\tfoo','\rbar','\uFF20foo',"'=1",'x@abc.com'];
  assert.equal(repair([row],{spreadsheet:true}).changes.protected,6);
  assert.deepEqual(repair([row],{spreadsheet:true}).output[0].slice(6),row.slice(6));
});


test('seeded round-trip corpus for every delimiter',() => {
  let state=16777619;
  const rand=max=>((state=(Math.imul(1664525,state)+1013904223)>>>0)%max);
  const atoms=['a','∑',',',';',':','\t','|','"','\r','\n','  ','<tag>'];
  for (let i=0;i<160;i++) {
    const data=Array.from({length:1+rand(6)},()=>Array.from({length:1+rand(5)},()=>
      Array.from({length:rand(12)},()=>atoms[rand(atoms.length)]).join('')));
    for (const sep of [',',';','\t','|']) assert.deepEqual(parse(serialize(data,sep),sep),data);
  }
});


test('delimiter detection samples data records even after blank preambles', () => {
  for (const sep of [',', ';', '\t', '|']) {
    const blanks = '\r\n'.repeat(85) + '  \n'.repeat(80);
    const raw = blanks + 'id' + sep + 'amount\r\n0007' + sep + '26';
    const chosen = guess(raw);
    assert.deepEqual(chosen, {sep, uncertain:false});
    const parsed = parse(raw, chosen.sep);
    assert.equal(parsed.length, 167);
    assert.deepEqual(parsed.slice(-2), [['id', 'amount'], ['0007', '26']]);
  }
});

test('ignored blank sample records preserve quoted structure and ambiguous results', () => {
  const blanks = '" "\r\n'.repeat(160);
  const raw = blanks + 'a;"line one\r\nline two"\r\nb;"three"';
  assert.deepEqual(guess(raw), {sep:';', uncertain:false});
  assert.deepEqual(parse(raw, ';').at(-2), ['a', 'line one\r\nline two']);
  assert.deepEqual(guess(blanks + 'a,b;c\nd,e;f'), {sep:',', uncertain:true});
  assert.deepEqual(guess('\r\n'.repeat(160)), {sep:',', uncertain:true});
});

test('exhausting the blank-preamble sample budget is explicitly uncertain', () => {
  const raw = 'a;b\r\n' + '\r\n'.repeat(5000) + '0007;26';
  const result = guess(raw);
  assert.deepEqual(result, {sep:';', uncertain:true});
  assert.deepEqual(parse(raw, result.sep).at(-1), ['0007', '26']);
  const noSample = '\r\n'.repeat(5000) + 'a;b\nc;d';
  assert.deepEqual(guess(noSample), {sep:',', uncertain:true});
  assert.deepEqual(parse(noSample, ';').at(-1), ['c', 'd']);
});

test('an oversized later blank field does not certify a partially scanned sample', () => {
  const preamble = '\n'.repeat(160) + '"';
  const longBlank = ' '.repeat(100000);
  const raw = preamble + longBlank + '"\n' + 'a;b\nc;d';
  assert.deepEqual(guess(raw), {sep:',', uncertain:true});
  assert.deepEqual(parse(raw, ';').slice(-3), [[longBlank], ['a','b'], ['c','d']]);
});
