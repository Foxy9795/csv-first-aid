'use strict';
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(task) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try { const value = await task(); if (value) return value; } catch {}
    await sleep(80);
  }
  throw new Error('Timed out waiting for browser state');
}
async function run() {
  const exe = process.argv[2];
  if (!exe) throw new Error('Pass the path to a Chromium browser as the first argument.');
  const profile = await fs.mkdtemp(path.join(os.tmpdir(),'csv-first-aid-smoke-'));
  const dl = path.join(profile,'downloads');
  await fs.mkdir(dl);
  const browser = spawn(exe,['--headless=new','--no-first-run','--no-default-browser-check',
    '--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdio:'ignore'});
  let socket, browserSocket;
  browser.on('error',err=>{console.error('Browser start failed:',err.message);});
  try {
    const port = await until(async () => (await fs.readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0].trim());
    const tab = await until(async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).find(t=>t.type==='page'));
    const version = await until(async()=> (await fetch('http://127.0.0.1:'+port+'/json/version')).json());
    socket = new WebSocket(tab.webSocketDebuggerUrl);
    browserSocket = new WebSocket(version.webSocketDebuggerUrl);
    const downloads = new Map();
    browserSocket.addEventListener('message', event=>{
      const {method,params} = JSON.parse(event.data);
      if (method === 'Browser.downloadWillBegin')
        downloads.set(params.guid,{name:params.suggestedFilename,state:'inProgress'});
      if (method === 'Browser.downloadProgress' && downloads.has(params.guid))
        downloads.get(params.guid).state = params.state;
    });
    async function readDownload(name, encoding) {
      const finish = await until(()=>[...downloads].find(([,entry])=>
        entry.name===name && ['completed','canceled'].includes(entry.state)));
      const [guid, entry] = finish;
      downloads.delete(guid);
      assert.equal(entry.state,'completed','Download canceled: '+name);
      assert.match(guid,/^[0-9a-f-]+$/i);
      return fs.readFile(path.join(dl,guid),encoding);
    }
    const pending = new Map(), exceptions=[];
    const receive = event=>{
      const msg = JSON.parse(event.data);
      if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params.exceptionDetails);
      if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    };
    socket.addEventListener('message',receive);
    browserSocket.addEventListener('message',receive);
    await until(()=>socket.readyState===WebSocket.OPEN && browserSocket.readyState===WebSocket.OPEN);
    let id=0;
    function cdp(method,params={},channel=socket) {
      return new Promise((resolve,reject)=>{
        const n=++id;
        const timer=setTimeout(()=>{pending.delete(n);reject(new Error(method+' timed out'));},5000);
        pending.set(n,msg=>{clearTimeout(timer);if(msg.error) reject(Error(msg.error.message)); else resolve(msg.result);});
        channel.send(JSON.stringify({id:n,method,params}));
      });
    }
    async function evalPage(expression) {
      const reply = await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
      if (reply.exceptionDetails) throw Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text);
      return reply.result.value;
    }
    await cdp('Runtime.enable');
    await cdp('Page.enable');
    await cdp('Browser.setDownloadBehavior',{behavior:'allowAndName',downloadPath:dl,eventsEnabled:true},browserSocket);
    await cdp('Page.navigate',{url:pathToFileURL(path.join(__dirname,'index.html')).href});
    await until(()=>evalPage("document.readyState === 'complete' && !!window.CSVFirstAid"));
    await evalPage("document.getElementById('example').click()");
    assert.match(await evalPage("document.getElementById('status').textContent"),/semicolon/);
    assert.match(await evalPage("document.getElementById('changes').textContent"),/1 cells prefixed/);
    assert.match(await evalPage("document.getElementById('body').textContent"),/line one\nline two/);
    await evalPage("document.getElementById('pad').click(); document.getElementById('blank').click()");
    assert.equal(await evalPage("document.getElementById('download').disabled"),true);
    await evalPage("document.getElementById('analyze').click()");
    assert.match(await evalPage("document.getElementById('changes').textContent"),/1 rows removed, 1 cells added, 1 cells prefixed/);
    await evalPage("document.getElementById('download').click()");
    const data = await readDownload('sample-cleaned.csv','utf8');
    assert.match(data,/Erasers;Needs reorder;\r\n/);
    assert.match(data,/"line one\nline two";'=1\+1\r\n/);
    assert.doesNotMatch(data,/\r\n;;\r\n/);
    const fixture=path.join(profile,'upload.tsv');
    await fs.writeFile(fixture,'item\tqty\r\n<em>label</em>\t1\r\n');
    const document = await cdp('DOM.getDocument');
    const input = await cdp('DOM.querySelector',{nodeId:document.root.nodeId,selector:'#file'});
    await cdp('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[fixture]});
    await until(()=>evalPage("document.getElementById('status').textContent.includes('tab-delimited')"));
    assert.equal(await evalPage("document.querySelector('#body em') === null"),true);
    assert.match(await evalPage("document.querySelector('#body').textContent"),/<em>label<\/em>/);
    const mixed = path.join(profile,'mixed.csv');
    const oldMixed = 'id,notes\r\n1,"first\r\nsecond\rthird\nfourth"\r\n';
    await fs.writeFile(mixed,oldMixed);
    await cdp('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[mixed]});
    await until(()=>evalPage("document.getElementById('status').textContent.includes('comma-delimited')"));
    await evalPage("document.getElementById('download').click()");
    assert.equal(await readDownload('mixed-cleaned.csv','utf8'),oldMixed);
    await evalPage("document.getElementById('analyze').click(); document.getElementById('download').click()");
    assert.equal(await readDownload('mixed-cleaned.csv','utf8'),oldMixed);
    await evalPage("(() => { const s = document.getElementById('source'); const at = s.value.indexOf('1,'); s.setRangeText('2', at, at + 1); s.dispatchEvent(new InputEvent('input', {inputType:'insertText',bubbles:true})); })()");
    assert.equal(await evalPage("document.getElementById('download').disabled"),true);
    await evalPage("document.getElementById('analyze').click(); document.getElementById('download').click()");
    assert.equal(await readDownload('mixed-cleaned.csv','utf8'),'id,notes\r\n2,"first\nsecond\nthird\nfourth"\r\n');
    // Isolate Trim from the independently selected spreadsheet prefix repair.
    await evalPage("document.getElementById('safe').click()");
    const trimMixed = path.join(profile,'trim-mixed.csv');
    const trimText = 'id,notes\r\n1,"\r\nfirst\rsecond\r\n"\r\n';
    await fs.writeFile(trimMixed,trimText);
    await cdp('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[trimMixed]});
    await until(()=>evalPage("document.getElementById('status').textContent.includes('comma-delimited')"));
    await evalPage("document.getElementById('download').click()");
    assert.equal(await readDownload('trim-mixed-cleaned.csv','utf8'),trimText);
    await evalPage("document.getElementById('trim').click(); document.getElementById('analyze').click(); document.getElementById('download').click()");
    assert.equal(await readDownload('trim-mixed-cleaned.csv','utf8'),'id,notes\r\n1,"first\rsecond"\r\n');
    await evalPage("document.getElementById('trim').click(); document.getElementById('analyze').click(); document.getElementById('download').click()");
    assert.equal(await readDownload('trim-mixed-cleaned.csv','utf8'),trimText);
    await evalPage("document.getElementById('safe').click()");
    const nextMixed = path.join(profile,'next-mixed.csv');
    const nextText = 'id,notes\r\n3,"new\rvalue"\r\n';
    await fs.writeFile(nextMixed,nextText);
    await cdp('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[nextMixed]});
    await until(()=>evalPage("document.getElementById('status').textContent.includes('comma-delimited')"));
    await evalPage("document.getElementById('download').click()");
    assert.equal(await readDownload('next-mixed-cleaned.csv','utf8'),nextText);
    await evalPage("(() => { const s = document.getElementById('source'); s.select(); s.dispatchEvent(new Event('paste',{bubbles:true})); s.value = 'id,notes\\r\\n4,\"paste\\rvalue\"\\r\\n'; s.dispatchEvent(new InputEvent('input',{inputType:'insertFromPaste',bubbles:true})); document.getElementById('analyze').click(); document.getElementById('download').click(); })()");
    assert.equal(await readDownload('cleaned.csv','utf8'),'id,notes\r\n4,"paste\nvalue"\r\n');
    const tooManyCells = path.join(profile,'too-many-cells.csv');
    await fs.writeFile(tooManyCells, 'a,b\n'.repeat(150001));
    await cdp('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[tooManyCells]});
    await until(()=>evalPage("document.getElementById('source').value.startsWith('a,b') && !document.getElementById('analyze').disabled"));
    const capStatus = await evalPage("document.getElementById('status').textContent");
    assert.match(capStatus,/300,000-cell limit/);
    assert.equal(await evalPage("document.getElementById('download').disabled"),true);
    assert.equal(await evalPage("document.getElementById('results').hidden"),true);
    const filesBeforeBlockedDownload = (await fs.readdir(dl)).sort();
    await evalPage("document.getElementById('download').click()");
    assert.deepEqual((await fs.readdir(dl)).sort(), filesBeforeBlockedDownload);
    console.log('Oversized comma CSV: limit shown; preview and download blocked.');
    await evalPage("document.getElementById('clear').click()");
    assert.equal(await evalPage("document.getElementById('source').value"),'');
    await evalPage("document.getElementById('source').value = '\\\"unclosed'; document.getElementById('analyze').click()");
    assert.match(await evalPage("document.getElementById('status').textContent"),/Unclosed/);
    assert.equal(await evalPage("document.getElementById('download').disabled"),true);
    await evalPage("document.getElementById('workbench').open = true; document.getElementById('work-example').click()");
    assert.match(await evalPage("document.getElementById('work-stats').textContent"),/1 conflicting groups kept/);
    assert.match(await evalPage("document.getElementById('work-issues').textContent"),/4, 5/);
    assert.equal(await evalPage("document.getElementById('download').disabled"),true);
    assert.equal(await evalPage("document.getElementById('download-hold').hidden"),false);
    assert.match(await evalPage("document.getElementById('download-hold').textContent"),/excluded/);
    await evalPage("document.getElementById('omit-confirm').click(); document.getElementById('download').click()");
    assert.equal(await evalPage("document.getElementById('download-hold').hidden"),true);
    assert.equal(await evalPage("document.getElementById('download').disabled"),false);
    const upgraded = await readDownload('workbench-demo-cleaned.csv','utf8');
    assert.equal(upgraded,'order_id,Order status,customer\r\n0007,Queued,Amira\r\n0008,Queued,Omar\r\n0008,Shipped,Omar\r\n,Queued,Unknown\r\n');
    await evalPage("document.getElementById('save-report').click(); document.getElementById('make-recipe').click()");
    const report = JSON.parse(await readDownload('csv-quality-report.json','utf8'));
    assert.equal(report.removedDuplicates,1); assert.equal(report.conflictingGroups,1); assert.equal(report.omittedColumns,1);
    assert.doesNotMatch(JSON.stringify(report),/Amira|0007|Priority/);
    await evalPage("document.getElementById('keys').value='2'; document.getElementById('apply-recipe').click(); document.getElementById('analyze').click()");
    assert.equal(await evalPage("document.getElementById('keys').value"),'1');
    assert.equal(await evalPage("document.getElementById('download').disabled"),true);
    // Open actual encoded files with production File.arrayBuffer/TextDecoder.
    const writeFixture = async (name, bytes) => {
      const target = path.join(profile,name);
      await fs.writeFile(target,bytes);
      return target;
    };
    async function selectFile(file) {
      await cdp('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[file]});
    }
    const idValue = id => evalPage("document.getElementById(" + JSON.stringify(id) + ").value");
    const statusText = () => evalPage("document.getElementById('status').textContent");
    await evalPage("document.getElementById('keys').value=''; document.getElementById('order').value=''; document.getElementById('rename').value=''; document.getElementById('header').checked=false; document.getElementById('duplicates').checked=false; document.getElementById('out').value='same'");
    const importText = '\uFEFFname,city\r\nZoë,東京👋\r\n';
    const body16 = Buffer.from(importText,'utf16le');
    for (const [name,bom,body] of [
      ['bom8.csv',[0xef,0xbb,0xbf],Buffer.from(importText,'utf8')],
      ['bom16le.csv',[0xff,0xfe],body16],
      ['bom16be.csv',[0xfe,0xff],Buffer.from(body16).swap16()],
    ]) {
      await evalPage("document.getElementById('clear').click()");
      assert.equal(await idValue('source'),'');
      await selectFile(await writeFixture(name,Buffer.concat([Buffer.from(bom),body])));
      await until(()=>evalPage("!document.getElementById('download').disabled && !document.getElementById('results').hidden"));
      assert.equal(await idValue('source'),importText.replaceAll('\r\n','\n'));
      assert.equal(await evalPage("document.querySelector('#body td').textContent"),'\uFEFFname');
      await evalPage("document.getElementById('download').click()");
      const exported = await readDownload(name.replace('.csv','-cleaned.csv'));
      assert.ok(exported.equals(Buffer.from('"\uFEFFname",city\r\nZoë,東京👋\r\n','utf8')));
    }
    // CDP keyboard text runs the browser's actual beforeinput/input sequence.
    await evalPage("(() => {const el=document.getElementById('source'); el.focus(); el.setSelectionRange(el.value.length,el.value.length);})()");
    await cdp('Input.insertText',{text:'acquired,source'});
    await evalPage("document.getElementById('analyze').click()");
    assert.equal(await evalPage("document.querySelector('#body td').textContent"),'\uFEFFname');
    await evalPage("document.getElementById('source').select()");
    await cdp('Input.insertText',{text:'\uFEFFname,city\nreplacement,Delhi'});
    assert.equal(await evalPage("document.getElementById('download').disabled"),true);
    await evalPage("document.getElementById('analyze').click()");
    assert.equal(await evalPage("document.querySelector('#body td').textContent"),'name');
    await evalPage("document.getElementById('download').click()");
    assert.equal(await readDownload('cleaned.csv','utf8'),'name,city\r\nreplacement,Delhi\r\n');
    const cp1252 = await writeFixture('legacy.csv',Buffer.from([0x6e,0x61,0x6d,0x65,0x0a,0x80,0x20,0xe9]));
    await selectFile(cp1252);
    await until(async()=>/Invalid UTF-8/.test(await statusText()));
    assert.equal(await evalPage("document.getElementById('download').disabled && document.getElementById('save-report').disabled"),true);
    await evalPage("document.getElementById('file-encoding').value='windows-1252'; document.getElementById('file-encoding').dispatchEvent(new Event('change'))");
    await selectFile(cp1252);
    await until(async()=>String(await idValue('source')).includes('€'));
    assert.equal(await idValue('source'),'name\n€ é');
    await selectFile(await writeFixture('conflict.csv',Buffer.from([0xef,0xbb,0xbf,0x61])));
    await until(async()=>/Unicode BOM/.test(await statusText()));
    await evalPage("document.getElementById('file-encoding').value='unicode'; document.getElementById('file-encoding').dispatchEvent(new Event('change'))");
    await selectFile(await writeFixture('utf32.csv',Buffer.from([0xff,0xfe,0x00,0x00,0x61,0,0,0])));
    await until(async()=>/UTF-32/.test(await statusText()));
    const first = await writeFixture('first-read.csv','name,city\nstale,Paris');
    const second = await writeFixture('second-read.csv','name,city\ncurrent,Delhi');
    await evalPage(`(() => {
      const read = File.prototype.arrayBuffer;
      window.pendingReads = {};
      File.prototype.arrayBuffer = function () {
        if (this.name !== 'first-read.csv' && this.name !== 'second-read.csv') return read.call(this);
        return new Promise((resolve,reject) => {
          window.pendingReads[this.name] = () => read.call(this).then(resolve,reject);
        });
      };
    })()`);
    await selectFile(first);
    await until(()=>evalPage("!!window.pendingReads['first-read.csv']"));
    await selectFile(second);
    await until(()=>evalPage("!!window.pendingReads['second-read.csv']"));
    await evalPage("window.pendingReads['first-read.csv']()");
    assert.equal(await evalPage("['analyze','download','save-report'].every(id=>document.getElementById(id).disabled)"),true);
    assert.equal(await idValue('source'),'');
    await evalPage("window.pendingReads['second-read.csv']()");
    await until(async()=>String(await idValue('source')).includes('current'));
    assert.equal(await evalPage("document.getElementById('analyze').disabled"),false);
    console.log('Offline encoding smoke passed: strict Unicode, verified UTF-8 byte exports, explicit Windows-1252, BOM conflicts, and stale read generation.');
    await evalPage("document.getElementById('detach-recipe').click()");
    await evalPage(String.raw`(() => {
      for (const [id,value] of Object.entries({source:'id,date,amount\n1,2024-02-29,2.50\n2,2.50,2024-02-29',separator:',',out:'same',keys:'',order:'',rename:'',checks:'2=date!\n3=decimal'}))
        document.getElementById(id).value=value;
      for (const id of ['duplicates','trim','blank','pad']) document.getElementById(id).checked=false;
      document.getElementById('header').checked=true;
      document.getElementById('safe').checked=true;
      document.getElementById('analyze').click();
    })()`);
    assert.match(await evalPage("document.getElementById('check-summary').textContent"),/2 column check mismatches in 1 original records/);
    assert.match(await evalPage("document.getElementById('check-issues').textContent"),/records 3/);
    assert.equal(await evalPage("document.getElementById('download').disabled"),false);
    await evalPage("document.getElementById('make-recipe').click()");
    assert.equal(await evalPage("JSON.parse(document.getElementById('recipe').value).checks"),'2=date!\n3=decimal');
    await evalPage("document.getElementById('save-report').click()");
    const contractReport = JSON.parse(await readDownload('csv-quality-report.json','utf8'));
    assert.equal(contractReport.input.ragged,0);
    assert.equal(contractReport.columnChecks.mismatches,2);
    assert.doesNotMatch(JSON.stringify(contractReport),/2024-02-29|2\.50/);
    await evalPage(`(() => {
      const field = document.getElementById('checks');
      field.value = '3=integer';
      field.dispatchEvent(new Event('input'));
    })()`);
    assert.equal(await evalPage("document.getElementById('download').disabled"),true);
    await evalPage("document.getElementById('work-example').click(); document.getElementById('separator').value=','; document.getElementById('make-bound-recipe').click()");
    await until(()=>evalPage("JSON.parse(document.getElementById('recipe').value).version === 2"));
    assert.doesNotMatch(await evalPage("document.getElementById('recipe').value"), /order_id|Amira/);
    await evalPage("document.getElementById('apply-recipe').click()");
    await evalPage("document.getElementById('source').value='customer,order_id,status,notes\\nA,0007,Queued,Priority'; document.getElementById('analyze').click()");
    await until(()=>evalPage("document.getElementById('status').textContent.includes('does not match')"));
    assert.equal(await evalPage("document.getElementById('save-report').disabled"), true);
    await evalPage("document.getElementById('source').value='order_id,customer,status,notes\\n0020,B,Shipped,Bundle'; document.getElementById('analyze').click()");
    await until(()=>evalPage("document.getElementById('status').textContent.includes('Analyzed as')"));
    assert.equal(await evalPage("document.getElementById('download').disabled"),true);
    await evalPage("document.getElementById('omit-confirm').click(); document.getElementById('download').click()");
    const boundCopy = await readDownload('workbench-demo-cleaned.csv','utf8');
    assert.match(boundCopy, /0020,Shipped,B/);
    console.log('Schema-bound: equal-width reordered header blocked, changed values accepted, projection review required.');
    // A narrow viewport switches the source/settings cards to a single column.
    await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:844,mobile:true,deviceScaleFactor:1});
    assert.equal(await evalPage("getComputedStyle(document.querySelector('.layout')).gridTemplateColumns.split(' ').length"),1);
    assert.deepEqual(exceptions,[]);
    console.log('Edge/Chromium smoke passed: offline file entry, sample, fixes, actual download, file upload, literal HTML, clear, malformed input, gated projection, conflict preservation, quality report, recipe replay, mobile-width layout.');
  } finally {
    if (socket) socket.close();
    if (browserSocket) browserSocket.close();
    browser.kill();
    await sleep(350);
    await fs.rm(profile,{recursive:true,force:true,maxRetries:3}).catch(()=>{});
  }
}
run().catch(err=>{console.error(err);process.exitCode=1;});
