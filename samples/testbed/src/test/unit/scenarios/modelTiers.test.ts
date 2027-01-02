/*
 * Copyright (c) 2026 Erik Fortune
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import '@fgv/ts-utils-jest';
import { Logging, type Result, fail, succeed } from '@fgv/ts-utils';
import { AiAssist } from '@fgv/ts-extras';

import {
  type CanaryTier,
  type ICanaryCompleteOptions,
  type ITierCanaryDeps,
  classifyExpectedProbe,
  classifyLiveFailure,
  classifyStructuredProbe,
  classifyThinkingFailure,
  expectedStructuredEnforcement,
  formatTierCanaryReport,
  isLocalRefusal,
  resolveTierResolutions,
  runTierCanary
} from '../../../scenarios/modelTiers/canary';
import {
  anthropicModelTiersScenario,
  geminiModelTiersScenario,
  openaiModelTiersScenario,
  resolveTierApiKey,
  xaiModelTiersScenario
} from '../../../scenarios/modelTiers';
import type { ISecretSpec, IScenario, IScenarioContext } from '../../../shell';

const openai = AiAssist.getProviderDescriptor('openai').shouldNotFail('openai descriptor');
const anthropic = AiAssist.getProviderDescriptor('anthropic').shouldNotFail('anthropic descriptor');
const gemini = AiAssist.getProviderDescriptor('google-gemini').shouldNotFail('google-gemini descriptor');
const xai = AiAssist.getProviderDescriptor('xai-grok').shouldNotFail('xai-grok descriptor');

/** A completion result with visible text — the live-pass shape. */
function pong(): Result<AiAssist.IAiCompletionResponse> {
  return succeed({ content: 'pong', truncated: false, structuredOutput: 'none' });
}

/**
 * Builds a fully-shaped `IScenarioContext` (no `as unknown as` cast — the compiler enforces
 * the interface) with an injectable `resolveSecret`; the default fails every spec, which is
 * the keyless STOP-FLAG shape. `dataTree` is stubbed narrowly: the tier scenarios never read
 * it. Mirrors the `makeContext` helper in `crossProviderEmbeddingSearch.test.ts`.
 */
function makeContext(
  resolveSecret: IScenarioContext['resolveSecret'] = jest.fn(async (spec: ISecretSpec) =>
    fail<string>(`${spec.id} not set`)
  )
): IScenarioContext {
  return {
    logger: new Logging.LogReporter<unknown>({ logger: new Logging.InMemoryLogger() }),
    keyStore: undefined,
    resolveSecret,
    dataTree: {} as IScenarioContext['dataTree']
  };
}

// ---------------------------------------------------------------------------
// resolveTierResolutions
// ---------------------------------------------------------------------------

describe('resolveTierResolutions', () => {
  test('resolves OpenAI base/advanced/frontier directly (frontier → gpt-6.3-astra, no cascade)', () => {
    // The gpt-6 family works on chat completions, so the frontier tier no longer needs the
    // Responses-only routing its predecessor gpt-5.5-pro required: a frontier request resolves
    // @openai:pro → gpt-6.3-astra directly.
    expect(resolveTierResolutions(openai, ['base', 'advanced', 'frontier'])).toSucceedAndSatisfy(
      (resolutions) => {
        expect(resolutions).toEqual([
          { tier: 'base', alias: '@openai:mini', concrete: 'gpt-6-luna', cascaded: false },
          { tier: 'advanced', alias: '@openai:flagship', concrete: 'gpt-6.2-sol', cascaded: false },
          { tier: 'frontier', alias: '@openai:pro', concrete: 'gpt-6.3-astra', cascaded: false }
        ]);
      }
    );
  });

  test('marks a frontier request as cascaded when the descriptor omits a frontier key (Anthropic)', () => {
    expect(resolveTierResolutions(anthropic, ['advanced', 'frontier'])).toSucceedAndSatisfy((resolutions) => {
      expect(resolutions).toEqual([
        { tier: 'advanced', alias: '@anthropic:opus', concrete: 'claude-opus-5-6', cascaded: false },
        // frontier has no key → resolves to the advanced (opus) alias, flagged cascaded.
        { tier: 'frontier', alias: '@anthropic:opus', concrete: 'claude-opus-5-6', cascaded: true }
      ]);
    });
  });

  test('marks a Gemini frontier request as cascaded to pro', () => {
    expect(resolveTierResolutions(gemini, ['base', 'advanced', 'frontier'])).toSucceedAndSatisfy(
      (resolutions) => {
        expect(resolutions[0]).toEqual({
          tier: 'base',
          alias: '@google-gemini:flash',
          concrete: 'gemini-helium',
          cascaded: false
        });
        expect(resolutions[1]).toEqual({
          tier: 'advanced',
          alias: '@google-gemini:pro',
          concrete: 'gemini-4-carbon',
          cascaded: false
        });
        expect(resolutions[2]).toEqual({
          tier: 'frontier',
          alias: '@google-gemini:pro',
          concrete: 'gemini-4-carbon',
          cascaded: true
        });
      }
    );
  });

  test('resolves xAI base/advanced directly and marks a frontier request as cascaded to flagship', () => {
    expect(resolveTierResolutions(xai, ['base', 'advanced', 'frontier'])).toSucceedAndSatisfy(
      (resolutions) => {
        expect(resolutions).toEqual([
          { tier: 'base', alias: '@xai-grok:standard', concrete: 'grok-4.3', cascaded: false },
          { tier: 'advanced', alias: '@xai-grok:flagship', concrete: 'grok-4.7', cascaded: false },
          // frontier has no key → resolves to the advanced (flagship) alias, flagged cascaded.
          { tier: 'frontier', alias: '@xai-grok:flagship', concrete: 'grok-4.7', cascaded: true }
        ]);
      }
    );
  });

  test('fails when a tier resolves to an unregistered alias (resolver bug, offline-detectable)', () => {
    const broken: AiAssist.IAiProviderDescriptor = {
      ...openai,
      defaultModel: { base: '@openai:does-not-exist' }
    };
    expect(resolveTierResolutions(broken, ['base'])).toFailWith(/tier 'base': resolver failed/i);
  });
});

// ---------------------------------------------------------------------------
// classifyLiveFailure
// ---------------------------------------------------------------------------

describe('classifyLiveFailure', () => {
  test('classifies auth/verification failures as access-gated (resolver correct, key lacks access)', () => {
    expect(classifyLiveFailure('AI API returned 403: forbidden')).toBe('access-gated');
    expect(classifyLiveFailure('AI API returned 401: unauthorized')).toBe('access-gated');
    expect(classifyLiveFailure('your organization must be verified to use gpt-image-1.5')).toBe(
      'access-gated'
    );
  });

  test('does NOT green-wash a TLS/certificate verification failure as access-gated', () => {
    // A cert/network "verification" error carries no access meaning and no 401/403 — the tightened
    // gate must classify it as `error`, not `access-gated` (which would hide a real transport
    // failure behind a BLOCKED line). Guards against a bare /verif/i match.
    expect(
      classifyLiveFailure(
        'AI API request failed: certificate verification failed (unable to get local issuer certificate)'
      )
    ).toBe('error');
    expect(classifyLiveFailure('TLS handshake error: self-signed certificate verification error')).toBe(
      'error'
    );
  });

  test('classifies a non-chat-completions id as wrong-endpoint (checked before the 404 branch)', () => {
    // OpenAI gpt-5.5-pro returns a 404 whose message says it is not a chat model — must NOT be
    // conflated with a stale id.
    expect(
      classifyLiveFailure(
        'AI API returned 404: {"error":{"message":"This is not a chat model and thus not supported ' +
          'in the v1/chat/completions endpoint. Did you mean to use v1/completions?"}}'
      )
    ).toBe('wrong-endpoint');
  });

  test('classifies a rejected request parameter as param-rejected (completion-path, not resolver)', () => {
    // Anthropic Claude-5: temperature is deprecated (any value rejected).
    expect(classifyLiveFailure('AI API returned 400: `temperature` is deprecated for this model.')).toBe(
      'param-rejected'
    );
    // OpenAI GPT-5.5: temperature only supports the default (1).
    expect(
      classifyLiveFailure(
        "AI API returned 400: Unsupported value: 'temperature' does not support 0.7 with this model."
      )
    ).toBe('param-rejected');
  });

  test('classifies 404 / unknown-model failures as id-wrong (stale alias value)', () => {
    expect(classifyLiveFailure('AI API returned 404: not found')).toBe('id-wrong');
    expect(classifyLiveFailure('The model `claude-opus-9` does not exist')).toBe('id-wrong');
    expect(classifyLiveFailure('unknown model: gpt-9')).toBe('id-wrong');
  });

  test('classifies any other failure (or a statusless message) as error', () => {
    expect(classifyLiveFailure('AI API returned 500: server error')).toBe('error');
    expect(classifyLiveFailure('network boom')).toBe('error');
  });
});

// ---------------------------------------------------------------------------
// runTierCanary — offline (no live completion)
// ---------------------------------------------------------------------------

