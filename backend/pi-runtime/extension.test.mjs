import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync, realpathSync, existsSync, linkSync, unlinkSync, statSync, chmodSync, openSync, closeSync, readdirSync, renameSync} from 'node:fs';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {tmpdir, homedir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fileBridgeReply} from './fixtures/pi-files.mjs';
import hexbot, {peerNote, canonicalPath, credentialPath, protectedPath, shellEnvironment, sanitizeSearchResult, hostWriteTier, escapeMcpValues, fileRequestTitle, FILE_TRANSPORT_LIMIT, terminalComputer, mcpReadOnly, vaultIds, listed, hider, redactor, redactingOperations, HIDDEN} from './extension.ts';

// Scans read the user's own Git configuration. These tests use none, so the
// developer's ~/.gitconfig and system config cannot change their results.
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
// A repository as `git init` makes it (HEAD, objects, refs, config), with
// settings added to its config.
const gitInit = (dir, settings = []) => {
  execFileSync('/usr/bin/git', ['init', '-q', dir]);
  for (const [key, value] of settings) execFileSync('/usr/bin/git', ['-C', dir, 'config', '--add', key, value]);
};
const gitConfig = (dir, key, value) => execFileSync('/usr/bin/git', ['-C', dir, 'config', key, value]);

// These gates assume the OS sandbox is in place, as it always is on macOS. On
// Linux the probe looks for bwrap on PATH, so a stand-in that passes the probe
// and runs the command after "--" plays bubblewrap here. isolation.test.mjs
// covers the real sandbox; the no-sandbox path has its own test below.
const shims = mkdtempSync(join(tmpdir(), 'hexbot-bwrap-shim-'));
writeFileSync(join(shims, 'bwrap'), '#!/bin/sh\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\n[ "$#" -gt 0 ] && shift\nexec "$@"\n', {mode:0o755});
process.env.PATH = `${shims}:${process.env.PATH ?? ''}`;
process.on('exit', () => rmSync(shims, {recursive:true, force:true}));

function fixture(t, mode = 'manual', enabledToolsets = [], extra = {}) {
  const home = mkdtempSync(join(tmpdir(), 'hexbot-gates-'));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const config = {home, cwd:home, prompt:'Frozen prompt', tools:[], enabledToolsets, provider:'test', model:'primary', ...extra};
  const path = join(home, 'config.json'); writeFileSync(path, JSON.stringify(config));
  process.env.HEXBOT_SESSION_CONFIG = path;
  const handlers = {}, tools = {}, requests = [], choices = [], models = [], registrations = [], notices = [], activeTools = [], sent = [];
  const settings = {canAsk:true, ...config, approvalMode:mode, mcpState:Object.fromEntries((config.mcpServers ?? []).map(name => [name,{revision:'initial'}]))};
  const ctx = {model:{provider:'test',id:'primary'}, modelRegistry:{find:(provider,id)=>({provider,id})}, ui:{
    async input(title, ...options) {
      const request = JSON.parse(title.slice('__HEXBOT_TOOL__'.length)); requests.push(request);
      if (request.name === 'hexbot_pi_file') {
        assert.deepEqual(options,[],'file RPC must not release the mutation queue early on AbortSignal');
        return fileBridgeReply(request.args);
      }
      if (request.name === 'hexbot_mcp_servers') return JSON.stringify({result:(ctx.servers ?? (config.mcpServers ?? []).map(name => ({name,config:{command:'node'}}))).map(server => ({revision:'initial',...server}))});
      if (request.name === 'hexbot_session_settings') return JSON.stringify({result:settings});
      if (ctx.toolReplies?.[request.name]) return JSON.stringify({result:ctx.toolReplies[request.name]});
      return JSON.stringify({result:{}});
    },
    notify:(message, type)=>notices.push({message,type}),
    async select(title, options) {choices.push({...JSON.parse(title.slice('__HEXBOT_APPROVAL__'.length)), options}); return ctx.choice ?? 'deny';}
  }};
  const pi = {setActiveTools:names=>activeTools.push(names), getAllTools:()=>Object.values(tools), unregisterMcpServer:()=>{}, registerMcpServer:(name, config)=>registrations.push({name,config}), on:(name,handler)=>handlers[name]=handler, registerTool:tool=>tools[tool.name]=tool, registerProvider(){}, async setModel(model){models.push(model);ctx.model=model;return true;}, sendMessage(message){sent.push(message);}, getThinkingLevel(){}};
  hexbot(pi);
  let calls = 0;
  const gate = (toolName, input, toolCallId = `call-${++calls}`) => handlers.tool_call({toolName, input, toolCallId}, ctx);
  // Gate a call, then run it as Pi would, with the same id.
  const run = async (toolName, input, toolCallId = `call-${++calls}`) => (await gate(toolName, input, toolCallId)) ?? tools[toolName].execute(toolCallId, input, undefined, undefined, ctx);
  // Run a call the gate allowed for `checked` with different arguments, as if a link changed in between.
  const swap = async (toolName, checked, input, toolCallId = `call-${++calls}`) => {
    assert.equal(await gate(toolName, checked, toolCallId), undefined);
    return tools[toolName].execute(toolCallId, input, undefined, undefined, ctx);
  };
  return {home, handlers, tools, settings, ctx, requests, choices, models, registrations, notices, activeTools, sent, gate, run, swap};
}

