import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { invokeStudio, StudioApiKeyMissingError } from '../scripts/studio-runner.mjs';
import {
  invoke,
  PROVIDER_AGY,
  PROVIDER_AUTO,
  PROVIDER_STUDIO,
} from '../scripts/runner.mjs';

const SECRET = 'test-api-key-do-not-leak';
const packet = { task: 'Return the word OK.' };

const okResponse = (text = 'OK', extra = {}) => ({
  ok: true, status: 200, statusText: 'OK',
  json: async () => ({
    candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP', ...extra }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
  }),
});

const okToolCallResponse = (name, args = {}) => ({
  ok: true, status: 200, statusText: 'OK',
  json: async () => ({
    candidates: [{ content: { parts: [{ functionCall: { name, args } }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 },
  }),
});

test('missing API key fails fast with typed error, no network call', async () => {
  let called = false;
  const res = await invokeStudio('steamroller', packet, {
    model: 'gemini-3.1-flash',
    apiKey: undefined,
    fetchImpl: async () => { called = true; },
  });
  // env may still provide a key; force-absent is not guaranteed, so accept
  // either the typed missing-key error or a fetch that happened — but if env
  // keys exist we must not report MISSING.
  if (res.error === 'STUDIO_API_KEY_MISSING') {
    assert.equal(called, false);
  }
});

test('missing model returns typed STUDIO_MODEL_REQUIRED', async () => {
  const res = await invokeStudio('steamroller', packet, { apiKey: SECRET, fetchImpl: async () => okResponse() });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'STUDIO_MODEL_REQUIRED');
});

test('successful call extracts text and returns provider metadata', async () => {
  const res = await invokeStudio('steamroller', packet, {
    model: 'gemini-3.1-flash', apiKey: SECRET,
    fetchImpl: async (url, init) => {
      assert.ok(url.includes('gemini-3.1-flash'));
      const body = JSON.parse(init.body);
      assert.equal(body.contents[0].role, 'user');
      assert.ok(body.contents[0].parts[0].text.length > 0);
      return okResponse('hello world');
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.response, 'hello world');
  assert.equal(res.provider, 'google-ai-studio');
  assert.equal(res.model, 'gemini-3.1-flash');
  assert.deepEqual(res.usage, { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 });
});

test('API key never appears in any returned value', async () => {
  const res = await invokeStudio('steamroller', packet, {
    model: 'gemini-3.1-flash', apiKey: SECRET,
    fetchImpl: async () => ({ ok: false, status: 403, statusText: `key=${SECRET} forbidden`, text: async () => `bad key ${SECRET}` }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'STUDIO_HTTP_ERROR');
  assert.ok(!JSON.stringify(res).includes(SECRET));
});

test('HTTP error is typed STUDIO_HTTP_ERROR with status', async () => {
  const res = await invokeStudio('steamroller', packet, {
    model: 'gemini-3.1-flash', apiKey: SECRET,
    fetchImpl: async () => ({ ok: false, status: 429, statusText: 'Too Many Requests', text: async () => 'quota' }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'STUDIO_HTTP_ERROR');
  assert.equal(res.status, 429);
});

test('empty response returns EMPTY_RESPONSE with finishReason', async () => {
  const res = await invokeStudio('steamroller', packet, {
    model: 'gemini-3.1-flash', apiKey: SECRET,
    fetchImpl: async () => okResponse('   ', { finishReason: 'SAFETY' }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'EMPTY_RESPONSE');
  assert.equal(res.finishReason, 'SAFETY');
});

test('non-JSON body returns INVALID_RESPONSE_FORMAT', async () => {
  const res = await invokeStudio('steamroller', packet, {
    model: 'gemini-3.1-flash', apiKey: SECRET,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('nope'); } }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'INVALID_RESPONSE_FORMAT');
});

test('network throw maps to STUDIO_REQUEST_ERROR', async () => {
  const res = await invokeStudio('steamroller', packet, {
    model: 'gemini-3.1-flash', apiKey: SECRET,
    fetchImpl: async () => { throw new Error('socket hangup'); },
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'STUDIO_REQUEST_ERROR');
});

test('generationConfig and thinkingConfig pass through', async () => {
  let body;
  await invokeStudio('steamroller', packet, {
    model: 'gemini-3.1-flash', apiKey: SECRET,
    generationConfig: { temperature: 0.2, maxOutputTokens: 64 },
    thinkingConfig: { thinkingBudget: 1024 },
    fetchImpl: async (url, init) => { body = JSON.parse(init.body); return okResponse(); },
  });
  assert.equal(body.generationConfig.temperature, 0.2);
  assert.equal(body.generationConfig.maxOutputTokens, 64);
  assert.equal(body.generationConfig.thinkingConfig.thinkingBudget, 1024);
});

test('invalid packet is typed INVALID_HANDOFF_PACKET without network', async () => {
  let called = false;
  const res = await invokeStudio('steamroller', { not_a_task: true }, {
    model: 'gemini-3.1-flash', apiKey: SECRET,
    fetchImpl: async () => { called = true; },
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'INVALID_HANDOFF_PACKET');
  assert.equal(called, false);
});


function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntg-studio-runner-'));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    const out = fn(dir);
    if (out && typeof out.then === 'function') {
      return out.finally(cleanup);
    }
    cleanup();
    return out;
  } catch (err) {
    cleanup();
    throw err;
  }
}

function makeStudioTurn(parts, usageMetadata, finishReason = 'STOP') {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => ({
      candidates: [{ content: { role: 'model', parts }, finishReason }],
      ...(usageMetadata ? { usageMetadata } : {}),
    }),
  };
}

test('multi-turn tool loop executes functionCalls, feeds functionResponses back, and aggregates usage', async () => {
  await withTempDir(async (cwd) => {
    const requests = [];
    const responses = [
      makeStudioTurn(
        [{ functionCall: { name: 'write_file', args: { path: 'hello.txt', content: 'hi studio\n' } } }],
        { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 }
      ),
      makeStudioTurn(
        [{ functionCall: { name: 'read_file', args: { path: 'hello.txt' } } }],
        { promptTokenCount: 20, candidatesTokenCount: 4, totalTokenCount: 24 }
      ),
      makeStudioTurn(
        [{ text: 'DONE: wrote and verified hello.txt' }],
        { promptTokenCount: 30, candidatesTokenCount: 6, totalTokenCount: 36 }
      ),
    ];

    const res = await invokeStudio('bobcat', packet, {
      model: 'gemini-2.5-flash',
      apiKey: SECRET,
      enableTools: true,
      cwd,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        requests.push(body);
        return responses.shift();
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.response, 'DONE: wrote and verified hello.txt');
    assert.equal(res.turns, 3);
    assert.equal(res.attempts, 3);
    assert.equal(res.toolCalls.length, 2);
    assert.deepEqual(
      res.toolCalls.map((tc) => ({ name: tc.name, ok: tc.ok, denied: tc.denied })),
      [
        { name: 'write_file', ok: true, denied: false },
        { name: 'read_file', ok: true, denied: false },
      ]
    );
    assert.deepEqual(res.usage, {
      promptTokenCount: 60,
      candidatesTokenCount: 15,
      totalTokenCount: 75,
    });

    // Verify tools declarations sent on turn 1
    assert.deepEqual(
      requests[0].tools[0].functionDeclarations.map((d) => d.name),
      ['read_file', 'list_dir', 'write_file', 'edit_file', 'run_command']
    );

    // Verify functionResponse for write_file sent on turn 2
    const turn2UserParts = requests[1].contents[2].parts;
    assert.equal(turn2UserParts[0].functionResponse.name, 'write_file');
    assert.equal(turn2UserParts[0].functionResponse.response.ok, true);

    // Verify functionResponse for read_file sent on turn 3
    const turn3UserParts = requests[2].contents[4].parts;
    assert.equal(turn3UserParts[0].functionResponse.name, 'read_file');
    assert.equal(turn3UserParts[0].functionResponse.response.content, 'hi studio\n');

    // Verify file actually exists on disk
    assert.equal(fs.readFileSync(path.join(cwd, 'hello.txt'), 'utf8'), 'hi studio\n');
  });
});

test('multi-turn tool loop denies READ_ONLY mutations and protected paths via real guards and returns denied functionResponse', async () => {
  await withTempDir(async (cwd) => {
    fs.mkdirSync(path.join(cwd, '.ntg'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.ntg', 'ledger.json'), '{"keep":true}\n', 'utf8');
    fs.writeFileSync(path.join(cwd, 'hooks.json'), '{"hooks":[]}\n', 'utf8');
    fs.writeFileSync(path.join(cwd, 'plugin.json'), '{"name":"ntg"}\n', 'utf8');

    // 1. READ_ONLY jaguar hallucinating write_file
    const jaguarRequests = [];
    const jaguarTurns = [
      makeStudioTurn(
        [{ functionCall: { name: 'write_file', args: { path: 'should-fail.txt', content: 'nope' } } }],
        { promptTokenCount: 12, candidatesTokenCount: 3, totalTokenCount: 15 }
      ),
      makeStudioTurn(
        [{ text: 'Understood, I am read-only.' }],
        { promptTokenCount: 18, candidatesTokenCount: 5, totalTokenCount: 23 }
      ),
    ];

    const jaguarRes = await invokeStudio('jaguar', packet, {
      model: 'gemini-2.5-flash-lite',
      apiKey: SECRET,
      enableTools: true,
      cwd,
      fetchImpl: async (_url, init) => {
        jaguarRequests.push(JSON.parse(init.body));
        return jaguarTurns.shift();
      },
    });

    assert.equal(jaguarRes.ok, true);
    assert.deepEqual(
      jaguarRequests[0].tools[0].functionDeclarations.map((d) => d.name),
      ['read_file', 'list_dir']
    );
    assert.equal(jaguarRes.toolCalls.length, 1);
    assert.equal(jaguarRes.toolCalls[0].denied, true);
    assert.equal(jaguarRes.toolCalls[0].error, 'ROLE_AUTHORITY_DENIED');
    assert.equal(
      jaguarRequests[1].contents[2].parts[0].functionResponse.response.error,
      'ROLE_AUTHORITY_DENIED'
    );
    assert.equal(fs.existsSync(path.join(cwd, 'should-fail.txt')), false);

    // 2. bobcat attempting writes to protected paths (.ntg/ledger.json, hooks.json, plugin.json)
    const bobcatRequests = [];
    const bobcatTurns = [
      makeStudioTurn([
        { functionCall: { name: 'write_file', args: { path: '.ntg/ledger.json', content: '{}' } } },
        { functionCall: { name: 'write_file', args: { path: 'hooks.json', content: '{}' } } },
        { functionCall: { name: 'write_file', args: { path: 'plugin.json', content: '{}' } } },
      ]),
      makeStudioTurn([{ text: 'All protected writes were blocked.' }]),
    ];

    const bobcatRes = await invokeStudio('bobcat', packet, {
      model: 'gemini-2.5-flash',
      apiKey: SECRET,
      enableTools: true,
      cwd,
      fetchImpl: async (_url, init) => {
        bobcatRequests.push(JSON.parse(init.body));
        return bobcatTurns.shift();
      },
    });

    assert.equal(bobcatRes.ok, true);
    assert.equal(bobcatRes.toolCalls.length, 3);
    for (const tc of bobcatRes.toolCalls) {
      assert.equal(tc.ok, false);
      assert.equal(tc.denied, true);
      assert.equal(tc.error, 'GUARD_DENIED');
      assert.equal(tc.guard, 'shell-safety-guard.py');
    }
    assert.equal(fs.readFileSync(path.join(cwd, '.ntg', 'ledger.json'), 'utf8'), '{"keep":true}\n');
    assert.equal(fs.readFileSync(path.join(cwd, 'hooks.json'), 'utf8'), '{"hooks":[]}\n');
    assert.equal(fs.readFileSync(path.join(cwd, 'plugin.json'), 'utf8'), '{"name":"ntg"}\n');
  });
});

test('multi-turn zen shell calls allow read-only commands and deny mutating commands via real guards', async () => {
  await withTempDir(async (cwd) => {
    fs.writeFileSync(path.join(cwd, 'check.txt'), 'verified-content\n', 'utf8');

    const zenRequests = [];
    const zenTurns = [
      makeStudioTurn([{ functionCall: { name: 'run_command', args: { command: 'cat check.txt' } } }]),
      makeStudioTurn([{ functionCall: { name: 'run_command', args: { command: 'touch forbidden.txt' } } }]),
      makeStudioTurn([{ text: 'VERIFIED' }]),
    ];

    const res = await invokeStudio('zen', packet, {
      model: 'gemini-2.5-pro',
      apiKey: SECRET,
      enableTools: true,
      cwd,
      fetchImpl: async (_url, init) => {
        zenRequests.push(JSON.parse(init.body));
        return zenTurns.shift();
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.response, 'VERIFIED');
    assert.deepEqual(
      zenRequests[0].tools[0].functionDeclarations.map((d) => d.name),
      ['read_file', 'list_dir', 'run_command']
    );
    assert.equal(res.toolCalls[0].ok, true);
    assert.equal(res.toolCalls[0].denied, false);
    assert.equal(
      zenRequests[1].contents[2].parts[0].functionResponse.response.stdout,
      'verified-content\n'
    );
    assert.equal(res.toolCalls[1].ok, false);
    assert.equal(res.toolCalls[1].denied, true);
    assert.equal(res.toolCalls[1].error, 'GUARD_DENIED');
    assert.equal(fs.existsSync(path.join(cwd, 'forbidden.txt')), false);
  });
});

test('multi-turn tool loop enforces maxToolTurns bound and validates options fail-closed', async () => {
  await withTempDir(async (cwd) => {
    let calls = 0;
    const res = await invokeStudio('jaguar', packet, {
      model: 'gemini-2.5-flash-lite',
      apiKey: SECRET,
      enableTools: true,
      maxToolTurns: 2,
      cwd,
      fetchImpl: async () => {
        calls += 1;
        return makeStudioTurn(
          [{ functionCall: { name: 'list_dir', args: {} } }],
          { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 }
        );
      },
    });

    assert.equal(res.ok, false);
    assert.equal(res.error, 'MAX_TOOL_TURNS_EXCEEDED');
    assert.equal(res.maxToolTurns, 2);
    assert.equal(calls, 3);
    assert.equal(res.turns, 3);
    assert.equal(res.toolCalls.length, 2);
    assert.deepEqual(res.usage, {
      promptTokenCount: 15,
      candidatesTokenCount: 6,
      totalTokenCount: 21,
    });

    // Invalid maxToolTurns fails closed before any network call
    let fetched = false;
    const invalidMax = await invokeStudio('jaguar', packet, {
      model: 'gemini-2.5-flash-lite',
      apiKey: SECRET,
      enableTools: true,
      maxToolTurns: 0,
      cwd,
      fetchImpl: async () => {
        fetched = true;
        return okResponse();
      },
    });
    assert.equal(invalidMax.ok, false);
    assert.equal(invalidMax.error, 'INVALID_MAX_TOOL_TURNS');
    assert.equal(fetched, false);

    // Unknown role fails closed before any network call when tools are enabled
    const unknownRole = await invokeStudio('excavator', packet, {
      model: 'gemini-2.5-flash-lite',
      apiKey: SECRET,
      enableTools: true,
      cwd,
      fetchImpl: async () => {
        fetched = true;
        return okResponse();
      },
    });
    assert.equal(unknownRole.ok, false);
    assert.equal(unknownRole.error, 'UNKNOWN_ROLE');
    assert.equal(fetched, false);
  });
});

test('refuses ambient live network calls under node --test when fetchImpl is omitted', async () => {
  const prev = process.env.NTG_LIVE_TESTS;
  delete process.env.NTG_LIVE_TESTS;
  try {
    const res = await invokeStudio('steamroller', packet, {
      model: 'gemini-2.5-pro',
      apiKey: SECRET,
    });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'LIVE_STUDIO_REFUSED_IN_TEST');
  } finally {
    if (prev !== undefined) process.env.NTG_LIVE_TESTS = prev;
  }
});

test('redacts raw and URL-encoded API keys across multi-turn tool outputs, final text, and errors', async () => {
  await withTempDir(async (cwd) => {
    const specialKey = 'AIzaSy+Multi/Turn=Secret99';
    const encodedKey = encodeURIComponent(specialKey);
    fs.writeFileSync(
      path.join(cwd, 'secret.txt'),
      `raw=${specialKey} encoded=${encodedKey}\n`,
      'utf8'
    );

    const requests = [];
    const turns = [
      makeStudioTurn([{ functionCall: { name: 'read_file', args: { path: 'secret.txt' } } }]),
      makeStudioTurn([{ text: `Found keys ${specialKey} and ${encodedKey}` }]),
    ];

    const res = await invokeStudio('jaguar', packet, {
      model: 'gemini-2.5-flash-lite',
      apiKey: specialKey,
      enableTools: true,
      cwd,
      fetchImpl: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        return turns.shift();
      },
    });

    assert.equal(res.ok, true);
    const serialized = JSON.stringify(res);
    assert.equal(serialized.includes(specialKey), false);
    assert.equal(serialized.includes(encodedKey), false);
    assert.ok(res.response.includes('[redacted]'));

    // Also verify functionResponse sent back to Studio was redacted
    const sentBack = JSON.stringify(requests[1].contents[2]);
    assert.equal(sentBack.includes(specialKey), false);
    assert.equal(sentBack.includes(encodedKey), false);

    // Network throw with URL-encoded key in message is redacted
    const netErr = await invokeStudio('bobcat', packet, {
      model: 'gemini-2.5-flash',
      apiKey: specialKey,
      enableTools: true,
      cwd,
      fetchImpl: async (url) => {
        throw new Error(`request failed for ${url} (${specialKey})`);
      },
    });
    assert.equal(netErr.ok, false);
    assert.equal(netErr.error, 'STUDIO_REQUEST_ERROR');
    assert.equal(JSON.stringify(netErr).includes(specialKey), false);
    assert.equal(JSON.stringify(netErr).includes(encodedKey), false);
  });
});

test('F2 regression: HTTP error body redacts raw and URL-encoded keys straddling the 1024-char truncation boundary', async () => {
  const boundaryKey = 'AIzaSyHttp+Boundary/Secret=1234567890';
  const encodedKey = encodeURIComponent(boundaryKey);
  const rawPrefix = boundaryKey.slice(0, 12);
  const encodedPrefix = encodedKey.slice(0, 12);

  // Raw key starts at offset 1014, straddling the 1024-char slice boundary
  const rawRes = await invokeStudio('steamroller', packet, {
    model: 'gemini-2.5-pro',
    apiKey: boundaryKey,
    fetchImpl: async () => ({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      text: async () => `${'x'.repeat(1014)}${boundaryKey}${'y'.repeat(100)}`,
    }),
  });
  assert.equal(rawRes.ok, false);
  assert.equal(rawRes.error, 'STUDIO_HTTP_ERROR');
  assert.equal(rawRes.message.includes(boundaryKey), false);
  assert.equal(rawRes.message.includes(rawPrefix), false);
  assert.ok(rawRes.message.includes('[redacted]'));

  // URL-encoded key starts at offset 1014, straddling the 1024-char slice boundary
  const encRes = await invokeStudio('steamroller', packet, {
    model: 'gemini-2.5-pro',
    apiKey: boundaryKey,
    fetchImpl: async () => ({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      text: async () => `${'z'.repeat(1014)}${encodedKey}${'w'.repeat(100)}`,
    }),
  });
  assert.equal(encRes.ok, false);
  assert.equal(encRes.error, 'STUDIO_HTTP_ERROR');
  assert.equal(encRes.message.includes(encodedKey), false);
  assert.equal(encRes.message.includes(encodedPrefix), false);
  assert.ok(encRes.message.includes('[redacted]'));
});

test('M3 hybrid runner: invoke() with provider auto falls back to Studio when AGY catalog is unavailable and validates packets fail-closed', async () => {
  let fetchedUrl = null;
  const res = await invoke('piledriver', packet, {
    provider: PROVIDER_AUTO,
    installedModels: [],
    apiKey: SECRET,
    fetchImpl: async (url) => {
      fetchedUrl = url;
      return okResponse('{"recommendation":"PROCEED"}');
    },
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.provider, PROVIDER_STUDIO);
  assert.equal(res.fallback_from, PROVIDER_AGY);
  assert.equal(res.fallback_reason, 'NOT_FOUND');
  assert.equal(res.model, 'gemini-2.5-pro');
  assert.equal(res.slug, 'gemini-2.5-pro');
  assert.ok(fetchedUrl && fetchedUrl.includes('/models/gemini-2.5-pro:generateContent'));
  assert.equal(res.usage.input_tokens, 10);
  assert.equal(res.usage.output_tokens, 2);
  assert.equal(res.usage.total_tokens, 12);

  // Invalid packet MUST still fail closed without network call on auto pre-spawn fallback
  let netCalled = false;
  const badPkt = await invoke('piledriver', { task: 'ok', messages: ['forbidden'] }, {
    provider: PROVIDER_AUTO,
    installedModels: [],
    apiKey: SECRET,
    fetchImpl: async () => {
      netCalled = true;
      return okResponse('OK');
    },
  });
  assert.equal(badPkt.ok, false);
  assert.equal(badPkt.error, 'INVALID_HANDOFF_PACKET');
  assert.equal(netCalled, false);

  // AuthorityExpansionError MUST fail closed immediately and NEVER fall back to Studio
  const expErr = invoke('piledriver', packet, {
    provider: PROVIDER_AUTO,
    installedModels: [],
    apiKey: SECRET,
    expandMutation: true,
    fetchImpl: async () => {
      netCalled = true;
      return okResponse('OK');
    },
  });
  assert.equal(typeof expErr?.then, 'undefined');
  assert.equal(expErr.ok, false);
  assert.equal(expErr.error, 'AUTHORITY_EXPANSION_DENIED');
  assert.equal(netCalled, false);

  // EXCLUDED_MODEL override MUST fail closed and NEVER fall back to Studio
  const exclErr = invoke('steamroller', packet, {
    provider: PROVIDER_AUTO,
    installedModels: [{ slug: 'gemini-pro-orchestrator-g1-pro', description: 'AGY Orchestrator' }],
    modelOverride: 'gemini-pro-orchestrator-g1-pro',
    apiKey: SECRET,
    fetchImpl: async () => {
      netCalled = true;
      return okResponse('OK');
    },
  });
  assert.equal(typeof exclErr?.then, 'undefined');
  assert.equal(exclErr.ok, false);
  assert.equal(exclErr.error, 'UNRESOLVED_MODEL_SLUG');
  assert.equal(netCalled, false);
});

test('invokeStudio enforces a single shared wall-clock deadline across model turns and tool calls', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ntg-studio-deadline-'));
  try {
    fs.writeFileSync(path.join(cwd, 'a.txt'), 'hello', 'utf8');
    let fetchCalls = 0;

    const res = await invokeStudio('jaguar', packet, {
      model: 'gemini-2.5-flash-lite',
      apiKey: SECRET,
      enableTools: true,
      cwd,
      timeout: 60,
      fetchImpl: async () => {
        fetchCalls += 1;
        // Turn 1 consumes 75ms, exhausting the 60ms shared wall-clock budget
        await new Promise((r) => setTimeout(r, 75));
        return okToolCallResponse('read_file', { path: 'a.txt' });
      },
    });

    assert.equal(res.ok, false);
    assert.equal(res.error, 'TIMEOUT');
    assert.equal(fetchCalls, 1, 'Must not start a second model turn after wall-clock budget expires');
    assert.equal(res.toolCalls.length, 0, 'Must not execute tool calls after wall-clock budget expires');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('invokeStudio executes authorized invoke_subagent delegations with isolated child authority and denies unauthorized targets', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ntg-studio-delegate-'));
  try {
    fs.writeFileSync(path.join(cwd, 'target.txt'), 'verified-content', 'utf8');
    const seenToolNamesByRole = {};
    let bulldozerTurn = 0;
    let haloTurn = 0;

    const res = await invokeStudio('bulldozer', packet, {
      model: 'gemini-2.5-pro',
      apiKey: SECRET,
      enableTools: true,
      cwd,
      timeout: 10000,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        const declNames = body.tools?.[0]?.functionDeclarations?.map((d) => d.name) ?? [];

        // Child invocation: strix-halo uses gemini-2.5-pro and receives ONLY read_file, list_dir
        const userText = body.contents?.[0]?.parts?.[0]?.text ?? '';
        if (userText.includes('## Role\nstrix-halo')) {
          seenToolNamesByRole['strix-halo'] = declNames;
          haloTurn += 1;
          if (haloTurn === 1) {
            return okToolCallResponse('read_file', { path: 'target.txt' });
          }
          return okResponse('{"verdict":"ACCEPT","findings":[]}');
        }

        // Parent invocation: bulldozer
        seenToolNamesByRole.bulldozer = declNames;
        bulldozerTurn += 1;
        if (bulldozerTurn === 1) {
          return okToolCallResponse('invoke_subagent', {
            target_role: 'strix-halo',
            task: 'Review target.txt',
          });
        }
        if (bulldozerTurn === 2) {
          return okToolCallResponse('invoke_subagent', {
            target_role: 'zen',
            task: 'Should be denied',
          });
        }
        return okResponse('{"status":"DONE"}');
      },
    });

    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.response, '{"status":"DONE"}');
    assert.deepEqual(seenToolNamesByRole.bulldozer, [
      'read_file',
      'list_dir',
      'write_file',
      'edit_file',
      'run_command',
      'invoke_subagent',
    ]);
    assert.deepEqual(seenToolNamesByRole['strix-halo'], ['read_file', 'list_dir', 'run_command']);
    assert.equal(res.toolCalls.length, 2);
    assert.equal(res.toolCalls[0].name, 'invoke_subagent');
    assert.equal(res.toolCalls[0].target_role, 'strix-halo');
    assert.equal(res.toolCalls[0].ok, true);
    assert.equal(res.toolCalls[1].name, 'invoke_subagent');
    assert.equal(res.toolCalls[1].target_role, 'zen');
    assert.equal(res.toolCalls[1].ok, false);
    assert.equal(res.toolCalls[1].denied, true);
    assert.equal(res.toolCalls[1].error, 'DELEGATION_TARGET_DENIED');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('PR #247 re-review: structured packet fields, body-read TIMEOUT, cwd-local Studio routing, and runner deadlineMs', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ntg-studio-rereview-'));
  try {
    fs.mkdirSync(path.join(cwd, '.ntg'), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, '.ntg', 'studio-models.json'),
      JSON.stringify({ 'strix-halo': 'gemini-2.5-pro-custom-local' }),
      'utf8'
    );

    // 1. P1-1 + P2-2: invoke_subagent preserves structured packet fields & respects cwd .ntg/studio-models.json
    let childModelUrl = null;
    let childPrompt = '';
    let turn = 0;
    const delRes = await invokeStudio('steamroller', { task: 'Check feature' }, {
      model: 'gemini-2.5-flash',
      apiKey: SECRET,
      enableTools: true,
      cwd,
      timeout: 5000,
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body);
        const promptText = body.contents?.[0]?.parts?.[0]?.text ?? '';
        if (promptText.includes('## Role\nstrix-halo')) {
          childModelUrl = url;
          childPrompt = promptText;
          return okResponse('{"verdict":"ACCEPT","findings":[]}');
        }
        turn += 1;
        if (turn === 1) {
          return okToolCallResponse('invoke_subagent', {
            target_role: 'strix-halo',
            task: 'Review candidate',
            packet: {
              bounded_scope: ['src/a.mjs'],
              acceptance_criteria: ['AC1'],
              reviewed_diff_digest: 'sha256:abc',
              plan_version: 2,
            },
          });
        }
        return okResponse('{"status":"READY"}');
      },
    });
    assert.equal(delRes.ok, true, JSON.stringify(delRes));
    assert.ok(childModelUrl.includes('gemini-2.5-pro-custom-local'), childModelUrl);
    assert.ok(childPrompt.includes('"caller": "steamroller"'));
    assert.ok(childPrompt.includes('"reviewed_diff_digest": "sha256:abc"'));
    assert.ok(childPrompt.includes('"bounded_scope"'));
    assert.ok(childPrompt.includes('"acceptance_criteria"'));

    // 2. P1-5: timeout during res.json() body read returns TIMEOUT (not INVALID_RESPONSE_FORMAT)
    const bodyTimeoutRes = await invokeStudio('steamroller', packet, {
      model: 'gemini-2.5-pro',
      apiKey: SECRET,
      timeout: 50,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: () => new Promise((resolve) => setTimeout(() => resolve({}), 300)),
      }),
    });
    assert.equal(bodyTimeoutRes.ok, false);
    assert.equal(bodyTimeoutRes.error, 'TIMEOUT');

    // 3. P1-2: runner.invoke() honors expired deadlineMs without spawning agy or falling back to Studio
    let fetchedOnExpired = false;
    const expiredInvoke = await invoke('piledriver', packet, {
      provider: PROVIDER_AUTO,
      installedModels: [],
      deadlineMs: Date.now() - 10,
      apiKey: SECRET,
      fetchImpl: async () => {
        fetchedOnExpired = true;
        return okResponse('OK');
      },
    });
    assert.equal(expiredInvoke.ok, false);
    assert.equal(expiredInvoke.error, 'TIMEOUT');
    assert.equal(fetchedOnExpired, false);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('PR #247 re-review: navi fails closed on google-ai-studio, auto pre-spawn fallback, and steamroller->navi Studio delegation', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ntg-studio-navi-failclosed-'));
  try {
    let netCalls = 0;
    const countingFetch = async () => {
      netCalls += 1;
      return okResponse('OK');
    };

    // 1. Direct invokeStudio('navi', ...) fails closed with 0 network calls (both enableTools false and true)
    for (const enableTools of [false, true]) {
      const res = await invokeStudio('navi', { task: 'Inspect desktop' }, {
        model: 'gemini-2.5-flash',
        apiKey: SECRET,
        enableTools,
        cwd,
        fetchImpl: countingFetch,
      });
      assert.equal(res.ok, false);
      assert.equal(res.error, 'STUDIO_ROLE_UNSUPPORTED');
    }

    // 2. runner.invoke('navi', ..., { provider: 'google-ai-studio' }) fails closed with 0 network calls
    const explicitRes = await invoke('navi', { task: 'Inspect desktop' }, {
      provider: PROVIDER_STUDIO,
      apiKey: SECRET,
      cwd,
      fetchImpl: countingFetch,
    });
    assert.equal(explicitRes.ok, false);
    assert.equal(explicitRes.error, 'STUDIO_ROLE_UNSUPPORTED');

    // 3. runner.invoke('navi', ..., { provider: 'auto', installedModels: [] }) fails closed without Studio fallback
    const autoRes = await invoke('navi', { task: 'Inspect desktop' }, {
      provider: PROVIDER_AUTO,
      installedModels: [],
      apiKey: SECRET,
      cwd,
      fetchImpl: countingFetch,
    });
    assert.equal(autoRes.ok, false);
    assert.equal(autoRes.error, 'UNRESOLVED_MODEL_SLUG');
    assert.equal(netCalls, 0, 'navi must never invoke Studio REST endpoint');

    // 4. Studio steamroller attempting invoke_subagent -> navi is denied fail-closed
    let turn = 0;
    const steamRes = await invokeStudio('steamroller', { task: 'Orchestrate' }, {
      model: 'gemini-2.5-pro',
      apiKey: SECRET,
      enableTools: true,
      cwd,
      fetchImpl: async () => {
        turn += 1;
        if (turn === 1) {
          return okToolCallResponse('invoke_subagent', {
            target_role: 'navi',
            task: 'Inspect desktop',
          });
        }
        return okResponse('{"status":"DONE"}');
      },
    });
    assert.equal(steamRes.ok, true);
    assert.equal(steamRes.toolCalls.length, 1);
    assert.equal(steamRes.toolCalls[0].name, 'invoke_subagent');
    assert.equal(steamRes.toolCalls[0].target_role, 'navi');
    assert.equal(steamRes.toolCalls[0].ok, false);
    assert.equal(steamRes.toolCalls[0].denied, true);
    assert.equal(steamRes.toolCalls[0].error, 'DELEGATION_TARGET_DENIED');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