describe('runTierCanary (offline — STOP-FLAG)', () => {
  test('logs each alias -> concrete hop and reports resolver-verified + live-pending', async () => {
    const logger = new Logging.InMemoryLogger();
    const result = await runTierCanary(
      { providerId: 'anthropic', descriptor: anthropic, tiers: ['base', 'advanced', 'frontier'] },
      {},
      logger
    );
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/=== anthropic model-tier canary ===/);
      expect(report).toMatch(/\[PASS\] base\s+@anthropic:sonnet -> claude-sonnet-5-6/);
      expect(report).toMatch(
        /\[PASS\] frontier\s+@anthropic:opus -> claude-opus-5-6 \(cascaded from a lower tier\)/
      );
      expect(report).toMatch(/\[PENDING\] base/);
      expect(report).toMatch(/RESOLVER-VERIFIED; LIVE CANARY PENDING \(STOP-FLAG/);
    });
    // The alias -> concrete log lines match the shipped maintenance-loop format.
    expect(logger.logged).toContain("resolved @anthropic:sonnet -> claude-sonnet-5-6 (tier 'base')");
    expect(logger.logged).toContain(
      "resolved @anthropic:opus -> claude-opus-5-6 (tier 'frontier' request cascaded)"
    );
  });

  test('resolves and logs the OpenAI image tier alongside the completion tiers', async () => {
    const logger = new Logging.InMemoryLogger();
    const result = await runTierCanary(
      { providerId: 'openai', descriptor: openai, tiers: ['base'], imageTier: true },
      {},
      logger
    );
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/\[PASS\] image\s+@openai:image -> gpt-image-2\.5-sunburst/);
    });
    expect(logger.logged).toContain('resolved @openai:image -> gpt-image-2.5-sunburst (image)');
  });

  test('fails when a resolver bug is present (prefixed with the provider id)', async () => {
    const broken: AiAssist.IAiProviderDescriptor = {
      ...openai,
      defaultModel: { base: '@openai:nope' }
    };
    const result = await runTierCanary(
      { providerId: 'openai', descriptor: broken, tiers: ['base'] },
      {},
      new Logging.InMemoryLogger()
    );
    expect(result).toFailWith(/openai tier canary: tier 'base': resolver failed/i);
  });

  test('fails when the image-tier alias is unregistered', async () => {
    const broken: AiAssist.IAiProviderDescriptor = {
      ...openai,
      defaultModel: { base: '@openai:mini', image: '@openai:bad-image' }
    };
    const result = await runTierCanary(
      { providerId: 'openai', descriptor: broken, tiers: ['base'], imageTier: true },
      {},
      new Logging.InMemoryLogger()
    );
    expect(result).toFailWith(/openai tier canary: image tier resolver failed/i);
  });
});

// ---------------------------------------------------------------------------
// runTierCanary — live (injected completion)
// ---------------------------------------------------------------------------

describe('runTierCanary (live — injected completion)', () => {
  test('all tiers answer → LIVE-VERIFIED', async () => {
    const deps: ITierCanaryDeps = { complete: async () => pong() };
    const result = await runTierCanary(
      { providerId: 'openai', descriptor: openai, tiers: ['base', 'advanced', 'frontier'] },
      deps,
      new Logging.InMemoryLogger()
    );
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/LIVE-VERIFIED/);
      expect(report).toMatch(/\[PASS\] base\s+gpt-6-luna/);
      // frontier resolves to gpt-6.3-astra (direct frontier key; chat-completions-callable).
      expect(report).toMatch(/\[PASS\] frontier\s+gpt-6.3-astra/);
    });
  });

  test('an access-gated tier is BLOCKED, not a failure (resolver correct, key lacks access)', async () => {
    const deps: ITierCanaryDeps = {
      complete: async (tier: CanaryTier) =>
        tier === 'frontier' ? fail('AI API returned 403: org not verified') : pong()
    };
    const result = await runTierCanary(
      { providerId: 'openai', descriptor: openai, tiers: ['base', 'advanced', 'frontier'] },
      deps,
      new Logging.InMemoryLogger()
    );
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/LIVE BLOCKED/);
      expect(report).toMatch(/\[BLOCKED\(access\)\] frontier\s+gpt-6.3-astra\s+\(AI API returned 403/);
    });
  });

  test('a rejected request parameter is BLOCKED(param), not a resolver failure (temperature)', async () => {
    // Mirrors the observed live Anthropic result: every tier 400s on the deprecated `temperature`
    // param. Resolver + ids are correct, so the run does NOT fail — it reports LIVE BLOCKED.
    const deps: ITierCanaryDeps = {
      complete: async () => fail('AI API returned 400: `temperature` is deprecated for this model.')
    };
    const result = await runTierCanary(
      { providerId: 'anthropic', descriptor: anthropic, tiers: ['base', 'advanced', 'frontier'] },
      deps,
      new Logging.InMemoryLogger()
    );
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/LIVE BLOCKED/);
      expect(report).toMatch(/\[BLOCKED\(param\)\] base\s+claude-sonnet-5-6\s+\(AI API returned 400/);
    });
  });

  test('a non-chat-completions id is a real failure tagged FAIL(endpoint) (not a stale id)', async () => {
    // Exercises the wrong-endpoint → FAILED verdict wiring (the classifier itself is unit-tested
    // above). The frontier tier now resolves to gpt-6.3-astra (chat-completions-callable in the
    // real client); this offline test drives the FAIL(endpoint) verdict wiring via an injected
    // wrong-endpoint failure, independent of the real routing.
    const deps: ITierCanaryDeps = {
      complete: async (tier: CanaryTier) =>
        tier === 'frontier'
          ? fail(
              'AI API returned 404: This is not a chat model and thus not supported in the ' +
                'v1/chat/completions endpoint.'
            )
          : pong()
    };
    const result = await runTierCanary(
      { providerId: 'openai', descriptor: openai, tiers: ['base', 'advanced', 'frontier'] },
      deps,
      new Logging.InMemoryLogger()
    );
    expect(result).toFailWith(/FAILED — a tier is not chat-completions-callable/);
    expect(result).toFailWith(/\[FAIL\(endpoint\)\] frontier\s+gpt-6.3-astra/);
  });

  test('a 404 on a tier is a real failure (id-wrong — stale alias value)', async () => {
    const deps: ITierCanaryDeps = {
      complete: async (tier: CanaryTier) =>
        tier === 'advanced' ? fail('AI API returned 404: no such model') : pong()
    };
    const result = await runTierCanary(
      { providerId: 'anthropic', descriptor: anthropic, tiers: ['base', 'advanced'] },
      deps,
      new Logging.InMemoryLogger()
    );
    expect(result).toFailWith(/FAILED — a tier is not chat-completions-callable.*stale id/);
    expect(result).toFailWith(/\[FAIL\(id\)\] advanced/);
  });

  test('an HTTP-200-but-empty-body response is an error failure', async () => {
    const deps: ITierCanaryDeps = {
      complete: async () => succeed({ content: '   ', truncated: false, structuredOutput: 'none' })
    };
    const result = await runTierCanary(
      { providerId: 'google-gemini', descriptor: gemini, tiers: ['base'] },
      deps,
      new Logging.InMemoryLogger()
    );
    expect(result).toFailWith(/\[FAIL\] base\s+gemini-helium\s+\(HTTP 200 but empty body\)/);
  });

  test('a generic live failure is an error failure', async () => {
    const deps: ITierCanaryDeps = { complete: async () => fail('network boom') };
    const result = await runTierCanary(
      { providerId: 'google-gemini', descriptor: gemini, tiers: ['base'] },
      deps,
      new Logging.InMemoryLogger()
    );
    expect(result).toFailWith(/FAILED/);
    expect(result).toFailWith(/\[FAIL\] base/);
  });
});

// ---------------------------------------------------------------------------
// Supplementary probes — thinking effort, model override, live image
// ---------------------------------------------------------------------------

function imageOk(base64: string = 'AAAA'): Result<AiAssist.IAiImageGenerationResponse> {
  return succeed({ images: [{ mimeType: 'image/png', base64 }] });
}

describe('classifyThinkingFailure', () => {
  test.each([
    ['AI API returned 400: Unsupported value: reasoning_effort "none"', 'param-failed'],
    ['AI API returned 400: `temperature` is deprecated for this model.', 'param-failed'],
    ['AI API returned 403: org not verified', 'access-gated'],
    ['AI API returned 404: no such model', 'id-wrong'],
    ['AI API returned 404: This is not a chat model', 'wrong-endpoint'],
    ['network boom', 'error']
  ])('%s → %s', (message, expected) => {
    expect(classifyThinkingFailure(message)).toBe(expected);
  });
});

describe('runTierCanary (thinking probes)', () => {
  const spec = {
    providerId: 'openai',
    descriptor: openai,
    tiers: ['base', 'frontier'] as ReadonlyArray<CanaryTier>,
    thinkingEfforts: ['none', 'low'] as const
  };

  test('fires one completion per (tier, effort) and passes when all answer', async () => {
    const complete = jest.fn(async () => pong());
    const result = await runTierCanary(spec, { complete }, new Logging.InMemoryLogger());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/Thinking probes \(tier \+ effort\):/);
      expect(report).toMatch(/\[PASS\] base effort=none\s+gpt-6-luna/);
      expect(report).toMatch(/\[PASS\] frontier effort=low\s+gpt-6.3-astra/);
      expect(report).toMatch(/LIVE-VERIFIED/);
    });
    // 2 plain tier calls + 2 tiers × 2 efforts.
    expect(complete).toHaveBeenCalledTimes(6);
    expect(complete).toHaveBeenCalledWith('frontier', { effort: 'none' });
  });

  test('a rejected thinking effort fails the run as FAIL(param) while the plain tier still passes', async () => {
    const deps: ITierCanaryDeps = {
      complete: async (tier: CanaryTier, options?: ICanaryCompleteOptions) =>
        tier === 'frontier' && options?.effort === 'none'
          ? fail('AI API returned 400: Unsupported value: reasoning_effort "none"')
          : pong()
    };
    const result = await runTierCanary(spec, deps, new Logging.InMemoryLogger());
    expect(result).toFailWith(/\[PASS\] frontier\s+gpt-6.3-astra/);
    expect(result).toFailWith(
      /\[FAIL\(param\)\] frontier effort=none\s+gpt-6.3-astra\s+\(AI API returned 400/
    );
    expect(result).toFailWith(
      /FAILED — a thinking, strict-none, model-override, temperature, max-output, structured-output, explicit-level or image probe failed/
    );
  });

  test('an access-gated thinking probe is BLOCKED, not a failure', async () => {
    const deps: ITierCanaryDeps = {
      complete: async (tier: CanaryTier, options?: ICanaryCompleteOptions) =>
        options?.effort === 'low' ? fail('AI API returned 403: org not verified') : pong()
    };
    const result = await runTierCanary(spec, deps, new Logging.InMemoryLogger());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/\[BLOCKED\(access\)\] base effort=low/);
      expect(report).toMatch(/LIVE BLOCKED/);
    });
  });

  test('an empty-body thinking probe is an error failure', async () => {
    const deps: ITierCanaryDeps = {
      complete: async (tier: CanaryTier, options?: ICanaryCompleteOptions) =>
        options?.effort !== undefined
          ? succeed({ content: ' ', truncated: false, structuredOutput: 'none' })
          : pong()
    };
    const result = await runTierCanary(spec, deps, new Logging.InMemoryLogger());
    expect(result).toFailWith(/\[FAIL\] base effort=none\s+gpt-6-luna\s+\(HTTP 200 but empty body\)/);
  });

  test('keyless, every thinking probe is PENDING', async () => {
    const result = await runTierCanary(spec, {}, new Logging.InMemoryLogger());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/\[PENDING\] frontier effort=none\s+gpt-6.3-astra/);
      expect(report).toMatch(/LIVE CANARY PENDING/);
    });
  });
});

