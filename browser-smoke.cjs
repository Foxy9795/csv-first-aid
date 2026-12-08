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
  let socket;
  browser.on('error',err=>{console.error('Browser start failed:',err.message);});
  try {
    const port = await until(async () => (await fs.readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0].trim());
    const tab = await until(async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).find(t=>t.type==='page'));
    socket = new WebSocket(tab.webSocketDebuggerUrl);
    const pending = new Map(), exceptions=[];
    socket.addEventListener('message', event=>{
      const msg = JSON.parse(event.data);
      if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params.exceptionDetails);
      if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    });
    await until(()=>socket.readyState===WebSocket.OPEN);
    let id=0;
    function cdp(method,params={}) {
      return new Promise((resolve,reject)=>{
        const n=++id;
        const timer=setTimeout(()=>{pending.delete(n);reject(new Error(method+' timed out'));},5000);
        pending.set(n,msg=>{clearTimeout(timer);if(msg.error) reject(Error(msg.error.message)); else resolve(msg.result);});
        socket.send(JSON.stringify({id:n,method,params}));
      });
    }
    async function evalPage(expression) {
      const reply = await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
      if (reply.exceptionDetails) throw Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text);
      return reply.result.value;
    }
    await cdp('Runtime.enable');
    await cdp('Page.enable');
    await cdp('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:dl});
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
    const data = await until(()=>fs.readFile(path.join(dl,'sample-cleaned.csv'),'utf8'));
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
    const tooManyCells = path.join(profile,'too-many-cells.csv');
    await fs.writeFile(tooManyCells, 'a,b\n'.repeat(150001));
    await cdp('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[tooManyCells]});
    await until(()=>evalPage("document.getElementById('source').value.startsWith('a,b') && !document.getElementById('analyze').disabled"));
    const capStatus = await evalPage("document.getElementById('status').textContent");
    assert.match(capStatus,/300,000-cell limit/);
    assert.equal(await evalPage("document.getElementById('download').disabled"),true);
    assert.equal(await evalPage("document.getElementById('results').hidden"),true);
    await evalPage("document.getElementById('download').click()");
    assert.deepEqual((await fs.readdir(dl)).sort(),['sample-cleaned.csv']);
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
    await evalPage("document.getElementById('omit-confirm').click(); document.getElementById('download').click()");
    const upgraded = await until(()=>fs.readFile(path.join(dl,'workbench-demo-cleaned.csv'),'utf8'));
    assert.equal(upgraded,'order_id,Order status,customer\r\n0007,Queued,Amira\r\n0008,Queued,Omar\r\n0008,Shipped,Omar\r\n,Queued,Unknown\r\n');
    await evalPage("document.getElementById('save-report').click(); document.getElementById('make-recipe').click()");
    const report = JSON.parse(await until(()=>fs.readFile(path.join(dl,'csv-quality-report.json'),'utf8')));
    assert.equal(report.removedDuplicates,1); assert.equal(report.conflictingGroups,1); assert.equal(report.omittedColumns,1);
    assert.doesNotMatch(JSON.stringify(report),/Amira|0007|Priority/);
    await evalPage("document.getElementById('keys').value='2'; document.getElementById('apply-recipe').click(); document.getElementById('analyze').click()");
    assert.equal(await evalPage("document.getElementById('keys').value"),'1');
    assert.equal(await evalPage("document.getElementById('download').disabled"),true);
    await evalPage(String.raw`(() => {
      for (const [id,value] of Object.entries({source:'id,date,amount\n1,2024-02-29,2.50\n2,2.50,2024-02-29',keys:'',order:'',rename:'',checks:'2=date!\n3=decimal'}))
        document.getElementById(id).value=value;
      document.getElementById('duplicates').checked=false;
      document.getElementById('analyze').click();
    })()`);
    assert.match(await evalPage("document.getElementById('check-summary').textContent"),/2 column check mismatches in 1 original records/);
    assert.match(await evalPage("document.getElementById('check-issues').textContent"),/records 3/);
    await evalPage("document.getElementById('make-recipe').click()");
    assert.equal(await evalPage("JSON.parse(document.getElementById('recipe').value).checks"),'2=date!\n3=decimal');
    await fs.unlink(path.join(dl,'csv-quality-report.json'));
    await evalPage("document.getElementById('save-report').click()");
    const contractReport = JSON.parse(await until(()=>fs.readFile(path.join(dl,'csv-quality-report.json'),'utf8')));
    assert.equal(contractReport.input.ragged,0);
    assert.equal(contractReport.columnChecks.mismatches,2);
    assert.doesNotMatch(JSON.stringify(contractReport),/2024-02-29|2\.50/);
    // A narrow viewport switches the source/settings cards to a single column.
    await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:844,mobile:true,deviceScaleFactor:1});
    assert.equal(await evalPage("getComputedStyle(document.querySelector('.layout')).gridTemplateColumns.split(' ').length"),1);
    assert.deepEqual(exceptions,[]);
    console.log('Edge/Chromium smoke passed: offline file entry, sample, fixes, actual download, file upload, literal HTML, clear, malformed input, gated projection, conflict preservation, quality report, recipe replay, mobile-width layout.');
  } finally {
    if (socket) socket.close();
    browser.kill();
    await sleep(350);
    await fs.rm(profile,{recursive:true,force:true,maxRetries:3}).catch(()=>{});
  }
}
run().catch(err=>{console.error(err);process.exitCode=1;});