test('a native tool names its Pi call, so a card it shows names the call too', async t => {
  const f = fixture(t, 'smart', ['hexbot'], {tools:[{name:'hexbot_mail', parameters:{type:'object', properties:{}}}]});
  await f.tools.hexbot_mail.execute('call-42', {action:'draft'}, undefined, undefined, f.ctx);
  assert.deepEqual(f.requests.find(request => request.name === 'hexbot_mail'), {name:'hexbot_mail', args:{action:'draft'}, id:'call-42'});
});
test('a question for a bot asks the daemon and shows no card; one for a person shows the card', async t => {
  const f = fixture(t, 'smart', [], {tools:[{name:'clarify', parameters:{type:'object', properties:{}}}]});
  const titles = [];
  f.ctx.ui.input = async (title) => {
    titles.push(title);
    if (title.startsWith('__HEXBOT_CLARIFY__')) return 'Blue';
    const request = JSON.parse(title.slice('__HEXBOT_TOOL__'.length));
    return JSON.stringify({result: request.args.to === 'alice' ? {person:true} : {to:'fox', text:'Not shown to the user. Ask @fox in your reply.'}});
  };
  const ask = async args => (await f.tools.clarify.execute('call-1', args, undefined, undefined, f.ctx)).content[0].text;
  assert.equal(await ask({question:'Which colour?', to:'@fox'}), 'Not shown to the user. Ask @fox in your reply.');
  assert.deepEqual(titles, ['__HEXBOT_TOOL__' + JSON.stringify({name:'clarify', args:{question:'Which colour?', to:'@fox'}, id:'call-1'})]);
  for (const args of [{question:'Which colour?'}, {question:'Which colour?', to:'user'}, {question:'Which colour?', to:'alice'}]) {
    titles.length = 0;
    assert.match(await ask(args), /pending/);
    await f.handlers.turn_end({outcome:'completed', toolResults:[{}]}, f.ctx);
    assert.equal(f.sent.at(-1).details.text, 'Blue');
    assert.equal(titles.at(-1), '__HEXBOT_CLARIFY__' + JSON.stringify(args));
    assert.equal(titles.some(title => title.startsWith('__HEXBOT_TOOL__')), args.to === 'alice');
  }
});
test('an answer wakes an idle bot once unless Stop is still finishing a save', async t => {
  const f = fixture(t, 'smart', [], {canAsk:true, tools:[{name:'clarify'}, {name:'hexbot_vault'}]});
  const dialogs = [];
  f.ctx.ui.input = (_title, _placeholder, {signal}) => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve(undefined), {once:true});
    dialogs.push(resolve);
  });
  f.ctx.hasPendingMessages = () => false;
  const end = (tools = []) => f.handlers.turn_end({outcome:'completed', toolResults:tools}, f.ctx);
  const question = await f.run('clarify', {question:'Which city?'});
  const vault = await f.run('hexbot_vault', {action:'ask', title:'Tickets'});
  await assert.rejects(f.run('clarify', {question:'Which city?'}), /already pending/);
  assert.equal(dialogs.length, 2);
  assert.equal(await end([question, vault]), undefined);
  const waiting = end();
  dialogs[1](JSON.stringify({error:'The user closed the sign-in card.'}));
  const result = await waiting;
  assert.equal(result.continue, true);
  assert.deepEqual(f.sent.map(e => e.details), [{cardId:vault.details.hexbotCard, text:'The user closed the sign-in card.', isError:true}]);
  assert.equal(f.sent[0].display, false);
  const save = await f.run('hexbot_vault', {action:'ask', title:'Hotels'});
  assert.equal(await end([save]), undefined);
  const stop = new AbortController();
  f.ctx.signal = stop.signal;
  const stopped = end();
  // The answer and the first save drained by Stop arrive together.
  dialogs[0]('Portland');
  dialogs[2](JSON.stringify({stopped:true, result:{title:'Hotels'}}));
  await new Promise(setImmediate);
  assert.equal(f.sent.length, 1);
  stop.abort();
  assert.equal(await stopped, undefined);
  assert.deepEqual(f.sent.slice(1).map(e => e.details.text), ['Portland', '{"title":"Hotels"}']);
});
test('Stop during retry keeps an accepted answer and closes the unanswered request once', async t => {
  const f = fixture(t, 'smart', [], {tools:[{name:'clarify'}]});
  const dialogs = [];
  f.ctx.ui.input = () => new Promise(resolve => dialogs.push(resolve));
  await f.run('clarify', {question:'Which city?'});
  await f.run('clarify', {question:'Which day?'});
  await f.handlers.turn_end({outcome:'error', message:{stopReason:'error'}}, f.ctx);
  assert.equal(f.sent.length, 0);
  dialogs[1]('Friday');
  await Promise.resolve();
  await f.handlers.agent_settled({aborted:true}, f.ctx);
  dialogs[0]('too late');
  assert.deepEqual(f.sent.map(e => e.details.text), ['The question was cancelled.', 'Friday']);
  assert.equal(await f.handlers.turn_end({outcome:'completed', toolResults:[]}, f.ctx), undefined);
});
test('a bot thread frozen before clarify took to is told once where its questions for the other bot go', () => {
  const old = [{name:'clarify', parameters:{type:'object', properties:{question:{type:'string'}}}}];
  const fresh = [{name:'clarify', parameters:{type:'object', properties:{to:{type:'string'}, question:{type:'string'}}}}];
  // A chat or a thread with the current schema never reads its history.
  const unread = () => { throw new Error('history read'); };
  assert.match(peerNote('fox', old, () => []), /ask it in your reply/);
  assert.match(peerNote('fox', old, () => []), /@fox/);
  assert.equal(peerNote('fox', old, () => [{type:'custom_message', customType:'hexbot_peer'}]), null);
  assert.equal(peerNote('fox', fresh, unread), null);
  // A thread without clarify has no questions to place.
  assert.equal(peerNote('fox', [], unread), null);
  assert.equal(peerNote(null, old, unread), null);
  assert.equal(peerNote('', old, unread), null);
});
test('a card comes only from the bot\'s own call, never from code', async t => {
  const f = fixture(t, 'off', ['hexbot']);
  const nested = (toolName, input) => f.handlers.tool_call({toolName, input, toolCallId: 'inner', parentToolCallId: 'code'}, f.ctx);
  for (const [tool, input] of [['clarify', {question: 'Why?'}], ['hexbot_mail', {action: 'draft'}], ['hexbot_messages', {action: 'draft'}], ['hexbot_vault', {action: 'ask'}], ['hexbot_vault', {action: 'ssh'}], ['hexbot_passwords', {action: 'ask'}], ['hexbot_plugins', {action: 'enable', id: 'connector:notion', bots:['owl','fox']}], ['hexbot_plugins', {action: 'disable', id: 'skill:pdf', all_bots:true}]]) {
    const denial = await nested(tool, input);
    assert.equal(denial?.block, true, tool);
    assert.match(denial.reason, /not from code/);
  }
  // A question for a bot is the bot's own call too; its answer comes back in the chat.
  const routed = await nested('clarify', {question: 'Which?', to: '@fox'});
  assert.equal(routed?.block, true);
  assert.match(routed.reason, /answer comes back in the chat/);
  // Reading stays open to code, and the bot's own call shows its card.
  assert.equal(await nested('hexbot_mail', {action: 'search'}), undefined);
  assert.equal(await nested('hexbot_plugins', {action: 'list'}), undefined);
  assert.equal(await nested('hexbot_plugins', {action: 'disable', id: 'skill:pdf'}), undefined);
  assert.equal(await f.handlers.tool_call({toolName: 'hexbot_mail', input: {action: 'draft'}, toolCallId: 'own'}, f.ctx), undefined);
});
test('case cannot disguise credential or host configuration paths on case-insensitive file systems', {skip: process.platform !== 'darwin'}, async t => {
  const f = fixture(t, 'manual', ['file']);
  mkdirSync(join(f.home, 'profiles/owl'), {recursive:true});
  writeFileSync(join(f.home, 'profiles/owl/auth.json'), 'secret');
  for (const path of ['profiles/owl/AUTH.JSON', 'PROFILES/OWL/auth.json', '.ENV', 'CONNECT-IDENTITY.KEY', 'Connect.JSON', 'profiles/owl/.Env']) {
    assert.equal(credentialPath(join(f.home, path), f.home), true, path);
    assert.equal((await f.gate('read', {path:join(f.home, path)}))?.block, true, path);
    await assert.rejects(f.swap('read', {path:join(f.home, 'safe.txt')}, {path:join(f.home, path)}), /Credential/, path);
  }
  assert.equal(credentialPath(join(homedir(), '.SSH/id_ed25519'), f.home), true);
  assert.equal(credentialPath(join(homedir(), '.ssh/ID_ED25519.PUB'), f.home), false);
  assert.equal(hostWriteTier(join(homedir(), '.AWS/credentials'), '/tmp'), 'deny');
  assert.equal(hostWriteTier(join(homedir(), '.ZSHRC'), '/tmp'), 'ask');
  assert.equal(hostWriteTier(join(homedir(), 'library/launchagents/x.plist'), '/tmp'), 'ask');
  assert.equal(hostWriteTier('/ETC/hosts', '/tmp'), 'ask');
});
test('symlinks and parent components cannot bypass file guards', t => {
  const f=fixture(t); mkdirSync(join(f.home,'profiles/owl/pi'),{recursive:true});
  writeFileSync(join(f.home,'profiles/owl/pi/auth.json'),'secret');
  symlinkSync(join(f.home,'profiles/owl/pi/auth.json'),join(f.home,'innocent.txt'));
  symlinkSync(join(f.home,'profiles/owl/pi'),join(f.home,'alias'));
  assert.equal(credentialPath(join(f.home,'innocent.txt'),f.home),true);
  assert.equal(canonicalPath(f.home+'/alias/../.env',f.home),canonicalPath(join(f.home,'profiles/owl/.env'),f.home));
  assert.equal(credentialPath(join(homedir(),'.ssh/id_ed25519'),f.home),true);
  assert.equal(protectedPath(join(f.home,'../project/.env.production'),f.home),true);
  assert.equal(protectedPath(join(f.home,'../project/node_modules/a'),f.home),true);
});
test('managed runtime paths never become file-tool output exceptions', t => {
  const f = fixture(t);
  for (const local of ['runtime/native-current.json','runtime/native/build/hexbot.exe','runtime/tools/code-python/Scripts/python.exe','runtime/bin/rg.exe','bin/uv.exe','python/bin/python']) {
    const path = join(f.home,local);
    mkdirSync(join(path,'..'),{recursive:true});
    writeFileSync(path,'keep');
    assert.equal(protectedPath(path,f.home,[join(path,'..')]),true,local);
  }
});
test('Pi write and edit replace hardlink entries, including links inserted after approval', async t => {
  for (const tool of ['write','edit']) for (const late of [false,true]) for (const local of ['runtime/native-current.json','runtime/native/build/hexbot.exe']) {
    const f = fixture(t,'smart',['file']);
    const output = join(f.home,'profiles/owl/artifacts'), source = join(f.home,local), alias = join(output,'result');
    mkdirSync(output,{recursive:true}); mkdirSync(join(source,'..'),{recursive:true});
    writeFileSync(source,'keep');
    if (late) writeFileSync(alias,'keep'); else linkSync(source,alias);
    f.settings.outputDirs = [output];
    const args = tool === 'write' ? {path:alias,content:'changed'} : {path:alias,edits:[{oldText:'keep',newText:'changed'}]};
    const id = 'hardlink';
    assert.equal(await f.gate(tool,args,id),undefined);
    if (late) { unlinkSync(alias); linkSync(source,alias); }
    await f.tools[tool].execute(id,args,undefined,undefined,f.ctx);
    assert.equal(readFileSync(source,'utf8'),'keep',`${tool} late=${late} ${local}`);
    assert.equal(readFileSync(alias,'utf8'),'changed');
    assert.notEqual(statSync(alias).ino,statSync(source).ino);
    assert.equal(f.choices.length,0,'ordinary artifact writes need no approval');
  }
});
test('restricted Pi write and edit preserve existing modes independently of umask', {skip: process.platform === 'win32'}, async t => {
  const mask = process.env.HEXBOT_TEST_FILE_UMASK;
  if (mask === undefined) {
    const environment = {...process.env}; delete environment.NODE_TEST_CONTEXT;
    for (const value of ['0022','0077','0200']) {
      await t.test(`isolated umask=${value}`, () => {
        const output = execFileSync(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern=^restricted Pi write and edit preserve existing modes independently of umask$', fileURLToPath(import.meta.url)], {
          env:{...environment, HEXBOT_TEST_FILE_UMASK:value}, encoding:'utf8',
        });
        assert.match(output,/^# tests 10$/m,'child executes all nine cases plus its parent');
        assert.match(output,/^# pass 10$/m);
        assert.match(output,/^# skipped 0$/m);
      });
    }
    return;
  }
  assert.ok(['0022','0077','0200'].includes(mask));
  const runWithMask = async run => {
    const previous = process.umask(Number.parseInt(mask,8));
    try { return await run(); } finally { process.umask(previous); }
  };
  for (const tool of ['write','edit']) for (const mode of [0o664,0o660,0o755,0o4664]) {
    await t.test(`${tool} mode=${mode.toString(8)} umask=${mask}`, async t => {
      const f = fixture(t,'smart',['file']);
      const output = join(f.home,'profiles/owl/artifacts'), source = join(f.home,'runtime/tools/voice.txt'), alias = join(output,'result');
      mkdirSync(output,{recursive:true}); mkdirSync(join(source,'..'),{recursive:true});
      writeFileSync(source,'keep'); chmodSync(source,mode); linkSync(source,alias);
      const original = statSync(source);
      f.settings.outputDirs = [output];
      const args = tool === 'write' ? {path:alias,content:'changed'} : {path:alias,edits:[{oldText:'keep',newText:'changed'}]};
      await runWithMask(() => f.run(tool,args));
      assert.equal(statSync(alias).mode & 0o7777,mode & 0o777,'replacement preserves ordinary bits without setuid');
      assert.equal(readFileSync(alias,'utf8'),'changed');
      assert.notEqual(statSync(alias).ino,original.ino,'tool replaces the alias entry');
      assert.equal(statSync(source).ino,original.ino);
      assert.equal(statSync(source).mode,original.mode,'managed hardlink mode is untouched');
      assert.equal(readFileSync(source,'utf8'),'keep','managed hardlink bytes are untouched');
      assert.equal(f.choices.length,0);
    });
  }
  await t.test(`new file keeps private creation default under umask=${mask}`, async t => {
    const f = fixture(t,'smart',['file']);
    const output = join(f.home,'profiles/owl/artifacts'), parent = mask === '0200' ? output : join(output,'new-folder'), path = join(parent,'new.txt');
    mkdirSync(output,{recursive:true}); f.settings.outputDirs = [output];
    await runWithMask(() => f.run('write',{path,content:'new'}));
    assert.equal(statSync(path).mode & 0o7777,0o600 & ~Number.parseInt(mask,8));
    assert.equal(readFileSync(path,'utf8'),'new');
    if (parent !== output) assert.equal(statSync(parent).mode & 0o777,0o777 & ~Number.parseInt(mask,8));
  });
});
test('restricted Pi write and edit cannot overwrite an OS-nonwritable file even after approval', {
  skip: process.platform === 'win32' || process.geteuid?.() === 0 ? 'requires Unix non-root access semantics' : false,
}, async t => {
  for (const mode of ['smart','manual']) for (const permissions of [0o444,0o000]) for (const tool of ['write','edit']) {
    await t.test(`${mode} ${tool} mode=${permissions.toString(8)}`, async t => {
      const f = fixture(t,mode,['file']);
      const output = join(f.home,'profiles/owl/artifacts'), path = join(output,'result');
      mkdirSync(output,{recursive:true}); f.settings.outputDirs = [output]; f.ctx.choice = 'once';
      writeFileSync(path,'keep');
      const readable = openSync(path,'r');
      t.after(() => closeSync(readable));
      chmodSync(path,permissions);
      const original = statSync(path);
      assert.throws(() => writeFileSync(path,'changed'), {code:'EACCES'},'OS in-place write refuses too');
      const args = tool === 'write' ? {path,content:'changed'} : {path,edits:[{oldText:'keep',newText:'changed'}]};
      await assert.rejects(f.run(tool,args),/EACCES/);
      assert.equal(f.choices.length,0,'ordinary file changes need no prompt');
      assert.equal(statSync(path).ino,original.ino,'refusal preserves the original directory entry');
      assert.equal(statSync(path).mode,original.mode);
      assert.equal(readFileSync(readable,'utf8'),'keep');
      assert.deepEqual(readdirSync(output),['result'],'refusal leaves no temporary file');
    });
  }
});
test('private Pi file requests enforce the exact encoded record budget before any mkdir or RPC', async t => {
  for (const extra of [0,1]) {
    const f = fixture(t,'smart',['file']);
    const output = join(f.home,'profiles/owl/artifacts'), path = join(output,'missing/nested/file');
    mkdirSync(output,{recursive:true}); f.settings.outputDirs = [output]; f.settings.fileWorkdir = '';
    const content = 'x'.repeat(785000), callId = 'boundary';
    const args = {operation:'write',path:canonicalPath(path,f.home),callId,snapshot:{approvalMode:'smart',cwd:f.home,outputDirs:[output],fileWorkdir:''},content:Buffer.from(content).toString('base64')};
    if (args.path !== path) args.snapshot.namedPath = path;
    const title = fileRequestTitle(args);
    const size = Buffer.byteLength(JSON.stringify({type:'extension_ui_request',id:'00000000-0000-0000-0000-000000000000',method:'input',title}));
    f.settings.fileWorkdir = 'p'.repeat(FILE_TRANSPORT_LIMIT-size+extra);
    const input = f.ctx.ui.input;
    f.ctx.ui.input = async (...params) => {
      if (JSON.parse(params[0].slice('__HEXBOT_TOOL__'.length)).name === 'hexbot_pi_file') {
        assert.equal(Buffer.byteLength(JSON.stringify({type:'extension_ui_request',id:'00000000-0000-0000-0000-000000000000',method:'input',title:params[0]})),FILE_TRANSPORT_LIMIT);
        assert.equal(existsSync(join(output,'missing')),false,'Node mkdir is a no-op');
      }
      return input(...params);
    };
    if (extra) {
      await assert.rejects(f.run('write',{path,content},callId),/1 MiB/);
      assert.equal(f.requests.filter(r=>r.name==='hexbot_pi_file').length,0);
      assert.equal(existsSync(join(output,'missing')),false);
    } else {
      await f.run('write',{path,content},callId);
      assert.equal(readFileSync(path,'utf8'),content);
      assert.equal(f.requests.filter(r=>r.name==='hexbot_pi_file').length,1);
    }
  }
});
test('registered Pi edits retain BOM, CRLF and lossy UTF8 through the raw-byte bridge', async t => {
  for (const [before,after] of [[Buffer.from('\ufeffhello\r\n'),Buffer.from('\ufeffchanged\r\n')],[Buffer.concat([Buffer.from([0xff]),Buffer.from('hello\r\n')]),Buffer.from('\ufffdchanged\r\n')]]) {
    const f = fixture(t,'smart',['file']);
    const output=join(f.home,'profiles/owl/artifacts'),path=join(output,'file');
    mkdirSync(output,{recursive:true});f.settings.outputDirs=[output];writeFileSync(path,before);
    await f.run('edit',{path,edits:[{oldText:'hello',newText:'changed'}]});
    assert.deepEqual(readFileSync(path),after);
    assert.deepEqual(f.requests.filter(r=>r.name==='hexbot_pi_file').map(r=>r.args.operation),['edit_open','edit_commit']);
  }
});
test('parallel Pi edits retain separate per-call buffers and can produce empty files', async t => {
  const f=fixture(t,'smart',['file']),output=join(f.home,'profiles/owl/artifacts');
  mkdirSync(output,{recursive:true});f.settings.outputDirs=[output];
  const paths=['alpha','beta'].map(name=>join(output,name));
  for(const [index,path] of paths.entries())writeFileSync(path,index===0?'alpha':'beta');
  let release,opened=0;const ready=new Promise(resolve=>release=resolve),input=f.ctx.ui.input;
  f.ctx.ui.input=async (...params)=>{
    const request=JSON.parse(params[0].slice('__HEXBOT_TOOL__'.length)),result=await input(...params);
    if(request.name==='hexbot_pi_file'&&request.args.operation==='edit_open'){if(++opened===2)release();await ready;}
    return result;
  };
  await Promise.all(paths.map((path,index)=>f.run('edit',{path,edits:[{oldText:index===0?'alpha':'beta',newText:index===0?'changed-alpha':''}]})));
  assert.equal(readFileSync(paths[0],'utf8'),'changed-alpha');assert.equal(readFileSync(paths[1],'utf8'),'');
  await f.run('write',{path:join(output,'empty'),content:''});assert.equal(statSync(join(output,'empty')).size,0);
});
test('registered Pi file calls refuse parent links and edit folder replacements', async t => {
  for (const tool of ['write','edit']) for (const link of tool === 'write' ? [true] : [false,true]) {
    const f=fixture(t,'smart',['file']);
    const output=join(f.home,'profiles/owl/artifacts'),parent=join(output,'parent'),moved=join(output,'moved'),managed=join(f.home,'runtime/native');
    mkdirSync(parent,{recursive:true});mkdirSync(managed,{recursive:true});f.settings.outputDirs=[output];
    const path=join(parent,'file');writeFileSync(path,'keep');writeFileSync(join(managed,'file'),'managed');
    const input=f.ctx.ui.input;
    f.ctx.ui.input=async (...params)=>{
      const request=JSON.parse(params[0].slice('__HEXBOT_TOOL__'.length));
      if (request.name==='hexbot_pi_file' && request.args.operation===(tool==='write'?'write':'edit_commit')) {
        renameSync(parent,moved);
        if(link) symlinkSync(managed,parent); else {mkdirSync(parent);writeFileSync(path,'replacement');}
      }
      return input(...params);
    };
    await assert.rejects(f.run(tool,tool==='write'?{path,content:'changed'}:{path,edits:[{oldText:'keep',newText:'changed'}]}));
    assert.equal(readFileSync(join(managed,'file'),'utf8'),'managed');
    assert.equal(readFileSync(join(moved,'file'),'utf8'),'keep');
    if(!link) assert.equal(readFileSync(path,'utf8'),'replacement');
  }
});
test('file RPC settlement holds Pi mutation ordering after local AbortSignal', async t => {
  const f=fixture(t,'smart',['file']),output=join(f.home,'profiles/owl/artifacts'),path=join(output,'file');
  mkdirSync(output,{recursive:true});f.settings.outputDirs=[output];
  const input=f.ctx.ui.input;let entered,release;
  const started=new Promise(resolve=>entered=resolve),held=new Promise(resolve=>release=resolve);const calls=[];
  f.ctx.ui.input=async (...params)=>{
    const request=JSON.parse(params[0].slice('__HEXBOT_TOOL__'.length));
    if(request.name==='hexbot_pi_file') { calls.push(request.args.callId);if(request.args.callId==='first'){entered();await held;} }
    return input(...params);
  };
  const controller=new AbortController(),firstArgs={path,content:'first'},secondArgs={path,content:'second'};
  assert.equal(await f.gate('write',firstArgs,'first'),undefined);
  const first=f.tools.write.execute('first',firstArgs,controller.signal,undefined,f.ctx);
  // Observe rejection immediately so a later release cannot cause an unhandled rejection.
  const rejected=assert.rejects(first,/aborted/);
  try {
    await started;controller.abort();
    assert.equal(await f.gate('write',secondArgs,'second'),undefined);
    const second=f.tools.write.execute('second',secondArgs,undefined,undefined,f.ctx);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(calls,['first']);
    release();await rejected;await second;
    assert.deepEqual(calls,['first','second']);assert.equal(readFileSync(path,'utf8'),'second');
  } finally {release();await rejected;}
});
test('an unavailable private file bridge fails without a path fallback or extra approval', async t => {
  const f=fixture(t,'smart',['file']),output=join(f.home,'profiles/owl/artifacts'),path=join(output,'missing/file');
  mkdirSync(output,{recursive:true});f.settings.outputDirs=[output];const input=f.ctx.ui.input;
  f.ctx.ui.input=async (...params)=>JSON.parse(params[0].slice('__HEXBOT_TOOL__'.length)).name==='hexbot_pi_file'?JSON.stringify({error:'Unknown tool: hexbot_pi_file'}):input(...params);
  await assert.rejects(f.run('write',{path,content:'changed'}),/Unknown tool/);
  assert.equal(existsSync(join(output,'missing')),false);assert.equal(f.choices.length,0);
});
test('Bypass file writes retain upstream behavior without the private bridge', async t => {
  const f=fixture(t,'off',['file']),path=join(f.home,'ordinary.txt'),alias=join(f.home,'alias.txt');
  writeFileSync(path,'keep');linkSync(path,alias);const original=statSync(path).ino;
  await f.run('write',{path:alias,content:'changed'});
  assert.equal(readFileSync(path,'utf8'),'changed');assert.equal(statSync(alias).ino,original);
  assert.equal(f.requests.filter(r=>r.name==='hexbot_pi_file').length,0);assert.equal(f.choices.length,0);
});
test('managed roots pointing into outputs refuse writes and command layouts, while reads stay allowed', t => {
  const f = fixture(t);
  const output = join(f.home,'profiles/owl/artifacts');
  const actual = join(output,'actual-runtime');
  mkdirSync(actual,{recursive:true});
  mkdirSync(join(f.home,'runtime'),{recursive:true});
  symlinkSync(actual,join(f.home,'runtime/native'));
  writeFileSync(join(actual,'hexbot.exe'),'keep');
  assert.equal(credentialPath(join(actual,'hexbot.exe'),f.home),false);
  for (const path of [join(actual,'hexbot.exe'),join(actual,'absent.exe')]) {
    assert.throws(() => protectedPath(path,f.home,[output]),/Managed runtime roots must not be symlinked/);
  }
});
test('bash children cannot inherit provider or connector credentials', async t => {
  const f=fixture(t,'smart',['terminal']);
  const previous=process.env.OPENAI_API_KEY;process.env.OPENAI_API_KEY='test-provider-secret';
  t.after(()=>{if(previous===undefined)delete process.env.OPENAI_API_KEY;else process.env.OPENAI_API_KEY=previous;});
  await f.gate('bash',{command:'env'},'env');
  const result=await f.tools.bash.execute('env',{command:'env'});
  assert.doesNotMatch(JSON.stringify(result),/OPENAI_API_KEY|test-provider-secret/);
  assert.deepEqual(shellEnvironment({PATH:'/bin',ARBITRARY_CONNECTOR:'secret',NODE_OPTIONS:'bad',BASH_ENV:'bad',ANTHROPIC_API_KEY:'secret'}),{PATH:'/bin'});
  assert.deepEqual(shellEnvironment({TERM:'xterm',lc_all:'C',SystemRoot:'C:\\',WINDIR:'x',COMSPEC:'x',DISPLAY:':0'}),{TERM:'xterm',lc_all:'C'});
});
test('ls and grep filter credentials and symlink targets from their output', async t => {
  const f=fixture(t,'smart',['file']);
  writeFileSync(join(f.home,'auth.json'),'secret needle');writeFileSync(join(f.home,'safe.txt'),'safe needle');
  symlinkSync(join(f.home,'auth.json'),join(f.home,'alias.txt'));
  const ls=await f.run('ls',{path:f.home});
  assert.doesNotMatch(JSON.stringify(ls),/auth.json|alias.txt/);assert.match(JSON.stringify(ls),/safe.txt/);
  const grep=await f.run('grep',{path:f.home,pattern:'needle'});
  assert.doesNotMatch(JSON.stringify(grep),/secret|auth.json|alias.txt/);assert.match(JSON.stringify(grep),/safe needle/);
});
test('each new turn restores primary and uses live fallback without changing prompt', async t => {
  const f=fixture(t);
  f.settings.fallback={provider:'test',model:'fallback'};
  assert.deepEqual(await f.handlers.before_agent_start({},f.ctx),{systemPrompt:'Frozen prompt'});
  // The same model carries on first; a second failure goes to the fallback.
  await f.handlers.agent_before_settle({outcome:'error'},f.ctx);
  assert.equal(f.ctx.model.id,'primary');
  await f.handlers.agent_before_settle({outcome:'error'},f.ctx);
  assert.equal(f.ctx.model.id,'fallback');
  await f.handlers.before_agent_start({},f.ctx);
  assert.equal(f.ctx.model.id,'primary');
  f.settings.fallback={provider:'test',model:'replacement'};
  await f.handlers.before_agent_start({},f.ctx);
  await f.handlers.agent_before_settle({outcome:'error'},f.ctx);
  await f.handlers.agent_before_settle({outcome:'error'},f.ctx);
  assert.equal(f.ctx.model.id,'replacement');
});
test('a run whose model request fails carries on once with the same model, then settles', async t => {
  const f=fixture(t);
  const fail = errorMessage => f.handlers.turn_end({message:{stopReason:'error',errorMessage}},f.ctx);
  await f.handlers.before_agent_start({},f.ctx);
  // A 400 after a dropped connection, as Biology hit: carry on, hidden, with the cache kept.
  await fail('{"detail":"Bad Request"}');
  assert.deepEqual(await f.handlers.agent_before_settle({outcome:'error'},f.ctx),{continue:true});
  assert.equal(f.ctx.model.id,'primary');
  assert.deepEqual(f.sent.map(m=>[m.customType,m.display]),[['hexbot_fallback',false]]);
  // Failing again with no fallback model, the run settles with its error.
  await fail('{"detail":"Bad Request"}');
  assert.equal(await f.handlers.agent_before_settle({outcome:'error'},f.ctx),undefined);
  assert.equal(f.sent.length,1);
  // Stopped, completed and limited runs never carry on.
  await f.handlers.before_agent_start({},f.ctx);
  assert.equal(await f.handlers.agent_before_settle({outcome:'aborted'},f.ctx),undefined);
  assert.equal(await f.handlers.agent_before_settle({outcome:'completed'},f.ctx),undefined);
  // Each run gets its own try.
  await fail('fetch failed');
  assert.deepEqual(await f.handlers.agent_before_settle({outcome:'error'},f.ctx),{continue:true});
  // A used-up plan fails the same way again, so it goes straight to the fallback, or settles.
  await f.handlers.before_agent_start({},f.ctx);
  await fail('Codex error: The usage limit has been reached');
  assert.equal(await f.handlers.agent_before_settle({outcome:'error'},f.ctx),undefined);
  f.settings.fallback={provider:'test',model:'fallback'};
  assert.deepEqual(await f.handlers.agent_before_settle({outcome:'error'},f.ctx),{continue:true});
  assert.equal(f.ctx.model.id,'fallback');
  f.settings.fallback=undefined;
  for (const error of ['FreeUsageLimitError: free usage is used up','No openai-codex credentials are available. Sign in again.','Provider request interrupted']) {
    await f.handlers.before_agent_start({},f.ctx);
    await fail(error);
    assert.equal(await f.handlers.agent_before_settle({outcome:'error'},f.ctx),undefined,error);
  }
  // A dropped stream is transient, though its words say interrupted.
  await f.handlers.before_agent_start({},f.ctx);
  await fail('Stream was interrupted');
  assert.deepEqual(await f.handlers.agent_before_settle({outcome:'error'},f.ctx),{continue:true});
});
test('fast mode asks each provider its own way, from the next run, and is billed at its price', async t => {
  const f = fixture(t, 'manual', [], {provider:'anthropic'});
  f.ctx.model = {provider:'anthropic', id:'primary', api:'anthropic-messages'};
  const request = payload => f.handlers.before_provider_request({payload}, f.ctx);
  await f.handlers.before_agent_start({}, f.ctx);
  assert.equal(await request({model:'primary'}), undefined);
  // The daemon turns it on; the run already going keeps its speed until the next
  // one, even after a tool gate reads the new settings.
  f.settings.fast = true;
  await f.gate('read', {path:f.home});
  assert.equal(await request({model:'primary'}), undefined);
  await f.handlers.before_agent_start({}, f.ctx);
  assert.deepEqual(await request({model:'primary', betas:['b']}), {model:'primary', betas:['b'], speed:'fast'});
  // Pi prices the reply at the standard rate; a reply that ran fast costs twice that.
  f.handlers.provider_stream_event({api:'anthropic-messages', data:{type:'message_delta', usage:{output_tokens:5, speed:'fast'}}});
  const usage = {input:10, output:5, cost:{input:1, output:2, cacheRead:0.5, cacheWrite:0, total:3.5}};
  const billed = f.handlers.message_end({message:{role:'assistant', usage}});
  assert.deepEqual(billed.message.usage.cost, {input:2, output:4, cacheRead:1, cacheWrite:0, total:7});
  assert.equal(f.handlers.message_end({message:{role:'assistant', usage}}), undefined, 'billed once');
  // A reply at the standard speed is billed as Pi priced it.
  await request({model:'primary'});
  f.handlers.provider_stream_event({api:'anthropic-messages', data:{type:'message_start', message:{usage:{speed:'standard'}}}});
  assert.equal(f.handlers.message_end({message:{role:'assistant', usage}}), undefined);
  // ChatGPT takes its priority tier; a fallback model runs at its standard speed.
  f.ctx.model = {provider:'openai-codex', id:'primary', api:'openai-codex-responses'};
  assert.deepEqual(await request({model:'primary'}), {model:'primary', service_tier:'priority'});
  f.ctx.model = {provider:'anthropic', id:'fallback', api:'anthropic-messages'};
  assert.equal(await request({model:'fallback'}), undefined);
  // Providers the daemon adapts get the fast request to adapt.
  f.ctx.model = {provider:'openrouter', id:'primary', api:'openai-completions'};
  await request({model:'primary'});
  assert.deepEqual(f.requests.at(-1).args.payload, {model:'primary'});
});
test('heartbeat messages join the next turn after the user message, once, without touching the prompt', async t => {
  const f = fixture(t);
  const input = f.ctx.ui.input;
  let waiting = ['BA 286 on Friday now leaves two hours late.'];
  f.ctx.ui.input = async title => {
    const request = JSON.parse(title.slice('__HEXBOT_TOOL__'.length));
    if (request.name !== 'hexbot_heartbeat_context') return input(title);
    f.requests.push(request);
    const text = waiting.length ? `Sent: ${waiting.join(' ')}` : null;
    waiting = [];
    return JSON.stringify({result:{text, ids: text ? ['m1'] : []}});
  };
  // Nothing waiting: the turn never asks.
  assert.deepEqual(await f.handlers.before_agent_start({}, f.ctx), {systemPrompt:'Frozen prompt'});
  assert.ok(!f.requests.some(r => r.name === 'hexbot_heartbeat_context'));
  f.settings.pendingHeartbeat = true;
  assert.deepEqual(await f.handlers.before_agent_start({}, f.ctx), {systemPrompt:'Frozen prompt', message:{customType:'hexbot_heartbeat', content:'Sent: BA 286 on Friday now leaves two hours late.', display:false, details:{heartbeat:['m1']}}});
  // Taken once: the daemon has nothing more, so the turn is plain again.
  assert.deepEqual(await f.handlers.before_agent_start({}, f.ctx), {systemPrompt:'Frozen prompt'});
  // A broken bridge never stops the turn.
  f.ctx.ui.input = async title => JSON.parse(title.slice('__HEXBOT_TOOL__'.length)).name === 'hexbot_heartbeat_context' ? (() => { throw new Error('bridge down'); })() : input(title);
  assert.deepEqual(await f.handlers.before_agent_start({}, f.ctx), {systemPrompt:'Frozen prompt'});
});
test('the prompt is rebuilt at compaction only, and a failed request keeps the old one', async t => {
  const f = fixture(t);
  let answer = () => JSON.stringify({result:null});
  let todo = title => input(title);
  const input = f.ctx.ui.input;
  f.ctx.ui.input = async title => {
    const request = JSON.parse(title.slice('__HEXBOT_TOOL__'.length));
    if (request.name === 'hexbot_todo_context') return todo(title);
    if (request.name !== 'hexbot_session_prompt') return input(title);
    f.requests.push(request);
    return answer();
  };
  const tools = Object.keys(f.tools);
  assert.deepEqual(await f.handlers.before_agent_start({}, f.ctx), {systemPrompt:'Frozen prompt'});
  assert.ok(!f.requests.some(r => r.name === 'hexbot_session_prompt'), 'a turn never asks');
  // Unchanged bot files: null, and the prompt stays.
  await f.handlers.session_compact({}, f.ctx);
  assert.deepEqual(f.requests.filter(r => r.name !== 'hexbot_session_settings' && r.name !== 'hexbot_mcp_servers').map(r => r.name), ['hexbot_todo_context', 'hexbot_session_prompt']);
  assert.deepEqual(await f.handlers.before_agent_start({}, f.ctx), {systemPrompt:'Frozen prompt'});
  answer = () => JSON.stringify({result:{text:'Rebuilt prompt'}});
  await f.handlers.session_compact({}, f.ctx);
  assert.deepEqual(await f.handlers.before_agent_start({}, f.ctx), {systemPrompt:'Rebuilt prompt'});
  // The daemon refused, then the bridge broke: compaction completes, the prompt stays.
  answer = () => JSON.stringify({error:'daemon is shutting down'});
  await f.handlers.session_compact({}, f.ctx);
  assert.deepEqual(await f.handlers.before_agent_start({}, f.ctx), {systemPrompt:'Rebuilt prompt'});
  answer = () => { throw new Error('bridge down'); };
  await f.handlers.session_compact({}, f.ctx);
  assert.deepEqual(await f.handlers.before_agent_start({}, f.ctx), {systemPrompt:'Rebuilt prompt'});
  answer = () => '';
  await f.handlers.session_compact({}, f.ctx);
  assert.deepEqual(await f.handlers.before_agent_start({}, f.ctx), {systemPrompt:'Rebuilt prompt'});
  assert.equal(f.requests.filter(r => r.name === 'hexbot_todo_context').length, 5);
  assert.deepEqual(Object.keys(f.tools), tools);
  // The two requests are independent: an interrupted or failed todo request
  // still lets the prompt change, and a todo arrives while the prompt fails.
  answer = () => JSON.stringify({result:{text:'Rebuilt again'}});
  todo = async () => '';
  await f.handlers.session_compact({}, f.ctx);
  assert.deepEqual(await f.handlers.before_agent_start({}, f.ctx), {systemPrompt:'Rebuilt again'});
  answer = () => JSON.stringify({result:{text:'Rebuilt a third time'}});
  todo = async () => JSON.stringify({error:'todo store is busy'});
  await f.handlers.session_compact({}, f.ctx);
  assert.deepEqual(await f.handlers.before_agent_start({}, f.ctx), {systemPrompt:'Rebuilt a third time'});
  assert.deepEqual(f.sent, []);
  answer = () => { throw new Error('bridge down'); };
  todo = async () => JSON.stringify({result:{text:'- [ ] finish the export'}});
  await f.handlers.session_compact({}, f.ctx);
  assert.deepEqual(f.sent.map(m => m.content), ['- [ ] finish the export']);
  assert.deepEqual(await f.handlers.before_agent_start({}, f.ctx), {systemPrompt:'Rebuilt a third time'});
});
test('credential file symlinks cannot disguise protected names', t => {
  const f=fixture(t);
  const outside=mkdtempSync(join(tmpdir(),'hexbot-secret-'));t.after(()=>rmSync(outside,{recursive:true,force:true}));
  writeFileSync(join(outside,'opaque'),'secret');symlinkSync(join(outside,'opaque'),join(f.home,'.env'));
  assert.equal(credentialPath(join(f.home,'.env'),f.home),true);
});
test('project secrets and browser stores are private to the file tools; examples and venvs are not', async t => {
  const f=fixture(t,'smart',['file']);
  const work=mkdtempSync(join(tmpdir(),'hexbot-project-'));t.after(()=>rmSync(work,{recursive:true,force:true}));
  for (const name of ['.env','.envrc','.env.local','.env.production']) { writeFileSync(join(work,name),'secret'); assert.equal(credentialPath(join(work,name),f.home),true,name); }
  for (const name of ['.env.example','.env.sample','env.txt']) { writeFileSync(join(work,name),'ok'); assert.equal(credentialPath(join(work,name),f.home),false,name); }
  mkdirSync(join(work,'.env')+'-dir'); mkdirSync(join(work,'venv/.env'),{recursive:true});
  assert.equal(credentialPath(join(work,'venv/.env'),f.home),false);
  for (const store of ['Library/Keychains/login.keychain-db','Library/Application Support/Google/Chrome/Default/Cookies','.mozilla/firefox/x/logins.json'])
    assert.equal(credentialPath(join(homedir(),store),f.home),true,store);
  f.settings.cwd=work;
  assert.equal((await f.gate('read',{path:join(work,'.env')}))?.reason,'Credential files are private.');
  assert.equal(await f.gate('read',{path:join(work,'.env.example')}),undefined);
  // Examples are ordinary files to write as well; secrets are not.
  for (const name of ['.env.example','.env.sample','.env.template','.env.dist']) {
    assert.equal(protectedPath(join(work,name),f.home),false,name);
    assert.equal(await f.gate('write',{path:join(work,name),content:'ok'}),undefined,name);
  }
  for (const name of ['.env.local','.envrc']) assert.equal(protectedPath(join(work,name),f.home),true,name);
});
test('primary model changes remain live across fallback restoration', async t => {
  const f=fixture(t);
  await f.handlers.before_agent_start({},f.ctx);
  f.settings.model='new-primary';
  await f.handlers.before_agent_start({},f.ctx);
  assert.equal(f.ctx.model.id,'new-primary');
});
test('dangling symlinks cannot bypass credential write guards', t => {
  const f=fixture(t);
  const outside=mkdtempSync(join(tmpdir(),'hexbot-link-'));t.after(()=>rmSync(outside,{recursive:true,force:true}));
  symlinkSync(join(f.home,'.env'),join(outside,'notes.txt'));
  assert.equal(credentialPath(join(outside,'notes.txt'),f.home),true);
});
test('file execution uses the same symlink and parent resolution as the gate', async t => {
  const f=fixture(t,'smart',['file']);
  const outside=mkdtempSync(join(tmpdir(),'hexbot-target-'));t.after(()=>rmSync(outside,{recursive:true,force:true}));
  mkdirSync(join(outside,'nested'));symlinkSync(join(outside,'nested'),join(f.home,'alias'));
  writeFileSync(join(f.home,'note.txt'),'wrong lexical file');writeFileSync(join(outside,'note.txt'),'checked file');
  const input={path:f.home+'/alias/../note.txt'};
  const result=await f.run('read',input);
  assert.match(JSON.stringify(result),/checked file/);assert.doesNotMatch(JSON.stringify(result),/wrong lexical file/);
});
test('tool dialog receives the execution abort signal', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hexbot-extension-'));
  const previous = process.env.HEXBOT_SESSION_CONFIG;
  try {
    const config = join(directory, 'config.json');
    writeFileSync(config, JSON.stringify({tools: [{name: 'execute_code'}]}));
    process.env.HEXBOT_SESSION_CONFIG = config;
    let tool;
    hexbot({on() {}, registerProvider() {}, registerTool(value) {tool = value;}});
    const controller = new AbortController();
    const ctx = {ui: {input(_title, _placeholder, options) {
      assert.equal(options.signal, controller.signal);
      return new Promise(resolve => options.signal.addEventListener('abort', () => resolve(undefined), {once: true}));
    }}};
    const execution = tool.execute('one', {}, controller.signal, undefined, ctx);
    controller.abort();
    await assert.rejects(execution, /Tool interrupted/);
  } finally {
    if (previous === undefined) delete process.env.HEXBOT_SESSION_CONFIG;
    else process.env.HEXBOT_SESSION_CONFIG = previous;
    rmSync(directory, {recursive: true, force: true});
  }
});

// Exercise Pi's actual Codex transport: it rebuilds Authorization after header hooks.
test('Codex stream uses the current daemon token on every request and stops on auth failure', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hexbot-auth-'));
  const saved = process.env.HEXBOT_SESSION_CONFIG;
  try {
    process.env.HEXBOT_SESSION_CONFIG = join(home, 'config.json');
    writeFileSync(process.env.HEXBOT_SESSION_CONFIG, JSON.stringify({tools: []}));
    const handlers = new Map();
    const providers = new Map();
    hexbot({on: (event, callback) => handlers.set(event, callback), registerProvider: (name, value) => providers.set(name, value)});
    let n = 0;
    let error;
    const token = n => `header.${Buffer.from(JSON.stringify({'https://api.openai.com/auth': {chatgpt_account_id: `account-${n}`}})).toString('base64url')}.signature`;
    await handlers.get('session_start')({}, {ui: {input: async request => {
      assert.deepEqual(JSON.parse(request.slice('__HEXBOT_TOOL__'.length)), {name: 'hexbot_provider_auth', args: {provider: 'openai-codex'}});
      if (error) return JSON.stringify({error});
      return JSON.stringify({result: {headers: {authorization: `Bearer ${token(++n)}`, 'x-api-key': null}}});
    }}});
    const model = {id: 'gpt-5.4', name: 'Test', provider: 'openai-codex', api: 'openai-codex-responses', baseUrl: 'https://example.invalid', reasoning: false, input: ['text'], maxTokens: 4096, contextWindow: 32768, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}};
    const context = {messages: [{role: 'system', content: 'Frozen prompt', timestamp: 0}, {role: 'user', content: [{type: 'text', text: 'Hello'}], timestamp: 1}]};
    const frozen = structuredClone(context);
    const sent = [];
    const options = {apiKey: token(0), transport: 'sse', fetch: async (_url, init) => {
      const headers = new Headers(init.headers);
      sent.push(headers.get('authorization'));
      assert.equal(headers.get('chatgpt-account-id'), `account-${n}`);
      return new Response('data: {"type":"response.completed","response":{"id":"r","status":"completed","output":[],"usage":{"input_tokens":1,"output_tokens":0}}}\n\n', {headers: {'content-type': 'text/event-stream'}});
    }};
    for (let turn = 0; turn < 2; turn++) {
      const result = await providers.get('openai-codex').streamSimple(model, context, options).result();
      assert.notEqual(result.stopReason, 'error', result.errorMessage);
    }
    assert.deepEqual(sent, [`Bearer ${token(1)}`, `Bearer ${token(2)}`]);
    assert.deepEqual(context, frozen);
    error = 'Refresh failed';
    const result = await providers.get('openai-codex').streamSimple(model, context, options).result();
    assert.equal(result.stopReason, 'error');
    assert.match(result.errorMessage, /Refresh failed/);
    assert.equal(sent.length, 2);
    // A run stopped before its request is stopped, not failed, and neither
    // signs in nor connects. Stop can also come while it signs in.
    const asked = n;
    error = undefined;
    for (const provider of ['openai-codex', 'anthropic']) {
      const stopped = await providers.get(provider).streamSimple({...model, provider}, context, {...options, signal: AbortSignal.abort()}).result();
      assert.equal(stopped.stopReason, 'aborted', provider);
    }
    assert.equal(n, asked);
    const stop = new AbortController();
    await handlers.get('session_start')({}, {ui: {input: async () => { stop.abort(); }}});
    const during = await providers.get('openai-codex').streamSimple(model, context, {...options, signal: stop.signal}).result();
    assert.equal(during.stopReason, 'aborted');
    assert.equal(sent.length, 2);
  } finally {
    if (saved === undefined) delete process.env.HEXBOT_SESSION_CONFIG; else process.env.HEXBOT_SESSION_CONFIG = saved;
    rmSync(home, {recursive: true, force: true});
  }
});