describe('runTierCanary (strict-none probes)', () => {
  const REFUSAL =
    "thinking effort 'none' is not supported by gpt-6.3-astra: the model cannot run with thinking off";
  const PROVIDER_REJECTS_NONE =
    "AI API returned 400: 'reasoning_effort' does not support 'none' with this model";
  const spec = {
    providerId: 'openai',
    descriptor: openai,
    tiers: ['base', 'frontier'] as ReadonlyArray<CanaryTier>,
    strictNoneProbe: true
  };

  /** A provider stand-in: refuses 'fail' locally on the listed frontier, rejects a raw none there. */
  function answer(
    tier: CanaryTier,
    options: ICanaryCompleteOptions | undefined,
    overrides: {
      raw?: Result<AiAssist.IAiCompletionResponse>;
      strict?: Result<AiAssist.IAiCompletionResponse>;
    } = {}
  ): Result<AiAssist.IAiCompletionResponse> {
    if (tier === 'frontier' && options?.onUnsupported === 'fail') {
      return overrides.strict ?? fail(REFUSAL);
    }
    if (options?.rawNone === true) {
      return overrides.raw ?? fail(PROVIDER_REJECTS_NONE);
    }
    return pong();
  }

  test('a listed model refused locally, rejected by the provider on a raw none, and an unlisted one answering all pass', async () => {
    const complete = jest.fn(
      async (
        tier: CanaryTier,
        options?: ICanaryCompleteOptions
      ): Promise<Result<AiAssist.IAiCompletionResponse>> => answer(tier, options)
    );
    const result = await runTierCanary(spec, { complete }, new Logging.InMemoryLogger());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/Strict-none probes \(effort none, onUnsupported 'fail'\):/);
      expect(report).toMatch(/\[PASS\] base none\+fail\s+gpt-6-luna/);
      expect(report).toMatch(/\[REFUSED-LOCALLY\] frontier none\+fail\s+gpt-6.3-astra\s+\(as listed\)/);
      expect(report).toMatch(
        /\[EXPECTED-REJECT\] frontier none raw\s+gpt-6.3-astra\s+\(the provider still rejects none, as listed: AI API returned 400: 'reasoning_effort'/
      );
      expect(report).not.toMatch(/base none raw/);
      expect(report).toMatch(/LIVE-VERIFIED/);
    });
    expect(complete).toHaveBeenCalledWith('frontier', { effort: 'none', onUnsupported: 'fail' });
    expect(complete).toHaveBeenCalledWith('frontier', { rawNone: true });
    expect(complete).not.toHaveBeenCalledWith('base', { rawNone: true });
  });

  test('an unlisted model that rejects none is FAIL(param) — it belongs on the list', async () => {
    const deps: ITierCanaryDeps = {
      complete: async (tier: CanaryTier, options?: ICanaryCompleteOptions) =>
        tier === 'base' && options?.onUnsupported === 'fail'
          ? fail('AI API returned 400: reasoning_effort does not support none')
          : answer(tier, options)
    };
    const result = await runTierCanary(spec, deps, new Logging.InMemoryLogger());
    expect(result).toFailWith(/\[FAIL\(param\)\] base none\+fail\s+gpt-6-luna/);
    expect(result).toFailWith(
      /FAILED — a thinking, strict-none, model-override, temperature, max-output, structured-output, explicit-level or image probe failed/
    );
  });

  test('a listed model whose strict call goes through fails — the list is stale', async () => {
    const deps: ITierCanaryDeps = {
      complete: async (tier: CanaryTier, options?: ICanaryCompleteOptions) =>
        answer(tier, options, { strict: pong() })
    };
    const result = await runTierCanary(spec, deps, new Logging.InMemoryLogger());
    expect(result).toFailWith(
      /\[FAIL\] frontier none\+fail\s+gpt-6.3-astra\s+\(expected a local refusal, but the call went through\)/
    );
  });

  test('a listed model whose provider now accepts a raw none fails — the listing is stale', async () => {
    const deps: ITierCanaryDeps = {
      complete: async (tier: CanaryTier, options?: ICanaryCompleteOptions) =>
        answer(tier, options, { raw: pong() })
    };
    const result = await runTierCanary(spec, deps, new Logging.InMemoryLogger());
    expect(result).toFailWith(
      /\[FAIL\] frontier none raw\s+gpt-6.3-astra\s+\(the provider accepted none; the thinking-required or off-value listing is stale\)/
    );
  });

  test.each([
    {
      reason: 'a provider parameter rejection',
      message: 'AI API returned 400: unsupported_value reasoning_effort none'
    },
    { reason: 'an access denial', message: 'AI API returned 403: org not verified' }
  ])('a listed model not refused locally fails on $reason — the gate did not fire', async ({ message }) => {
    const reached = fail<AiAssist.IAiCompletionResponse>(message);
    const deps: ITierCanaryDeps = {
      complete: async (tier: CanaryTier, options?: ICanaryCompleteOptions) =>
        answer(tier, options, { strict: reached })
    };
    const result = await runTierCanary(spec, deps, new Logging.InMemoryLogger());
    expect(result).toFailWith(
      /\[FAIL\] frontier none\+fail\s+gpt-6.3-astra\s+\(expected a local refusal, but the request reached the provider: AI API returned/
    );
  });

  test('a raw none failing some other way is classified as a live failure', async () => {
    const denied = fail<AiAssist.IAiCompletionResponse>('AI API returned 403: org not verified');
    const deps: ITierCanaryDeps = {
      complete: async (tier: CanaryTier, options?: ICanaryCompleteOptions) =>
        answer(tier, options, { raw: denied })
    };
    const result = await runTierCanary(spec, deps, new Logging.InMemoryLogger());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/\[REFUSED-LOCALLY\] frontier none\+fail\s+gpt-6.3-astra/);
      expect(report).toMatch(/\[BLOCKED\(access\)\] frontier none raw\s+gpt-6.3-astra/);
    });
  });

  test('a raw none rejected for an unrelated reason fails when the spec states the expected rejection', async () => {
    const limited = fail<AiAssist.IAiCompletionResponse>(
      'AI API returned 400: You have reached your specified API usage limits'
    );
    const deps: ITierCanaryDeps = {
      complete: async (tier: CanaryTier, options?: ICanaryCompleteOptions) =>
        answer(tier, options, { raw: limited })
    };
    const strict = { ...spec, rawNoneRejection: /reasoning[_.]effort/i };
    expect(await runTierCanary(strict, deps, new Logging.InMemoryLogger())).toFailWith(
      /\[FAIL\] frontier none raw\s+gpt-6.3-astra\s+\(the provider rejected this, but not for the expected reason: AI API returned 400: You have reached/
    );
    // The documented rejection still passes under the same pattern.
    const ok: ITierCanaryDeps = { complete: async (tier, options) => answer(tier, options) };
    expect(await runTierCanary(strict, ok, new Logging.InMemoryLogger())).toSucceedAndSatisfy(
      (report: string) => {
        expect(report).toMatch(/\[EXPECTED-REJECT\] frontier none raw\s+gpt-6.3-astra/);
      }
    );
  });

  test('keyless, every strict-none probe is PENDING', async () => {
    const result = await runTierCanary(spec, {}, new Logging.InMemoryLogger());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/\[PENDING\] frontier none\+fail\s+gpt-6.3-astra/);
      expect(report).toMatch(/\[PENDING\] frontier none raw\s+gpt-6.3-astra/);
      expect(report).not.toMatch(/base none raw/);
    });
  });

  test('without strictNoneProbe no strict-none section is produced', async () => {
    const result = await runTierCanary(
      { ...spec, strictNoneProbe: false },
      { complete: async () => pong() },
      new Logging.InMemoryLogger()
    );
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).not.toMatch(/Strict-none probes/);
    });
  });
});

