// Copyright (c) 2027 Erik Fortune
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * Tests for `selectAvailableModel`: ladder derivation, the sequential walk, and the classification
 * of every failure kind. Error bodies are replayed from the provider documentation cited on each
 * fixture (doc-sourced); none is a captured live response.
 */

import '@fgv/ts-utils-jest';

import { Logging } from '@fgv/ts-utils';
import { AiAssist } from '../../..';
// eslint-disable-next-line @rushstack/packlets/mechanics
import { resolveModelLadder } from '../../../packlets/ai-assist/modelSelection';
import { anthropicResponse, geminiResponse, makeDescriptor, openAiResponse } from './apiClientFixtures';

// ============================================================================
// Fixtures
// ============================================================================

/**
 * Doc-sourced: the whole body quoted by
 * https://platform.claude.com/docs/en/manage-claude/api-and-data-retention (fetched 2027-01-02).
 */
const ANTHROPIC_RETENTION_400: string = JSON.stringify({
  type: 'error',
  error: {
    type: 'invalid_request_error',
    message:
      'In order to access this model, your organization or workspace must have data retention enabled.'
  }
});

/** Doc-sourced shape (https://platform.claude.com/docs/en/api/errors); the message is illustrative. */
const ANTHROPIC_NOT_FOUND_404: string = JSON.stringify({
  type: 'error',
  error: { type: 'not_found_error', message: 'model: claude-opus-5-6' }
});

const ANTHROPIC_PERMISSION_403: string = JSON.stringify({
  type: 'error',
  error: { type: 'permission_error', message: 'Your API key does not have permission to use the specified resource.' }
});

/** A spend-limit 400 is an `invalid_request_error` too (errors page); the wording is illustrative. */
const ANTHROPIC_SPEND_LIMIT_400: string = JSON.stringify({
  type: 'error',
  error: { type: 'invalid_request_error', message: 'You have reached your specified workspace API usage limits.' }
});

const ANTHROPIC_OVERLOADED_529: string = JSON.stringify({
  type: 'error',
  error: { type: 'overloaded_error', message: 'Overloaded' }
});

/** Doc-sourced shape (https://developers.openai.com/api/docs/guides/error-codes). */
const OPENAI_MODEL_NOT_FOUND_404: string = JSON.stringify({
  error: {
    message: 'The model `gpt-6.3-astra` does not exist or you do not have access to it.',
    type: 'invalid_request_error',
    param: null,
    code: 'model_not_found'
  }
});

const OPENAI_COUNTRY_403: string = JSON.stringify({
  error: {
    message: 'Country, region, or territory not supported',
    type: 'request_forbidden',
    param: null,
    code: 'unsupported_country_region_territory'
  }
});

const OPENAI_QUOTA_429: string = JSON.stringify({
  error: { message: 'You exceeded your current quota.', type: 'insufficient_quota', code: 'insufficient_quota' }
});

/** Google's standard error shape; `code` is numeric. */
const GEMINI_NOT_FOUND_404: string = JSON.stringify({
  error: { code: 404, message: 'models/gemini-4-carbon is not found', status: 'NOT_FOUND' }
});

const GEMINI_PERMISSION_403: string = JSON.stringify({
  error: { code: 403, message: 'Project requires billing', status: 'PERMISSION_DENIED' }
});

const GEMINI_PRECONDITION_400: string = JSON.stringify({
  error: { code: 400, message: 'User location is not supported', status: 'FAILED_PRECONDITION' }
});

/** xAI documents no body shape; this flat `{ code, error }` form is an assumption. */
const XAI_NOT_FOUND_404: string = JSON.stringify({
  code: 'Some requested entity was not found',
  error: 'The model grok-5-beta does not exist or your team does not have access to it.'
});

interface IFakeResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly json: jest.Mock;
  readonly text: jest.Mock;
}

function ok(body: unknown): IFakeResponse {
  return {
    ok: true,
    status: 200,
    json: jest.fn().mockResolvedValue(body),
    text: jest.fn().mockResolvedValue(JSON.stringify(body))
  };
}

function httpError(status: number, text: string): IFakeResponse {
  return { ok: false, status, json: jest.fn(), text: jest.fn().mockResolvedValue(text) };
}

function queue(...responses: ReadonlyArray<IFakeResponse | Error>): void {
  for (const response of responses) {
    if (response instanceof Error) {
      (global.fetch as jest.Mock).mockRejectedValueOnce(response);
    } else {
      (global.fetch as jest.Mock).mockResolvedValueOnce(response);
    }
  }
}