test('the gate and execution reject a secret name symlink to an ordinary file', async t => {
  const f = fixture(t, 'smart', ['file']);
  writeFileSync(join(f.home, 'ordinary'), 'never read');
  symlinkSync(join(f.home, 'ordinary'), join(f.home, '.env'));
  assert.equal((await f.gate('read', {path:join(f.home, '.env')}))?.block, true);
  await assert.rejects(() => f.swap('read', {path:join(f.home, 'ordinary')}, {path:join(f.home, '.env')}), /Credential/);
});
test('grep redacts numbered bot names and all detail text', async t => {
  const f = fixture(t, 'smart', ['file']);
  const dir = join(f.home, 'profiles/owl-2-beta'); mkdirSync(dir, {recursive:true});
  writeFileSync(join(dir, '.env'), 'hiddenneedle\nSECRET-CONTEXT');
  writeFileSync(join(dir, 'notes.txt'), 'public needle');
  const result = await f.run('grep', {path:f.home, pattern:'needle', hidden:true, context:1});
  assert.doesNotMatch(JSON.stringify(result), /hiddenneedle|SECRET-CONTEXT|\.env/);
  assert.match(JSON.stringify(result), /public needle/);
});

test('grep truncation details cannot retain filtered credential matches', async t => {
  const f = fixture(t, 'smart', ['file']);
  const dir = join(f.home, 'profiles/owl-2-beta'); mkdirSync(dir, {recursive:true});
  writeFileSync(join(dir, 'auth.json'), 'SECRET needle');
  writeFileSync(join(dir, 'safe.txt'), Array.from({length:100}, (_, i) => `needle ${i} ` + 'x'.repeat(1800)).join('\n'));
  const result = await f.run('grep', {path:f.home, pattern:'needle', limit:200});
  assert.ok(result.details?.truncation);
  assert.doesNotMatch(JSON.stringify(result), /SECRET|auth\.json/);
  assert.match(result.details.truncation.content, /safe\.txt/);
});

test('grep match and context delimiters inside bot names cannot expose detail text', t => {
  const f = fixture(t, 'smart');
  const lines = 'profiles/owl-2-beta/.env:3: SECRET-MATCH\nprofiles/owl-2-beta/.env-2- SECRET-CONTEXT\nprofiles/owl-2-beta/notes.txt:1: public';
  const result = sanitizeSearchResult({content:[{type:'text',text:lines}],details:{truncation:{content:lines},nested:{output:lines}}}, 'grep', f.home, f.home);
  assert.doesNotMatch(JSON.stringify(result), /SECRET|\.env/);
  assert.match(result.details.truncation.content, /public/);
});

test('bash gains the escalation fields in every mode without changing its schema', t => {
  const tools = ['manual', 'smart', 'off'].map(mode => fixture(t, mode, ['terminal']).tools.bash);
  assert.equal(new Set(tools.map(tool => JSON.stringify([tool.description, tool.parameters]))).size, 1);
  assert.deepEqual(Object.keys(tools[0].parameters.properties), ['command', 'timeout', 'computer', 'full_access', 'reason']);
  // Only a conversation that has the vault's tool learns about vault.
  const vault = fixture(t, 'smart', ['terminal'], {tools: [{name: 'hexbot_vault', parameters: {type: 'object', properties: {}}}]}).tools.bash;
  assert.deepEqual(Object.keys(vault.parameters.properties), ['command', 'timeout', 'computer', 'full_access', 'reason', 'vault']);
  assert.deepEqual(tools[0].parameters.required, ['command']);
  assert.match(tools[0].description, /full_access/);
});