describe('runTierCanary (model-override probes)', () => {
  const spec = {
    providerId: 'google-gemini',
    descriptor: gemini,
    tiers: ['base'] as ReadonlyArray<CanaryTier>,
    extraModels: ['@google-gemini:flash-lite']
  };

  test('resolves, logs and fires the override via modelOverride', async () => {
    const complete = jest.fn(async () => pong());
    const logger = new Logging.InMemoryLogger();
    const result = await runTierCanary(spec, { complete }, logger);
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/Model-override probes:/);
      expect(report).toMatch(/\[PASS\] @google-gemini:flash-lite\s+gemini-3\.5-flash-lite/);
    });
    expect(complete).toHaveBeenCalledWith('base', { modelOverride: '@google-gemini:flash-lite' });
    expect(logger.logged).toContain(
      'resolved @google-gemini:flash-lite -> gemini-3.5-flash-lite (modelOverride)'
    );
  });

  test('a stale override id fails the run as FAIL(id)', async () => {
    const deps: ITierCanaryDeps = {
      complete: async (tier: CanaryTier, options?: ICanaryCompleteOptions) =>
        options?.modelOverride !== undefined ? fail('AI API returned 404: no such model') : pong()
    };
    const result = await runTierCanary(spec, deps, new Logging.InMemoryLogger());
    expect(result).toFailWith(/\[FAIL\(id\)\] @google-gemini:flash-lite\s+gemini-3\.5-flash-lite/);
    expect(result).toFailWith(
      /FAILED — a thinking, strict-none, model-override, temperature, max-output, structured-output, explicit-level or image probe failed/
    );
  });

  test('keyless, the override is resolved and PENDING', async () => {
    const result = await runTierCanary(spec, {}, new Logging.InMemoryLogger());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/\[PENDING\] @google-gemini:flash-lite\s+gemini-3\.5-flash-lite/);
    });
  });

  test('the explicit-level probe skips a target with no Gemini level declaration', async () => {
    const result = await runTierCanary(
      { ...spec, extraModels: ['gemini-2.5-flash'], explicitLevelProbe: true },
      {},
      new Logging.InMemoryLogger()
    );
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/\[PENDING\] base level=minimal\s+gemini-helium/);
      expect(report).not.toMatch(/gemini-2\.5-flash level=/);
    });
  });

  test('an unregistered override alias fails the run offline', async () => {
    const result = await runTierCanary(
      { ...spec, extraModels: ['@google-gemini:nope'] },
      {},
      new Logging.InMemoryLogger()
    );
    expect(result).toFailWith(
      /google-gemini tier canary: model override '@google-gemini:nope': resolver failed/
    );
  });
});

describe('runTierCanary (structured-output probes)', () => {
  const spec = {
    providerId: 'anthropic',
    descriptor: anthropic,
    tiers: ['base', 'advanced'] as ReadonlyArray<CanaryTier>,
    extraModels: ['@anthropic:fable', '@anthropic:haiku'],
    structuredOutputProbe: true
  };

  /** Answers every structured probe as the registry says the model should, and plain rows with pong. */
  function honest(
    tier: CanaryTier,
    options?: ICanaryCompleteOptions
  ): Result<AiAssist.IAiCompletionResponse> {
    if (options?.structuredOutput === undefined) {
      return pong();
    }
    const concrete = AiAssist.resolveProviderModel(
      anthropic,
      options.modelOverride,
      tier === 'base' ? undefined : tier
    ).orThrow();
    return succeed({
      content: '{"answer":"pong"}',
      truncated: false,
      structuredOutput: expectedStructuredEnforcement(anthropic, concrete)
    });
  }

  test('the registry splits Anthropic by line: forced tool on haiku-5-5, schema on sonnet-5-6 / opus-5-6 / fable-5-2', () => {
    expect(expectedStructuredEnforcement(anthropic, 'claude-haiku-5-5')).toBe('tool-forced');
    expect(expectedStructuredEnforcement(anthropic, 'claude-sonnet-5-6')).toBe('schema');
    expect(expectedStructuredEnforcement(anthropic, 'claude-opus-5-6')).toBe('schema');
    expect(expectedStructuredEnforcement(anthropic, 'claude-fable-5-2')).toBe('schema');
    expect(expectedStructuredEnforcement(anthropic, '@anthropic:nope')).toBe('none');
  });

  test('fires one schema request per tier and per extra model, with onUnsupported fail', async () => {
    const complete = jest.fn(async (tier: CanaryTier, options?: ICanaryCompleteOptions) =>
      honest(tier, options)
    );
    const result = await runTierCanary(spec, { complete }, new Logging.InMemoryLogger());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/Structured-output probes \(schema, onUnsupported 'fail'\):/);
      expect(report).toMatch(/\[PASS\] base schema\s+claude-sonnet-5-6\s+\(enforcement 'schema'\)/);
      expect(report).toMatch(
        /\[PASS\] @anthropic:haiku schema\s+claude-haiku-5-5\s+\(enforcement 'tool-forced'\)/
      );
      expect(report).toMatch(/\[PASS\] advanced schema\s+claude-opus-5-6\s+\(enforcement 'schema'\)/);
      expect(report).toMatch(
        /\[PASS\] @anthropic:fable schema\s+claude-fable-5-2\s+\(enforcement 'schema'\)/
      );
      expect(report).toMatch(/LIVE-VERIFIED/);
    });
    const structuredCalls = complete.mock.calls.filter(
      ([, options]) => options?.structuredOutput !== undefined
    );
    expect(structuredCalls).toHaveLength(4);
    for (const [, options] of structuredCalls) {
      expect(options?.structuredOutput).toMatchObject({ mode: 'schema', onUnsupported: 'fail' });
    }
    expect(structuredCalls[2]).toEqual([
      'base',
      expect.objectContaining({ modelOverride: '@anthropic:fable' })
    ]);
  });

  test('a provider 400 on the declared format is FAIL(param) and fails the run', async () => {
    const deps: ITierCanaryDeps = {
      complete: async (tier: CanaryTier, options?: ICanaryCompleteOptions) =>
        options?.structuredOutput !== undefined && tier === 'advanced'
          ? fail('AI API returned 400: tool_choice: type "tool" and "any" are not supported for this model.')
          : honest(tier, options)
    };
    const result = await runTierCanary(spec, deps, new Logging.InMemoryLogger());
    expect(result).toFailWith(/\[FAIL\(param\)\] advanced schema\s+claude-opus-5-6/);
    expect(result).toFailWith(/structured-output, explicit-level or image probe failed/);
  });

  test('keyless, every structured probe is PENDING', async () => {
    const result = await runTierCanary(spec, {}, new Logging.InMemoryLogger());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/\[PENDING\] advanced schema\s+claude-opus-5-6/);
      expect(report).toMatch(/\[PENDING\] @anthropic:fable schema\s+claude-fable-5-2/);
    });
  });

  test('structuredOutputEfforts repeats every schema probe with the effort, sending both at once', async () => {
    const complete = jest.fn(async (tier: CanaryTier, options?: ICanaryCompleteOptions) =>
      honest(tier, options)
    );
    const result = await runTierCanary(
      { ...spec, structuredOutputEfforts: ['low'] },
      { complete },
      new Logging.InMemoryLogger()
    );
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/\[PASS\] base schema\s+claude-sonnet-5-6/);
      expect(report).toMatch(
        /\[PASS\] base schema\+effort=low\s+claude-sonnet-5-6\s+\(enforcement 'schema'\)/
      );
      expect(report).toMatch(
        /\[PASS\] @anthropic:haiku schema\+effort=low\s+claude-haiku-5-5\s+\(enforcement 'tool-forced'\)/
      );
      expect(report).toMatch(
        /\[PASS\] advanced schema\+effort=low\s+claude-opus-5-6\s+\(enforcement 'schema'\)/
      );
      expect(report).toMatch(
        /\[PASS\] @anthropic:fable schema\+effort=low\s+claude-fable-5-2\s+\(enforcement 'schema'\)/
      );
    });
    const structuredCalls = complete.mock.calls.filter(
      ([, options]) => options?.structuredOutput !== undefined
    );
    // 4 plain + 4 with effort (base, advanced, @anthropic:fable, @anthropic:haiku).
    expect(structuredCalls).toHaveLength(8);
    const withEffort = structuredCalls.filter(([, options]) => options?.effort !== undefined);
    expect(withEffort).toHaveLength(4);
    for (const [, options] of withEffort) {
      expect(options).toMatchObject({
        effort: 'low',
        structuredOutput: { mode: 'schema', onUnsupported: 'fail' }
      });
    }
    expect(withEffort[2]).toEqual(['base', expect.objectContaining({ modelOverride: '@anthropic:fable' })]);
  });

  test('without structuredOutputProbe no structured section is produced', async () => {
    const result = await runTierCanary(
      { ...spec, structuredOutputProbe: false },
      { complete: async () => pong() },
      new Logging.InMemoryLogger()
    );
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).not.toMatch(/Structured-output probes/);
    });
  });
});

describe('classifyStructuredProbe', () => {
  function response(
    content: string,
    structuredOutput: AiAssist.StructuredOutputEnforcement
  ): Result<AiAssist.IAiCompletionResponse> {
    return succeed({ content, truncated: false, structuredOutput });
  }

  test('a matching enforcement and a conforming reply pass', () => {
    expect(classifyStructuredProbe('l', 'm', 'schema', response('{"answer":"x"}', 'schema'))).toMatchObject({
      outcome: 'live-pass'
    });
  });

  test('an enforcement other than the declared one is an error, even with a conforming reply', () => {
    // e.g. a request that silently degraded to 'none', or a format the adapter did not send.
    expect(classifyStructuredProbe('l', 'm', 'schema', response('{"answer":"x"}', 'none'))).toMatchObject({
      outcome: 'error',
      detail: expect.stringMatching(/reported enforcement 'none', but the registry declares 'schema'/)
    });
  });

  test('a reply that does not satisfy the schema is an error', () => {
    expect(classifyStructuredProbe('l', 'm', 'schema', response('pong', 'schema'))).toMatchObject({
      outcome: 'error',
      detail: expect.stringMatching(/does not satisfy the probe schema/)
    });
    expect(classifyStructuredProbe('l', 'm', 'schema', response('{"other":1}', 'schema'))).toMatchObject({
      outcome: 'error'
    });
  });

  test('a local refusal (no declared capability) is an error, not a param failure', () => {
    const refused = fail<AiAssist.IAiCompletionResponse>(
      "provider 'anthropic' model 'x' declares no structured-output capability"
    );
    expect(classifyStructuredProbe('l', 'm', 'schema', refused)).toMatchObject({ outcome: 'error' });
  });
});

