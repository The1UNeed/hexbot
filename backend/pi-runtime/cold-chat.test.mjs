import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager} from '@earendil-works/pi-coding-agent';
import {createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import hexbot, {cacheExpired, COLD_CHAT_SUMMARY_MS, COLD_CHAT_TOKENS} from './extension.ts';

const MINUTE = 60_000;
const text = message => typeof message.content === 'string' ? message.content : message.content.filter(block => block.type === 'text').map(block => block.text).join('');

// The installed Pi with Hexbot's extension, writing its own summaries; only the
// provider and the daemon bridge are fixtures. Replies are dated `age` ago and
// report `tokens` of prompt. `log` lists provider requests in order.
async function fixture(t, {knownCache = true} = {}) {
  const home = mkdtempSync(join(tmpdir(), 'hexbot-cold-chat-'));
  const previous = process.env.HEXBOT_SESSION_CONFIG;
  process.env.HEXBOT_SESSION_CONFIG = join(home, 'session.json');
  const config = {home, cwd:home, prompt:'Prompt', tools:[], provider:'cold-fixture', model:'fixture', approvalMode:'off'};
  writeFileSync(process.env.HEXBOT_SESSION_CONFIG, JSON.stringify(config));
  t.after(() => {
    if (previous === undefined) delete process.env.HEXBOT_SESSION_CONFIG;
    else process.env.HEXBOT_SESSION_CONFIG = previous;
    rmSync(home, {recursive:true, force:true});
  });
  const state = {age:10 * MINUTE, tokens:COLD_CHAT_TOKENS + 20_000, chatMessage:true, model:'fixture', summary:'ok', bridge:undefined, prompt:undefined, log:[], requests:[], errors:[], summarising:undefined};
  // Enough to keep the latest exchange whole, so a summary is one request.
  const settingsManager = SettingsManager.inMemory({compaction:{enabled:true, reserveTokens:16384, keepRecentTokens:3}, retry:{enabled:false}});
  let session;
  let sessionFile;
  const start = async () => {
    const resourceLoader = new DefaultResourceLoader({cwd:home, agentDir:home, settingsManager,
      noExtensions:true, noSkills:true, noPromptTemplates:true, noThemes:true, noContextFiles:true,
      extensionFactories:[hexbot, pi => {
        pi.registerProvider('cold-fixture', {
          api:'cold-fixture', apiKey:'fixture', baseUrl:'fixture://local',
          models:['fixture', 'other'].map(id => ({id, name:id, reasoning:false, input:['text'], cost:{input:0, output:0, cacheRead:0, cacheWrite:0}, ...(knownCache && {promptCache:{short:300, long:3600}}), contextWindow:1_000_000, maxTokens:4096})),
          streamSimple(model, context, options) {
            const stream = createAssistantMessageEventStream();
            const messages = context.messages.map(message => `${message.role}:${text(message)}`);
            // Pi never caches its summary requests.
            const summary = options.cacheRetention === 'none';
            (async () => {
              await options.onPayload?.({}, model);
              state.log.push(summary ? 'summary' : 'reply');
              if (summary) state.summaryPrompt = messages.at(-1);
              if (!summary) state.requests.push(messages);
              let stopReason = 'stop';
              if (summary && state.summary === 'hold') {
                const aborted = new Promise(resolve => options.signal.addEventListener('abort', resolve, {once:true}));
                state.summarising.resolve(options.signal);
                await aborted;
              }
              if (options.signal?.aborted) stopReason = 'aborted';
              else if (summary && state.summary === 'fail') stopReason = 'error';
              const input = stopReason === 'stop' ? state.tokens : 0;
              const output = {role:'assistant', api:model.api, provider:model.provider, model:model.id,
                content:[{type:'text', text:summary ? 'Summary of older messages' : 'Reply'}], stopReason, timestamp:Date.now() - state.age,
                ...(stopReason === 'error' && {errorMessage:'summary failed'}),
                usage:{input, output:10, cacheRead:0, cacheWrite:0, totalTokens:input + 10, cost:{input:0, output:0, cacheRead:0, cacheWrite:0, total:0}}};
              stream.push(stopReason === 'stop' ? {type:'done', reason:'stop', message:output} : {type:'error', reason:stopReason, error:output});
              stream.end();
            })();
            return stream;
          },
        });
      }],
    });
    await resourceLoader.reload();
    const modelRuntime = await ModelRuntime.create({authPath:join(home, 'auth.json'), modelsPath:null, modelsStorePath:join(home, 'models-cache.json'), refreshOnCreate:false});
    const sessionManager = sessionFile ? SessionManager.open(sessionFile) : SessionManager.create(home, join(home, 'sessions'));
    ({session} = await createAgentSession({cwd:home, agentDir:home, modelRuntime, resourceLoader, settingsManager, sessionManager, tools:[]}));
    sessionFile = sessionManager.getSessionFile();
    await session.bindExtensions({
      uiContext:{async input(title) {
        const {name, args} = JSON.parse(title.slice('__HEXBOT_TOOL__'.length));
        if (name === 'hexbot_session_settings') {
          if (state.bridge) return state.bridge();
          return JSON.stringify({result:{...config, model:state.model, chatMessage:state.chatMessage}});
        }
        if (name === 'hexbot_session_prompt') return JSON.stringify({result:args.adopt ? {adopted:true} : state.prompt ? {text:state.prompt} : null});
        if (name === 'hexbot_mcp_servers') return JSON.stringify({result:[]});
        return JSON.stringify({result:null});
      }, notify() {}},
      commandContextActions:{
        waitForIdle:() => session.waitForIdle(),
        navigateTree:(id, options) => session.navigateTree(id, options),
      },
      onError:error => state.errors.push(error.error),
    });
    await session.setModel(modelRuntime.getModel('cold-fixture', 'fixture'));
  };
  await start();
  t.after(() => { assert.deepEqual(state.errors, []); session.dispose(); });
  return {get session() { return session; }, state, async restart() {
    session.dispose();
    await start();
  }};
}

const inputs = session => session.sessionManager.getBranch().filter(entry => entry.type === 'message' && entry.message.role === 'user');
const compactions = session => session.sessionManager.getEntries().filter(entry => entry.type === 'compaction').length;

// As Pi's cache warmer saves a refresh, under the name its provider gives it.
const keepWarm = (f, model) => f.session.sessionManager.appendUsage('cache_warm', 'cold-fixture', `${model}-20260101`, {input:0, output:1, cacheRead:120_000, cacheWrite:0});

// An earlier exchange, so there is something older than what Pi keeps.
async function chat(f) {
  f.state.chatMessage = false;
  await f.session.prompt('First');
  await f.session.prompt('Second');
  f.state.chatMessage = true;
  f.state.log.length = 0;
}

for (const restart of [false, true]) {
  test(`a message to a cold, large chat summarises it before the reply, once${restart ? ', after Pi restarts' : ''}`, {timeout:30000}, async t => {
    const f = await fixture(t);
    await chat(f);
    if (restart) await f.restart();
    f.state.prompt = 'Changed prompt';
    f.state.age = 0;
    f.state.tokens = 30_000;
    await f.session.prompt('Back again');
    assert.deepEqual(f.state.log, ['summary', 'reply']);
    assert.equal(compactions(f.session), 1);
    if (!restart) assert.match(f.state.summaryPrompt, /under 400 words/);
    const request = f.state.requests.at(-1);
    // The run that follows is new, so it starts on the current prompt.
    assert.equal(request[0], 'system:Changed prompt');
    assert.ok(request.some(message => message.includes('Summary of older messages')));
    assert.ok(!request.includes('user:First'));
    assert.equal(request.at(-1), 'user:Back again');
    assert.equal(inputs(f.session).filter(entry => text(entry.message) === 'Back again').length, 1);
    await f.session.prompt('And again');
    assert.deepEqual(f.state.log, ['summary', 'reply', 'reply']);
  });
}

for (const [name, change] of [
  ['warm', {age:MINUTE}],
  ['small', {tokens:COLD_CHAT_TOKENS - 20_000}],
]) {
  test(`a ${name} chat is not summarised`, {timeout:30000}, async t => {
    const f = await fixture(t);
    Object.assign(f.state, change);
    await chat(f);
    await f.session.prompt('Back again');
    assert.deepEqual(f.state.log, ['reply']);
  });
}

test('work the owner did not start, rooms and jobs are not summarised', {timeout:30000}, async t => {
  const f = await fixture(t);
  await chat(f);
  f.state.chatMessage = false;
  await f.session.prompt('Background result');
  assert.deepEqual(f.state.log, ['reply']);
});

test('a model with no known cache lifetime waits a day', {timeout:30000}, async t => {
  for (const [age, log] of [[23 * 60 * MINUTE, ['reply']], [25 * 60 * MINUTE, ['summary', 'reply']]]) {
    const f = await fixture(t, {knownCache:false});
    f.state.age = age;
    await chat(f);
    await f.session.prompt('Back again');
    assert.deepEqual(f.state.log, log);
  }
});

test("a fallback's reply does not hide the chosen model's expired cache", {timeout:30000}, async t => {
  const f = await fixture(t);
  await chat(f);
  Object.assign(f.state, {model:'other', age:MINUTE, chatMessage:false});
  // Twice, so Pi's cut does not fall on the switch and split the turn there.
  await f.session.prompt('Answered by the fallback');
  await f.session.prompt('And again');
  keepWarm(f, 'other');
  Object.assign(f.state, {model:'fixture', chatMessage:true});
  await f.session.prompt('Back on the chosen model');
  assert.deepEqual(f.state.log, ['reply', 'reply', 'summary', 'reply']);
  assert.equal(compactions(f.session), 1);
});

test('Pi keeping the chosen model warm counts, whatever its provider calls it', {timeout:30000}, async t => {
  for (const restart of [false, true]) {
    const f = await fixture(t);
    await chat(f);
    keepWarm(f, 'fixture');
    if (restart) await f.restart();
    await f.session.prompt('Back again');
    assert.deepEqual(f.state.log, ['reply']);
  }
});

test('choosing a new model in a warm chat does not summarise it', {timeout:30000}, async t => {
  const f = await fixture(t);
  f.state.age = MINUTE;
  await chat(f);
  f.state.model = 'other';
  await f.session.prompt('Try another model');
  assert.deepEqual(f.state.log, ['reply']);
});

test('a failed summary does not stop the reply', {timeout:30000}, async t => {
  const f = await fixture(t);
  await chat(f);
  f.state.summary = 'fail';
  await f.session.prompt('Back again');
  assert.deepEqual(f.state.log, ['summary', 'reply']);
  assert.equal(compactions(f.session), 0);
  assert.ok(f.state.requests.at(-1).includes('user:First'));
  assert.equal(f.state.requests.at(-1).at(-1), 'user:Back again');
});

test('a slow optional summary yields to the reply with the original context intact', {timeout:30000}, async t => {
  const f = await fixture(t);
  await chat(f);
  f.state.summary = 'hold';
  f.state.summarising = Promise.withResolvers();
  t.mock.timers.enable({apis:['setTimeout']});
  const run = f.session.prompt('Back again');
  await f.state.summarising.promise;
  t.mock.timers.tick(COLD_CHAT_SUMMARY_MS);
  await run;
  assert.deepEqual(f.state.log, ['summary', 'reply']);
  assert.equal(compactions(f.session), 0);
  assert.ok(f.state.requests.at(-1).includes('user:First'));
  assert.equal(f.state.requests.at(-1).at(-1), 'user:Back again');
});

test('Stop during the summary keeps the message and the whole chat, and asks for no reply', {timeout:30000}, async t => {
  const f = await fixture(t);
  await chat(f);
  f.state.summary = 'hold';
  f.state.summarising = Promise.withResolvers();
  const run = f.session.prompt('Back again');
  await f.state.summarising.promise;
  await f.session.abort();
  await run;
  assert.deepEqual(f.state.log, ['summary']);
  assert.equal(compactions(f.session), 0);
  assert.equal(text(inputs(f.session).at(-1).message), 'Back again');
  assert.equal(f.session.sessionManager.getBranch().findLast(entry => entry.type === 'message').message.stopReason, 'aborted');
  // The stopped request never reached the provider, so the chat is still cold.
  f.state.summary = 'ok';
  await f.session.prompt('Carry on');
  assert.deepEqual(f.state.log, ['summary', 'summary', 'reply']);
  assert.equal(f.state.requests.at(-1).at(-1), 'user:Carry on');
});

test('Stop during the summary does not start another for a full context', {timeout:30000}, async t => {
  const f = await fixture(t);
  // Over Pi's own limit too, because its summaries have been failing.
  f.state.tokens = 990_000;
  f.state.summary = 'fail';
  await chat(f);
  f.state.summary = 'hold';
  f.state.summarising = Promise.withResolvers();
  t.mock.timers.enable({apis:['setTimeout']});
  const run = f.session.prompt('Back again');
  const signal = await f.state.summarising.promise;
  t.mock.timers.tick(COLD_CHAT_SUMMARY_MS);
  assert.equal(signal.aborted, false, 'a required summary can take longer');
  f.state.summary = 'ok';
  await f.session.abort();
  await run;
  assert.deepEqual(f.state.log, ['summary']);
  assert.equal(compactions(f.session), 0);
  assert.equal(text(inputs(f.session).at(-1).message), 'Back again');
});

test('Stop before the summary starts keeps the message and asks for nothing', {timeout:30000}, async t => {
  const f = await fixture(t);
  await chat(f);
  // Stop answers a pending daemon request with nothing.
  let asked = 0;
  f.state.bridge = () => { asked++; };
  await f.session.prompt('Back again');
  assert.deepEqual(f.state.log, []);
  assert.equal(asked, 1, 'the stopped run sets nothing up');
  assert.equal(text(inputs(f.session).at(-1).message), 'Back again');
  f.state.bridge = undefined;
  await f.session.prompt('Carry on');
  assert.deepEqual(f.state.log, ['summary', 'reply']);
});

test('recalling the message that summarised the chat keeps the summary', {timeout:30000}, async t => {
  const f = await fixture(t);
  await chat(f);
  await f.session.prompt('Back again');
  await f.session.prompt(`/hexbot-recall ${inputs(f.session).at(-1).id}`);
  await f.session.prompt('Something else');
  assert.deepEqual(f.state.log, ['summary', 'reply', 'reply']);
  assert.ok(f.state.requests.at(-1).some(message => message.includes('Summary of older messages')));
  assert.ok(!f.state.requests.at(-1).includes('user:Back again'));
});

test('the cache counts from the last request the provider read', () => {
  const now = Date.parse('2026-01-02T00:00:00Z');
  const model = {provider:'anthropic', id:'main', promptCache:{short:300, long:3600}};
  const reply = (minutes, {stopReason = 'stop', input = 0, cacheRead = 0, provider = 'anthropic', id = 'main'} = {}) => ({type:'message', message:{role:'assistant', provider, model:id, stopReason, usage:{input, cacheRead, cacheWrite:0}, timestamp:now - minutes * MINUTE}});
  const expired = (...entries) => cacheExpired(entries, model, now);
  assert.equal(expired(), false, 'a new chat has no cache to lose');
  assert.equal(expired(reply(5)), false);
  assert.equal(expired(reply(6)), true);
  // Local servers may report no usage; a finished reply still counts.
  assert.equal(expired(reply(60), reply(1)), false);
  // A request that failed, or was stopped, before it was read does not.
  assert.equal(expired(reply(60), reply(1, {stopReason:'error'})), true);
  assert.equal(expired(reply(60), reply(1, {stopReason:'aborted'})), true);
  assert.equal(expired(reply(60), reply(1, {stopReason:'aborted', cacheRead:9})), false);
  // Pi keeping the cache warm during a long tool call counts; other usage does not.
  // It is the model's in use, whatever name its provider gave it.
  const usage = kind => ({type:'usage', kind, provider:'anthropic', model:'alias-20260101', timestamp:new Date(now - MINUTE).toISOString()});
  const change = id => ({type:'model_change', provider:'anthropic', modelId:id});
  const warm = usage('cache_warm');
  assert.equal(expired(reply(60), warm), false);
  assert.equal(expired(reply(60), usage('other')), true);
  // A fallback's refresh is not this one's, before or after it has replied.
  assert.equal(expired(reply(60), reply(60, {id:'fallback'}), warm), true);
  assert.equal(expired(reply(60), change('fallback'), warm), true);
  assert.equal(expired(reply(60, {id:'fallback'}), reply(60), change('fallback'), change('main'), warm), false);
  // A reply says which model is in use when a switch was left on another branch.
  assert.equal(expired(change('fallback'), reply(60), warm), false);
  // Each model has its own cache, also under one provider.
  for (const other of [{id:'fallback'}, {provider:'openai'}]) {
    assert.equal(expired(reply(12), reply(1, other)), true);
    assert.equal(expired(reply(1), reply(12, other)), false);
    // One not used here yet goes by the latest request of any.
    assert.equal(expired(reply(1, other)), false);
    assert.equal(expired(reply(6, other)), true);
  }
  // A user message alone is not a request.
  assert.equal(expired(reply(60), {type:'message', message:{role:'user', timestamp:now}}), true);
});
