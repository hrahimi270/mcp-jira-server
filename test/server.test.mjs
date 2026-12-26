import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, symlink, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('Jira MCP with a local fake Jira context path', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'jira-test-'));
  const calls = [];
  const bytes = Buffer.from([0,10,255,20]);
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    calls.push({ path:req.url, method:req.method, headers:req.headers, body:Buffer.concat(chunks) });
    res.setHeader('content-type','application/json');
    // Jira Server can omit id and identify the attachment via self.
    const match = req.url.match(/\/attachment\/(14|15|16|17)$/);
    if (match) {
      const id = match[1];
      const meta = {
        filename: id + '.bin', size: bytes.length,
        content: base + '/secure/attachment/' + id + '/out.bin',
        self: base + '/rest/api/2/attachment/' + id
      };
      if (id === '15') meta.self = base + '/rest/api/2/attachment/150';
      if (id === '16') meta.id = '99';
      if (id === '17') delete meta.self;
      return res.end(JSON.stringify(meta));
    }
    if (req.url.endsWith('/attachment/13')) return res.end(JSON.stringify({id:'13', filename:'other', size:4,content:'https://example.invalid/secure/attachment/13/a'}));
    if (req.url.endsWith('/attachment/12')) return res.end(JSON.stringify({id:'12', filename:'out.bin',size:4,content:base+'/secure/attachment/12/out.bin'}));
    if (req.url.endsWith('/out.bin')) return res.end(bytes);
    if (req.url.endsWith('issueLink')) { res.writeHead(201);return res.end(); }
    if (req.url.endsWith('denied')) { res.writeHead(403);return res.end('private'); }
    if (req.url.endsWith('redirect')) { res.writeHead(302,{location:base+'/other'});return res.end(); }
    res.end(JSON.stringify({id:'1', name:'fixture'}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const base = 'http://127.0.0.1:'+server.address().port+'/jira';
  const client = new Client({name:'test',version:'1'});
  t.after(async () => { await client.close(); server.close(); await rm(folder,{recursive:true,force:true}); });
  await client.connect(new StdioClientTransport({command:process.execPath,args:['build/index.js'],
    env:{JIRA_BASE_URL:base,JIRA_PAT:'fake',JIRA_FILE_DIR:folder}}));
  async function call(name,args={},fail=false) {
    const r=await client.callTool({name,arguments:args});
    assert.equal(Boolean(r.isError),fail,r.content[0].text);
    if (!fail) return JSON.parse(r.content[0].text);
    assert.doesNotMatch(r.content[0].text,/private|Bearer fake/);
  }
  const tools=(await client.listTools()).tools;
  assert.equal(new Set(tools.map(t=>t.name)).size,19);
  await call('jira_get_current_user');
  const issueKey='DEMO-1';
  await call('jira_add_worklog',{issueKey,timeSpentSeconds:120,comment:'demo',started:'2026-04-01T10:30:00+03:30'});
  assert.equal(calls.at(-1).path,'/jira/rest/api/2/issue/DEMO-1/worklog?adjustEstimate=auto');
  assert.deepEqual(JSON.parse(calls.at(-1).body),{timeSpentSeconds:120,comment:'demo',started:'2026-04-01T07:00:00.000+0000'});
  await call('jira_get_worklogs',{issueKey});
  assert.equal(calls.at(-1).method,'GET');
  await call('jira_add_worklog',{issueKey,timeSpentSeconds:-10},true);
  await call('jira_link_issues',{inwardIssue:issueKey,outwardIssue:'DEMO-2',linkType:'Relates'});
  assert.equal(JSON.parse(calls.at(-1).body).outwardIssue.key,'DEMO-2');
  await writeFile(join(folder,'file.bin'),bytes);
  await call('jira_upload_attachment',{issueKey,fileName:'file.bin'});
  assert.ok(calls.at(-1).body.includes(bytes));
  assert.match(calls.at(-1).headers['content-type'],/^multipart\/form-data/);
  assert.equal(calls.at(-1).headers['x-atlassian-token'],'no-check');
  await symlink('file.bin',join(folder,'link'));
  for (const fileName of ['link','../private','/etc/passwd','.env']) await call('jira_upload_attachment',{issueKey,fileName},true);
  await call('jira_download_attachment',{attachmentId:'14'});
  assert.deepEqual(await readFile(join(folder,'14.bin')),bytes);
  for (const attachmentId of ['15','16','17']) {
    await call('jira_download_attachment',{attachmentId},true);
    assert.equal(calls.at(-1).path,'/jira/rest/api/2/attachment/' + attachmentId);
  }
  await call('jira_download_attachment',{attachmentId:'12'});
  await call('jira_download_attachment',{attachmentId:'12'},true);
  await call('jira_download_attachment',{attachmentId:'13'},true);
  assert.deepEqual(await readFile(join(folder,'out.bin')),bytes);
  await call('jira_rest_get',{path:'/rest/agile/1.0/board',query:{type:['a','b']}});
  assert.equal(calls.at(-1).path,'/jira/rest/agile/1.0/board?type=a&type=b');
  for (const method of ['POST','PUT','PATCH','DELETE']) {
    await call('jira_rest_write',{method,path:'/rest/api/2/example',body:[1,2]});
    assert.equal(calls.at(-1).method,method);
    assert.deepEqual(JSON.parse(calls.at(-1).body),[1,2]);
  }
  for (const path of ['https://example.org','/rest/../admin','/rest/%2e%2e/admin','/rest/api/2/denied','/rest/api/2/redirect'])
    await call('jira_rest_get',{path},true);
  assert.ok(calls.every(c=>c.path.startsWith('/jira/') && c.path!='/jira/other' && c.headers.authorization==='Bearer fake'));
});