describe('runTierCanary (live image probe)', () => {
  const spec = {
    providerId: 'xai-grok',
    descriptor: xai,
    tiers: ['base'] as ReadonlyArray<CanaryTier>,
    imageTier: true,
    liveImage: true
  };

  test('a returned image passes', async () => {
    const result = await runTierCanary(
      spec,
      { complete: async () => pong(), generateImage: async () => imageOk() },
      new Logging.InMemoryLogger()
    );
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/Live image probe:/);
      expect(report).toMatch(/\[PASS\] image\s+grok-imagine-image-2\.0/);
      expect(report).toMatch(/LIVE-VERIFIED/);
    });
  });

  test('a 200 with no image data is an error failure', async () => {
    const result = await runTierCanary(
      spec,
      { complete: async () => pong(), generateImage: async () => imageOk('') },
      new Logging.InMemoryLogger()
    );
    expect(result).toFailWith(/\[FAIL\] image\s+grok-imagine-image-2\.0\s+\(HTTP 200 but no image data\)/);
  });

  test('an access-gated image is BLOCKED, not a failure', async () => {
    const result = await runTierCanary(
      spec,
      {
        complete: async () => pong(),
        generateImage: async () => fail('AI API returned 403: org must be verified')
      },
      new Logging.InMemoryLogger()
    );
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/\[BLOCKED\(access\)\] image\s+grok-imagine-image-2\.0/);
    });
  });

  test('a rejected image parameter fails the run as FAIL(param), not BLOCKED', async () => {
    const result = await runTierCanary(
      spec,
      {
        complete: async () => pong(),
        generateImage: async () => fail('AI API returned 400: unsupported_value for quality')
      },
      new Logging.InMemoryLogger()
    );
    expect(result).toFailWith(/\[FAIL\(param\)\] image\s+grok-imagine-image-2\.0/);
  });

  test('a rejected image request fails the run', async () => {
    const result = await runTierCanary(
      spec,
      {
        complete: async () => pong(),
        generateImage: async () => fail('AI API returned 404: model not found')
      },
      new Logging.InMemoryLogger()
    );
    expect(result).toFailWith(/\[FAIL\(id\)\] image\s+grok-imagine-image-2\.0/);
  });

  test('without a generateImage seam the probe is PENDING', async () => {
    const result = await runTierCanary(spec, { complete: async () => pong() }, new Logging.InMemoryLogger());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/\[PENDING\] image\s+grok-imagine-image-2\.0/);
    });
  });

  test('liveImage without imageTier fires nothing', async () => {
    const generateImage = jest.fn(async () => imageOk());
    const result = await runTierCanary(
      { ...spec, imageTier: false },
      { complete: async () => pong(), generateImage },
      new Logging.InMemoryLogger()
    );
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).not.toMatch(/Live image probe:/);
    });
    expect(generateImage).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Extra-model thinking and strict-none probes
// ---------------------------------------------------------------------------

describe('runTierCanary (thinking and strict-none probes on extra models)', () => {
  // The base tier (claude-sonnet-5-6) and @anthropic:fable are thinking-required. claude-sonnet-5-5,
  // which no tier reaches any more, is probed as a raw extra model so the canary's own-off-value
  // (between_tools) rows stay exercised.
  const spec = {
    providerId: 'anthropic',
    descriptor: anthropic,
    tiers: ['base'] as ReadonlyArray<CanaryTier>,
    extraModels: ['@anthropic:fable', '@anthropic:haiku', 'claude-sonnet-5-5'],
    thinkingEfforts: ['none', 'low'] as const,
    strictNoneProbe: true
  };

  /** Refuses 'fail' locally on the listed models (base, fable), rejects a raw none, answers the rest. */
  async function answer(
    tier: CanaryTier,
    options?: ICanaryCompleteOptions
  ): Promise<Result<AiAssist.IAiCompletionResponse>> {
    const listed = options?.modelOverride === '@anthropic:fable' || options?.modelOverride === undefined;
    if (options?.onUnsupported === 'fail' && listed) {
      return fail("thinking effort 'none' is not supported by claude-fable-5-2: the model cannot run");
    }
    if (options?.rawNone === true) {
      return fail('AI API returned 400: thinking.type disabled is not supported');
    }
    return pong();
  }

  test('extra models get thinking and strict-none rows, sent via modelOverride, with stated expectations', async () => {
    const complete = jest.fn(answer);
    const result = await runTierCanary(spec, { complete }, new Logging.InMemoryLogger());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(
        /\[PASS\] base effort=none\s+claude-sonnet-5-6\s+\(degraded to 'low' \(thinking-required\)\)/
      );
      expect(report).toMatch(
        /\[PASS\] claude-sonnet-5-5 effort=none\s+claude-sonnet-5-5\s+\(sent with thinking off \(between_tools\)\)/
      );
      expect(report).toMatch(
        /\[PASS\] @anthropic:haiku effort=none\s+claude-haiku-5-5\s+\(sent with thinking off\)\n/
      );
      expect(report).toMatch(
        /\[PASS\] @anthropic:fable effort=none\s+claude-fable-5-2\s+\(degraded to 'low' \(thinking-required\)\)/
      );
      expect(report).toMatch(/\[PASS\] @anthropic:fable effort=low\s+claude-fable-5-2\n/);
      // claude-sonnet-5-5 has its own off value, so 'fail' answers, and a raw 'disabled' must still be rejected.
      expect(report).toMatch(/\[PASS\] claude-sonnet-5-5 none\+fail\s+claude-sonnet-5-5\n/);
      expect(report).toMatch(
        /\[EXPECTED-REJECT\] claude-sonnet-5-5 none raw\s+claude-sonnet-5-5\s+\(the provider still rejects disabled; this model's off value is between_tools: AI API returned 400/
      );
      expect(report).toMatch(/\[REFUSED-LOCALLY\] base none\+fail\s+claude-sonnet-5-6\s+\(as listed\)/);
      expect(report).toMatch(/\[EXPECTED-REJECT\] base none raw\s+claude-sonnet-5-6/);
      expect(report).toMatch(
        /\[REFUSED-LOCALLY\] @anthropic:fable none\+fail\s+claude-fable-5-2\s+\(as listed\)/
      );
      expect(report).toMatch(/\[EXPECTED-REJECT\] @anthropic:fable none raw\s+claude-fable-5-2/);
      expect(report).toMatch(/\[PASS\] @anthropic:haiku none\+fail\s+claude-haiku-5-5/);
      expect(report).not.toMatch(/@anthropic:haiku none raw/);
      expect(report).toMatch(/LIVE-VERIFIED/);
    });
    expect(complete).toHaveBeenCalledWith('base', { effort: 'none', modelOverride: '@anthropic:haiku' });
    expect(complete).toHaveBeenCalledWith('base', {
      effort: 'none',
      onUnsupported: 'fail',
      modelOverride: '@anthropic:fable'
    });
    expect(complete).toHaveBeenCalledWith('base', { rawNone: true, modelOverride: '@anthropic:fable' });
    expect(complete).toHaveBeenCalledWith('base', { rawNone: true, modelOverride: 'claude-sonnet-5-5' });
    expect(complete).toHaveBeenCalledWith('base', { rawNone: true });
    expect(complete).not.toHaveBeenCalledWith('base', { rawNone: true, modelOverride: '@anthropic:haiku' });
  });

  test('keyless, the rows state what each is expected to do', async () => {
    const result = await runTierCanary(spec, {}, new Logging.InMemoryLogger());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(
        /\[PENDING\] claude-sonnet-5-5 effort=none\s+claude-sonnet-5-5\s+\(expect sent with thinking off \(between_tools\)\)/
      );
      expect(report).toMatch(/\[PENDING\] base effort=low\s+claude-sonnet-5-6\n/);
      expect(report).toMatch(
        /\[PENDING\] @anthropic:haiku none\+fail\s+claude-haiku-5-5\s+\(expect accepted\)/
      );
      expect(report).toMatch(
        /\[PENDING\] claude-sonnet-5-5 none\+fail\s+claude-sonnet-5-5\s+\(expect accepted\)/
      );
      expect(report).toMatch(
        /\[PENDING\] claude-sonnet-5-5 none raw\s+claude-sonnet-5-5\s+\(expect expected-reject\)/
      );
      expect(report).toMatch(/\[PENDING\] base none\+fail\s+claude-sonnet-5-6\s+\(expect refused-locally\)/);
      expect(report).toMatch(
        /\[PENDING\] @anthropic:fable none\+fail\s+claude-fable-5-2\s+\(expect refused-locally\)/
      );
    });
  });

  test('a thinking probe that fails keeps its failure detail rather than the expectation', async () => {
    const deps: ITierCanaryDeps = {
      complete: async (tier: CanaryTier, options?: ICanaryCompleteOptions) =>
        options?.effort === 'none' && options.onUnsupported === undefined
          ? fail('AI API returned 400: nope')
          : answer(tier, options)
    };
    const result = await runTierCanary(spec, deps, new Logging.InMemoryLogger());
    expect(result).toFailWith(
      /\[FAIL\(param\)\] claude-sonnet-5-5 effort=none\s+claude-sonnet-5-5\s+\(AI API returned 400: nope\)/
    );
  });

  test('a model with its own off value whose provider now accepts disabled fails — the off value is stale', async () => {
    const deps: ITierCanaryDeps = {
      complete: async (tier: CanaryTier, options?: ICanaryCompleteOptions) =>
        options?.rawNone === true && options.modelOverride === 'claude-sonnet-5-5'
          ? pong()
          : answer(tier, options)
    };
    const result = await runTierCanary(spec, deps, new Logging.InMemoryLogger());
    expect(result).toFailWith(
      /\[FAIL\] claude-sonnet-5-5 none raw\s+claude-sonnet-5-5\s+\(the provider accepted none; the thinking-required or off-value listing is stale\)/
    );
  });
});

// ---------------------------------------------------------------------------
// isLocalRefusal / classifyExpectedProbe
// ---------------------------------------------------------------------------