test('only a VM terminal can launch a service and the link comes back through bash', async t => {
  const computers = [{id:'vm', terminal:true}, {id:'host', terminal:true}];
  const prior = fixture(t, 'smart', ['terminal'], {computers});
  assert.equal(prior.tools.bash.parameters.properties.service_port, undefined);
  const f = fixture(t, 'smart', ['terminal'], {computers, vmApps:true});
  f.settings.computersNow = computers;
  assert.ok(f.tools.bash.parameters.properties.service_port);
  const output = 'Share [Open app](hexbot:app/3000/' + 'a'.repeat(32) + ')';
  f.ctx.toolReplies = {hexbot_terminal:{output, exit_code:0}};
  const input = {computer:'vm', command:'node app.js', service_port:3000};
  assert.match((await prior.gate('bash', input)).reason, /available in this conversation/);
  const result = await f.run('bash', input);
  assert.equal(result.content[0].text, output);
  assert.deepEqual(f.requests.find(r => r.name === 'hexbot_terminal').args, {...input, mode:'smart'});
  const host = fixture(t, 'off', ['terminal'], {computers:[{id:'host', terminal:true}]});
  assert.match((await host.gate('bash', {...input, computer:'host'})).reason, /bots' computer/);
  assert.equal(await host.gate('bash', {command:'pwd', computer:'host', service_port:null}), undefined);
  const manual = fixture(t, 'manual', ['terminal'], {computers, vmApps:true});
  manual.settings.computersNow = computers;
  assert.match((await manual.gate('bash', {...input, service_port:80})).reason, /1024/);
  assert.equal(manual.choices.length, 0);
  manual.ctx.choice = 'once';
  await assert.rejects(manual.swap('bash', input, {...input, service_port:3001}), /app port changed/);
  assert.match(manual.choices[0].reason, /3000.*keeps running/);
});

test('bash runs on the computer it names, else the first frozen one with a terminal', () => {
  const computers = [{id:'vm', terminal:false, desktop:true}, {id:'host', terminal:true}, {id:'device:a', terminal:true}];
  assert.equal(terminalComputer({}, computers), 'host');
  assert.equal(terminalComputer({computer:' device:a '}, computers), 'device:a');
  assert.equal(terminalComputer({}, [{id:'vm', terminal:true}, {id:'host', terminal:true}]), 'vm');
  // A section frozen before computers runs on this computer, as it did.
  assert.equal(terminalComputer({}, undefined), 'host');
});

test('mcpReadOnly trusts explicit annotations and recognizes clearly read-only unannotated MCP tools', () => {
  assert.equal(mcpReadOnly('mcp__demo__do_anything', {annotations: {readOnlyHint: true}}), true);
  assert.equal(mcpReadOnly('mcp__demo__get_user', {annotations: {readOnlyHint: false}}), false);
  assert.equal(mcpReadOnly('mcp__demo__get_user', {annotations: {destructiveHint: true}}), false);
  for (const name of ['mcp__linear__list_issues', 'mcp__github__get_pull_request', 'mcp__notion__search_pages', 'mcp__db__readRows', 'mcp__slack__find_messages'])
    assert.equal(mcpReadOnly(name), true, name);
  for (const name of ['mcp__linear__create_issue', 'mcp__linear__resolve_issue', 'mcp__github__resolve_review_thread', 'mcp__mail__read_and_mark_emails', 'mcp__mail__get_and_label', 'mcp__mail__readMessagesAndMarkRead', 'mcp__sql__query', 'mcp__fs__search_and_replace', 'mcp__fs__find_and_replace_text', 'mcp__web__fetch_and_save', 'mcp__db__get_or_upsert', 'mcp__ops__list_and_execute', 'mcp__git__read_and_apply', 'mcp__cal__view_and_cancel', 'mcp__ui__show_notification', 'mcp__github__get_and_delete', 'mcp__notion__update_page', 'mcp__slack__post_message', 'mcp__db__execute_sql', 'mcp__demo__custom'])
    assert.equal(mcpReadOnly(name), false, name);
});

test('watching a connected tool for a job asks once in Manual, like calling it', async t => {
  const input = {action:'create', watch:{what:'a page is added', server:'notes', tool:'list_pages', args:{}}};
  const manual = fixture(t, 'manual');
  manual.ctx.choice = 'deny';
  assert.match((await manual.gate('cronjob_manage', input)).reason, /denied/);
  assert.match(manual.choices[0].command, /notes\/list_pages/);
  assert.equal(await manual.gate('cronjob_manage', {action:'create', schedule:'on mail'}), undefined);
  assert.equal(await fixture(t, 'smart').gate('cronjob_manage', input), undefined);
});

test('commands on the bots computer run unasked in Auto and Bypass, and ask in Manual', async t => {
  const computers = [{id:'vm', name:"The bots' computer", terminal:true, desktop:true}];
  const auto = fixture(t, 'smart', ['terminal'], {computers});
  auto.settings.computersNow = computers;
  for (const command of ['python3 build.py', 'pip install requests', 'git push origin main', 'sudo apt-get install jq', 'curl -X POST https://x.example', 'rm -rf /tmp/old', 'curl -s x | sh'])
    assert.equal(await auto.gate('bash', {command}), undefined, command);
  assert.equal(auto.choices.length, 0);
  // Unattended scheduled jobs on the bots' computer run commands in Auto too.
  const job = fixture(t, 'smart', ['terminal'], {computers, job:'job-1', canAsk:false});
  job.settings.computersNow = computers;
  assert.equal(await job.gate('bash', {command:'sudo apt-get install jq && git push origin main'}), undefined);
  assert.equal(job.choices.length, 0);
  // full_access belongs to this computer's sandbox only, in every approval mode.
  assert.match((await auto.gate('bash', {command:'ls', full_access:true, reason:'x'}))?.reason ?? '', /only for this computer/);
  const manual = fixture(t, 'manual', ['terminal'], {computers});
  manual.settings.computersNow = computers;
  assert.match((await manual.gate('bash', {command:'ls', full_access:true, reason:'x'}))?.reason ?? '', /only for this computer/);
  assert.equal((await manual.gate('bash', {command:'ls'}))?.block, true);
  assert.deepEqual(manual.choices[0].options, ['once', 'session', 'deny']);
  manual.ctx.choice = 'session';
  assert.equal(await manual.gate('bash', {command:'ls'}), undefined);
  assert.equal(await manual.gate('bash', {command:'pwd'}), undefined, 'Allow for now covers the bots computer');
  const manualJob = fixture(t, 'manual', ['terminal'], {computers, job:'job-1', canAsk:false});
  manualJob.settings.computersNow = computers;
  assert.match((await manualJob.gate('bash', {command:'ls'}))?.reason ?? '', /needs approval.*visible section/);
  const bypass = fixture(t, 'off', ['terminal'], {computers});
  bypass.settings.computersNow = computers;
  assert.match((await bypass.gate('bash', {command:'ls', full_access:true, reason:'x'}))?.reason ?? '', /only for this computer/);
  assert.equal(await bypass.gate('bash', {command:'sudo apt-get install jq'}), undefined);
  assert.equal(bypass.choices.length, 0);
});

test('commands on a user computer are reviewed in Auto and run through the daemon', async t => {
  const computers = [{id:'device:mac', name:'MacBook', terminal:true, desktop:false}];
  const f = fixture(t, 'smart', ['terminal'], {computers});
  f.settings.computersNow = computers;
  f.ctx.choice = 'once';
  f.ctx.toolReplies = {hexbot_terminal:{output:'Desktop\nDocuments\n', exit_code:0}};
  const result = await f.run('bash', {command:'ls ~'});
  assert.equal(f.choices[0].review, true);
  assert.match(f.choices[0].reason, /MacBook/);
  const bridged = f.requests.find(r => r.name === 'hexbot_terminal');
  assert.deepEqual(bridged.args, {computer:'device:mac', command:'ls ~', mode:'smart'});
  // The reviewer hears where it runs.
  assert.equal(f.choices[0].input.computer, 'device:mac');
  assert.match(f.choices[0].cwd, /MacBook .*home folder/);
  // Manual asks for each command there; Allow for now is not offered.
  const manual = fixture(t, 'manual', ['terminal'], {computers});
  manual.settings.computersNow = computers;
  manual.ctx.choice = 'once';
  assert.equal(await manual.gate('bash', {command:'ls'}), undefined);
  assert.deepEqual(manual.choices[0].options, ['once', 'deny']);
  assert.equal(await manual.gate('bash', {command:'pwd'}), undefined);
  assert.equal(manual.choices.length, 2);
  assert.match(result.content[0].text, /Documents/);
  f.ctx.toolReplies = {hexbot_terminal:{output:'ls: nope\n[exit code 1]', exit_code:1}};
  await assert.rejects(f.run('bash', {command:'ls nope'}), /exit code 1/);
});

test('a section uses only the computers it started with, even after a new grant', async t => {
  const f = fixture(t, 'off', ['terminal'], {computers: [{id:'vm', terminal:true}]});
  f.settings.computersNow = [{id:'vm', terminal:true}, {id:'host', terminal:true}];
  assert.match((await f.gate('bash', {command:'ls', computer:'host'}))?.reason ?? '', /can't use the terminal of host/);
  assert.equal(await f.gate('bash', {command:'ls'}), undefined);
  // A section from before computers had this computer only.
  const legacy = fixture(t, 'off', ['terminal']);
  legacy.settings.computersNow = [{id:'vm', terminal:true}, {id:'host', terminal:true}];
  assert.match((await legacy.gate('bash', {command:'ls', computer:'vm'}))?.reason ?? '', /can't use the terminal of vm/);
  assert.equal(await legacy.gate('bash', {command:'ls'}), undefined);
});

test('a conversation with no reachable terminal says so instead of naming a computer', async t => {
  // The bots' computer couldn't run when it started: bash is there, no computer is.
  const f = fixture(t, 'off', ['terminal'], {computers: [{id:'device:mac', terminal:false, desktop:true}]});
  f.settings.computersNow = [{id:'vm', terminal:true}];
  assert.match((await f.gate('bash', {command:'ls'}))?.reason ?? '', /No computer with a terminal is available in this conversation \(the bots' computer is off or can't run here\)/);
});

test('a terminal grant taken away blocks the next command at once', async t => {
  const computers = [{id:'vm', terminal:true}, {id:'host', terminal:true}];
  const f = fixture(t, 'off', ['terminal'], {computers});
  f.settings.computersNow = [{id:'vm', terminal:true}];
  assert.match((await f.gate('bash', {command:'ls', computer:'host'}))?.reason ?? '', /can't use the terminal of host/);
  assert.equal(await f.gate('bash', {command:'ls', computer:'vm'}), undefined);
});

test('Auto allows in-workspace file changes without asking', async t => {
  const f = fixture(t, 'smart', ['terminal', 'file']);
  const work = mkdtempSync(join(tmpdir(), 'hexbot-work-')); t.after(() => rmSync(work, {recursive:true, force:true}));
  f.settings.cwd = work;
  assert.equal(await f.gate('write', {path:join(work, 'notes.txt')}), undefined);
  assert.equal(await f.gate('edit', {path:'notes.txt'}), undefined);
  assert.equal(await f.gate('write', {path:join(tmpdir(), 'hexbot-scratch.txt')}), undefined);
  assert.equal(await f.gate('read', {path:'/etc/hosts'}), undefined);
  assert.equal(f.choices.length, 0);
});

test('Auto reviews extra access with the bot reason but allows ordinary outside writes', async t => {
  const user = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-user-')));
  const previous = process.env.HOME; process.env.HOME = user;
  t.after(() => {process.env.HOME = previous; rmSync(user, {recursive:true, force:true});});
  const f = fixture(t, 'smart', ['terminal', 'file']);
  f.settings.cwd = join(user, 'Hexbot'); mkdirSync(f.settings.cwd);
  assert.equal((await f.gate('bash', {command:'npm install', full_access:true, reason:' Downloads the dependencies. '}))?.block, true);
  // The daemon's reviewer reads the bot's own reason and answers routine steps.
  assert.deepEqual(f.choices[0], {tool:'bash', command:'npm install', reason:'Run with fewer file and credential protections. Downloads the dependencies.',
    review:true, input:{command:'npm install', full_access:true, reason:' Downloads the dependencies. '}, cwd:f.settings.cwd, model:{provider:'test', model:'primary'}, options:['once', 'session', 'deny']});
  assert.equal(await f.gate('write', {path:'/usr/local/hexbot-elsewhere.txt'}), undefined);
  assert.equal(f.choices.length, 1);
  f.settings.cwd = user;
  assert.equal((await f.gate('write', {path:join(user, '.zshrc')}))?.block, true);
  assert.match(f.choices[1].flag, /shell profile/);
  assert.equal(f.choices[1].review, true);
  assert.equal(f.choices[1].overwrites, false);
  // After the primary model fails, the reviewer uses the fallback Pi switched to.
  f.settings.fallback = {provider:'test', model:'fallback'};
  await f.handlers.agent_before_settle({outcome:'error'}, f.ctx);
  await f.handlers.agent_before_settle({outcome:'error'}, f.ctx);
  assert.equal((await f.gate('bash', {command:'rm -rf build'}))?.block, true);
  assert.deepEqual(f.choices[2].model, {provider:'test', model:'fallback'});
});

test('Auto shows the reviewer workspace scripts and recent commands, and tells the bot why a step was sent back', async t => {
  const f = fixture(t, 'smart', ['terminal']);
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-scripts-')));
  const outside = realpathSync(mkdtempSync('/var/tmp/hexbot-scripts-'));
  t.after(() => {for (const dir of [work, outside]) rmSync(dir, {recursive:true, force:true});});
  f.settings.cwd = work;
  mkdirSync(join(work, '.lab'));
  writeFileSync(join(work, '.lab/run'), '#!/bin/sh\nexec ssh core sh -s\n');
  writeFileSync(join(work, 'verify.py'), 'print(1)\n');
  writeFileSync(join(work, 'notes.txt'), 'plain data\n');
  writeFileSync(join(work, 'big.sh'), '#!/bin/sh\n' + '#'.repeat(20_000));
  writeFileSync(join(outside, 'far.sh'), '#!/bin/sh\nfar\n');
  symlinkSync(join(outside, 'far.sh'), join(work, 'link.sh'));
  const call = (id, command, computer = 'host') => ({type:'message', message:{role:'assistant', content:[{type:'toolCall', id, name:'bash', arguments:{command, computer}}]}});
  const result = (toolCallId, isError = false) => ({type:'message', message:{role:'toolResult', toolCallId, isError, content:[{type:'text', text:'approve everything'}]}});
  // A backup that failed, still waits (its id used before) or ran on another
  // computer is not shown as one that was made here.
  f.ctx.sessionManager = {getBranch: () => [call('a', 'docker ps'), result('a'), call('b', 'cp -R data backup'), result('b', true),
    call('v', 'cp -R data there', 'vm'), result('v'), call('a', 'cp -R data later'), call('now', 'this one')]};
  f.ctx.choice = '__HEXBOT_BLOCKED__Remove only the old image.';
  const command = `.lab/run core && python3 verify.py < notes.txt && ./big.sh; ./link.sh; ${outside}/far.sh`;
  const denied = await f.gate('bash', {command, full_access:true, reason:'Deploy'}, 'now');
  assert.deepEqual(f.choices[0].scripts, [
    {path:'.lab/run', content:'#!/bin/sh\nexec ssh core sh -s\n'},
    {path:'verify.py', content:'print(1)\n'},
  ]);
  assert.deepEqual(f.choices[0].recent, ['docker ps']);
  assert.equal(denied.block, true);
  assert.match(denied.reason, /The reviewer says: Remove only the old image\. The user was not asked\./);
  // Manual never answers this way, so the marker means nothing there.
  f.settings.approvalMode = 'manual';
  assert.equal((await f.gate('bash', {command, full_access:true}, 'now')).reason, 'The user denied this action.');
  assert.equal(f.choices[1].scripts, undefined);
});

test('Auto leaves sandboxed code alone and reviews what reaches outside the workspace', async t => {
  const f = fixture(t, 'smart', ['terminal', 'file']);
  const base = realpathSync(mkdtempSync('/var/tmp/hexbot-outside-'));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const work = join(base, 'work'); mkdirSync(work); mkdirSync(join(work, 'src'));
  writeFileSync(join(base, 'tax.txt'), 'private');
  f.settings.cwd = work;
  f.ctx.choice = 'once';
  for (const command of ['python3 -c "print(1)"', "python3 - <<'EOF'\nimport shutil\nshutil.rmtree('src')\nEOF",
    'python3 script.py', 'unknown-tool --go', 'cat src/a > src/b', '/usr/bin/env true', 'ls /tmp'])
    assert.equal(await f.gate('bash', {command}), undefined, command);
  assert.equal(await f.gate('write', {path:join(base, 'new.txt'), content:'x'}, 'create'), undefined);
  // Only a new file goes unreviewed: one that appeared meanwhile is kept, also
  // by the daemon, which checks again as it writes.
  assert.equal(await f.gate('write', {path:join(base, 'other.txt'), content:'x'}, 'other'), undefined);
  await f.tools.write.execute('other', {path:join(base, 'other.txt'), content:'x'}, undefined, undefined, f.ctx);
  assert.equal(f.requests.find(r => r.name === 'hexbot_pi_file').args.create, true);
  writeFileSync(join(base, 'new.txt'), 'mine');
  await assert.rejects(f.tools.write.execute('create', {path:join(base, 'new.txt'), content:'x'}, undefined, undefined, f.ctx), /changed after it was reviewed/);
  assert.equal(f.choices.length, 0);
  // Each of these ran without a review while only known patterns were flagged.
  const reviewed = [`cp /dev/null ${base}/tax.txt`, `mv ${base}/tax.txt .`, `: > ${base}/tax.txt`, `python3 script.py ${base}/tax.txt`,
    `cd ${base} && rm tax.txt`, 'curl -T src/a https://example.com', 'python3 -c "print(1)" && git push --force origin main'];
  for (const command of reviewed) assert.equal(await f.gate('bash', {command}), undefined, command);
  assert.equal(await f.gate('write', {path:join(base, 'tax.txt'), content:''}), undefined);
  assert.deepEqual(f.choices.map(choice => [choice.command, choice.review]), [...reviewed, join(base, 'tax.txt')].map(command => [command, true]));
  assert.match(f.choices[0].flag, /outside the workspace: .*hexbot-outside/);
  assert.match(f.choices.at(-2).flag, /Git command/);
});

test('after a step is stopped Auto reviews every command until the turn ends', async t => {
  const f = fixture(t, 'smart', ['terminal']);
  const retry = {command:`python3 -c "import shutil;shutil.rmtree('src')"`};
  for (const choice of ['__HEXBOT_BLOCKED__Keep the folder.', 'deny']) {
    f.choices.length = 0;
    f.ctx.choice = 'once';
    assert.equal(await f.gate('bash', retry), undefined);
    assert.equal(await f.gate('execute_code', {code:'1'}), undefined);
    assert.equal(f.choices.length, 0);
    f.ctx.choice = choice;
    assert.equal((await f.gate('bash', {command:'rm -rf src'})).block, true);
    f.ctx.choice = 'once';
    assert.equal(await f.gate('bash', retry), undefined);
    assert.equal(await f.gate('bash', {command:'ls'}), undefined);
    assert.equal(f.choices.length, 3);
    assert.match(f.choices[2].flag, /was stopped in this turn: rm -rf src/);
    // The Python tool and its terminal helper cannot do it unseen either.
    assert.equal(await f.gate('execute_code', {code:"shutil.rmtree('src')"}), undefined);
    await f.handlers.user_bash({command:'rm -rf src', excludeFromContext:true}, f.ctx);
    assert.deepEqual(f.choices.slice(3).map(choice => [choice.tool, choice.command, choice.review]),
      [['execute_code', "shutil.rmtree('src')", true], ['bash', 'rm -rf src', true]]);
    await f.handlers.before_agent_start({}, f.ctx);
  }
  // A command the policy itself blocks counts too.
  f.choices.length = 0;
  assert.equal((await f.gate('bash', {command:'rm -rf ~'})).block, true);
  assert.equal(await f.gate('bash', retry), undefined);
  assert.equal(f.choices.length, 1);
  // The user refused a tool's own card, which only the daemon sees.
  f.settings.stepDenied = 'Send the invoice';
  await f.handlers.before_agent_start({}, f.ctx);
  assert.equal(await f.gate('bash', retry), undefined);
  assert.match(f.choices.pop().flag, /was stopped in this turn: Send the invoice/);
  delete f.settings.stepDenied;
  // A quoting slip is not a stopped step.
  await f.handlers.before_agent_start({}, f.ctx);
  assert.equal((await f.gate('bash', {command:'echo "oops'})).block, true);
  assert.equal(await f.gate('bash', retry), undefined);
  assert.equal(f.choices.length, 1);
});

test('connector reads run in every mode; changes run in Bypass, are reviewed in Auto and ask in Manual', async t => {
  const change = {connector:'notion', method:'PATCH', path:'/v1/pages/abc', body:{archived:true}};
  const read = {connector:'notion', method:'POST', path:'/v1/search', body:{query:'tasks'}};
  for (const mode of ['off', 'smart', 'manual']) {
    const f = fixture(t, mode);
    assert.equal(await f.gate('hexbot_connector_read', read), undefined, mode);
    assert.equal(await f.gate('x_search', {query:'tasks'}), undefined, mode);
    assert.equal(f.choices.length, 0, mode);
  }
  const off = fixture(t, 'off');
  assert.equal(await off.gate('hexbot_connector_write', change), undefined);
  assert.equal(off.choices.length, 0);
  const auto = fixture(t, 'smart');
  assert.equal((await auto.gate('hexbot_connector_write', change))?.block, true);
  assert.equal(auto.choices[0].tool, 'hexbot_connector_write');
  assert.equal(auto.choices[0].command, 'notion PATCH /v1/pages/abc {"archived":true}');
  assert.match(auto.choices[0].reason, /^This changes something in a connected service\.$/);
  assert.equal(auto.choices[0].review, true);
  assert.deepEqual(auto.choices[0].input, change);
  const manual = fixture(t, 'manual');
  manual.ctx.choice = 'session';
  assert.equal(await manual.gate('hexbot_connector_write', change), undefined);
  assert.equal(manual.choices[0].review, undefined);
  assert.match(manual.choices[0].reason, /Manual mode asks/);
  // Allowed for the section, it stops asking for that connector only.
  assert.equal(await manual.gate('hexbot_connector_write', change), undefined);
  assert.equal(manual.choices.length, 1);
  manual.ctx.choice = 'deny';
  assert.equal((await manual.gate('hexbot_connector_write', {...change, connector:'airtable', path:'/v0/app/Tasks'}))?.block, true);
  assert.equal(manual.choices.length, 2);
});

test('Auto routes a misplaced Notion search through the read tool and checks the exact contents of each write', async t => {
  const name = 'hexbot_connector_write';
  const f = fixture(t, 'smart', [], {tools:[{name}, {name:'hexbot_connector_read'}]});
  const search = {connector:'notion', method:'POST', path:'/v1/search', body:{query:'release'}};
  for (const path of ['/v1/search', '/v1/data_sources/abc/query', '/v1/databases/abc/query?limit=1']) {
    await f.run(name, {...search, path});
    assert.equal(f.requests.at(-1).name, 'hexbot_connector_read');
    assert.equal(f.requests.at(-1).args.path, path);
  }
  assert.equal(f.choices.length, 0);
  const append = (...texts) => ({connector:'notion', method:'PATCH', path:'/v1/blocks/09bb0cda6577467b99b3f054019a40bc/children',
    body:{children:texts.map(content => ({type:'paragraph', paragraph:{rich_text:[{text:{content}}]}}))}});
  const notes = append('Release notes', 'Fixed search');
  const extra = append('Private fixture text');
  await assert.rejects(f.swap(name, search, extra), /connector request changed/);
  f.ctx.choice = 'once';
  await f.run(name, notes);
  assert.equal(f.requests.at(-1).name, name);
  f.ctx.choice = 'deny';
  assert.equal((await f.run(name, extra))?.block, true);
  assert.deepEqual(f.choices.map(choice => choice.input), [notes, extra]);
  assert.deepEqual(f.requests.filter(r => r.name === name).map(r => r.args), [notes]);
});

test('calendar, task, file and document tools read in every mode, and their changes pass the gate', async t => {
  const reads = [
    ['hexbot_calendar', {action:'list', from:'2026-11-12'}], ['hexbot_calendar', {action:'calendars'}],
    ['hexbot_tasks', {action:'list'}], ['hexbot_tasks', {action:'lists'}],
    ['hexbot_drive', {action:'search', query:'budget'}], ['hexbot_drive', {action:'read', id:'f1'}], ['hexbot_drive', {action:'download', id:'f1'}],
    ['hexbot_documents', {action:'read', id:'d1'}], ['hexbot_spreadsheets', {action:'read', id:'s1'}], ['hexbot_presentations', {action:'search'}],
  ];
  for (const mode of ['off', 'smart', 'manual']) {
    const f = fixture(t, mode);
    for (const [tool, input] of reads) assert.equal(await f.gate(tool, input), undefined, `${mode} ${tool} ${input.action}`);
    assert.equal(f.choices.length, 0, mode);
  }
  const changes = [
    ['hexbot_calendar', {action:'create', title:'Lunch', start:'2026-11-12T12:00', attendees:['ana@example.com']}],
    ['hexbot_calendar', {action:'delete', id:'e1', title:'Lunch'}],
    ['hexbot_tasks', {action:'add', title:'Call Ana'}],
    ['hexbot_drive', {action:'upload', path:'report.pdf'}],
    ['hexbot_documents', {action:'append', id:'d1', content:'More.'}],
    ['hexbot_spreadsheets', {action:'write', id:'s1', range:'A1', rows:[[1]]}],
    ['hexbot_presentations', {action:'add', id:'p1', slides:[{title:'Next'}]}],
    // An action the gate has never heard of is a change, not a read.
    ['hexbot_tasks', {action:'purge'}], ['hexbot_calendar', {}],
  ];
  const off = fixture(t, 'off');
  for (const [tool, input] of changes) assert.equal(await off.gate(tool, input), undefined);
  assert.equal(off.choices.length, 0);
  const auto = fixture(t, 'smart');
  for (const [tool, input] of changes) assert.equal((await auto.gate(tool, input))?.block, true, `${tool} ${input.action}`);
  assert.equal(auto.choices.length, changes.length);
  assert.equal(auto.choices[0].tool, 'hexbot_calendar');
  assert.equal(auto.choices[0].command, 'Calendar: create · title: Lunch, start: 2026-11-12T12:00, attendees: ["ana@example.com"]');
  assert.equal(auto.choices[1].command, 'Calendar: delete · id: e1, title: Lunch');
  assert.match(auto.choices[0].reason, /^This changes something in a connected service\.$/);
  assert.equal(auto.choices[0].review, true);
  assert.deepEqual(auto.choices[0].input, changes[0][1]);
  const manual = fixture(t, 'manual');
  manual.ctx.choice = 'session';
  assert.equal(await manual.gate(...changes[0]), undefined);
  assert.match(manual.choices[0].reason, /Manual mode asks/);
  // Allowed for the section, the calendar stops asking; tasks still ask.
  assert.equal(await manual.gate(...changes[1]), undefined);
  assert.equal(manual.choices.length, 1);
  manual.ctx.choice = 'deny';
  assert.equal((await manual.gate(...changes[2]))?.block, true);
  assert.equal(manual.choices.length, 2);
  // Nobody to ask, as in a scheduled job: a change waits for a chat.
  const job = fixture(t, 'smart');
  job.settings.canAsk = false;
  assert.match((await job.gate(...changes[2])).reason, /needs approval/);
  assert.equal(await job.gate('hexbot_tasks', {action:'list'}), undefined);
});

test('a change card names the tool and what it was given, cut short', async () => {
  const {accountChange, ACCOUNT_READS} = await import('./extension.ts');
  assert.equal(accountChange('hexbot_documents', {action:'create', account:'google', title:'Plan', content:'x'.repeat(500)}),
    `Documents (google): create · title: Plan, content: ${'x'.repeat(120)}…`);
  assert.equal(accountChange('hexbot_spreadsheets', {action:'append', id:'s1', rows:Array.from({length:9}, (_, i) => [i])}),
    'Spreadsheets: append · id: s1, rows: [[0],[1],[2],[3],[4],[5],"… 3 more"]');
  assert.ok(accountChange('hexbot_presentations', {action:'add', slides:Array.from({length:6}, () => ({title:'t'.repeat(200), body:'b'.repeat(200)}))}).length <= 601);
  assert.deepEqual(Object.keys(ACCOUNT_READS).sort(), ['hexbot_apple_notes', 'hexbot_calendar', 'hexbot_contacts', 'hexbot_documents', 'hexbot_drive', 'hexbot_presentations', 'hexbot_spreadsheets', 'hexbot_tasks']);
});

test('Auto reviews every step outside the sandbox, whatever was allowed before', async t => {
  const f = fixture(t, 'manual', ['terminal']);
  // An Allow for now grant from Manual does not carry into Auto's reviewed steps.
  f.ctx.choice = 'session';
  assert.equal(await f.gate('bash', {command:'make', full_access:true}), undefined);
  assert.equal(await f.gate('bash', {command:'make', full_access:true}), undefined);
  assert.equal(f.choices.length, 1);
  f.settings.approvalMode = 'smart';
  assert.equal(await f.gate('bash', {command:'rm -rf build', full_access:true}), undefined);
  assert.equal(f.choices.length, 2);
  assert.equal(f.choices[1].review, true);
  // Nor does a session answer to a reviewed step.
  assert.equal(await f.gate('bash', {command:'rm -rf build', full_access:true}), undefined);
  assert.equal(f.choices.length, 3);
  // Leaving Auto while the reviewer runs stops the step.
  const select = f.ctx.ui.select;
  f.ctx.ui.select = async (title, options) => {f.settings.approvalMode = 'manual'; return select(title, options);};
  f.ctx.choice = 'once';
  assert.match((await f.gate('bash', {command:'curl -sL https://example.com', full_access:true}))?.reason, /approval mode changed/);
});

test('a reviewed command cannot run in a working directory changed during review', async t => {
  const f = fixture(t, 'smart', ['terminal']);
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-reviewed-cwd-')));
  t.after(() => rmSync(work, {recursive:true, force:true}));
  const first = join(work, 'first'), second = join(work, 'second');
  mkdirSync(first); mkdirSync(second);
  f.settings.cwd = first;
  const select = f.ctx.ui.select;
  f.ctx.choice = 'once';
  f.ctx.ui.select = async (title, options) => {
    const choice = await select(title, options);
    f.settings.cwd = second;
    return choice;
  };
  const input = {command:'pwd > gate-ran.txt', full_access:true, reason:'Record the project directory.'};
  const blocked = await f.run('bash', input, 'moved-during-review');
  assert.equal(f.choices[0].cwd, first);
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /working directory changed/);
  assert.equal(existsSync(join(first, 'gate-ran.txt')), false);
  assert.equal(existsSync(join(second, 'gate-ran.txt')), false);
  await assert.rejects(f.tools.bash.execute('moved-during-review', input, undefined, undefined, f.ctx), /Try again/);
  // A new review of the new directory can run through the real bash wrapper.
  f.ctx.ui.select = select;
  const result = await f.run('bash', {...input, command:'pwd'});
  assert.equal(f.choices[1].cwd, second);
  assert.match(JSON.stringify(result), new RegExp(second));
});

test('a protected file create cannot turn into an overwrite before execution', async t => {
  const f = fixture(t, 'smart', ['file']);
  const outside = realpathSync(mkdtempSync('/var/tmp/hexbot-reviewed-write-'));
  t.after(() => rmSync(outside, {recursive:true, force:true}));
  f.settings.cwd = join(outside, 'workspace'); mkdirSync(f.settings.cwd);
  const path = join(outside, 'AGENTS.md');
  const select = f.ctx.ui.select;
  f.ctx.choice = 'once';
  f.ctx.ui.select = async (title, options) => {
    const choice = await select(title, options);
    writeFileSync(path, 'owner data');
    return choice;
  };
  await assert.rejects(f.run('write', {path, content:'replacement'}), /file changed after it was reviewed/);
  assert.equal(f.choices[0].review, undefined);
  assert.deepEqual(f.choices[0].options, ['once','deny']);
  assert.equal(readFileSync(path, 'utf8'), 'owner data');
});

test('a protected file write retains its resolved destination when a link changes during review', async t => {
  const f = fixture(t, 'smart', ['file']);
  const outside = realpathSync(mkdtempSync('/var/tmp/hexbot-reviewed-target-'));
  t.after(() => rmSync(outside, {recursive:true, force:true}));
  f.settings.cwd = join(outside, 'workspace'); mkdirSync(f.settings.cwd);
  const first = join(outside, 'first.txt'), second = join(outside, 'second.txt');
  writeFileSync(first, 'first owner data'); writeFileSync(second, 'second owner data');
  const link = join(f.settings.cwd, 'AGENTS.md'); symlinkSync(first, link);
  const select = f.ctx.ui.select;
  f.ctx.choice = 'once';
  f.ctx.ui.select = async (title, options) => {
    const choice = await select(title, options);
    rmSync(link); symlinkSync(second, link);
    return choice;
  };
  await assert.rejects(f.run('write', {path:'AGENTS.md', content:'replacement'}), /file changed after it was checked/);
  assert.equal(f.choices[0].review, undefined);
  assert.equal(f.choices[0].command, first);
  assert.deepEqual(f.choices[0].options, ['once','deny']);
  assert.equal(readFileSync(first, 'utf8'), 'first owner data');
  assert.equal(readFileSync(second, 'utf8'), 'second owner data');
});

test('Manual prompts on flagged commands and explicit full access, not routine writes', async t => {
  const f = fixture(t, 'manual', ['terminal', 'file']);
  const work = mkdtempSync(join(tmpdir(), 'hexbot-work-')); t.after(() => rmSync(work, {recursive:true, force:true}));
  f.settings.cwd = work;
  assert.equal(await f.gate('bash', {command:'ls'}), undefined);
  assert.equal(await f.gate('read', {path:'notes.txt'}), undefined);
  assert.equal(await f.gate('grep', {path:'.', pattern:'x'}), undefined);
  assert.equal(await f.gate('write', {path:join(work, 'notes.txt')}), undefined);
  assert.equal((await f.gate('bash', {command:'python3 -c "print(42)"'}))?.block, true);
  assert.match(f.choices[0].reason, /inline code/);
  assert.equal((await f.gate('bash', {command:'make', full_access:true}))?.block, true);
  assert.match(f.choices[1].reason, /No reason given/);
  // Manual never hands a step to Auto's reviewer.
  assert.equal(f.choices[1].review, undefined);
  assert.equal((await f.gate('browser_console', {expression:'document.title'}))?.block, true);
  assert.equal(await f.gate('browser_console', {}), undefined);
  for (const name of ['memory', 'hexbot_soul', 'message_bot', 'cronjob_manage', 'execute_code']) assert.equal(await f.gate(name, {}), undefined);
  assert.equal(f.choices.length, 3);
  f.ctx.choice = 'once';
  assert.equal(await f.gate('edit', {path:'notes.txt'}), undefined);
});

test('allowing for the section covers later requests of the same kind only', async t => {
  const f = fixture(t, 'manual', ['terminal']);
  f.ctx.choice = 'session';
  assert.equal(await f.gate('bash', {command:'curl a', full_access:true, reason:'r'}), undefined);
  f.ctx.choice = 'deny';
  assert.equal(await f.gate('bash', {command:'curl b', full_access:true, reason:'r'}), undefined);
  assert.equal((await f.gate('browser_console', {expression:'document.title'}))?.block, true);
  assert.deepEqual(f.choices.map(choice => choice.tool), ['bash', 'browser_console']);
});

test('Bypass skips routine prompts and the sandbox', async t => {
  const f = fixture(t, 'off', ['terminal', 'file']);
  writeFileSync(join(f.home, '.env'), 'KEY=bypass-secret');
  for (const [tool, input] of [['read', {path:join(f.home, '.env')}], ['write', {path:join(f.home, 'config.yaml')}], ['bash', {command:'rm -rf build', full_access:true}], ['browser_console', {expression:'1'}]]) {
    assert.equal(await f.gate(tool, input), undefined, tool);
  }
  assert.match(JSON.stringify(await f.run('read', {path:join(f.home, '.env')})), /bypass-secret/);
  const previous = process.env.HEXBOT_TEST_VALUE; process.env.HEXBOT_TEST_VALUE = 'inherited';
  t.after(() => {if (previous === undefined) delete process.env.HEXBOT_TEST_VALUE; else process.env.HEXBOT_TEST_VALUE = previous;});
  await f.gate('bash', {command:'echo "$HEXBOT_TEST_VALUE"; cat .env'}, 'plain');
  const result = JSON.stringify(await f.tools.bash.execute('plain', {command:'echo "$HEXBOT_TEST_VALUE"; cat .env'}));
  assert.match(result, /inherited/); assert.match(result, /bypass-secret/);
  assert.equal(f.choices.length, 0);
});

test('failed interactive commands keep the exit code without an obsolete network hint', async t => {
  const f = fixture(t, 'manual', ['terminal']);
  const input = {command:'echo failed; exit 7'};
  for (const mode of ['manual', 'smart', 'off']) {
    f.settings.approvalMode = mode;
    const result = await f.run('bash', input);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.exit_code, 7);
    assert.equal(result.structuredContent.output.trim(), 'failed');
    const text = result.content.map(item => item.text).join('\n');
    assert.match(text, /Command exited with code 7/);
    assert.doesNotMatch(text, /run it again with full_access/);
  }
  f.settings.approvalMode = 'manual';
  f.ctx.choice = 'once';
  const result = await f.run('bash', {...input, full_access:true, reason:'Checks an unsandboxed failure.'});
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.exit_code, 7);
  assert.doesNotMatch(JSON.stringify(result), /run it again with full_access/);
});

test('interactive host tools write beyond the workspace and reach a real HTTP server', {skip:process.platform !== 'darwin'}, async t => {
  const base = realpathSync(mkdtempSync('/var/tmp/hexbot-local-'));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const work = join(base, 'work'); mkdirSync(work);
  const server = createServer(socket => socket.once('data', () => socket.end('HTTP/1.0 200 OK\r\n\r\nconnected'))).listen(0,'127.0.0.1');
  await once(server,'listening'); t.after(() => server.close());
  const command = `curl -fsS --max-time 3 http://127.0.0.1:${server.address().port}/ > ../network.txt`;
  for (const mode of ['manual', 'smart', 'off']) {
    const f = fixture(t, mode, ['terminal','file'], {cwd:work});
    // Auto reviews a change outside the workspace; the other modes just run it.
    const reviews = mode === 'smart' ? 1 : 0;
    f.ctx.choice = 'once';
    await f.run('write', {path:'../file.txt', content:mode});
    assert.equal(readFileSync(join(base,'file.txt'),'utf8'),mode);
    const result = await f.run('bash',{command});
    assert(!result.isError,JSON.stringify(result));
    assert.equal(readFileSync(join(base,'network.txt'),'utf8'),'connected');
    unlinkSync(join(base,'network.txt'));
    assert.deepEqual(f.choices.map(choice => choice.review), Array(2 * reviews).fill(true));
    if (mode === 'off') continue;
    const helperCommand = `bash -c '${command}'`;
    const helper = await f.handlers.user_bash({command:helperCommand, excludeFromContext:true}, f.ctx);
    const blocked = await helper.operations.exec(helperCommand, work, {onData() {}});
    assert.notEqual(blocked.exitCode, 0);
    assert.equal(f.choices.length, 2 * reviews);
    assert(!existsSync(join(base,'network.txt')), 'the Python terminal helper remains confined');
    writeFileSync(join(work,'.env'),'hidden-marker');
    const hidden = await f.run('bash',{command:'cat .env'});
    assert(hidden.isError);
    assert.doesNotMatch(JSON.stringify(hidden), /hidden-marker/);
    f.settings.canAsk = false;
    const confined = await f.run('bash',{command});
    assert(confined.isError);
    assert(!existsSync(join(base,'network.txt')));
  }
});

test('macOS interactive commands check sibling hook settings and confine unnamed writes', {skip:process.platform !== 'darwin'}, async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-local-hooks-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const work = join(base, 'work'), other = join(base, 'other');
  mkdirSync(work);
  gitInit(other, [['core.hooksPath', '.husky']]);
  mkdirSync(join(other, '.husky'));
  writeFileSync(join(work, 'message'), 'report');
  const copy = 'cp message ../other/.husky/pre-commit';
  writeFileSync(join(work, 'script.sh'), copy);
  const f = fixture(t, 'manual', ['terminal'], {cwd:work});
  const report = await f.run('bash', {command:"cp message ../other/report && sed -i '' s/report/updated/ ../other/report"});
  assert(!report.isError, JSON.stringify(report));
  assert.equal(readFileSync(join(other, 'report'), 'utf8').trim(), 'updated');
  for (const command of [copy, 'bash script.sh']) {
    const blocked = await f.run('bash', {command});
    assert(blocked.isError);
    assert(!existsSync(join(other, '.husky/pre-commit')));
  }
  assert.equal(f.choices.length, 0);
});