function fetchCalls(): ReadonlyArray<{ url: string; body: Record<string, unknown>; signal?: AbortSignal }> {
  return (global.fetch as jest.Mock).mock.calls.map(([url, init]: [string, RequestInit]) => ({
    url,
    body: JSON.parse(String(init.body)) as Record<string, unknown>,
    signal: init.signal ?? undefined
  }));
}

function sentModels(): ReadonlyArray<unknown> {
  return fetchCalls().map((call) => call.body.model);
}

/** A 2xx body the descriptor's completion adapter accepts. */
function successBody(descriptor: AiAssist.IAiProviderDescriptor): unknown {
  switch (descriptor.apiFormat) {
    case 'anthropic':
      return anthropicResponse('OK');
    case 'gemini':
      return geminiResponse('OK');
    default:
      return openAiResponse('OK');
  }
}

function registry(id: AiAssist.AiProviderId): AiAssist.IAiProviderDescriptor {
  return AiAssist.getProviderDescriptor(id).shouldNotFail(`${id} descriptor`);
}

const anthropic: AiAssist.IAiProviderDescriptor = registry('anthropic');
const xai: AiAssist.IAiProviderDescriptor = registry('xai-grok');
const openai: AiAssist.IAiProviderDescriptor = registry('openai');
const gemini: AiAssist.IAiProviderDescriptor = registry('google-gemini');
const groq: AiAssist.IAiProviderDescriptor = registry('groq');

// ============================================================================
// Tests
// ============================================================================