describe('isLocalRefusal', () => {
  test.each([
    "thinking effort 'none' is not supported by gpt-6.3-astra: the model cannot run with thinking off",
    'claude-sonnet-5-6 does not accept a non-default temperature (0.3): remove temperature, or send 1',
    'gpt-6.3-astra does not accept temperature on any request: remove temperature',
    'thinking mode is not compatible with temperature on provider openai: remove temperature or disable thinking'
  ])('recognizes the library refusal %p', (message) => {
    expect(isLocalRefusal(message)).toBe(true);
  });

  test('a provider response is never a local refusal, even when its text matches', () => {
    expect(isLocalRefusal('AI API returned 400: model does not accept temperature')).toBe(false);
    expect(isLocalRefusal('AI API request failed: network down')).toBe(false);
  });
});

describe('classifyExpectedProbe', () => {
  const LOCAL = fail<AiAssist.IAiCompletionResponse>(
    'gpt-6.3-astra does not accept a non-default temperature (0.3): remove temperature, or send 1'
  );
  const PROVIDER_400 = fail<AiAssist.IAiCompletionResponse>('AI API returned 400: temperature not supported');
  const DENIED = fail<AiAssist.IAiCompletionResponse>('AI API returned 403: forbidden');

  test.each([
    ['refused-locally', LOCAL, 'refused-locally', undefined],
    ['refused-locally', pong(), 'error', /the call went through/],
    ['refused-locally', PROVIDER_400, 'error', /reached the provider: AI API returned 400/],
    ['expected-reject', PROVIDER_400, 'expected-reject', /AI API returned 400/],
    ['expected-reject', pong(), 'error', /it answered — the expectation is stale/],
    ['expected-reject', LOCAL, 'error', /it was refused locally/],
    ['expected-reject', DENIED, 'access-gated', /403/],
    ['accepted', pong(), 'live-pass', undefined],
    ['accepted', LOCAL, 'error', /expected the provider to answer, but it was refused locally/],
    ['accepted', PROVIDER_400, 'param-failed', /AI API returned 400/],
    ['observed', pong(), 'observed', /^accepted$/],
    ['observed', PROVIDER_400, 'observed', /^rejected: AI API returned 400: temperature not supported$/],
    ['observed', LOCAL, 'error', /meant to reach the provider, but it was refused locally/],
    ['observed', DENIED, 'access-gated', /403/]
  ] as const)('expect %s, given %#, is %s', (expectation, result, outcome, detail) => {
    const row = classifyExpectedProbe('l', 'm', expectation, result);
    expect(row.outcome).toBe(outcome);
    if (detail === undefined) {
      expect(row.detail).toBeUndefined();
    } else {
      expect(row.detail).toMatch(detail);
    }
  });

  test('a note becomes the detail of a passing row, ahead of the provider text on an expected reject', () => {
    expect(classifyExpectedProbe('l', 'm', 'accepted', pong(), { note: 'why' }).detail).toBe('why');
    expect(classifyExpectedProbe('l', 'm', 'refused-locally', LOCAL, { note: 'why' }).detail).toBe('why');
    expect(classifyExpectedProbe('l', 'm', 'expected-reject', PROVIDER_400, { note: 'why' }).detail).toBe(
      'why: AI API returned 400: temperature not supported'
    );
  });

  test('an expected reject passes only when the provider text matches the stated pattern', () => {
    const matched = classifyExpectedProbe('l', 'm', 'expected-reject', PROVIDER_400, {
      rejectPattern: /temperature/i
    });
    expect(matched.outcome).toBe('expected-reject');
    const unrelated = fail<AiAssist.IAiCompletionResponse>(
      'AI API returned 400: You have reached your specified API usage limits'
    );
    const row = classifyExpectedProbe('l', 'm', 'expected-reject', unrelated, {
      rejectPattern: /temperature/i
    });
    expect(row.outcome).toBe('error');
    expect(row.detail).toMatch(
      /rejected this, but not for the expected reason: AI API returned 400: You have reached your specified API usage limits/
    );
  });
});

// ---------------------------------------------------------------------------
// Temperature probes
// ---------------------------------------------------------------------------

describe('runTierCanary (temperature probes)', () => {
  const spec = {
    providerId: 'openai',
    descriptor: openai,
    tiers: ['base', 'advanced'] as ReadonlyArray<CanaryTier>,
    temperatureProbes: [
      { temperature: 0.3, effort: 'none' as const, models: ['gpt-6-luna'], expect: 'accepted' as const },
      { temperature: 0.3, models: ['gpt-6-luna'], expect: 'expected-reject' as const },
      { temperature: 0.3, models: ['gpt-6.2-sol'], expect: 'refused-locally' as const }
    ]
  };
  const REFUSAL =
    'gpt-6.2-sol does not accept a non-default temperature (0.3): remove temperature, or send 1';

  /** Answers like GPT-6: temperature only with effort none, sol refused locally. */
  async function answer(
    tier: CanaryTier,
    options?: ICanaryCompleteOptions
  ): Promise<Result<AiAssist.IAiCompletionResponse>> {
    if (options?.temperature === undefined) {
      return pong();
    }
    if (tier === 'advanced') {
      return fail(REFUSAL);
    }
    return options.effort === 'none' ? pong() : fail('AI API returned 400: temperature is not supported');
  }

  test('each row lands on its stated outcome, and only the named models are probed', async () => {
    const complete = jest.fn(answer);
    const result = await runTierCanary(spec, { complete }, new Logging.InMemoryLogger());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/Temperature probes \(each row states its expected outcome\):/);
      expect(report).toMatch(/\[PASS\] base temp=0\.3\+effort=none\s+gpt-6-luna/);
      expect(report).toMatch(/\[EXPECTED-REJECT\] base temp=0\.3\s+gpt-6-luna\s+\(AI API returned 400/);
      expect(report).toMatch(/\[REFUSED-LOCALLY\] advanced temp=0\.3\s+gpt-6\.2-sol/);
      expect(report).not.toMatch(/advanced temp=0\.3\+effort/);
      expect(report).toMatch(/LIVE-VERIFIED/);
    });
    expect(complete).toHaveBeenCalledWith('base', { temperature: 0.3, effort: 'none' });
    expect(complete).toHaveBeenCalledWith('base', { temperature: 0.3 });
    expect(complete).toHaveBeenCalledWith('advanced', { temperature: 0.3 });
    // 2 plain tier calls + 3 probe rows.
    expect(complete).toHaveBeenCalledTimes(5);
  });

  test('a provider that starts accepting the expected-reject row fails the run', async () => {
    const deps: ITierCanaryDeps = {
      complete: async (tier: CanaryTier, options?: ICanaryCompleteOptions) =>
        tier === 'base' ? pong() : answer(tier, options)
    };
    const result = await runTierCanary(spec, deps, new Logging.InMemoryLogger());
    expect(result).toFailWith(
      /\[FAIL\] base temp=0\.3\s+gpt-6-luna\s+\(expected the provider to reject this/
    );
    expect(result).toFailWith(/temperature, max-output/);
  });

  test('an expected-reject row rejected for an unrelated reason fails the run with the provider text', async () => {
    const withPattern = {
      ...spec,
      temperatureProbes: [
        {
          temperature: 0.3,
          models: ['gpt-6-luna'],
          expect: 'expected-reject' as const,
          rejectPattern: /temperature/i
        }
      ]
    };
    const deps: ITierCanaryDeps = {
      complete: async (tier: CanaryTier, options?: ICanaryCompleteOptions) =>
        options?.temperature !== undefined ? fail('AI API returned 400: usage limit reached') : pong()
    };
    expect(await runTierCanary(withPattern, deps, new Logging.InMemoryLogger())).toFailWith(
      /\[FAIL\] base temp=0\.3\s+gpt-6-luna\s+\(the provider rejected this, but not for the expected reason: AI API returned 400: usage limit reached\)/
    );
  });

  test('a refused-locally row that reaches the provider fails the run', async () => {
    const deps: ITierCanaryDeps = {
      complete: async (tier: CanaryTier, options?: ICanaryCompleteOptions) =>
        tier === 'advanced' && options?.temperature !== undefined
          ? fail('AI API returned 400: temperature')
          : answer(tier, options)
    };
    const result = await runTierCanary(spec, deps, new Logging.InMemoryLogger());
    expect(result).toFailWith(/\[FAIL\] advanced temp=0\.3\s+gpt-6\.2-sol\s+\(expected a local refusal/);
  });

  test('a probe with no models list runs on every tier and extra model', async () => {
    const complete = jest.fn(async () => pong());
    const result = await runTierCanary(
      {
        providerId: 'anthropic',
        descriptor: anthropic,
        tiers: ['base'],
        extraModels: ['@anthropic:haiku'],
        temperatureProbes: [{ temperature: 1, expect: 'accepted' }]
      },
      { complete },
      new Logging.InMemoryLogger()
    );
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/\[PASS\] base temp=1\s+claude-sonnet-5-6/);
      expect(report).toMatch(/\[PASS\] @anthropic:haiku temp=1\s+claude-haiku-5-5/);
    });
    expect(complete).toHaveBeenCalledWith('base', { temperature: 1, modelOverride: '@anthropic:haiku' });
  });

  test('a probe naming a model no target reaches is reported, keyed or not', async () => {
    const stale = {
      ...spec,
      temperatureProbes: [{ temperature: 0.3, models: ['gpt-5-gone'], expect: 'accepted' as const }]
    };
    const result = await runTierCanary(stale, {}, new Logging.InMemoryLogger());
    expect(result).toFailWith(
      /\[FAIL\] temp=0\.3\s+gpt-5-gone\s+\(the probe names a model no tier or extra model resolves to/
    );
  });

  test('a raw, report-only probe prints what the provider said without passing or failing the run', async () => {
    // The mechanism on its own, with both outcomes; the OpenAI scenario uses it for gpt-6-luna.
    const observing = {
      ...spec,
      temperatureProbes: [
        { temperature: 1, models: ['gpt-6-luna'], raw: true, expect: 'observed' as const },
        { temperature: 1, models: ['gpt-6.2-sol'], raw: true, expect: 'observed' as const }
      ]
    };
    const complete = jest.fn(async (tier: CanaryTier, options?: ICanaryCompleteOptions) =>
      tier === 'advanced' && options?.rawTemperature !== undefined
        ? fail<AiAssist.IAiCompletionResponse>('AI API returned 400: temperature not supported')
        : pong()
    );
    const result = await runTierCanary(observing, { complete }, new Logging.InMemoryLogger());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/\[OBSERVED\] base temp=1 raw\s+gpt-6-luna\s+\(accepted\)/);
      expect(report).toMatch(
        /\[OBSERVED\] advanced temp=1 raw\s+gpt-6\.2-sol\s+\(rejected: AI API returned 400: temperature not supported\)/
      );
      expect(report).toMatch(/LIVE-VERIFIED/);
    });
    expect(complete).toHaveBeenCalledWith('base', { rawTemperature: 1 });
  });

  test('keyless, each row is PENDING with its expectation', async () => {
    const result = await runTierCanary(spec, {}, new Logging.InMemoryLogger());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/\[PENDING\] base temp=0\.3\s+gpt-6-luna\s+\(expect expected-reject\)/);
      expect(report).toMatch(/\[PENDING\] advanced temp=0\.3\s+gpt-6\.2-sol\s+\(expect refused-locally\)/);
      expect(report).toMatch(/LIVE CANARY PENDING/);
    });
  });
});