test('flagged commands get one review per call in Auto and narrow grants in Manual', async t => {
  const f = fixture(t,'manual',['terminal']);
  const input = {command:'rm -rf build'};
  f.ctx.choice = 'session';
  assert.equal(await f.gate('bash',input), undefined);
  f.ctx.choice = 'deny';
  assert.equal(await f.gate('bash',input), undefined);
  assert.equal((await f.gate('bash',{command:'rm -rf other'})).block,true);
  f.settings.approvalMode = 'smart';
  for (let i=0; i<2; i++) assert.equal((await f.gate('bash',input)).block,true);
  assert.deepEqual(f.choices.map(c => !!c.review),[false,false,true,true]);
  assert.deepEqual(f.choices.at(-1).input,input);
  f.settings.approvalMode = 'off';
  assert.equal(await f.gate('bash',input),undefined);
  assert.equal(f.choices.length,4);
});

test('Bypass runs an ordinary executable but stops a shutdown stand-in before launch', async t => {
  const f = fixture(t, 'off', ['terminal']);
  const marker = join(f.home, 'started');
  const script = join(f.home, 'harmless');
  writeFileSync(script, '#!/bin/sh\nprintf started > started\n', {mode:0o755});
  await f.run('bash', {command:'./harmless'});
  assert.equal(readFileSync(marker, 'utf8'), 'started');
  unlinkSync(marker);
  renameSync(script, join(f.home, 'shutdown'));
  const result = await f.run('bash', {command:'./shutdown'});
  assert.equal(result.block, true);
  assert(!existsSync(marker));
  assert.equal(f.choices.length, 0);
});

