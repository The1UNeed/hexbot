import assert from 'node:assert/strict';
import test from 'node:test';
import { registerAcp } from './acp.ts';

const context = {messages: [
  {role: 'system', content: 'Persona', toolsAdded: [{name: 'memory', description: 'Remember', parameters: {type: 'object'}}], timestamp: 0},
  {role: 'user', content: [{type: 'text', text: 'Remember tea'}], timestamp: 1},
]};
const model = {api: 'hexbot-acp', provider: 'copilot-acp', id: 'copilot-acp'};
test('ACP stream retains Pi tools and emits text, thinking, tool calls, and completion', async () => {
  const calls = [
    {id: 'first', name: 'skill_view', arguments: {names: ['pdf', 'xlsx']}},
    {id: 'second', name: 'memory', arguments: {action: 'read'}},
  ];
  let provider;
  registerAcp({registerProvider(name, value) {assert.equal(name, 'copilot-acp');provider = value;}}, {}, async (name, args) => {
    assert.equal(name, 'hexbot_acp_complete');
    assert.equal(args.context.systemPrompt, 'Persona');
    assert.equal(args.context.tools[0].name, 'memory');
    assert.deepEqual(args.context.messages, [context.messages[1]]);
    assert.equal(args.checked, true);
    return {text: 'Done', thinking: 'Reason', toolCalls: calls};
  });
  const stream = provider.streamSimple(model, context, {onPayload: value => ({...value, checked: true})});
  const events = [];
  for await (const event of stream) events.push(event.type);
  assert.deepEqual(events, ['start', 'thinking_start', 'thinking_delta', 'thinking_end', 'text_start', 'text_delta', 'text_end', 'toolcall_start', 'toolcall_delta', 'toolcall_end', 'toolcall_start', 'toolcall_delta', 'toolcall_end', 'done']);
  const result = await stream.result();
  assert.equal(result.stopReason, 'toolUse');
  assert.deepEqual(result.content.slice(-2), calls.map(call => ({type: 'toolCall', ...call})));
});
test('ACP stream propagates transport failures and aborted requests', async () => {
  let provider;
  registerAcp({registerProvider(_name, value) {provider = value;}}, {}, async () => {throw new Error('Login required');});
  let result = await provider.streamSimple(model, context).result();
  assert.equal(result.stopReason, 'error'); assert.equal(result.errorMessage, 'Login required');
  result = await provider.streamSimple(model, context, {signal: AbortSignal.abort()}).result();
  assert.equal(result.stopReason, 'aborted');
});