// ---------------------------------------------------------------------------
// Max-output probes
// ---------------------------------------------------------------------------

describe('runTierCanary (max-output probes)', () => {
  const spec = {
    providerId: 'anthropic',
    descriptor: anthropic,
    tiers: ['base', 'advanced'] as ReadonlyArray<CanaryTier>,
    extraModels: ['@anthropic:haiku'],
    maxOutputProbe: true
  };

  test('each target is sent its recorded limit and passes when it answers', async () => {
    const complete = jest.fn(async () => pong());
    const result = await runTierCanary(spec, { complete }, new Logging.InMemoryLogger());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/Max-output probes \(maxTokens = recorded output limit\):/);
      expect(report).toMatch(/\[PASS\] base max=128000\s+claude-sonnet-5-6/);
      expect(report).toMatch(/\[PASS\] @anthropic:haiku max=128000\s+claude-haiku-5-5/);
      expect(report).toMatch(/LIVE-VERIFIED/);
    });
    expect(complete).toHaveBeenCalledWith('advanced', { maxTokens: 128000 });
    expect(complete).toHaveBeenCalledWith('base', { maxTokens: 128000, modelOverride: '@anthropic:haiku' });
  });

  test('a refusal naming the output cap says the recorded limit is too high', async () => {
    const deps: ITierCanaryDeps = {
      complete: async (tier: CanaryTier, options?: ICanaryCompleteOptions) =>
        options?.maxTokens !== undefined && tier === 'advanced'
          ? fail('AI API returned 400: max_tokens: 128000 > 64000, which is the maximum allowed')
          : pong()
    };
    const result = await runTierCanary(spec, deps, new Logging.InMemoryLogger());
    expect(result).toFailWith(
      /\[FAIL\(param\)\] advanced max=128000\s+claude-opus-5-6\s+\(the recorded limit 128000 is too high: AI API returned 400/
    );
    expect(result).toFailWith(/temperature, max-output/);
  });

  test('any other failure keeps its usual classification', async () => {
    const deps: ITierCanaryDeps = {
      complete: async (tier: CanaryTier, options?: ICanaryCompleteOptions) =>
        options?.maxTokens !== undefined ? fail('AI API returned 403: forbidden') : pong()
    };
    const result = await runTierCanary(spec, deps, new Logging.InMemoryLogger());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/\[BLOCKED\(access\)\] base max=128000/);
    });
  });

  test('a model with no recorded limit gets a NO-RECORDED-LIMIT row and no call', async () => {
    const complete = jest.fn(async () => pong());
    const result = await runTierCanary(
      { providerId: 'xai-grok', descriptor: xai, tiers: ['base'], maxOutputProbe: true },
      { complete },
      new Logging.InMemoryLogger()
    );
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/\[NO-RECORDED-LIMIT\] base max\s+grok-4\.3\s+\(no maxOutputTokens entry/);
      expect(report).toMatch(/LIVE-VERIFIED/);
    });
    // Only the plain tier call.
    expect(complete).toHaveBeenCalledTimes(1);
  });

  test('keyless, a recorded limit is PENDING and a missing one is still NO-RECORDED-LIMIT', async () => {
    const result = await runTierCanary(spec, {}, new Logging.InMemoryLogger());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/\[PENDING\] base max=128000\s+claude-sonnet-5-6\s+\(expect accepted\)/);
    });
    const xaiResult = await runTierCanary(
      { providerId: 'xai-grok', descriptor: xai, tiers: ['base'], maxOutputProbe: true },
      {},
      new Logging.InMemoryLogger()
    );
    expect(xaiResult).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/\[NO-RECORDED-LIMIT\] base max\s+grok-4\.3/);
    });
  });

  test('without maxOutputProbe no max-output section is produced', async () => {
    const result = await runTierCanary({ ...spec, maxOutputProbe: false }, {}, new Logging.InMemoryLogger());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).not.toMatch(/Max-output probes/);
    });
  });
});

// ---------------------------------------------------------------------------
// formatTierCanaryReport — direct verdict coverage
// ---------------------------------------------------------------------------

describe('formatTierCanaryReport', () => {
  const resolution = { tier: 'base' as CanaryTier, alias: '@x:a', concrete: 'a', cascaded: false };

  test('renders the LIVE-VERIFIED verdict when every tier passed', () => {
    const report = formatTierCanaryReport({ providerId: 'x', descriptor: openai, tiers: ['base'] }, [
      { resolution, outcome: 'live-pass' }
    ]);
    expect(report).toMatch(/Verdict: LIVE-VERIFIED/);
  });
});

// ---------------------------------------------------------------------------
// resolveTierApiKey
// ---------------------------------------------------------------------------

