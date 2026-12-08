'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {analyze,parseRecipe,schema}=require('./csv-workbench');
const sample=[['id','note','qty'],['001','North','1'],['001','North','1'],['002','East','2'],['002','West','2'],['002','East','2'],['','Unfiled','1']];
test('key review keeps all distinct/conflicting and missing-key records',()=>{
  const r=analyze(sample,{header:true,keys:'1',removeDuplicates:true});
  assert.deepEqual(r.output,[sample[0],sample[1],...sample.slice(3)]);
  assert.equal(r.duplicateGroups,2); assert.equal(r.conflictingGroups,1);
  assert.equal(r.removedDuplicates,1); assert.equal(r.missingKeys,1);
  assert.deepEqual(r.issues.map(i=>i.rows),[[2,3],[4,5,6]]);
});
test('detect-only is default and never mutates input',()=>{
  const before=JSON.stringify(sample); const r=analyze(sample,{header:true,keys:'1'});
  assert.deepEqual(r.output,sample); assert.equal(r.exactDuplicates,1); assert.equal(r.removedDuplicates,0);
  assert.equal(JSON.stringify(sample),before);
});
test('multi-column keys are exact, case-sensitive, collision-free and preserve leading zeros',()=>{
  const rows=[['01','x;z','low'],['1','x;z','low'],['01','X;Z','low'],['a','b,c','low'],['a,b','c','low']];
  assert.equal(analyze(rows,{keys:'1,2',removeDuplicates:true}).output.length,5);
});
test('projection and rename report actual omissions and header inconsistencies',()=>{
  const r=analyze(sample,{header:true,order:'3,1',rename:'3=Quantity\n1= quantity '});
  assert.deepEqual(r.output[0],['Quantity','quantity']);
  assert.deepEqual(r.output[1],['1','001']);
  assert.equal(r.omittedColumns,1); assert.equal(r.omittedCells,7); assert.equal(r.duplicateHeaders,1);
});
test('no implicit projection of ragged rows; explicit projection fills only the requested missing cell',()=>{
  assert.deepEqual(analyze([['a','b'],['x']]).output,[['a','b'],['x']]);
  assert.deepEqual(analyze([['a','b'],['x']],{order:'2,1'}).output,[['b','a'],['','x']]);
});
test('invalid column operations and unsafe expansion fail closed',()=>{
  for(const config of [{keys:'1,1'},{order:'4'},{rename:'2=Memo'},{header:true,rename:'1=One\n1=Two'},
    {header:true,order:'1',rename:'2=Memo'},{removeDuplicates:true}]) assert.throws(()=>analyze(sample,config));
  const wide=[Array(1000).fill('a'),...Array.from({length:400},()=>['x'])];
  assert.throws(()=>analyze(wide,{order:Array.from({length:900},(_,i)=>i+1).join(',')}),/300,000/);
});
test('valid recipe round trip; invalid, unknown or missing fields rejected',()=>{
  const recipe={version:1};
  for(const [key,type] of Object.entries(schema)) recipe[key]=Array.isArray(type)?type[0]:type==='boolean'?false:'';
  assert.deepEqual(parseRecipe(JSON.stringify(recipe)),recipe);
  for(const invalid of [{...recipe,secret:'x'},{...recipe,pad:'false'},{...recipe,separator:'z'},null,[],{version:2}])
    assert.throws(()=>parseRecipe(JSON.stringify(invalid)));
});

test('declared source formats find same-width corruption without changing any values', () => {
  const work = require('./csv-workbench.js');
  const rows = [['id','date','amount'], ['0007','2024-02-29','1.50'], ['0008','1.50','2024-02-29'],
    ['0009','2026-02-29','3'], ['0010','',''], ['0011','2000-02-29','-2.50'], ['0012','1900-02-29','123e2']];
  const actual = work.analyze(rows, {header:true, checks:'2=date!\n3=decimal'});
  assert.deepEqual(actual.output, rows);
  assert.deepEqual(actual.columnChecks, {affectedRows:4, mismatches:6, columns:[
    {column:2,format:'date',required:true,count:4,rows:[3,4,5,7]},
    {column:3,format:'decimal',required:false,count:2,rows:[3,7]}
  ]});
  assert.doesNotMatch(JSON.stringify(actual.columnChecks), /0007|0008|1\.50|1900/);
  const projected = work.analyze(rows, {header:true, checks:'2=date!', order:'1,3'});
  assert.deepEqual(projected.columnChecks.columns[0].rows,[3,4,5,7]);
  assert.throws(() => work.analyze(rows, {checks:'1=date\n1=integer'}), /different original column/);
  assert.throws(() => work.analyze(rows, {checks:'4=date'}), /different original column/);
  assert.throws(() => work.analyze(rows, {checks:'1=unknown'}), /different original column/);
});

test('legacy recipes get empty column checks and keeps typed recipe validation', () => {
  const work = require('./csv-workbench.js');
  const prior={version:1,separator:'auto',out:'same',trim:false,blank:false,pad:false,safe:true,
    header:false,duplicates:false,keys:'',order:'',rename:''};
  assert.equal(work.parseRecipe(JSON.stringify(prior)).checks,'');
  assert.equal(work.parseRecipe(JSON.stringify({...prior,checks:'1=integer!'})).checks,'1=integer!');
  assert.throws(() => work.parseRecipe(JSON.stringify({...prior,checks:3})), /checks/);
});