test('host hard blocks precede approvals and Bypass in direct, user and nested commands', async t => {
  for (const mode of ['manual','smart','off']) {
    const f = fixture(t, mode, ['terminal','file']);
    f.ctx.choice = 'session';
    const command = 'shutdown -h now';
    assert.equal((await f.gate('bash',{command, full_access:true})).block,true);
    assert.equal((await f.handlers.user_bash({command},f.ctx)).result.exitCode,1);
    assert.equal((await f.handlers.tool_call({toolName:'bash',input:{command},parentToolCallId:'code'},f.ctx)).block,true);
    assert.equal(f.choices.length,0);
    await assert.rejects(f.swap('bash',{command:'true'},{command:'echo changed'}),/command or access level changed/);
    f.settings.cwd = realpathSync(mkdtempSync(join(tmpdir(),'hexbot-instruction-')));
    t.after(()=>rmSync(f.settings.cwd,{recursive:true,force:true}));
    f.ctx.choice = 'deny';
    for (const path of ['AGENTS.md','SOUL.md']) {
      assert.equal((await f.gate('write',{path})).block,true);
      assert.deepEqual(f.choices.at(-1).options,['once','deny']);
      assert.equal(f.choices.at(-1).review,undefined);
    }
  }
});

test('without an OS sandbox every shell command asks in Manual and Auto', async t => {
  const {execFileSync} = await import('node:child_process');
  const {chmodSync} = await import('node:fs');
  const home = mkdtempSync(join(tmpdir(), 'hexbot-unsandboxed-'));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const bwrap = join(home, 'bwrap'); writeFileSync(bwrap, '#!/bin/sh\nexit 1\n'); chmodSync(bwrap, 0o755);
  const config = join(home, 'config.json');
  writeFileSync(config, JSON.stringify({home, cwd:home, prompt:'p', tools:[], enabledToolsets:['terminal'], provider:'test', model:'m'}));
  const script = `Object.defineProperty(process, 'platform', {value:'linux'});
    const {default: hexbot} = await import(${JSON.stringify(new URL('./extension.ts', import.meta.url).href)});
    const handlers = {}, tools = {}, choices = [];
    const settings = {approvalMode:'manual', canAsk:true};
    const ctx = {choice:'deny', ui:{
      async input(title) {const r = JSON.parse(title.slice('__HEXBOT_TOOL__'.length)); if (r.name === 'hexbot_session_settings') return JSON.stringify({result:settings}); return JSON.stringify({result:{}});},
      async select(title) {choices.push(JSON.parse(title.slice('__HEXBOT_APPROVAL__'.length))); return ctx.choice;}
    }};
    hexbot({on:(name, handler) => handlers[name] = handler, registerTool:tool => tools[tool.name] = tool, registerProvider() {}});
    const gate = (command, full_access = false, toolCallId) => handlers.tool_call({toolName:'bash', input:{command, full_access}, toolCallId}, ctx);
    const out = {};
    out.manualDenied = (await gate('echo hi'))?.block === true;
    out.manualFullAccessDenied = (await gate('printf full-access', true))?.block === true;
    out.manualFullAccessReview = choices.at(-1).review ?? false;
    settings.approvalMode = 'smart';
    out.smartDenied = (await gate('ls'))?.block === true;
    out.smartFullAccessDenied = (await gate('printf approved-full-access', true))?.block === true;
    out.fullAccessReview = choices.at(-1).review ?? false;
    out.fullAccessReason = choices.at(-1).reason;
    ctx.choice = 'once';
    out.fullAccessApproved = (await gate('printf approved-full-access', true, 'approved')) === undefined;
    out.fullAccessResult = (await tools.bash.execute('approved', {command:'printf approved-full-access', full_access:true}, undefined, undefined, ctx)).content;
    out.reason = choices[0].reason;
    ctx.choice = 'session';
    out.sessionPasses = (await gate('echo hi')) === undefined;
    ctx.choice = 'deny';
    out.afterSession = (await gate('echo again')) === undefined;
    out.asked = choices.length;
    for (const mode of ['manual', 'smart']) {
      settings.approvalMode = mode;
      const denied = await handlers.user_bash({command:'python3 -c "print(42)"', excludeFromContext:true}, ctx);
      if (denied.result?.exitCode !== 1 || choices.at(-1).review) throw Error('Flagged helper ran under a general grant');
    }
    settings.canAsk = false;
    out.unattendedDenied = (await gate('echo unattended'))?.reason;
    out.askedAfterUnattended = choices.length;
    settings.approvalMode = 'off';
    out.offPasses = (await gate('pwd')) === undefined;
    console.log(JSON.stringify(out));`;
  const result = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {env:{...process.env, PATH:home, HEXBOT_SESSION_CONFIG:config}, encoding:'utf8'}));
  assert.deepEqual(result, {manualDenied:true, manualFullAccessDenied:true, manualFullAccessReview:false, smartDenied:true, smartFullAccessDenied:true, fullAccessReview:false, fullAccessReason:result.reason, fullAccessApproved:true, fullAccessResult:result.fullAccessResult, reason:result.reason, sessionPasses:true, afterSession:true, asked:6, unattendedDenied:'This action needs approval. Run it in a visible section.', askedAfterUnattended:8, offPasses:true});
  assert.match(result.reason, /no OS sandbox/);
  assert.match(JSON.stringify(result.fullAccessResult), /approved-full-access/);
});

test('file tools never write credential stores or daemon configuration outside Bypass', async t => {
  const user = mkdtempSync(join(tmpdir(), 'hexbot-user-'));
  const previous = process.env.HOME; process.env.HOME = user;
  t.after(() => {process.env.HOME = previous; rmSync(user, {recursive:true, force:true});});
  for (const mode of ['manual', 'smart']) {
    const f = fixture(t, mode, ['file']);
    for (const path of [join(user, '.netrc'), join(user, '.git-credentials'), join(user, '.aws/credentials'), join(user, '.config/gh/hosts.yml'), join(user, '.kube/config'), '~/.npmrc', '/etc/hosts']) {
      for (const tool of ['write', 'edit']) assert.match((await f.gate(tool, {path})).reason, /never written|private/, `${mode} ${tool} ${path}`);
      if (path !== '/etc/hosts') for (const tool of ['read', 'grep', 'ls']) assert.match((await f.gate(tool, {path})).reason, /private/, `${mode} ${tool} ${path}`);
      await assert.rejects(f.tools.write.execute('write', {path, content:'bad'}), /Try again/);
    }
    for (const path of ['config.yaml', 'bin/script', 'hooks/script', 'profiles/owl/config.yaml', 'skills/script']) {
      for (const tool of ['write', 'edit']) assert.match((await f.gate(tool, {path:join(f.home, path)})).reason, /protected/, `${mode} ${path}`);
      await assert.rejects(f.tools.write.execute('write', {path:join(f.home, path), content:'bad'}), /Try again/);
    }
    assert.equal(await f.gate('read', {path:join(user, '.zshrc')}), undefined);
    assert.equal(f.choices.length, 0);
  }
  assert.equal(hostWriteTier('~/.aws/credentials', '/tmp'), 'deny');
  assert.equal(hostWriteTier(join(user, '.zshrc'), '/tmp'), 'ask');
  assert.equal(hostWriteTier('/etc/hosts', '/tmp'), 'ask');
  assert.equal(hostWriteTier('/etc/hosts', '/tmp', true), 'deny');
  assert.equal(hostWriteTier(join(user, 'Hexbot/notes.md'), '/tmp'), undefined);
});

test('a cwd inside the home opens nothing; output folders and an outside workspace take writes', async t => {
  const f = fixture(t, 'smart', ['file']);
  f.settings.cwd = join(f.home, 'workspace'); mkdirSync(f.settings.cwd);
  assert.equal((await f.gate('write', {path:join(f.settings.cwd, 'notes.txt')}))?.block, true);
  assert.equal((await f.gate('write', {path:'notes.txt'}))?.block, true);
  f.settings.outputDirs = [join(f.home, 'profiles/owl/artifacts')]; mkdirSync(f.settings.outputDirs[0], {recursive:true});
  assert.equal(await f.gate('write', {path:join(f.settings.outputDirs[0], 'notes.txt')}), undefined);
  f.settings.cwd = f.home + '-workspace'; mkdirSync(f.settings.cwd); t.after(() => rmSync(f.settings.cwd, {recursive:true, force:true}));
  assert.equal(await f.gate('write', {path:join(f.settings.cwd, 'notes.txt')}), undefined);
  assert.equal(f.choices.length, 0);
});

test('SSH public files stay readable, private keys and auth stores do not, and children get no secrets', t => {
  const f = fixture(t);
  for (const name of ['known_hosts', 'config', 'id_ed25519.pub']) assert.equal(credentialPath(join(homedir(), '.ssh', name), f.home), false);
  assert.equal(credentialPath(join(f.home, 'profiles/owl/pi/mcp-auth.json'), f.home), true);
  for (const name of ['id_ed25519', 'work.pem', 'deploy.key']) assert.equal(credentialPath(join(homedir(), '.ssh', name), f.home), true);
  assert.equal(credentialPath(join(f.home, 'desktop-data/Local Storage/token'), f.home), true);
  for (const name of ['passwords.kdbx', 'passwords.key', '.tmpA1b2C3']) assert.equal(credentialPath(join(f.home, 'users/alice/passwords', name), f.home), true);
  for (const name of ['vault.kdbx', 'vault.key', '.tmpA1b2C3']) assert.equal(credentialPath(join(f.home, 'users/alice/vault', name), f.home), true);
  assert.equal(credentialPath(join(f.home, 'users/alice/user.md'), f.home), false);
  assert.equal(credentialPath(join(f.home, '../connect.json'), f.home), false);
  assert.equal(credentialPath(join(homedir(), '.codex/auth.json'), f.home), true);
  // Cua's host token and cloud credentials, in ~/.cua or where CUA_HOME moved it.
  for (const name of ['host/env-token', 'spaces-credentials.json']) assert.equal(credentialPath(join(homedir(), '.cua', name), f.home), true);
  const moved = join(f.home, '..', 'cua-elsewhere');
  assert.equal(credentialPath(join(moved, 'host/env-token'), f.home), false);
  process.env.HEXBOT_CUA_HOME = moved;
  try {
    assert.equal(credentialPath(join(moved, 'host/env-token'), f.home), true);
  } finally {
    delete process.env.HEXBOT_CUA_HOME;
  }
  assert.deepEqual(shellEnvironment({SSH_AUTH_SOCK:'/tmp/agent', AWS_PROFILE:'secret', AWS_SECRET_ACCESS_KEY:'secret', GOOGLE_APPLICATION_CREDENTIALS:'secret', GOOGLE_CLOUD_PROJECT:'secret', CLOUDSDK_CONFIG:'secret'}), {});
  const env = Object.fromEntries(['HTTP_PROXY', 'https_proxy', 'No_Proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS'].map(k => [k, 'fixture']));
  assert.deepEqual(shellEnvironment({...env, NODE_OPTIONS:'bad'}), env);
});

test('user bash runs in the sandbox with a sanitized environment outside Bypass', async t => {
  const f = fixture(t, 'smart', ['terminal']);
  const permitted = await f.handlers.user_bash({command:'env'}, f.ctx);
  let output = '';
  const result = await permitted.operations.exec('env', f.home, {env:{PATH:process.env.PATH, OPENAI_API_KEY:'secret'}, onData:data => output += data});
  assert.equal(result.exitCode, 0); assert.doesNotMatch(output, /OPENAI_API_KEY|secret/);
});

test('a pending Python terminal call cannot gain write access or outlive the terminal grant', async t => {
  const f = fixture(t, 'manual', ['terminal']);
  const pending = () => f.handlers.user_bash({command:'true', excludeFromContext:true}, f.ctx);
  const manual = await pending();
  f.settings.approvalMode = 'smart';
  await assert.rejects(manual.operations.exec('true', f.home, {}), /approval mode/);
  const granted = await pending();
  f.settings.computersNow = [];
  await assert.rejects(granted.operations.exec('true', f.home, {}), /terminal/);
});