describe('resolveTierApiKey', () => {
  const specA: ISecretSpec = { id: 'a-key', envVarName: 'A_KEY', description: 'a' };
  const specB: ISecretSpec = { id: 'b-key', envVarName: 'B_KEY', description: 'b' };

  test('returns the first spec that resolves, trying specs in order', async () => {
    const context = makeContext(
      jest.fn(async (spec: ISecretSpec) =>
        spec.id === 'b-key' ? succeed('resolved-b') : fail<string>(`${spec.id} not set`)
      )
    );
    await expect(resolveTierApiKey(context, [specA, specB])).resolves.toBe('resolved-b');
  });

  test('returns undefined when no spec resolves', async () => {
    await expect(resolveTierApiKey(makeContext(), [specA, specB])).resolves.toBeUndefined();
  });

  test('returns undefined for an empty spec list', async () => {
    const resolveSecret = jest.fn(async (spec: ISecretSpec) => fail<string>(`${spec.id} not set`));
    await expect(resolveTierApiKey(makeContext(resolveSecret), [])).resolves.toBeUndefined();
    expect(resolveSecret).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Scenario metadata + keyless cli.run (STOP-FLAG)
// ---------------------------------------------------------------------------

describe('model-tier scenarios', () => {
  const scenariosById: ReadonlyArray<[string, IScenario]> = [
    ['openai-model-tiers', openaiModelTiersScenario],
    ['anthropic-model-tiers', anthropicModelTiersScenario],
    ['google-gemini-model-tiers', geminiModelTiersScenario],
    ['xai-grok-model-tiers', xaiModelTiersScenario]
  ];

  test.each(scenariosById)('%s is a web-runnable ai scenario', (id, scenario) => {
    expect(scenario.id).toBe(id);
    expect(scenario.category).toBe('ai');
    expect(scenario.tags).toContain('model-tiers');
    expect(scenario.cli).toBeDefined();
    expect(scenario.cli?.webRunnable).toBe(true);
    expect(scenario.web).toBeUndefined();
  });

  test('cli.run without a resolvable API key returns the STOP-FLAG resolver-only proof', async () => {
    if (!geminiModelTiersScenario.cli) {
      throw new Error('expected a CLI implementation');
    }
    const result = await geminiModelTiersScenario.cli.run(makeContext());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/=== google-gemini model-tier canary ===/);
      expect(report).toMatch(/@google-gemini:pro -> gemini-4-carbon \(cascaded from a lower tier\)/);
      expect(report).toMatch(/\[PASS\] image\s+@google-gemini:flash-image -> gemini-nano-banana-2\.1\b/);
      expect(report).toMatch(
        /\[PENDING\] frontier effort=none\s+gemini-4-carbon\s+\(expect degraded to thinkingLevel 'low'/
      );
      expect(report).toMatch(/\[PENDING\] @google-gemini:flash-lite\s+gemini-3\.5-flash-lite/);
      // The rotated image tier gets a live generation, pending without a key.
      expect(report).toMatch(/\[PENDING\] image\s+gemini-nano-banana-2\.1/);
      expect(report).toMatch(/RESOLVER-VERIFIED; LIVE CANARY PENDING \(STOP-FLAG/);
    });
  });

  test('xai cli.run without a key proves the new alias map end-to-end (STOP-FLAG)', async () => {
    if (!xaiModelTiersScenario.cli) {
      throw new Error('expected a CLI implementation');
    }
    const result = await xaiModelTiersScenario.cli.run(makeContext());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/=== xai-grok model-tier canary ===/);
      expect(report).toMatch(/@xai-grok:standard -> grok-4\.3\b/);
      expect(report).toMatch(/@xai-grok:flagship -> grok-4\.7 \(cascaded from a lower tier\)/);
      expect(report).toMatch(/\[PASS\] image\s+@xai-grok:imagine -> grok-imagine-image-2\.0\b/);
      expect(report).toMatch(/\[PENDING\] advanced effort=none\s+grok-4\.7/);
      expect(report).toMatch(/\[PENDING\] image\s+grok-imagine-image-2\.0/);
      expect(report).toMatch(/RESOLVER-VERIFIED; LIVE CANARY PENDING \(STOP-FLAG/);
    });
  });

  test('openai cli.run without a key lists the thinking and image probes as PENDING', async () => {
    if (!openaiModelTiersScenario.cli) {
      throw new Error('expected a CLI implementation');
    }
    const result = await openaiModelTiersScenario.cli.run(makeContext());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/\[PENDING\] frontier effort=none\s+gpt-6.3-astra/);
      expect(report).toMatch(/\[PENDING\] image\s+gpt-image-2\.5-sunburst/);
      expect(report).toMatch(/\[PENDING\] frontier none\+fail\s+gpt-6.3-astra/);
      expect(report).not.toMatch(/Model-override probes:/);
    });
  });

  test('anthropic cli.run without a key resolves the rotated ids and lists the structured probes as PENDING', async () => {
    if (!anthropicModelTiersScenario.cli) {
      throw new Error('expected a CLI implementation');
    }
    const result = await anthropicModelTiersScenario.cli.run(makeContext());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/@anthropic:opus -> claude-opus-5-6 \(cascaded from a lower tier\)/);
      expect(report).toMatch(/\[PENDING\] @anthropic:fable\s+claude-fable-5-2/);
      expect(report).toMatch(/\[PENDING\] base schema\s+claude-sonnet-5-6/);
      expect(report).toMatch(/\[PENDING\] @anthropic:haiku\s+claude-haiku-5-5/);
      expect(report).toMatch(/\[PENDING\] @anthropic:haiku schema\s+claude-haiku-5-5/);
      expect(report).toMatch(/\[PENDING\] frontier schema\s+claude-opus-5-6/);
      expect(report).toMatch(/\[PENDING\] @anthropic:fable schema\s+claude-fable-5-2/);
      expect(report).toMatch(/\[PENDING\] advanced schema\+effort=low\s+claude-opus-5-6/);
      expect(report).toMatch(/\[PENDING\] @anthropic:fable schema\+effort=low\s+claude-fable-5-2/);
    });
  });

  test('anthropic cli.run without a key lists the thinking, temperature and max-output rows with expectations', async () => {
    if (!anthropicModelTiersScenario.cli) {
      throw new Error('expected a CLI implementation');
    }
    const result = await anthropicModelTiersScenario.cli.run(makeContext());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(
        /\[PENDING\] @anthropic:haiku effort=none\s+claude-haiku-5-5\s+\(expect sent with thinking off\)/
      );
      expect(report).toMatch(
        /\[PENDING\] base effort=none\s+claude-sonnet-5-6\s+\(expect degraded to 'low' \(thinking-required\)\)/
      );
      expect(report).toMatch(
        /\[PENDING\] @anthropic:fable none\+fail\s+claude-fable-5-2\s+\(expect refused-locally\)/
      );
      expect(report).toMatch(/\[PENDING\] base none\+fail\s+claude-sonnet-5-6\s+\(expect refused-locally\)/);
      expect(report).toMatch(/\[PENDING\] base none raw\s+claude-sonnet-5-6\s+\(expect expected-reject\)/);
      expect(report).toMatch(
        /\[PENDING\] @anthropic:haiku none\+fail\s+claude-haiku-5-5\s+\(expect accepted\)/
      );
      expect(report).toMatch(
        /\[PENDING\] @anthropic:haiku temp=1\+effort=low\s+claude-haiku-5-5\s+\(expect accepted\)/
      );
      expect(report).toMatch(/\[PENDING\] advanced temp=0\.3\s+claude-opus-5-6\s+\(expect refused-locally\)/);
      expect(report).toMatch(/\[PENDING\] @anthropic:fable max=128000\s+claude-fable-5-2/);
      expect(report).toMatch(/RESOLVER-VERIFIED; LIVE CANARY PENDING \(STOP-FLAG/);
    });
  });

  test('openai cli.run without a key lists the temperature and max-output rows', async () => {
    if (!openaiModelTiersScenario.cli) {
      throw new Error('expected a CLI implementation');
    }
    const result = await openaiModelTiersScenario.cli.run(makeContext());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/\[PENDING\] base temp=0\.3\+effort=none\s+gpt-6-luna\s+\(expect accepted\)/);
      expect(report).toMatch(/\[PENDING\] base temp=0\.3\s+gpt-6-luna\s+\(expect refused-locally\)/);
      expect(report).toMatch(/\[PENDING\] base temp=1\s+gpt-6-luna\s+\(expect accepted\)/);
      expect(report).toMatch(/\[PENDING\] base temp=1\+effort=low\s+gpt-6-luna\s+\(expect accepted\)/);
      expect(report).toMatch(
        /\[PENDING\] base temp=0\.3\+effort=low\s+gpt-6-luna\s+\(expect refused-locally\)/
      );
      expect(report).toMatch(/\[PENDING\] advanced temp=0\.3\s+gpt-6\.2-sol\s+\(expect refused-locally\)/);
      expect(report).toMatch(/\[PENDING\] frontier temp=0\.3\s+gpt-6.3-astra\s+\(expect refused-locally\)/);
      expect(report).not.toMatch(/base temp=0\.3\s+gpt-6\.2-sol/);
      expect(report).toMatch(/\[PENDING\] advanced temp=1\s+gpt-6\.2-sol\s+\(expect accepted\)/);
      expect(report).toMatch(/\[PENDING\] frontier temp=1\s+gpt-6.3-astra\s+\(expect accepted\)/);
      expect(report).toMatch(/\[PENDING\] advanced temp=1\+effort=low\s+gpt-6\.2-sol\s+\(expect accepted\)/);
      expect(report).toMatch(/\[PENDING\] frontier temp=1\+effort=low\s+gpt-6.3-astra\s+\(expect accepted\)/);
      // One luna row is sent raw, past the library's gate, for the provider's own rejection.
      expect(report).toMatch(
        /\[PENDING\] base temp=0\.3\+effort=low raw\s+gpt-6-luna\s+\(expect expected-reject\)/
      );
      expect(report).not.toMatch(/base temp=1\+effort=low raw/);
      expect(report).not.toMatch(/(advanced|frontier) temp=[0-9.]+(\+effort=low)? raw/);
      expect(report).toMatch(/\[PENDING\] frontier max=128000\s+gpt-6.3-astra/);
    });
  });

  test('gemini cli.run without a key lists the max-output, level and thinking rows', async () => {
    if (!geminiModelTiersScenario.cli) {
      throw new Error('expected a CLI implementation');
    }
    const result = await geminiModelTiersScenario.cli.run(makeContext());
    expect(result).toSucceedAndSatisfy((report: string) => {
      expect(report).toMatch(/\[PENDING\] base max=65536\s+gemini-helium/);
      expect(report).toMatch(/\[PENDING\] frontier max=32768\s+gemini-4-carbon/);
      expect(report).toMatch(/\[PENDING\] @google-gemini:flash-lite max=65536\s+gemini-3\.5-flash-lite/);
      // flash-lite: thinkingLevel, 'none' is its minimal level
      expect(report).toMatch(
        /\[PENDING\] @google-gemini:flash-lite effort=none\s+gemini-3\.5-flash-lite\s+\(expect sent as thinkingLevel 'minimal'\)/
      );
      expect(report).toMatch(
        /\[PENDING\] @google-gemini:flash-lite effort=high\s+gemini-3\.5-flash-lite\s+\(expect sent as thinkingLevel 'high'\)/
      );
      expect(report).toMatch(
        /\[PENDING\] @google-gemini:flash-lite none\+fail\s+gemini-3\.5-flash-lite\s+\(expect accepted\)/
      );
      expect(report).not.toMatch(/flash-lite none raw/);
      expect(report).toMatch(
        /\[PENDING\] @google-gemini:flash-lite level=minimal\s+gemini-3\.5-flash-lite\s+\(expect accepted\)/
      );
      // gemini-4-carbon (advanced, and frontier by cascade): thinkingLevel, cannot turn thinking off
      expect(report).toMatch(
        /\[PENDING\] advanced effort=none\s+gemini-4-carbon\s+\(expect degraded to thinkingLevel 'low' \(thinking-required\)\)/
      );
      expect(report).toMatch(
        /\[PENDING\] advanced effort=low\s+gemini-4-carbon\s+\(expect sent as thinkingLevel 'low'\)/
      );
      expect(report).toMatch(
        /\[PENDING\] advanced none\+fail\s+gemini-4-carbon\s+\(expect refused-locally\)/
      );
      expect(report).toMatch(/\[PENDING\] advanced none raw\s+gemini-4-carbon\s+\(expect expected-reject\)/);
      expect(report).toMatch(/\[PENDING\] advanced level=low\s+gemini-4-carbon\s+\(expect accepted\)/);
      // gemini-helium (base): thinkingLevel, 'none' is its near-off minimal level
      expect(report).toMatch(
        /\[PENDING\] base effort=none\s+gemini-helium\s+\(expect sent as thinkingLevel 'minimal'\)/
      );
      expect(report).toMatch(
        /\[PENDING\] base effort=high\s+gemini-helium\s+\(expect sent as thinkingLevel 'high'\)/
      );
      expect(report).toMatch(/\[PENDING\] base none\+fail\s+gemini-helium\s+\(expect accepted\)/);
      expect(report).toMatch(/\[PENDING\] base level=minimal\s+gemini-helium\s+\(expect accepted\)/);
      // gemini-helium is not thinking-required: no raw row.
      expect(report).not.toMatch(/base none raw/);
    });
  });
});
