'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const api=require('./csv-core.js'),work=require('./csv-workbench.js');
const sample='id,,note\n001,alpha,x\n002,beta,y\n003, ,z\n';
const prep=(text,header,opts={},order='2')=>{
 const rows=api.parse(text,',');
 const plan=work.analyze(rows,{header,order});
 const {output,changes}=api.repair(plan.output,{header,...opts});
 return {output,changes,plan,exported:api.serialize(output,',',{header})};
};
test('projection preserves designated blank header and only counts body removal',()=>{
 const a=prep(sample,true,{removeBlank:true});
 assert.deepEqual(a.output,[[''],['alpha'],['beta']]);
 assert.equal(a.plan.emptyHeaders,1);
 assert.equal(a.plan.omittedColumns,2);
 assert.deepEqual(a.changes,{removed:1,padded:0,protected:0});
 assert.equal(a.exported,'""\r\nalpha\r\nbeta\r\n');
 assert.deepEqual(api.parse(a.exported,','),a.output);
});
test('opt-in strict, no header keeps old removal and serialization',()=>{
 const a=prep(sample,false,{removeBlank:true});
 assert.deepEqual(a.output,[['alpha'],['beta']]);
 assert.equal(a.changes.removed,2);
 assert.equal(a.exported,'alpha\r\nbeta\r\n');
 assert.equal(api.serialize([[''],['alpha']]),'\r\nalpha\r\n');
 assert.equal(api.serialize([[''],['alpha']],',',{header:'true'}),'\r\nalpha\r\n');
 assert.equal(api.repair([[''],['alpha']],{header:'true',removeBlank:true}).changes.removed,1);
});
test('preservation shares trim, blank-body removal, padding and spreadsheet transformations',()=>{
 const a=prep(' ,\n =2 ,ok\n , \n',true,{trim:true,pad:true,removeBlank:true,spreadsheet:true},'');
 assert.deepEqual(a.output,[['',''],["'=2",'ok']]);
 assert.deepEqual(a.changes,{removed:1,padded:0,protected:1});
 const p=api.repair([[''],['hello','there'],['']],{header:true,pad:true,removeBlank:true});
 assert.deepEqual(p,{output:[['',''],['hello','there']],changes:{removed:1,padded:1,protected:0}});
 assert.equal(api.serialize(p.output,',',{header:true}),',\r\nhello,there\r\n');
});
test('single empty header quoting is separator-safe even without removal',()=>{
 assert.equal(api.serialize([['']],';',{header:true}),'""\r\n');
 assert.equal(api.serialize([[''],['b']],'\t',{header:true}),'""\r\nb\r\n');
 assert.equal(api.serialize([[' ']],',',{header:true}),' \r\n');
 assert.equal(api.serialize([],',',{header:true}),'');
});