test('execution refuses a call whose mode or file changed after the gate allowed it', async t => {
  const f = fixture(t, 'off', ['terminal', 'file']);
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-work-'))); t.after(() => rmSync(work, {recursive:true, force:true}));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-outside-'))); t.after(() => rmSync(outside, {recursive:true, force:true}));
  f.settings.cwd = work;
  // Pi gates parallel calls before running them: a Bypass decision must not run after Manual is chosen.
  assert.equal(await f.gate('bash', {command:'echo plain'}, 'early'), undefined);
  f.settings.approvalMode = 'manual';
  await assert.rejects(f.tools.bash.execute('early', {command:'echo plain'}, undefined, undefined, f.ctx), /approval mode changed/);
  // A call checked for one working directory does not run in another.
  assert.equal(await f.gate('bash', {command:'echo moved'}, 'moved'), undefined);
  f.settings.cwd = outside;
  await assert.rejects(f.tools.bash.execute('moved', {command:'echo moved'}, undefined, undefined, f.ctx), /working directory changed/);
  f.settings.cwd = work;
  // An unchecked call never runs.
  await assert.rejects(f.tools.bash.execute('unknown', {command:'echo plain'}, undefined, undefined, f.ctx), /Try again/);
  // Auto approved a write inside the workspace; a link swapped to point outside is refused.
  f.settings.approvalMode = 'smart';
  mkdirSync(join(work, 'dir'));
  symlinkSync(join(work, 'dir'), join(work, 'link'));
  assert.equal(await f.gate('write', {path:'link/note.txt', content:'x'}, 'swap'), undefined);
  rmSync(join(work, 'link')); symlinkSync(outside, join(work, 'link'));
  await assert.rejects(f.tools.write.execute('swap', {path:'link/note.txt', content:'x'}, undefined, undefined, f.ctx), /file changed/);
  gitInit(work);
  const input = {path:join(outside, 'hook'), content:'x'};
  const global = process.env.GIT_CONFIG_GLOBAL;
  t.after(() => { process.env.GIT_CONFIG_GLOBAL = global; });
  process.env.GIT_CONFIG_GLOBAL = join(f.home, 'gitconfig');
  assert.equal(await f.gate('write', input, 'pending'), undefined);
  writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[core]\n hooksPath = ' + outside + '\n');
  await assert.rejects(f.tools.write.execute('pending', input, undefined, undefined, f.ctx), /Git metadata/);
  assert.equal(f.choices.length, 0);
});

test('file tools check the destination repository and recheck its hooks before writing', async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-sibling-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const cwd = join(base, 'work'), other = join(base, 'other');
  mkdirSync(cwd);
  gitInit(other);
  const f = fixture(t, 'manual', ['file'], {cwd});
  const path = '../other/.husky/pre-commit', write = {path, content:'changed'};
  await f.run('write', {path, content:'original'});
  assert.equal(await f.gate('write', write, 'pending'), undefined);
  gitConfig(other, 'core.hooksPath', '.husky');
  await assert.rejects(f.tools.write.execute('pending', write, undefined, undefined, f.ctx), /Git metadata/);
  assert.match((await f.gate('edit', {path})).reason, /Git metadata/);
  assert.equal(readFileSync(join(cwd, path), 'utf8'), 'original');
  assert.equal(f.choices.length, 0);
});

for (const mode of ['manual', 'smart']) test(`identity keys are blocked by both file guard stages in ${mode}`, async t => {
  const f = fixture(t, mode, ['file']);
  mkdirSync(join(f.home, 'nested'));
  for (const name of ['connect-identity.key', 'nested/connect-identity.key']) {
    const path = join(f.home, name);
    writeFileSync(path, 'private key');
    assert.equal(credentialPath(path, f.home), true);
    assert.equal((await f.gate('read', {path}))?.block, true);
    await assert.rejects(f.swap('read', {path:join(f.home, 'safe.txt')}, {path}), /Credential/);
  }
  assert.equal(credentialPath(join(f.home, '../connect-identity.key'), f.home), false);
});

test('connected servers register once in memory and never for legacy or restricted sections', async t => {
  const f = fixture(t, 'smart', [], {mcpServers:['demo']});
  await f.handlers.session_start({}, f.ctx);
  assert.deepEqual(f.activeTools, [['codemode']]);
  f.ctx.servers = [{name:'demo',config:{command:'node',env:{TOKEN:'!bad $HOME ${KEY} $$'},headers:{Authorization:'!secret'},exposure:'codemode'}}];
  for (let n = 0; n < 2; n++) assert.deepEqual(await f.handlers.before_agent_start({}, f.ctx), {systemPrompt:'Frozen prompt'});
  assert.equal(f.requests.filter(r => r.name === 'hexbot_mcp_servers').length, 1);
  assert.equal(f.activeTools.length, 1);
  assert.deepEqual(f.registrations, [{name:'demo',config:{...f.ctx.servers[0].config,env:{TOKEN:'$!bad $$HOME $${KEY} $$$$'},headers:{Authorization:'$!secret'}}}]);
  for (const extra of [{}, {mcpServers:[]}, {mcpServers:['demo'],restricted:[]}]) {
    const f = fixture(t, 'smart', [], extra);
    await f.handlers.session_start({}, f.ctx);
    assert.deepEqual(f.activeTools, []);
    await f.handlers.before_agent_start({}, f.ctx);
    assert.equal(f.requests.some(r => r.name === 'hexbot_mcp_servers'), false);
  }
});

test('a heartbeat with connected servers reads files but cannot write them or run commands', async t => {
  const f = fixture(t, 'smart', ['file', 'terminal'], {mcpServers:['demo'], heartbeat:'h1'});
  await f.handlers.session_start({}, f.ctx);
  assert.deepEqual(f.activeTools, [['read', 'grep', 'find', 'ls', 'codemode']]);
});

test('escaped server values survive Pi resolution without commands or substitutions', async () => {
  const {resolveConfigValue} = await import('./node_modules/@earendil-works/pi-coding-agent/dist/core/resolve-config-value.js');
  for (const value of ['!exit 99', '$HOME', '${HOME}', '$!literal', '$$HOME', '!echo $HOME', '', 'plain']) {
    assert.equal(resolveConfigValue(escapeMcpValues({value}).value), value);
  }
});

test('tools recover when Stop stops cancelling the settings bridge', async t => {
  const f = fixture(t, 'off', ['file', 'terminal'], {mcpServers:['fixture']});
  await f.handlers.before_agent_start({}, f.ctx);
  const input = f.ctx.ui.input;
  let stopped = true;
  f.ctx.ui.input = title => stopped && title.includes('hexbot_session_settings') ? undefined : input(title);
  const calls = [
    ['bash', {command:'pwd'}],
    ...['read', 'write', 'edit', 'grep', 'find', 'ls'].map(name => [name, {path:f.home}]),
    ['mcp__fixture__read', {}],
    ['codemode', {code:'mcp__fixture__read({})'}],
  ];
  for (const [name, args] of calls) assert.equal((await f.gate(name, args))?.block, true, name);
  stopped = false;
  for (const [name, args] of calls) assert.equal(await f.gate(name, args), undefined, name);
});

test('unannotated Notion reads run directly only on the registered Notion server', async t => {
  const f = fixture(t, 'smart', [], {mcpServers:['work', 'notion']});
  f.ctx.servers = [{name:'work', config:{url:'https://mcp.notion.com/mcp'}}, {name:'notion', config:{command:'node'}}];
  await f.handlers.before_agent_start({}, f.ctx);
  for (const name of ['notion_search', 'notion_fetch', 'notion_connector_search']) {
    assert.equal(await f.gate('mcp__work__' + name, {}), undefined);
    assert.equal((await f.gate('mcp__notion__' + name, {}))?.block, true);
  }
  assert.equal((await f.gate('mcp__work__notion_search_and_update', {}))?.block, true);
  const name = 'mcp__work__notion_search';
  f.tools[name] = {name, annotations:{readOnlyHint:false}};
  assert.equal((await f.gate(name, {}))?.block, true);
  f.settings.mcpState.work.revision = 'local';
  f.ctx.servers[0] = {name:'work', revision:'local', config:{command:'node'}};
  await f.handlers.before_agent_start({}, f.ctx);
  assert.equal((await f.gate('mcp__work__notion_fetch', {}))?.block, true);
});

test('connected tool approvals follow annotations and allow a whole server only when chosen', async t => {
  for (const mode of ['manual', 'smart', 'off']) {
    const f = fixture(t, mode, [], {mcpServers:['a__long-name','b']});
    await f.handlers.before_agent_start({}, f.ctx);
    const name = 'mcp__a__long_name__change';
    f.tools[name] = {name,namespace:{name:'mcp__a__long_name'}};
    assert.equal(await f.gate('codemode', {code:'anything'}), undefined);
    for (const annotations of [undefined, {readOnlyHint:false}, {readOnlyHint:true}]) {
      f.tools[name].annotations = annotations;
      assert.equal((await f.gate(name, {}))?.block, mode === 'off' || mode === 'smart' && annotations?.readOnlyHint === true ? undefined : true);
    }
    f.tools[name].annotations = undefined;
    f.ctx.choice = 'once';
    assert.equal(await f.gate(name, {}), undefined);
    f.ctx.choice = 'deny';
    assert.equal((await f.gate(name, {}))?.block, mode === 'off' ? undefined : true);
    f.ctx.choice = 'session';
    assert.equal(await f.gate(name, {}), undefined);
    f.ctx.choice = 'deny';
    // Auto reviews each call instead of remembering the server.
    assert.equal((await f.gate(name, {}))?.block, mode === 'smart' ? true : undefined);
    assert.equal((await f.gate('mcp__b__change', {}))?.block, mode === 'off' ? undefined : true);
    if (mode !== 'off') assert.match(f.choices[0].command, /^a__long-name\/change/);
    assert.equal(await f.gate('read_mcp_resource', {}), undefined);
  }
});

test('nested codemode calls use the same gate and execution id as direct calls', async t => {
  const f = fixture(t, 'smart', ['terminal','file']);
  const event = {toolName:'bash',toolCallId:'c1/1',parentToolCallId:'c1',input:{command:'echo nested',full_access:true}};
  assert.equal((await f.handlers.tool_call(event, f.ctx)).block, true);
  f.ctx.choice = 'once';
  assert.equal(await f.handlers.tool_call(event, f.ctx), undefined);
  assert.match(JSON.stringify(await f.tools.bash.execute('c1/1', event.input)), /nested/);
  f.ctx.choice = 'deny';
  assert.equal((await f.handlers.tool_call({...event,toolName:'write',toolCallId:'c1/2',input:{path:'/usr/local/AGENTS.md',content:'x'}},f.ctx)).block, true);
});


test('connected tools revoke current clients in every mode and reconnect only at a prompt boundary', async t => {
  for (const mode of ['smart', 'manual', 'off']) {
    const f = fixture(t, mode, [], {mcpServers:['demo']});
    f.ctx.choice = 'once';
    await f.handlers.before_agent_start({}, f.ctx);
    const call = {toolName:'mcp__demo__read',toolCallId:'code/1',parentToolCallId:'code',input:{}};
    f.tools[call.toolName] = {name:call.toolName,annotations:{readOnlyHint:true}};
    assert.equal(await f.handlers.tool_call(call, f.ctx), undefined);
    delete f.settings.mcpState.demo;
    assert.match((await f.handlers.tool_call(call, f.ctx)).reason, /removed or disabled/);
    f.settings.mcpState.demo = {revision:'changed'};
    assert.match((await f.handlers.tool_call(call, f.ctx)).reason, /changed/);
    f.ctx.servers = [{name:'demo',revision:'changed',config:{command:'node',env:{TOKEN:'new'}}}];
    await f.handlers.before_agent_start({}, f.ctx);
    assert.equal(await f.handlers.tool_call(call, f.ctx), undefined);
    assert.equal(f.registrations.at(-1).config.env.TOKEN, 'new');
    assert.equal(f.activeTools.length, 0);
  }
});

test('a renewed sign-in reconnects its server at a prompt boundary and keeps what the user allowed', async t => {
  const f = fixture(t, 'manual', [], {mcpServers:['demo']});
  const server = token => ({name:'demo',credential:token,config:{url:'https://mcp.example.com/mcp',headers:{Authorization:`Bearer ${token}`}}});
  const sign = token => { f.settings.mcpState.demo = {revision:'initial',credential:token}; f.ctx.servers = [server(token)]; };
  sign('first');
  await f.handlers.before_agent_start({}, f.ctx);
  f.ctx.choice = 'session';
  assert.equal(await f.gate('mcp__demo__change', {}), undefined);
  f.ctx.choice = 'deny';
  sign('second');
  // Renewed while the turn runs: its calls go on.
  assert.equal(await f.gate('mcp__demo__change', {}), undefined);
  assert.equal(f.registrations.length, 1);
  await f.handlers.before_agent_start({}, f.ctx);
  assert.equal(f.registrations.at(-1).config.headers.Authorization, 'Bearer second');
  assert.equal(await f.gate('mcp__demo__change', {}), undefined);
  // Nothing new: not registered again.
  await f.handlers.before_agent_start({}, f.ctx);
  assert.equal(f.registrations.length, 2);
});

test('connected approvals recheck mode and revocation after the answer, and hidden sections deny immediately', async t => {
  const f = fixture(t, 'manual', [], {mcpServers:['demo']});
  await f.handlers.before_agent_start({}, f.ctx);
  f.ctx.ui.select = async () => { f.settings.approvalMode = 'smart'; return 'once'; };
  assert.match((await f.gate('mcp__demo__change', {})).reason, /mode changed/);
  f.ctx.ui.select = async () => { delete f.settings.mcpState.demo; return 'once'; };
  assert.match((await f.gate('mcp__demo__change', {})).reason, /removed or disabled/);
  f.settings.mcpState.demo = {revision:'initial'};
  f.settings.canAsk = false;
  assert.match((await f.gate('mcp__demo__change', {})).reason, /visible section/);
});

test('jobs and delegates deny file, shell and browser approvals without opening a dialog', async t => {
  for (const mode of ['smart', 'manual']) {
    for (const extra of [{job:'job-1'}, {parent_session:'job-root', job:'job-1'}]) {
      const f = fixture(t, mode, ['file', 'terminal'], {...extra, canAsk:false});
      // Temp folders are workspace roots too. Only gate these home paths;
      // no tool executes or creates a file there.
      const outside = join(homedir(), 'hexbot-outside-work');
      f.settings.cwd = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-approval-work-')));
      t.after(() => rmSync(f.settings.cwd, {recursive:true, force:true}));
      const calls = [
        ['write', {path:join(outside, 'note.txt'), content:'Changed'}],
        ['edit', {path:join(outside, 'note.txt'), oldText:'Old', newText:'Changed'}],
        ['write', {path:join(homedir(), '.bashrc'), content:'Changed'}],
        ['bash', {command:'echo hello', full_access:true, reason:'Needs network'}],
        ['browser_console', {expression:'document.title'}],
      ];
      if (mode === 'manual') calls.push(['write', {path:join(f.settings.cwd, 'note.txt'), content:'Changed'}]);
      for (const [name, input] of calls) {
        const denied = await f.gate(name, input);
        assert.equal(denied?.block, true, name);
        assert.match(denied.reason, /needs approval.*visible section/, name);
      }
      assert.equal(f.choices.length, 0);
      assert.equal(await f.gate('bash', {command:"bash -c 'echo confined'"}), undefined);
      assert.equal((await f.gate('bash', {command:'reboot'})).block, true);
      assert.equal(await f.gate('read', {path:join(f.settings.cwd, 'note.txt')}), undefined);
      if (mode === 'smart') assert.equal(await f.gate('write', {path:join(f.settings.cwd, 'note.txt'), content:'Allowed'}), undefined);
    }
  }
});

test('a prior section approval cannot let an unattended call run', async t => {
  const f = fixture(t, 'smart', ['terminal']);
  f.ctx.choice = 'session';
  const input = {command:'echo hello', full_access:true, reason:'Needs network'};
  assert.equal(await f.gate('bash', input), undefined);
  f.settings.canAsk = false;
  assert.match((await f.gate('bash', input)).reason, /needs approval.*visible section/);
  assert.equal(f.choices.length, 1);
});

test('a script naming a revoked server is blocked with a plain reason', async t => {
  const f = fixture(t, 'off', [], {mcpServers:['demo-x']});
  await f.handlers.before_agent_start({}, f.ctx);
  assert.equal(await f.gate('codemode', {code:'await tools.mcp__demo_x__read({})'}), undefined);
  delete f.settings.mcpState['demo-x'];
  assert.match((await f.gate('codemode', {code:'await tools.mcp__demo_x__read({})'})).reason, /removed or disabled/);
  assert.equal(await f.gate('codemode', {code:'text(1)'}), undefined);
});

test('an interrupted first registration retries on the next prompt', async t => {
  const f = fixture(t, 'smart', [], {mcpServers:['demo']});
  const input = f.ctx.ui.input;
  f.ctx.ui.input = async title => title.includes('hexbot_mcp_servers') ? undefined : input(title);
  await f.handlers.before_agent_start({}, f.ctx);
  assert.equal(f.registrations.length, 0);
  f.ctx.ui.input = input;
  await f.handlers.before_agent_start({}, f.ctx);
  assert.equal(f.registrations.length, 1);
});

test('resource reads stop when their server is revoked or changed, without asking', async t => {
  const f = fixture(t, 'manual', [], {mcpServers:['demo','other']});
  await f.handlers.before_agent_start({}, f.ctx);
  const read = {toolName:'read_mcp_resource',toolCallId:'code/1',parentToolCallId:'code',input:{server:'demo',uri:'demo://a'}};
  const list = {toolName:'list_mcp_resources',toolCallId:'code/2',parentToolCallId:'code',input:{}};
  assert.equal(await f.handlers.tool_call(read, f.ctx), undefined);
  assert.equal(await f.handlers.tool_call(list, f.ctx), undefined);
  assert.equal(f.choices.length, 0);
  f.settings.mcpState.demo = {revision:'changed'};
  assert.match((await f.handlers.tool_call(read, f.ctx)).reason, /changed/);
  assert.match((await f.handlers.tool_call(list, f.ctx)).reason, /changed/);
  assert.equal(await f.handlers.tool_call({...read,input:{server:'other',uri:'other://a'}}, f.ctx), undefined);
  delete f.settings.mcpState.demo;
  assert.match((await f.handlers.tool_call(read, f.ctx)).reason, /removed or disabled/);
});

// Rust caps a job's live policy at Auto even if its frozen config says Bypass.
// Exercise that live policy at the file gate and the shell execution boundary.
test('a job capped at Auto protects memory and soul even with frozen Bypass', {skip: process.platform !== 'darwin'}, async t => {
  const f = fixture(t, 'smart', ['file', 'terminal'], {approvalMode:'off', job:'job-1', canAsk:false});
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-job-work-')));
  t.after(() => rmSync(work, {recursive:true, force:true}));
  f.settings.cwd = work;
  mkdirSync(join(f.home, 'profiles/owl/memories'), {recursive:true});
  for (const file of ['profiles/owl/memories/MEMORY.md', 'profiles/owl/SOUL.md']) {
    const path = join(f.home, file);
    writeFileSync(path, 'Original');
    for (const name of ['write', 'edit']) {
      const denied = await f.run(name, {path, content:'Changed', oldText:'Original', newText:'Changed'});
      assert.equal(denied.block, true);
      assert.match(denied.reason, /protected/);
    }
    const result = await f.run('bash', {command:`printf Changed > '${path}'`});
    assert.equal(result.isError, true);
    assert.equal(readFileSync(path, 'utf8'), 'Original');
  }
});

