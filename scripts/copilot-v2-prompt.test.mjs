import assert from 'node:assert/strict';
import { test } from 'node:test';
import { V2_INSTRUCTIONS, MUSE_STANDARD_INSTRUCTIONS } from '../production-runtime/backend/runtime/ai-copilot/v2/instructions.js';

// Set before importing the agent so tests never load local environment files.
process.env.NODE_ENV = 'test';
const { AutonomousV2Agent } = await import('../production-runtime/backend/runtime/ai-copilot/v2/agent.js');
const { V2ToolConnector } = await import('../production-runtime/backend/runtime/ai-copilot/v2/tools.js');

function harness(outputs, memories = async () => [], execute = async () => []) {
  const prompts = [];
  const conversation = { id: 'prompt-test', messages: [], state: {} };
  const provider = { async toolTurn(instructions) {
    prompts.push(instructions);
    assert.ok(outputs.length, 'Unexpected model call');
    return { output: outputs.shift() };
  } };
  const tools = { async authorize() {}, definitions: () => [], execute };
  const store = { async open() { return conversation; }, async claim() { return 'lease'; },
    memories, async save() {} };
  return { agent: new AutonomousV2Agent(provider, tools, store), prompts };
}

const message = text => [{ type: 'message', content: [{ type: 'output_text', text }] }];
const scope = { userId: 'test-user', organizationId: 'test-org', branchId: 'test-branch' };

test('fresh and continuing v2 conversations always receive the canonical MUSE prompt', async () => {
  const { agent, prompts } = harness([message('First response'), message('Follow-up response')]);
  await agent.run({ message: 'Hello' }, scope);
  await agent.run({ message: 'Continue', conversationId: 'prompt-test' }, scope);
  assert.equal(prompts.length, 2);
  for (const prompt of prompts) {
    assert.equal(prompt, V2_INSTRUCTIONS);
    assert.ok(prompt.startsWith(MUSE_STANDARD_INSTRUCTIONS));
  }
});

test('fresh conversations receive current scoped guidance and a missing store does not stop chat', async () => {
  let reads = 0;
  const { agent, prompts } = harness([message('One'), message('Two'), message('Three')], async requestedScope => {
    assert.deepEqual(requestedScope, scope);
    if (++reads === 1) return [{ category: 'rule', key: 'readback', value: 'Read back the number.', evidence: 'private evidence' }];
    if (reads === 2) return [];
    throw new Error('Memory offline');
  });
  for (const text of ['First conversation', 'After delete', 'Store offline']) {
    const result = await agent.run({ message: text }, scope);
    assert.equal(result.status, 'completed');
  }
  assert.match(prompts[0], /SHOP MEMORY \(advisory only\)/);
  assert.match(prompts[0], /Read back the number\./);
  assert.doesNotMatch(prompts[0], /private evidence/);
  assert.equal(prompts[1], V2_INSTRUCTIONS);
  assert.equal(prompts[2], V2_INSTRUCTIONS);
});

test('a durable correction saves current user wording and never saves the model paraphrase', async () => {
  const writes = [];
  const tools = new V2ToolConnector({
    access: { async assertBranchAccess() {}, async assertPermission() {} },
    store: { async writeMemory(...args) { writes.push(args); } },
  });
  const message = 'For future estimates, use the name Qaswer Hussain.';
  const correction = { action: 'update', category: 'lesson', key: 'name', evidence: message, value: 'Use another name.' };
  assert.equal((await tools.execute('manage_shop_memory', correction, scope, {}, message)).saved, true);
  assert.equal(writes[0][1].value, message);
  assert.equal(writes[0][1].source, 'user_chat');
  assert.equal((await tools.execute('manage_shop_memory', correction, scope, {}, 'Hello')).saved, undefined);
  assert.equal(writes.length, 1);
});

test('a focused assessment saves explicit teaching when the dialogue omits the memory tool', async () => {
  const userMessage = 'For future delivery notes, write the street name in English.';
  const writes = [];
  const store = {
    async open() { return { id: 'memory-fallback-test', messages: [], state: {} }; },
    async claim() { return 'lease'; }, async memories() { return []; }, async save() {},
  };
  const tools = {
    async authorize() {},
    definitions: () => [{ name: 'manage_shop_memory' }, { name: 'erp_navigation' }],
    async execute(name, proposal, _scope, _c, currentUserText) {
      writes.push({ name, proposal, currentUserText });
      return { saved: true };
    },
  };
  const provider = { async toolTurn(_instructions, _input, definitions) {
    if (definitions.some(tool => tool.name === 'erp_navigation')) return { output: message('I understand.') };
    assert.equal(definitions[0].name, 'assess_shop_memory');
    const proposal = { action: 'save', category: 'rule', key: 'delivery-street', value: userMessage, evidence: userMessage };
    return { output: [{ type: 'function_call', name: 'assess_shop_memory', arguments: JSON.stringify(proposal) }] };
  } };
  const result = await new AutonomousV2Agent(provider, tools, store).run({ message: userMessage }, scope);
  assert.deepEqual(result.toolNames, ['manage_shop_memory']);
  assert.equal(writes[0].currentUserText, userMessage);
  assert.match(result.answer, /محفوظ/);
});

test('tool continuation and final synthesis retain MUSE and accounting safeguards', async () => {
  const { agent, prompts } = harness([
    [{ type: 'function_call', name: 'lookup', arguments: '{}', call_id: 'lookup-1' }],
    [], message('Verified test response'),
  ]);
  const result = await agent.run({ message: 'Look up an item' }, scope);
  assert.equal(result.answer, 'Verified test response');
  assert.equal(prompts.length, 3);
  assert.equal(prompts[0], V2_INSTRUCTIONS);
  assert.equal(prompts[1], V2_INSTRUCTIONS);
  assert.ok(prompts[2].startsWith(V2_INSTRUCTIONS + '\nFINAL EXPLANATION ONLY:'));
  for (const prompt of prompts) {
    for (const section of ['RULE 0:', 'RULE 1:', 'RULE 2:', 'RULE 3:']) assert.ok(prompt.includes(section));
    assert.ok(prompt.includes('Preserve ERP permissions, branch scope, idempotency, concurrency checks and accounting invariants.'));
    assert.ok(prompt.includes("owner's current approval"));
  }
});

test('an exact invoice named in the request retains the status from a broader search', async () => {
  const { agent } = harness([
    [{ type: 'function_call', name: 'query_erp_records', arguments: '{}', call_id: 'invoices' }],
    message('INV-TEST-01 was already in the ERP.'),
  ], undefined, async () => ({ data: [
    { kind: 'invoices', number: 'INV-TEST-01', status: 'PAID' },
    { kind: 'invoices', number: 'INV-TEST-02', status: 'POSTED' },
  ] }));
  const result = await agent.run({ message: 'Who created inv-test-01?' }, scope);
  assert.match(result.answer, /ERP: INV-TEST-01 · PAID/);
  assert.doesNotMatch(result.answer, /INV-TEST-02|POSTED/);
});