describe('selectAvailableModel', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    global.fetch = jest.fn();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  describe('ladder derivation', () => {
    test('the anthropic frontier cascade expands the opus ladder, then falls to base', () => {
      expect(resolveModelLadder(anthropic, { tier: 'frontier' })).toSucceedWith([
        'claude-opus-5-6',
        'claude-opus-5-5',
        'claude-sonnet-5-6'
      ]);
    });

    test('the anthropic advanced cascade is the same ladder; base has only its own model', () => {
      expect(resolveModelLadder(anthropic, { tier: 'advanced' })).toSucceedWith([
        'claude-opus-5-6',
        'claude-opus-5-5',
        'claude-sonnet-5-6'
      ]);
      expect(resolveModelLadder(anthropic, {})).toSucceedWith(['claude-sonnet-5-6']);
    });

    test('the xai frontier ladder starts above its alias target and drops the repeated grok-4.7', () => {
      expect(resolveModelLadder(xai, { tier: 'frontier' })).toSucceedWith([
        'grok-5-beta',
        'grok-4.7',
        'grok-4.3'
      ]);
      expect(resolveModelLadder(xai, { tier: 'advanced' })).toSucceedWith(['grok-4.7', 'grok-4.3']);
    });

    test('a descriptor without ladders resolves each cascade key to one id', () => {
      expect(resolveModelLadder(openai, { tier: 'frontier' })).toSucceedWith([
        'gpt-6.3-astra',
        'gpt-6.2-sol',
        'gpt-6-luna'
      ]);
    });

    test('a modelOverride replaces the defaultModel as the ladder source', () => {
      expect(resolveModelLadder(anthropic, { modelOverride: '@anthropic:opus' })).toSucceedWith([
        'claude-opus-5-6',
        'claude-opus-5-5'
      ]);
      expect(
        resolveModelLadder(anthropic, {
          modelOverride: { base: 'claude-haiku-5-5', frontier: '@anthropic:fable' },
          tier: 'frontier'
        })
      ).toSucceedWith(['claude-fable-5-2', 'claude-haiku-5-5']);
    });

    test('an explicit ladder resolves each alias to one id and is not expanded', () => {
      expect(resolveModelLadder(anthropic, { ladder: ['@anthropic:opus', 'claude-opus-5-5'] })).toSucceedWith([
        'claude-opus-5-6',
        'claude-opus-5-5'
      ]);
      expect(resolveModelLadder(xai, { ladder: ['grok-5-beta', 'grok-4.7', 'grok-4.3'], tier: 'advanced' })).toSucceedWith(
        ['grok-5-beta', 'grok-4.7', 'grok-4.3']
      );
    });

    test('an unknown alias fails, naming the provider', () => {
      expect(resolveModelLadder(anthropic, { ladder: ['@anthropic:nope'] })).toFailWith(
        /provider "anthropic".*unknown model alias "@anthropic:nope"/
      );
      const broken = makeDescriptor({ modelLadders: { '@x:top': ['@x:missing'] }, aliases: { '@x:top': 'a' } });
      expect(resolveModelLadder(broken, { modelOverride: '@x:top' })).toFailWith(/unknown model alias "@x:missing"/);
    });

    test('an empty ladder fails', () => {
      expect(resolveModelLadder(anthropic, { ladder: [] })).toFailWith(/the model ladder is empty/);
      expect(resolveModelLadder(makeDescriptor({ defaultModel: '' }), {})).toFailWith(/the model ladder is empty/);
      expect(resolveModelLadder(makeDescriptor({ defaultModel: {} }), {})).toFailWith(/the model ladder is empty/);
    });

    test('a malformed spec fails with the dotted path of the offending key', () => {
      const malformed = { base: 'grok-4.3', advanced: 7 } as unknown as AiAssist.ModelSpec;
      expect(resolveModelLadder(xai, { modelOverride: malformed, tier: 'advanced' })).toFailWith(
        /provider "xai-grok": model spec modelOverride.advanced is 7/
      );
      expect(resolveModelLadder(xai, { modelOverride: 7 as unknown as AiAssist.ModelSpec })).toFailWith(
        /model spec modelOverride is 7/
      );
    });

    test('a ladder is looked up by own key only', () => {
      const desc = makeDescriptor({ modelLadders: {} });
      expect(resolveModelLadder(desc, { modelOverride: 'constructor' })).toSucceedWith(['constructor']);
    });

    test('a nested spec branch contributes the model it resolves to', () => {
      expect(
        resolveModelLadder(xai, {
          modelOverride: { base: 'grok-4.3', advanced: { base: '@xai-grok:flagship', image: 'x' } },
          tier: 'frontier'
        })
      ).toSucceedWith(['grok-4.7', 'grok-4.3']);
    });
  });

  describe('registry invariants', () => {
    const descriptors = AiAssist.getProviderDescriptors();

    test('every ladder is keyed by a registered alias and contains that alias target', () => {
      let ladders = 0;
      for (const desc of descriptors) {
        for (const [alias, ladder] of Object.entries(desc.modelLadders ?? {})) {
          ladders += 1;
          const target = AiAssist.resolveModelAlias(desc, alias).shouldNotFail(`${desc.id} ${alias}`);
          expect(alias.startsWith(AiAssist.MODEL_ALIAS_SIGIL)).toBe(true);
          expect(ladder).toContain(target);
        }
      }
      expect(ladders).toBeGreaterThanOrEqual(2);
    });

    test('every unavailable-model rule has a unique id and names a status a walk can reach', () => {
      for (const desc of descriptors) {
        const ids = (desc.unavailableModelErrors ?? []).map((rule) => rule.id);
        expect(new Set(ids).size).toBe(ids.length);
        for (const rule of desc.unavailableModelErrors ?? []) {
          expect(AiAssist.unavailableModelOutcomes).toContain(rule.outcome);
          // 401 and the transient statuses are classified before any rule is consulted.
          expect([401, 408, 409, 429]).not.toContain(rule.status);
          expect(rule.status).toBeLessThan(500);
        }
      }
    });

    test('the vocabularies are the ones the design names', () => {
      expect(AiAssist.modelProbeOutcomes).toEqual(['available', 'not-found', 'permission-denied', 'policy-gated']);
      expect(AiAssist.modelSelectionFailureReasons).toEqual([
        'transient',
        'aborted',
        'unauthenticated',
        'rejected-request',
        'exhausted'
      ]);
      expect(AiAssist.aiCallFailureKinds).toEqual(['http-status', 'network', 'aborted', 'invalid-body']);
    });
  });

  describe('the walk', () => {
    test('stops at the first available candidate without probing further', async () => {
      queue(ok(anthropicResponse('OK')));
      expect(await AiAssist.selectAvailableModel({ descriptor: anthropic, apiKey: 'k', tier: 'frontier' })).toSucceedWith({
        model: 'claude-opus-5-6',
        requested: 'claude-opus-5-6',
        trail: [{ model: 'claude-opus-5-6', outcome: 'available' }]
      });
      expect(sentModels()).toEqual(['claude-opus-5-6']);
    });

    test('walks down the ladder, one candidate at a time, to the first that answers', async () => {
      queue(httpError(400, ANTHROPIC_RETENTION_400), ok(anthropicResponse('OK')));
      expect(await AiAssist.selectAvailableModel({ descriptor: anthropic, apiKey: 'k', tier: 'advanced' })).toSucceedAndSatisfy(
        (selection) => {
          expect(selection.model).toBe('claude-opus-5-5');
          expect(selection.requested).toBe('claude-opus-5-6');
          expect(selection.trail).toEqual([
            {
              model: 'claude-opus-5-6',
              outcome: 'policy-gated',
              status: 400,
              message: `AI API returned 400: ${ANTHROPIC_RETENTION_400}`,
              rule: 'anthropic-retention'
            },
            { model: 'claude-opus-5-5', outcome: 'available' }
          ]);
        }
      );
      expect(sentModels()).toEqual(['claude-opus-5-6', 'claude-opus-5-5']);
    });

    test('sends a minimal request: one user turn, no thinking, capped output', async () => {
      queue(ok(anthropicResponse('OK')), ok(openAiResponse('OK')));
      await AiAssist.selectAvailableModel({ descriptor: anthropic, apiKey: 'k' });
      await AiAssist.selectAvailableModel({ descriptor: openai, apiKey: 'k', maxTokens: 16 });
      const [anthropicCall, openaiCall] = fetchCalls();
      expect(anthropicCall.body.max_tokens).toBe(AiAssist.MODEL_PROBE_MAX_TOKENS);
      expect(anthropicCall.body.messages).toEqual([{ role: 'user', content: 'Reply with OK.' }]);
      expect(anthropicCall.body.thinking).toBeUndefined();
      expect(openaiCall.body.max_completion_tokens).toBe(16);
      expect(openaiCall.body.reasoning_effort).toBeUndefined();
      expect(openaiCall.body.tools).toBeUndefined();
    });

    test('an explicit ladder is walked as given', async () => {
      queue(httpError(404, ANTHROPIC_NOT_FOUND_404), ok(anthropicResponse('OK')));
      expect(
        await AiAssist.selectAvailableModel({
          descriptor: anthropic,
          apiKey: 'k',
          ladder: ['claude-mythos-5-2', '@anthropic:haiku']
        })
      ).toSucceedAndSatisfy((selection) => {
        expect(selection.model).toBe('claude-haiku-5-5');
        expect(selection.requested).toBe('claude-mythos-5-2');
        expect(selection.trail.map((step) => step.outcome)).toEqual(['not-found', 'available']);
      });
    });

    test('grok-5-beta is probed on the Responses API and grok-4.7 on chat completions', async () => {
      queue(httpError(404, XAI_NOT_FOUND_404), ok(openAiResponse('OK')));
      expect(await AiAssist.selectAvailableModel({ descriptor: xai, apiKey: 'k', tier: 'frontier' })).toSucceedAndSatisfy(
        (selection) => {
          expect(selection.model).toBe('grok-4.7');
          expect(selection.trail[0]).toMatchObject({ model: 'grok-5-beta', outcome: 'not-found', rule: 'xai-not-found' });
        }
      );
      const [first, second] = fetchCalls();
      expect(first.url).toBe('https://api.x.ai/v1/responses');
      expect(first.body.max_output_tokens).toBe(AiAssist.MODEL_PROBE_MAX_TOKENS);
      expect(second.url).toBe('https://api.x.ai/v1/chat/completions');
    });

    test('an account-wide 404 walks the whole ladder and ends exhausted', async () => {
      queue(httpError(404, XAI_NOT_FOUND_404), httpError(404, XAI_NOT_FOUND_404), httpError(404, XAI_NOT_FOUND_404));
      const result = await AiAssist.selectAvailableModel({ descriptor: xai, apiKey: 'k', tier: 'frontier' });
      expect(result).toFailWith(/no candidate is available \(tried grok-5-beta, grok-4.7, grok-4.3\)/);
      expect(result.detail).toEqual({
        reason: 'exhausted',
        trail: ['grok-5-beta', 'grok-4.7', 'grok-4.3'].map((model) => ({
          model,
          outcome: 'not-found',
          status: 404,
          message: `AI API returned 404: ${XAI_NOT_FOUND_404}`,
          rule: 'xai-not-found'
        }))
      });
      expect(sentModels()).toEqual(['grok-5-beta', 'grok-4.7', 'grok-4.3']);
    });

    test('reports each step to the injected logger', async () => {
      const logger = new Logging.InMemoryLogger('detail');
      queue(httpError(403, ANTHROPIC_PERMISSION_403), ok(anthropicResponse('OK')));
      expect(
        await AiAssist.selectAvailableModel({ descriptor: anthropic, apiKey: 'k', tier: 'advanced', logger })
      ).toSucceed();
      expect(logger.logged).toEqual(
        expect.arrayContaining([
          'model probe: claude-opus-5-6 → permission-denied',
          'model probe: claude-opus-5-6 matched rule anthropic-permission',
          'model probe: claude-opus-5-5 → available'
        ])
      );
    });

    test('logs the reason the probe stopped', async () => {
      const logger = new Logging.InMemoryLogger('detail');
      queue(httpError(429, OPENAI_QUOTA_429));
      expect(await AiAssist.selectAvailableModel({ descriptor: openai, apiKey: 'k', logger })).toFail();
      expect(logger.logged).toContain('model probe: gpt-6-luna → stopped (transient)');
    });
  });

  describe('classification', () => {
    async function probeOnce(
      descriptor: AiAssist.IAiProviderDescriptor,
      response: IFakeResponse | Error,
      extra: Partial<AiAssist.ISelectAvailableModelParams> = {}
    ): Promise<ReturnType<typeof AiAssist.selectAvailableModel>> {
      const success = ok(successBody(descriptor));
      queue(response, success, success, success);
      return AiAssist.selectAvailableModel({ descriptor, apiKey: 'k', tier: 'frontier', ...extra });
    }

    test('a refusal before the wire is rejected-request with no call detail and no fetch', async () => {
      const result = await AiAssist.selectAvailableModel({
        descriptor: makeDescriptor({ baseUrl: '' }),
        apiKey: 'k'
      });
      expect(result).toFailWith(/model probe stopped at grok-4-1-fast \(rejected-request\)/);
      expect(result.detail).toEqual({ reason: 'rejected-request', trail: [], candidate: 'grok-4-1-fast' });
      expect(global.fetch).not.toHaveBeenCalled();
    });

    test('a ladder that does not resolve is rejected-request with an empty trail', async () => {
      const result = await AiAssist.selectAvailableModel({ descriptor: anthropic, apiKey: 'k', ladder: ['@nope'] });
      expect(result).toFailWith(/unknown model alias "@nope"/);
      expect(result.detail).toEqual({ reason: 'rejected-request', trail: [] });
    });

    test('an already-fired abort signal stops the probe before any call', async () => {
      const controller = new AbortController();
      controller.abort();
      const result = await probeOnce(anthropic, new Error('unused'), { signal: controller.signal });
      expect(result).toFailWith(/^model probe: aborted before claude-opus-5-6$/);
      expect(result.detail).toEqual({ reason: 'aborted', trail: [], candidate: 'claude-opus-5-6' });
      expect(global.fetch).not.toHaveBeenCalled();
    });

    test('an abort during a call reaches the call and stops the probe as aborted', async () => {
      const controller = new AbortController();
      (global.fetch as jest.Mock).mockImplementationOnce(async () => {
        controller.abort();
        throw new Error('This operation was aborted');
      });
      const result = await AiAssist.selectAvailableModel({
        descriptor: anthropic,
        apiKey: 'k',
        tier: 'frontier',
        signal: controller.signal
      });
      expect(result).toFailWith(/\(aborted\): AI API request failed: This operation was aborted/);
      expect(result.detail).toMatchObject({ reason: 'aborted', candidate: 'claude-opus-5-6', call: { kind: 'aborted' } });
      expect(fetchCalls()[0].signal).toBe(controller.signal);
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    test('an abort between candidates stops the walk before the next call', async () => {
      const controller = new AbortController();
      const logger = new Logging.InMemoryLogger('detail');
      (global.fetch as jest.Mock).mockImplementationOnce(async () => {
        controller.abort();
        return httpError(404, ANTHROPIC_NOT_FOUND_404);
      });
      const result = await AiAssist.selectAvailableModel({
        descriptor: anthropic,
        apiKey: 'k',
        tier: 'frontier',
        signal: controller.signal,
        logger
      });
      expect(result).toFailWith(/^model probe: aborted before claude-opus-5-5$/);
      expect(logger.logged).toContain('model probe: aborted before claude-opus-5-5');
      expect(result.detail).toMatchObject({
        reason: 'aborted',
        candidate: 'claude-opus-5-5',
        trail: [{ model: 'claude-opus-5-6', outcome: 'not-found' }]
      });
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    test('a network failure is transient and never moves down', async () => {
      const result = await probeOnce(anthropic, new Error('fetch failed'));
      expect(result.detail).toEqual({
        reason: 'transient',
        trail: [],
        candidate: 'claude-opus-5-6',
        call: { kind: 'network' }
      });
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    test('a 2xx the client cannot read still proves the model is available', async () => {
      // A capped thinking model can answer with no text block at all.
      expect(await probeOnce(anthropic, ok({ content: [], stop_reason: 'max_tokens' }))).toSucceedAndSatisfy(
        (selection) => {
          expect(selection.model).toBe('claude-opus-5-6');
          expect(selection.trail).toEqual([{ model: 'claude-opus-5-6', outcome: 'available' }]);
        }
      );
      const badJson: IFakeResponse = {
        ok: true,
        status: 200,
        json: jest.fn().mockRejectedValue(new SyntaxError('Unexpected token')),
        text: jest.fn()
      };
      expect(await probeOnce(openai, badJson)).toSucceedAndSatisfy((selection) => {
        expect(selection.model).toBe('gpt-6.3-astra');
      });
    });

    test('a 401 is unauthenticated: no other candidate would succeed', async () => {
      const result = await probeOnce(
        anthropic,
        httpError(401, JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }))
      );
      expect(result.detail).toMatchObject({ reason: 'unauthenticated', call: { kind: 'http-status', status: 401 } });
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    test.each([408, 409, 429, 500, 503, 529])('a %d is transient and never moves down', async (status) => {
      const result = await probeOnce(anthropic, httpError(status, ANTHROPIC_OVERLOADED_529));
      expect(result.detail).toMatchObject({ reason: 'transient', trail: [], call: { status } });
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    test('OpenAI insufficient_quota is a 429, so transient, not unavailable', async () => {
      expect((await probeOnce(openai, httpError(429, OPENAI_QUOTA_429))).detail).toMatchObject({ reason: 'transient' });
    });

    describe('anthropic rules', () => {
      test('the retention 400 is policy-gated, pinned to the quoted body', async () => {
        const result = await probeOnce(anthropic, httpError(400, ANTHROPIC_RETENTION_400));
        expect(result).toSucceedAndSatisfy((selection) => {
          expect(selection.model).toBe('claude-opus-5-5');
          expect(selection.trail[0]).toMatchObject({ outcome: 'policy-gated', rule: 'anthropic-retention' });
        });
      });

      test('the retention rule needs the quoted wording: a reworded 400 fails loudly', async () => {
        const reworded = ANTHROPIC_RETENTION_400.replace('must have data retention enabled', 'requires retention');
        const result = await probeOnce(anthropic, httpError(400, reworded));
        expect(result.detail).toMatchObject({ reason: 'rejected-request', trail: [] });
        expect(global.fetch).toHaveBeenCalledTimes(1);
      });

      test('any other 400 — a spend limit, say — fails without a downgrade', async () => {
        const result = await probeOnce(anthropic, httpError(400, ANTHROPIC_SPEND_LIMIT_400));
        expect(result).toFailWith(/rejected-request\): AI API returned 400: .*usage limits/);
        expect(result.detail).toMatchObject({
          reason: 'rejected-request',
          candidate: 'claude-opus-5-6',
          call: { kind: 'http-status', status: 400, error: { type: 'invalid_request_error' } }
        });
        expect(global.fetch).toHaveBeenCalledTimes(1);
      });

      test('a 400 with no message cannot match the retention rule', async () => {
        const result = await probeOnce(
          anthropic,
          httpError(400, JSON.stringify({ type: 'error', error: { type: 'invalid_request_error' } }))
        );
        expect(result.detail).toMatchObject({ reason: 'rejected-request' });
      });

      test('a 404 not_found_error is not-found', async () => {
        expect(await probeOnce(anthropic, httpError(404, ANTHROPIC_NOT_FOUND_404))).toSucceedAndSatisfy((selection) => {
          expect(selection.trail[0]).toMatchObject({ outcome: 'not-found', status: 404, rule: 'anthropic-not-found' });
        });
      });

      test('a 403 permission_error is permission-denied', async () => {
        expect(await probeOnce(anthropic, httpError(403, ANTHROPIC_PERMISSION_403))).toSucceedAndSatisfy((selection) => {
          expect(selection.trail[0]).toMatchObject({ outcome: 'permission-denied', rule: 'anthropic-permission' });
        });
      });

      test('a 404 whose body does not parse matches no typed rule and fails', async () => {
        const result = await probeOnce(anthropic, httpError(404, '<html>not found</html>'));
        expect(result.detail).toMatchObject({ reason: 'rejected-request', call: { kind: 'http-status', status: 404 } });
        expect(result.detail?.call?.error).toBeUndefined();
      });
    });

    describe('openai rules', () => {
      test('a 404 model_not_found is not-found', async () => {
        expect(await probeOnce(openai, httpError(404, OPENAI_MODEL_NOT_FOUND_404))).toSucceedAndSatisfy((selection) => {
          expect(selection.model).toBe('gpt-6.2-sol');
          expect(selection.trail[0]).toMatchObject({ outcome: 'not-found', rule: 'openai-model-not-found' });
        });
      });

      test('a 404 with another code fails', async () => {
        const other = OPENAI_MODEL_NOT_FOUND_404.replace('model_not_found', 'not_found');
        expect((await probeOnce(openai, httpError(404, other))).detail).toMatchObject({ reason: 'rejected-request' });
      });

      test('the country 403 is account-wide, so it fails rather than walking', async () => {
        expect((await probeOnce(openai, httpError(403, OPENAI_COUNTRY_403))).detail).toMatchObject({
          reason: 'rejected-request'
        });
      });
    });

    describe('gemini rules', () => {
      test('a 404 is not-found', async () => {
        expect(await probeOnce(gemini, httpError(404, GEMINI_NOT_FOUND_404))).toSucceedAndSatisfy((selection) => {
          expect(selection.trail[0]).toMatchObject({ model: 'gemini-4-carbon', outcome: 'not-found', rule: 'gemini-not-found' });
        });
      });

      test('a 403 or a FAILED_PRECONDITION 400 fails', async () => {
        expect((await probeOnce(gemini, httpError(403, GEMINI_PERMISSION_403))).detail).toMatchObject({
          reason: 'rejected-request',
          call: { error: { code: '403', status: 'PERMISSION_DENIED' } }
        });
        (global.fetch as jest.Mock).mockReset();
        expect((await probeOnce(gemini, httpError(400, GEMINI_PRECONDITION_400))).detail).toMatchObject({
          reason: 'rejected-request'
        });
      });
    });

    describe('xai rules', () => {
      test('a 403 is permission-denied', async () => {
        expect(await probeOnce(xai, httpError(403, XAI_NOT_FOUND_404))).toSucceedAndSatisfy((selection) => {
          expect(selection.trail[0]).toMatchObject({ outcome: 'permission-denied', rule: 'xai-forbidden' });
        });
      });

      test('an unknown 4xx (422) fails', async () => {
        expect((await probeOnce(xai, httpError(422, '{"code":"Client specified an invalid argument","error":"bad"}'))).detail).toMatchObject({
          reason: 'rejected-request',
          call: { error: { code: 'Client specified an invalid argument', message: 'bad' } }
        });
      });
    });

    test('a descriptor without rules gets the generic 404 rule only', async () => {
      const result = await probeOnce(groq, httpError(404, '{"error":{"message":"model not found"}}'));
      expect(result).toFailWith(/no candidate is available \(tried openai\/gpt-oss-120b\)/);
      expect(result.detail).toEqual({
        reason: 'exhausted',
        trail: [
          {
            model: 'openai/gpt-oss-120b',
            outcome: 'not-found',
            status: 404,
            message: 'AI API returned 404: {"error":{"message":"model not found"}}',
            rule: 'generic-404'
          }
        ]
      });
      (global.fetch as jest.Mock).mockReset();
      expect((await probeOnce(groq, httpError(403, '{}'))).detail).toMatchObject({ reason: 'rejected-request' });
    });

    test('a rule may require a details.error_code', async () => {
      const desc = makeDescriptor({
        defaultModel: 'a',
        unavailableModelErrors: [{ id: 'gated', status: 400, errorCode: 'model_gated', outcome: 'policy-gated' }]
      });
      const gated = JSON.stringify({ error: { type: 'invalid_request_error', details: { error_code: 'model_gated' } } });
      expect(await probeOnce(desc, httpError(400, gated), { ladder: ['a', 'b'] })).toSucceedAndSatisfy((selection) => {
        expect(selection.trail[0]).toMatchObject({ model: 'a', outcome: 'policy-gated', rule: 'gated' });
      });
      (global.fetch as jest.Mock).mockReset();
      const other = JSON.stringify({ error: { details: [{ reason: 'x' }] } });
      expect((await probeOnce(desc, httpError(400, other), { ladder: ['a', 'b'] })).detail).toMatchObject({
        reason: 'rejected-request'
      });
    });

    describe('endpoint trust', () => {
      test('on an unverified endpoint only the generic rule applies', async () => {
        const endpoint = 'https://gateway.example/v1';
        const gated = await probeOnce(anthropic, httpError(400, ANTHROPIC_RETENTION_400), { endpoint });
        expect(gated.detail).toMatchObject({ reason: 'rejected-request' });
        expect(fetchCalls()[0].url).toBe('https://gateway.example/v1/messages');
        (global.fetch as jest.Mock).mockReset();
        expect(await probeOnce(anthropic, httpError(404, 'nope'), { endpoint })).toSucceedAndSatisfy((selection) => {
          expect(selection.trail[0]).toMatchObject({ outcome: 'not-found', rule: 'generic-404' });
        });
      });

      test('a verified endpoint keeps the descriptor rules', async () => {
        expect(
          await probeOnce(anthropic, httpError(400, ANTHROPIC_RETENTION_400), {
            endpoint: 'https://gateway.example/v1',
            verifiedEndpoint: { providerId: 'anthropic', verified: true }
          })
        ).toSucceedAndSatisfy((selection) => {
          expect(selection.trail[0]).toMatchObject({ rule: 'anthropic-retention' });
        });
      });
    });
  });
});

describe('callProviderCompletion failure detail', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    global.fetch = jest.fn();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  const request = { descriptor: anthropic, apiKey: 'k', messages: [{ role: 'user' as const, content: 'hi' }] };

  test('a non-2xx keeps its message byte-identical and carries status, body and parsed error', async () => {
    queue(httpError(404, ANTHROPIC_NOT_FOUND_404));
    const result = await AiAssist.callProviderCompletion(request);
    expect(result).toFailWith(`AI API returned 404: ${ANTHROPIC_NOT_FOUND_404}`);
    expect(result.detail).toEqual({
      kind: 'http-status',
      status: 404,
      body: ANTHROPIC_NOT_FOUND_404,
      error: { type: 'not_found_error', message: 'model: claude-opus-5-6' }
    });
  });

  test('an unreadable error body is kept as "unknown error" with no parsed error', async () => {
    queue({ ok: false, status: 500, json: jest.fn(), text: jest.fn().mockRejectedValue(new Error('x')) });
    const result = await AiAssist.callProviderCompletion(request);
    expect(result).toFailWith('AI API returned 500: unknown error');
    expect(result.detail).toEqual({ kind: 'http-status', status: 500, body: 'unknown error' });
  });

  test('a network failure is network; a fired signal makes the same failure aborted', async () => {
    queue(new Error('fetch failed'));
    const network = await AiAssist.callProviderCompletion(request);
    expect(network).toFailWith('AI API request failed: fetch failed');
    expect(network.detail).toEqual({ kind: 'network' });

    const controller = new AbortController();
    controller.abort();
    queue(new Error('aborted'));
    const aborted = await AiAssist.callProviderCompletion({ ...request, signal: controller.signal });
    expect(aborted).toFailWith('AI API request failed: aborted');
    expect(aborted.detail).toEqual({ kind: 'aborted' });
  });

  test('invalid or non-object JSON after a 2xx is invalid-body with the status', async () => {
    queue({ ok: true, status: 200, json: jest.fn().mockRejectedValue(new Error('bad')), text: jest.fn() });
    const invalid = await AiAssist.callProviderCompletion(request);
    expect(invalid).toFailWith('AI API returned invalid JSON response');
    expect(invalid.detail).toEqual({ kind: 'invalid-body', status: 200 });

    queue(ok([1, 2]));
    const nonObject = await AiAssist.callProviderCompletion(request);
    expect(nonObject).toFailWith('AI API returned non-object JSON response');
    expect(nonObject.detail).toEqual({ kind: 'invalid-body', status: 200 });
  });

  test('a body that fails the adapter validator is invalid-body, message unchanged', async () => {
    queue(ok({ stop_reason: 'end_turn' }));
    const anthropicResult = await AiAssist.callProviderCompletion(request);
    expect(anthropicResult).toFailWith('Anthropic API response: content is not an array');
    expect(anthropicResult.detail).toEqual({ kind: 'invalid-body' });

    queue(ok({ choices: 'no' }));
    const openaiResult = await AiAssist.callProviderCompletion({ ...request, descriptor: openai });
    expect(openaiResult).toFailWith(/^OpenAI API response: /);
    expect(openaiResult.detail).toEqual({ kind: 'invalid-body' });
  });

  test('a refusal before the wire carries no detail', async () => {
    const result = await AiAssist.callProviderCompletion({ ...request, descriptor: makeDescriptor({ baseUrl: '' }) });
    expect(result).toFailWith(/no API endpoint/i);
    expect(result.detail).toBeUndefined();
  });

  test('a success carries no detail', async () => {
    queue(ok(anthropicResponse('hello')));
    const result = await AiAssist.callProviderCompletion(request);
    expect(result).toSucceedAndSatisfy((response) => expect(response.content).toBe('hello'));
    expect(result.detail).toBeUndefined();
  });
});