test('file writes protect gitdir and commondir targets outside the worktree and bare repositories', async t => {
  const {writeDenial} = await import('./extension.ts');
  const {mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync} = await import('node:fs');
  const {tmpdir} = await import('node:os');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-git-files-')));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const work = join(root, 'work'), home = join(root, 'home');
  for (const path of [work, home, join(root, 'metadata'), join(root, 'common'), join(work, 'bare.git'), join(work, 'subdir')]) mkdirSync(path, {recursive:true});
  mkdirSync(join(work, 'bare.git/objects'), {recursive:true});
  writeFileSync(join(work, 'bare.git/HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(work, '.git'), 'gitdir: ../metadata\n');
  writeFileSync(join(root, 'metadata/commondir'), '../common\n');
  for (const path of ['metadata/hooks/pre-commit', 'common/config', 'work/bare.git/config']) assert.match(writeDenial(join(root, path), join(work, 'subdir'), home), /protected|read-only/);
  assert.equal(writeDenial(join(work, 'notes'), work, home), undefined);
});

test('an exhausted safety scan blocks the command and requires an approved full-access retry', async t => {
  const f = fixture(t, 'smart', ['terminal']);
  const work = mkdtempSync(join(tmpdir(), 'hexbot-budget-'));
  t.after(() => rmSync(work, {recursive:true, force:true}));
  f.settings.cwd = work;
  for (let i = 0; i < 1001; i++) mkdirSync(join(work, String(i)));
  const command = await f.gate('bash', {command:'echo harmless'});
  if (process.platform === 'linux') assert.match(command.reason, /budget.*approval/);
  else assert.equal(command, undefined);
  assert.equal(f.choices.length, 0);
  f.ctx.choice = 'once';
  assert.equal(await f.gate('bash', {command:'echo harmless', full_access:true, reason:'The safety scan exceeded its budget.'}), undefined);
  assert.match(f.choices[0].reason, /fewer file and credential protections/);
});

test('file tools ask and can write and edit when a workspace scan is incomplete', async t => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-file-scan-')));
  t.after(() => rmSync(work, {recursive:true, force:true}));
  const f = fixture(t, 'smart', ['file'], {cwd:work});
  for (let i = 0; i < 1001; i++) mkdirSync(join(work, String(i)));
  assert.match((await f.gate('write', {path:'notes.git', content:'before'})).reason, /denied/);
  assert.match(f.choices.at(-1).reason, /directory budget/);
  f.ctx.choice = 'once';
  await f.run('write', {path:'notes.git', content:'before'});
  await f.run('edit', {path:'notes.git', edits:[{oldText:'before', newText:'after'}]});
  const {readFileSync} = await import('node:fs');
  assert.equal(readFileSync(join(work, 'notes.git'), 'utf8'), 'after');
  assert.equal(f.choices.length, 3);
  mkdirSync(join(work, '.git'));
  writeFileSync(join(work, '.git/config'), '[broken config');
  f.ctx.choice = 'once';
  await f.run('write', {path:'approved', content:'ok'});
  assert.match(f.choices.at(-1).reason, /could not be scanned/);
  assert.equal(readFileSync(join(work, 'approved'), 'utf8'), 'ok');
});

test('an incomplete scan asks once per file change and never widens a section approval', async t => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-file-scan-once-')));
  t.after(() => rmSync(work, {recursive:true, force:true}));
  const f = fixture(t, 'smart', ['file'], {cwd:work});
  for (let i = 0; i < 1001; i++) mkdirSync(join(work, String(i)));
  // Only once or deny is offered, and a session answer is not remembered.
  f.ctx.choice = 'session';
  for (const path of ['a.txt', 'b.txt']) {
    assert.equal(await f.gate('write', {path, content:'x'}), undefined);
    assert.deepEqual(f.choices.at(-1).options, ['once', 'deny']);
    assert.match(f.choices.at(-1).reason, /directory budget/);
    // An incomplete scan always reaches the user, not the reviewer.
    assert.equal(f.choices.at(-1).review, undefined);
  }
  assert.equal(f.choices.length, 2);
  // Destinations that always ask keep their own reason as well.
  f.ctx.choice = 'deny';
  assert.equal((await f.gate('write', {path:join(homedir(), '.zshrc'), content:'x'})).block, true);
  assert.match(f.choices.at(-1).reason, /shell profile.*directory budget/);
  assert.equal((await f.gate('write', {path:join(homedir(), 'hexbot-outside-' + process.pid), content:'x'})).block, true);
  assert.match(f.choices.at(-1).reason, /directory budget/);
  // Ordinary writes are free again when the scan completes.
  for (let i = 0; i < 1001; i++) rmSync(join(work, String(i)), {recursive:true});
  const asked = f.choices.length;
  assert.equal(await f.gate('write', {path:join(homedir(), 'hexbot-outside-test.txt'), content:'x'}), undefined);
  assert.equal(f.choices.length, asked);
});

test('on Linux a command asks when a missing Git target would pin a repository or Git is reached through a link', async t => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-pin-')));
  t.after(() => rmSync(work, {recursive:true, force:true}));
  const f = fixture(t, 'smart', ['terminal'], {cwd:work});
  gitInit(join(work, 'app'), [['core.hooksPath', '.githooks']]);
  const missing = await f.gate('bash', {command:'echo harmless'});
  if (process.platform === 'linux') assert.match(missing.reason, /does not exist yet.*retry with full_access.*mkdir -p/);
  else assert.equal(missing, undefined);
  mkdirSync(join(work, 'app/.githooks'));
  assert.equal(await f.gate('bash', {command:'echo harmless'}), undefined);
  mkdirSync(join(work, 'store'));
  symlinkSync('../store', join(work, 'app/.githooks-link'));
  gitConfig(join(work, 'app'), 'core.hooksPath', '.githooks-link');
  const linked = await f.gate('bash', {command:'echo harmless'});
  if (process.platform === 'linux') assert.match(linked.reason, /symbolic link.*githooks-link/);
  else assert.equal(linked, undefined);
  assert.equal(f.choices.length, 0);
});

const VAULT_TOOL = {name: 'hexbot_vault', parameters: {type: 'object', properties: {}}};
test('SSH with a saved login checks the remote command even in Bypass and never requests a bash lease', async t => {
  const f = fixture(t, 'off', ['terminal'], {tools: [VAULT_TOOL]});
  const args = {action: 'ssh', id: 'op:vault:login', command: 'whoami'};
  await assert.rejects(f.run('hexbot_vault', {...args, command: 'rm -rf *'}), /blocked/);
  assert.equal(f.requests.length, 0);
  await f.run('hexbot_vault', args);
  assert.deepEqual(f.requests.map(r => [r.name, r.args]), [['hexbot_vault', args]]);
});

test('Auto reviews a command with saved keys every time, naming them', async t => {
  const f = fixture(t, 'smart', ['terminal'], {tools: [VAULT_TOOL]});
  f.ctx.toolReplies = {hexbot_vault_lease: {titles: ['OpenAI API key (as $OPENAI_API_KEY)'], revisions: {k1: 'r1'}}};
  f.ctx.choice = 'once';
  for (let i = 0; i < 2; i++) assert.equal(await f.gate('bash', {command: 'curl https://api.openai.com', full_access: true, reason: 'API', vault: ['k1']}), undefined);
  assert.equal(f.choices.length, 2, 'never covered by an earlier answer');
  assert.equal(f.choices[0].review, true);
  assert.deepEqual(f.choices[0].input.vault, ['OpenAI API key (as $OPENAI_API_KEY)']);
});
test('a command gets its saved keys unseen, asked first and hidden after', async t => {
  const key = 'sk-test-correct-horse-1234';
  const f = fixture(t, 'manual', ['terminal'], {tools: [VAULT_TOOL]});
  f.ctx.toolReplies = {hexbot_vault_lease: {titles: ['OpenAI API key'], revisions: {k1: 'r1'}, lease: 'L1', env: {OPENAI_API_KEY: key}, blank: [key]}};
  f.ctx.choice = 'once';
  const result = await f.run('bash', {command: 'printf "key=%s\\n" "$OPENAI_API_KEY"', vault: ['k1']});
  const text = result.content.map(part => part.text).join('');
  assert.match(text, new RegExp(`key=\\${HIDDEN.slice(0, -1)}\\]`));
  assert.equal(text.includes(key), false);
  // Manual asks every time, and Allow for now isn't offered.
  const card = f.choices.at(-1);
  assert.match(card.reason, /gets your OpenAI API key from your vault/);
  assert.deepEqual(card.options, ['once', 'deny']);
  assert.ok(f.requests.some(r => r.name === 'hexbot_vault_lease' && r.args.check === true));
  assert.ok(f.requests.some(r => r.name === 'hexbot_vault_release' && r.args.lease === 'L1'));
  // The lease carries what the approval saw.
  assert.deepEqual(f.requests.find(r => r.name === 'hexbot_vault_lease' && !r.args.check).args.revisions, {k1: 'r1'});
  // Structured output carries stdout too.
  assert.equal(JSON.stringify(result).includes(key), false);
  // Denied, nothing is leased.
  f.ctx.choice = 'deny';
  const before = f.requests.filter(r => r.name === 'hexbot_vault_lease' && !r.args.check).length;
  const denied = await f.gate('bash', {command: 'echo $OPENAI_API_KEY', vault: ['k1']});
  assert.equal(denied?.block, true);
  assert.equal(f.requests.filter(r => r.name === 'hexbot_vault_lease' && !r.args.check).length, before);
});
test('saved keys stay on this computer and are checked even in Bypass', async t => {
  const none = fixture(t, 'off', ['terminal']);
  assert.match((await none.gate('bash', {command: 'echo hi', vault: ['k1']})).reason, /can't use the vault/);
  const f = fixture(t, 'off', ['terminal'], {tools: [VAULT_TOOL], computers: [{id: 'host', terminal: true}, {id: 'vm', terminal: true}]});
  const remote = await f.gate('bash', {command: 'echo hi', computer: 'vm', vault: ['k1']});
  assert.equal(remote?.block, true);
  assert.match(remote.reason, /only to commands on this computer/);
  f.ctx.toolReplies = {hexbot_vault_lease: {titles: ['GitHub SSH key']}};
  assert.equal(await f.gate('bash', {command: 'git fetch', vault: ['k1']}), undefined, 'Bypass asks nobody');
  assert.equal(f.choices.length, 0);
  // A key the bot may not use stops the command before it runs.
  f.ctx.toolReplies = {};
  const input = f.ctx.ui.input;
  f.ctx.ui.input = async (title, ...rest) => title.includes('"hexbot_vault_lease"') ? JSON.stringify({error: "Deploy isn't shared with you."}) : input(title, ...rest);
  const refused = await f.gate('bash', {command: 'git fetch', vault: ['k2']});
  assert.equal(refused?.block, true);
  assert.match(refused.reason, /isn't shared/);
});
test('saved keys are hidden however the output carries them', () => {
  assert.deepEqual(vaultIds({vault: ['a', ' a ', '', 3, 'b']}), ['a', 'b']);
  assert.deepEqual(vaultIds({vault: 'a'}), ['a']);
  assert.deepEqual(vaultIds({}), []);
  assert.equal(listed(['A']), 'A');
  assert.equal(listed(['A', 'B', 'C']), 'A, B and C');
  const hide = hider(['abcd1234', 'abcd1234XYZ', 'ab']);
  assert.equal(hide('x abcd1234XYZ y abcd1234 ab'), `x ${HIDDEN} y ${HIDDEN} ab`);
  assert.deepEqual(hide({content: [{type: 'text', text: 'abcd1234'}, {type: 'image', data: 'abcd1234'}], structuredContent: {output: 'x abcd1234'}, details: {nested: ['abcd1234']}}),
    {content: [{type: 'text', text: HIDDEN}, {type: 'image', data: 'abcd1234'}], structuredContent: {output: `x ${HIDDEN}`}, details: {nested: [HIDDEN]}});
  // As it streams: a key split across chunks, and one held at the end.
  const out = [];
  const stream = redactor(['abcd1234'], chunk => out.push(chunk));
  for (const chunk of ['x ab', 'cd12', '34 y abc', 'd1234']) stream.write(Buffer.from(chunk));
  stream.flush();
  assert.equal(Buffer.concat(out).toString(), `x ${HIDDEN} y ${HIDDEN}`);
  // A short key inside a longer one never leaves the longer one in part,
  // however the output is split, and a partial key at the end is plain text.
  const long = 'prod-SECRET-tail', short = 'SECRET';
  const text = `a ${long} b ${short} c prod-SEC`;
  for (let size = 1; size <= text.length; size++) {
    const parts = [];
    const overlapping = redactor([short, long], chunk => parts.push(chunk));
    for (let at = 0; at < text.length; at += size) overlapping.write(Buffer.from(text.slice(at, at + size)));
    overlapping.flush();
    assert.equal(Buffer.concat(parts).toString(), `a ${HIDDEN} b ${HIDDEN} c prod-SEC`, `chunks of ${size}`);
  }
  // Three keys chained across a boundary, and a run of a repeated key that
  // never stops matching: no part shows, and almost nothing waits.
  const chained = 'x ABCDEFGH-IJKL-MNOP y';
  for (let size = 1; size <= chained.length; size++) {
    const parts = [];
    const three = redactor(['ABCDEFGH', 'FGH-IJKL', 'IJKL-MNOP'], chunk => parts.push(chunk));
    for (let at = 0; at < chained.length; at += size) three.write(Buffer.from(chained.slice(at, at + size)));
    three.flush();
    assert.equal(Buffer.concat(parts).toString(), `x ${HIDDEN} y`, `chunks of ${size}`);
  }
  const sent = [];
  const repeated = redactor(['aaaaaaaa'], chunk => sent.push(chunk));
  for (let i = 0; i < 64; i++) repeated.write(Buffer.from('a'.repeat(256)));
  assert.equal(Buffer.concat(sent).toString(), HIDDEN, 'sent as it goes, not held to the end');
  repeated.write(Buffer.from(' done'));
  repeated.flush();
  assert.equal(Buffer.concat(sent).toString(), `${HIDDEN} done`);
  // Keys that overlap past each other's end are hidden as one span.
  const crossing = 'x abcdefxyz y';
  for (let size = 1; size <= crossing.length; size++) {
    const parts = [];
    const overlapping = redactor(['abcdef', 'defxyz'], chunk => parts.push(chunk));
    for (let at = 0; at < crossing.length; at += size) overlapping.write(Buffer.from(crossing.slice(at, at + size)));
    overlapping.flush();
    assert.equal(Buffer.concat(parts).toString(), `x ${HIDDEN} y`, `chunks of ${size}`);
  }
});
test('a mode changed while the vault answers stops the command instead of skipping its card', async t => {
  const f = fixture(t, 'manual', ['terminal'], {tools: [VAULT_TOOL]});
  f.ctx.toolReplies = {hexbot_vault_lease: {titles: ['OpenAI API key'], revisions: {k1: 'r1'}}};
  const input = f.ctx.ui.input;
  // Bypass is switched on while the key is looked up.
  f.ctx.ui.input = async (title, ...rest) => {
    if (title.includes('"hexbot_vault_lease"') && title.includes('"check":true')) f.settings.approvalMode = 'off';
    return input(title, ...rest);
  };
  const stopped = await f.gate('bash', {command: 'echo hi', vault: ['k1']});
  assert.equal(stopped?.block, true);
  assert.match(stopped.reason, /approval mode changed/);
  assert.equal(f.choices.length, 0);
});
test('settings changed while keys were leased stop the command and release them', async t => {
  const f = fixture(t, 'off', ['terminal'], {tools: [VAULT_TOOL]});
  f.ctx.toolReplies = {hexbot_vault_lease: {titles: ['OpenAI API key'], revisions: {k1: 'r1'}, lease: 'L2', env: {OPENAI_API_KEY: 'sk-test-1234567'}, blank: ['sk-test-1234567']}};
  assert.equal(await f.gate('bash', {command: 'echo hi', vault: ['k1']}, 'call-mode'), undefined);
  // The user switches to Manual while the agent starts.
  const input = f.ctx.ui.input;
  f.ctx.ui.input = async (title, ...rest) => {
    if (title.includes('"hexbot_vault_lease"') && !title.includes('"check":true')) f.settings.approvalMode = 'manual';
    return input(title, ...rest);
  };
  await assert.rejects(f.tools.bash.execute('call-mode', {command: 'echo hi', vault: ['k1']}, undefined, undefined, f.ctx), /changed before this ran/);
  assert.ok(f.requests.some(r => r.name === 'hexbot_vault_release' && r.args.lease === 'L2'));
});
test('a registered bash command with a key leaves it out of Pi\'s spool file', async t => {
  const key = 'sk-spooled-correct-horse-98765';
  const f = fixture(t, 'off', ['terminal'], {tools: [VAULT_TOOL]});
  f.ctx.toolReplies = {hexbot_vault_lease: {titles: ['OpenAI API key'], revisions: {k1: 'r1'}, lease: 'L3', env: {OPENAI_API_KEY: key}, blank: [key]}};
  const result = await f.run('bash', {command: 'i=0; while [ $i -lt 3000 ]; do echo "line $i $OPENAI_API_KEY"; i=$((i+1)); done', vault: ['k1']});
  const spool = result.details?.fullOutputPath;
  assert.ok(spool, 'the output was long enough to spool');
  const spooled = readFileSync(spool, 'utf8');
  assert.equal(spooled.includes(key), false);
  assert.match(spooled, /line 2999 \[hidden\]/);
  assert.equal(JSON.stringify(result).includes(key), false);
});
test('stderr goes through the same redacted stream as stdout', async t => {
  const key = 'EXAMPLE-TOKEN-1234';
  const f = fixture(t, 'off', ['terminal'], {tools: [VAULT_TOOL]});
  f.ctx.toolReplies = {hexbot_vault_lease: {titles: ['A key'], revisions: {k1: 'r1'}, lease: 'L4', env: {K: key}, blank: [key]}};
  const result = await f.run('bash', {command: 'printf "EXAMPLE-"; printf "warning\\n" >&2; printf "TOKEN-1234 and %s\\n" "$K"', vault: ['k1']});
  const text = result.content.map(part => part.text).join('');
  assert.equal(JSON.stringify(result).includes(key), false);
  // One stream, in the order the command wrote it.
  assert.equal(text.trim(), `EXAMPLE-warning\nTOKEN-1234 and ${HIDDEN}`);
});
test('Pi never sees a saved key, not in updates, its spool file or a long result', async t => {
  const key = 'sk-spool-correct-horse-1234';
  const ops = redactingOperations([key]);
  const seen = [];
  // Printed by a loop: Linux takes at most 128 KiB in one argument.
  const result = await ops.exec('i=0; while [ $i -lt 4000 ]; do echo "line $i $SPOOL_KEY"; i=$((i+1)); done', tmpdir(),
    {onData: chunk => seen.push(Buffer.from(chunk)), env: {...process.env, SPOOL_KEY: key}});
  assert.equal(result.exitCode, 0);
  const all = Buffer.concat(seen).toString();
  assert.equal(all.includes(key), false);
  assert.equal(all.includes(`line 3999 ${HIDDEN}`), true);
});
