import assert from 'node:assert/strict';
import test from 'node:test';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {once, EventEmitter} from 'node:events';
import {createInterface} from 'node:readline';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {shellEnvironment} from './extension.ts';

const root = fileURLToPath(new URL('.', import.meta.url));

// The provider answers a tool call, then refuses the next request with a 400
// that Pi does not retry, as ChatGPT did to Biology mid-run.
test('real Pi carries a run on after a model request fails, from its last tool result', {timeout:45000}, async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-pi-carry-on-')));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const home = join(dir, 'home'), cwd = join(dir, 'work'), agent = join(home, 'pi');
  mkdirSync(agent, {recursive:true}); mkdirSync(cwd, {recursive:true});
  const requests = [], events = [], errors = [], notes = [];
  const bus = new EventEmitter();
  const server = createServer(async (req,res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const request = JSON.parse(body); requests.push(request);
    if (requests.length === 2) {
      res.writeHead(400,{'content-type':'application/json'});
      res.end(JSON.stringify({detail:'Bad Request'}));
      return;
    }
    const delta = requests.length === 1
      ? {role:'assistant',tool_calls:[{index:0,id:'c1',type:'function',function:{name:'hexbot_note',arguments:'{"text":"found 3 quizzes"}'}}]}
      : {role:'assistant',content:'Done'};
    const frame = (delta,finish_reason=null) => JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:'test',choices:[{index:0,delta,finish_reason}]});
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end(`data: ${frame(delta)}\n\ndata: ${frame({},requests.length === 1 ? 'tool_calls' : 'stop')}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(() => {server.closeAllConnections(); server.close();});
  writeFileSync(join(agent,'models.json'), JSON.stringify({providers:{fixture:{baseUrl:`http://127.0.0.1:${server.address().port}/v1`,api:'openai-completions',apiKey:'test',models:[{id:'test',name:'Test',reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:32000,maxTokens:4096}]}}}));
  const config = {home,cwd,provider:'fixture',model:'test',prompt:'Frozen prompt',tools:[{name:'hexbot_note',description:'Note',parameters:{type:'object',properties:{text:{type:'string'}}}}],enabledToolsets:[],approvalMode:'off'};
  const configPath = join(home,'config.json');
  writeFileSync(configPath, JSON.stringify(config));
  const env = {...shellEnvironment(process.env),PI_CODING_AGENT_DIR:agent,HEXBOT_SESSION_CONFIG:configPath};
  const child = spawn(process.execPath, [join(root,'node_modules/@earendil-works/pi-coding-agent/dist/cli.js'),'--mode','rpc','--no-approve','--session',join(home,'conversation.jsonl'),'--no-extensions','-e',join(root,'extension.ts'),'--no-builtin-tools','--exclude-tools','powershell','--provider','fixture','--model','test'], {cwd,env,stdio:['pipe','pipe','pipe']});
  t.after(async () => {if (child.exitCode === null) {child.kill('SIGTERM'); await once(child,'exit');}});
  child.stderr.on('data', data => errors.push(String(data)));
  const send = value => child.stdin.write(JSON.stringify(value)+'\n');
  createInterface({input:child.stdout}).on('line', line => {
    let event; try {event=JSON.parse(line);} catch {errors.push(line);return;}
    events.push(event);
    if (event.type === 'extension_ui_request' && event.method === 'input' && event.title.startsWith('__HEXBOT_TOOL__')) {
      const request = JSON.parse(event.title.slice('__HEXBOT_TOOL__'.length));
      if (request.name === 'hexbot_note') notes.push(request.args.text);
      const result = request.name === 'hexbot_session_settings' ? config : request.name === 'hexbot_note' ? {saved:true} : {};
      send({type:'extension_ui_response',id:event.id,value:JSON.stringify({result})});
    }
    if (event.type === 'agent_settled') bus.emit('settled');
  });
  const settled = once(bus,'settled',{signal:AbortSignal.timeout(30000)});
  send({type:'prompt',message:'Gather my quiz feedback'});
  await settled;
  assert.deepEqual(events.filter(e => e.type === 'extension_error'), [], errors.join(''));
  // One run: the tool ran once, the 400 was carried past, and the run finished.
  assert.equal(requests.length, 3, JSON.stringify({requests, errors}));
  assert.deepEqual(notes, ['found 3 quizzes']);
  const ends = events.filter(e => e.type === 'message_end' && e.message.role === 'assistant').map(e => e.message);
  assert.deepEqual(ends.map(m => m.stopReason), ['toolUse','error','stop']);
  assert.match(ends[1].errorMessage, /Bad Request/);
  assert.equal(ends[2].content.find(c => c.type === 'text')?.text, 'Done');
  assert.equal(events.filter(e => e.type === 'agent_settled').length, 1);
  // The retry keeps the tool result, leaves the failed reply out, and adds the hidden note.
  const retry = JSON.stringify(requests[2].messages);
  assert.match(retry, /saved/);
  assert.match(retry, /The model service failed\. Continue the current task/);
  assert.deepEqual(requests[2].messages.slice(0, requests[1].messages.length), requests[1].messages);
});
