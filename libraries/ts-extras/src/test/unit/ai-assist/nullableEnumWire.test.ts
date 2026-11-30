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

/**
 * A nullable enum — `JsonSchema.enumOf([...], { nullable: true })` and its numeric and boolean
 * siblings — pinned against the exact wire JSON of every structured-output format and every
 * client-tool wire, plus the strict lanes' optional-to-nullable hoist over both nullable spellings
 * and the request body Anthropic JSON outputs actually sends.
 */

import '@fgv/ts-utils-jest';

import { JsonSchema, type JsonObject, type JsonValue } from '@fgv/ts-json-base';
import { succeed } from '@fgv/ts-utils';
import { AiAssist } from '../../..';
// eslint-disable-next-line @rushstack/packlets/mechanics
import type { AiProviderId, IAiClientTool, IAiProviderDescriptor } from '../../../packlets/ai-assist/model';
// eslint-disable-next-line @rushstack/packlets/mechanics
import type { AiStructuredOutputFormat } from '../../../packlets/ai-assist/structuredOutputTypes';
// eslint-disable-next-line @rushstack/packlets/mechanics
import { adaptWireSchema, schemaKeywordsFor } from '../../../packlets/ai-assist/schemaKeywords';
// eslint-disable-next-line @rushstack/packlets/mechanics
import {
  hoistNullableOptionals,
  resolveStructuredOutput
} from '../../../packlets/ai-assist/structuredOutput';
// eslint-disable-next-line @rushstack/packlets/mechanics
import {
  toAnthropicTools,
  toGeminiTools,
  toResponsesApiTools
} from '../../../packlets/ai-assist/toolFormats';
import { anthropicResponse, mockFetchResponse, testPrompt } from './apiClientFixtures';

// ============================================================================
// The fixture: one of each case, as the consumer authors them
// ============================================================================

const required = JsonSchema.enumOf(['supports', 'contradicts'], { nullable: true, description: 'Polarity.' });
const numeric = JsonSchema.numberEnumOf([0.5, 1], { nullable: true }).orThrow();
const boolean = JsonSchema.booleanEnumOf([true], { nullable: true }).orThrow();
const plain = JsonSchema.enumOf(['x', 'y']);

/** Every case required, so the strict lanes send it whatever `adaptOptionalToNullable` says. */
const allRequired = JsonSchema.object({ required, numeric, boolean, plain });

/** The same nullable enum, optional. */
const withOptional = JsonSchema.object({
  plain,
  optional: JsonSchema.optional(JsonSchema.enumOf(['supports', 'contradicts'], { nullable: true }))
});

/** A nullable enum authored in the union spelling (pydantic's `Optional[Literal[...]]`). */
const authoredAnyOf = JsonSchema.fromJson({
  type: 'object',
  properties: {
    required: { anyOf: [{ type: 'string', enum: ['supports', 'contradicts'] }, { type: 'null' }] },
    optional: {
      description: 'Maybe.',
      anyOf: [{ type: 'string', enum: ['supports', 'contradicts'] }, { type: 'null' }]
    }
  },
  required: ['required'],
  additionalProperties: false
}).orThrow();

/** The wire shapes each case takes. */
const emitted: Record<string, JsonObject> = {
  required: { type: ['string', 'null'], enum: ['supports', 'contradicts', null], description: 'Polarity.' },
  numeric: { type: ['number', 'null'], enum: [0.5, 1, null] },
  boolean: { type: ['boolean', 'null'], enum: [true, null] },
  plain: { type: 'string', enum: ['x', 'y'] }
};

const respelled: Record<string, JsonObject> = {
  required: {
    anyOf: [{ type: 'string', enum: ['supports', 'contradicts'] }, { type: 'null' }],
    description: 'Polarity.'
  },
  numeric: { anyOf: [{ type: 'number', enum: [0.5, 1] }, { type: 'null' }] },
  boolean: { anyOf: [{ type: 'boolean', enum: [true] }, { type: 'null' }] },
  plain: { type: 'string', enum: ['x', 'y'] }
};

/** Gemini: the OpenAPI spelling, a non-string enum folded. */
const gemini: Record<string, JsonObject> = {
  required: { type: 'string', nullable: true, enum: ['supports', 'contradicts'], description: 'Polarity.' },
  numeric: { type: 'number', nullable: true, description: 'Constraints: enum [0.5,1,null].' },
  boolean: { type: 'boolean', nullable: true, description: 'Constraints: enum [true,null].' },
  plain: { type: 'string', enum: ['x', 'y'] }
};

const ALL_REQUIRED = ['required', 'numeric', 'boolean', 'plain'];

/** The object node each wire sends `allRequired` as. */
function objectOf(properties: Record<string, JsonObject>, strip: boolean = false): JsonObject {
  return {
    type: 'object',
    properties,
    required: ALL_REQUIRED,
    ...(strip ? {} : { additionalProperties: false })
  };
}

// ============================================================================
// Structured output: every AiStructuredOutputFormat
// ============================================================================

const PROVIDER_FOR: Readonly<Record<AiStructuredOutputFormat, AiProviderId>> = {
  'openai-json-schema': 'openai',
  'openai-responses-format': 'openai',
  'anthropic-output-format': 'anthropic',
  'anthropic-tool-forced': 'anthropic',
  'gemini-response-schema': 'google-gemini'
};

function descriptor(id: AiProviderId): IAiProviderDescriptor {
  return {
    id,
    label: id,
    buttonLabel: id,
    needsSecret: true,
    apiFormat: 'openai',
    baseUrl: 'https://example.invalid/v1',
    defaultModel: 'm',
    supportedTools: [],
    corsRestricted: false,
    streamingCorsRestricted: false,
    acceptsImageInput: false
  };
}

function resolve(
  format: AiStructuredOutputFormat,
  schema: JsonSchema.ISchemaValidator<unknown>,
  adaptOptionalToNullable?: boolean
): ReturnType<typeof resolveStructuredOutput> {
  const providerId = PROVIDER_FOR[format];
  return resolveStructuredOutput(
    descriptor(providerId),
    'm',
    { mode: 'schema', schema, onUnsupported: 'fail', adaptOptionalToNullable },
    undefined,
    false,
    () => ({ modelPrefix: '', format }),
    { providerId, model: 'm' }
  );
}

/** The schema a resolved wire carries, wherever the format puts it. */
function sentSchema(format: AiStructuredOutputFormat, wire: JsonObject): JsonValue {
  switch (format) {
    case 'openai-json-schema':
      return ((wire.response_format as JsonObject).json_schema as JsonObject).schema;
    case 'openai-responses-format':
      return ((wire.text as JsonObject).format as JsonObject).schema;
    case 'anthropic-output-format':
      return ((wire.output_config as JsonObject).format as JsonObject).schema;
    case 'anthropic-tool-forced':
      return (wire.tools as JsonObject[])[0].input_schema;
    case 'gemini-response-schema':
      return wire.responseSchema;
  }
}

describe('a nullable enum on every structured-output format', () => {
  const expected: Readonly<Record<AiStructuredOutputFormat, JsonObject>> = {
    'openai-json-schema': objectOf(emitted),
    'openai-responses-format': objectOf(emitted),
    'anthropic-output-format': objectOf(respelled),
    'anthropic-tool-forced': objectOf(emitted),
    'gemini-response-schema': objectOf(gemini, true)
  };

  test.each(Object.keys(expected) as AiStructuredOutputFormat[])(
    '%s: required nullable enums of each type, and a non-nullable one',
    (format) => {
      expect(resolve(format, allRequired)).toSucceedAndSatisfy((r) => {
        expect(sentSchema(format, r.wire)).toEqual(expected[format]);
      });
    }
  );

  test.each(Object.keys(expected) as AiStructuredOutputFormat[])(
    '%s: a nullable enum authored as anyOf reaches the wire as the authored enumOf does',
    (format) => {
      const enumOfTwin = JsonSchema.object({
        required: JsonSchema.enumOf(['supports', 'contradicts'], { nullable: true }),
        optional: JsonSchema.optional(
          JsonSchema.enumOf(['supports', 'contradicts'], { nullable: true, description: 'Maybe.' })
        )
      });
      const strict = format === 'openai-json-schema' || format === 'openai-responses-format';
      expect(resolve(format, authoredAnyOf, strict)).toSucceedAndSatisfy((fromAnyOf) => {
        expect(resolve(format, enumOfTwin, strict)).toSucceedAndSatisfy((fromEnumOf) => {
          expect(fromAnyOf.wire).toEqual(fromEnumOf.wire);
        });
      });
    }
  );

  test('anthropic-output-format sends the authored-anyOf schema in the union spelling', () => {
    expect(resolve('anthropic-output-format', authoredAnyOf)).toSucceedAndSatisfy((r) => {
      expect(sentSchema('anthropic-output-format', r.wire)).toEqual({
        type: 'object',
        properties: {
          required: { anyOf: [{ type: 'string', enum: ['supports', 'contradicts'] }, { type: 'null' }] },
          optional: {
            description: 'Maybe.',
            anyOf: [{ type: 'string', enum: ['supports', 'contradicts'] }, { type: 'null' }]
          }
        },
        required: ['required'],
        additionalProperties: false
      });
    });
  });

  describe('an optional nullable enum', () => {
    const optional: JsonObject = { type: ['string', 'null'], enum: ['supports', 'contradicts', null] };

    test.each(['openai-json-schema', 'openai-responses-format'] as const)(
      '%s: hoisted into required with adaptOptionalToNullable, a capability mismatch without it',
      (format) => {
        expect(resolve(format, withOptional, true)).toSucceedAndSatisfy((r) => {
          expect(sentSchema(format, r.wire)).toEqual({
            type: 'object',
            properties: { plain: emitted.plain, optional },
            required: ['plain', 'optional'],
            additionalProperties: false
          });
        });
        expect(resolve(format, withOptional)).toFailWith(/declares optional properties/);
      }
    );

    test.each([
      [
        'anthropic-output-format',
        respelled.plain,
        { anyOf: [{ type: 'string', enum: ['supports', 'contradicts'] }, { type: 'null' }] }
      ],
      ['anthropic-tool-forced', emitted.plain, optional],
      [
        'gemini-response-schema',
        gemini.plain,
        { type: 'string', nullable: true, enum: ['supports', 'contradicts'] }
      ]
    ] as const)('%s: stays optional, with or without adaptOptionalToNullable', (format, plainWire, wire) => {
      for (const adapt of [undefined, true]) {
        expect(resolve(format, withOptional, adapt)).toSucceedAndSatisfy((r) => {
          expect(sentSchema(format, r.wire)).toEqual({
            type: 'object',
            properties: { plain: plainWire, optional: wire },
            required: ['plain'],
            ...(format === 'gemini-response-schema' ? {} : { additionalProperties: false })
          });
        });
      }
    });
  });
});

// ============================================================================
// Client tools: every ClientToolWireFormat
// ============================================================================

function tool(schema: JsonSchema.ISchemaValidator<unknown>): IAiClientTool {
  return {
    config: { type: 'client_tool', name: 'judge', description: 'A tool', parametersSchema: schema },
    execute: async () => succeed('ok')
  } as unknown as IAiClientTool;
}

describe('a nullable enum on every client-tool wire', () => {
  test('OpenAI-format tools send it as emitted', () => {
    expect(toResponsesApiTools([tool(allRequired).config], { providerId: 'openai' })).toSucceedAndSatisfy(
      ([wire]) => {
        expect(wire.parameters).toEqual(objectOf(emitted));
      }
    );
  });

  test('Anthropic tools send it as emitted: the forced-tool lane accepts the type array', () => {
    expect(toAnthropicTools([tool(allRequired).config], { providerId: 'anthropic' })).toSucceedAndSatisfy(
      ([wire]) => {
        expect(wire.input_schema).toEqual(objectOf(emitted));
      }
    );
  });

  test('Gemini function declarations send it in the OpenAPI spelling', () => {
    expect(toGeminiTools([tool(allRequired).config], { providerId: 'google-gemini' })).toSucceedAndSatisfy(
      ([wire]) => {
        const [declaration] = wire.function_declarations as JsonObject[];
        expect(declaration.parameters).toEqual(objectOf(gemini, true));
      }
    );
  });

  test('an optional nullable enum stays optional on every tool wire', () => {
    expect(toAnthropicTools([tool(withOptional).config], { providerId: 'anthropic' })).toSucceedAndSatisfy(
      ([wire]) => {
        expect((wire.input_schema as JsonObject).required).toEqual(['plain']);
      }
    );
    expect(toResponsesApiTools([tool(withOptional).config], { providerId: 'openai' })).toSucceedAndSatisfy(
      ([wire]) => {
        expect((wire.parameters as JsonObject).required).toEqual(['plain']);
      }
    );
  });
});

describe('the nullableEnum rule per table', () => {
  test('only Anthropic JSON outputs respells; every other table, and the unverified one, passes', () => {
    const verdicts: Record<string, string | undefined> = {};
    for (const [format, providerId] of [
      ['responses-tools', 'openai'],
      ['openai-strict-output', 'openai'],
      ['anthropic-tools', 'anthropic'],
      ['anthropic-json-outputs', 'anthropic'],
      ['gemini', 'google-gemini']
    ] as const) {
      verdicts[format] = schemaKeywordsFor(format, { providerId }).nullableEnum;
    }
    expect(verdicts).toEqual({
      'responses-tools': 'pass',
      'openai-strict-output': 'pass',
      'anthropic-tools': 'pass',
      'anthropic-json-outputs': 'anyOf',
      gemini: 'pass'
    });
    expect(schemaKeywordsFor('anthropic-json-outputs').nullableEnum).toBeUndefined();
  });

  test('a consumer adapting with structuredOutputSchemaKeywords gets the request path’s wire', () => {
    const anthropic = AiAssist.getProviderDescriptor('anthropic').orThrow();
    const table = AiAssist.structuredOutputSchemaKeywords(anthropic, { model: 'claude-sonnet-5-5' });
    expect(table?.nullableEnum).toBe('anyOf');
    expect(JsonSchema.adaptSchemaKeywords(allRequired.toJson(), table!)).toSucceedWith(objectOf(respelled));
  });
});

// ============================================================================
// The strict lanes' hoist reads both nullable spellings
// ============================================================================

describe('hoistNullableOptionals over both nullable spellings', () => {
  function hoisted(node: JsonValue): JsonValue {
    return (
      (
        hoistNullableOptionals({
          type: 'object',
          properties: { p: node },
          additionalProperties: false
        }) as JsonObject
      ).required ?? []
    );
  }

  test.each<[string, JsonValue]>([
    ['type array', { type: ['string', 'null'] }],
    ['type array with a null enum member', { type: ['string', 'null'], enum: ['a', null] }],
    ['anyOf with a null branch', { anyOf: [{ type: 'string', enum: ['a'] }, { type: 'null' }] }],
    ['anyOf with a nullable branch', { anyOf: [{ type: 'integer' }, { type: ['string', 'null'] }] }],
    ['anyOf with annotations', { description: 'd', anyOf: [{ type: 'null' }, { type: 'string' }] }],
    ['oneOf with exactly one null branch', { oneOf: [{ type: 'string', enum: ['a'] }, { type: 'null' }] }],
    ['the type null', { type: 'null' }],
    ['const null', { type: ['string', 'null'], const: null }],
    ['allOf of nullable branches', { allOf: [{ type: ['string', 'null'] }, { anyOf: [{ type: 'null' }] }] }],
    ['nested anyOf', { anyOf: [{ anyOf: [{ type: 'null' }] }, { type: 'string' }] }]
  ])('hoists %s', (__label, node) => {
    expect(hoisted(node)).toEqual(['p']);
  });

  test.each<[string, JsonValue]>([
    ['a plain type', { type: 'string' }],
    ['a type array without null', { type: ['string', 'integer'] }],
    ['a type array whose enum omits null', { type: ['string', 'null'], enum: ['a'] }],
    ['a non-null const', { type: ['string', 'null'], const: 'a' }],
    ['anyOf with no null branch', { anyOf: [{ type: 'string' }, { type: 'integer' }] }],
    ['anyOf whose null branch is closed by an enum', { anyOf: [{ type: 'null', enum: ['a'] }] }],
    ['anyOf beside a type that excludes null', { type: 'string', anyOf: [{ type: 'null' }] }],
    ['anyOf beside an enum that omits null', { enum: ['a'], anyOf: [{ type: 'null' }, { type: 'string' }] }],
    ['anyOf that is not an array', { anyOf: { type: 'null' } }],
    ['oneOf with two null branches', { oneOf: [{ type: 'null' }, { type: ['string', 'null'] }] }],
    ['oneOf with a branch that may also admit null', { oneOf: [{ type: 'null' }, {}] }],
    ['oneOf with no null branch', { oneOf: [{ type: 'string' }, { type: 'integer' }] }],
    ['oneOf that is not an array', { oneOf: 'x' }],
    ['oneOf whose other branch is a non-object', { oneOf: [{ type: 'null' }, true] }],
    ['allOf with a non-null branch', { allOf: [{ type: ['string', 'null'] }, { type: 'string' }] }],
    ['allOf that is not an array', { type: ['string', 'null'], allOf: 1 }],
    ['an untyped node', {}],
    ['a node with not', { type: ['string', 'null'], not: { type: 'string' } }],
    ['a $ref', { $ref: '#/$defs/x', type: ['string', 'null'] }],
    ['a non-object', 'string'],
    ['an array', [{ type: 'null' }]],
    ['null', null]
  ])('leaves %s optional', (__label, node) => {
    expect(hoisted(node)).toEqual([]);
  });

  test('oneOf: a branch rejecting null by enum or const counts as rejecting', () => {
    expect(hoisted({ oneOf: [{ type: 'null' }, { enum: ['a'] }] })).toEqual(['p']);
    expect(hoisted({ oneOf: [{ type: 'null' }, { const: 1 }] })).toEqual(['p']);
    expect(hoisted({ oneOf: [{ type: 'null' }, { type: ['string', 'integer'] }] })).toEqual(['p']);
  });

  test('the hoist reads the respelled node: a respelled optional stays nullable and is hoisted', () => {
    // A strict lane never respells today; this pins that the combination is safe if one ever does.
    expect(
      adaptWireSchema(withOptional.toJson(), 'anthropic-json-outputs', { providerId: 'anthropic' })
    ).toSucceedAndSatisfy((adapted) => {
      expect(((adapted as JsonObject).properties as JsonObject).optional).toEqual({
        anyOf: [{ type: 'string', enum: ['supports', 'contradicts'] }, { type: 'null' }]
      });
      expect((hoistNullableOptionals(adapted) as JsonObject).required).toEqual(['plain', 'optional']);
    });
  });
});

// ============================================================================
// The request body
// ============================================================================

describe('the Anthropic JSON-outputs request body', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    global.fetch = jest.fn();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  function lastRequestBody(): JsonObject {
    const calls = (global.fetch as jest.Mock).mock.calls;
    return JSON.parse(calls[calls.length - 1][1].body) as JsonObject;
  }

  test('output_config.format.schema carries the anyOf spelling, and the reply validates', async () => {
    mockFetchResponse(anthropicResponse('{"required":null,"numeric":0.5,"boolean":null,"plain":"x"}'));
    const anthropic = AiAssist.getProviderDescriptor('anthropic').orThrow();
    const result = await AiAssist.callProviderCompletion({
      descriptor: anthropic,
      apiKey: 'test-key',
      ...testPrompt.toRequest(),
      modelOverride: 'claude-sonnet-5-5',
      structuredOutput: { mode: 'schema', schema: allRequired, onUnsupported: 'fail' }
    });
    expect(result).toSucceedAndSatisfy((r) => {
      expect(r.structuredOutput).toBe('schema');
      expect(allRequired.validate(JSON.parse(r.content))).toSucceed();
    });
    const body = lastRequestBody();
    expect(body.model).toBe('claude-sonnet-5-5');
    expect(body.output_config).toEqual({
      format: { type: 'json_schema', schema: objectOf(respelled) }
    });
  });

  test('a forced-tool model sends the same schema as emitted', async () => {
    mockFetchResponse({
      content: [
        {
          type: 'tool_use',
          id: 'tu_1',
          name: AiAssist.ANTHROPIC_STRUCTURED_OUTPUT_TOOL_NAME,
          input: { required: 'supports', numeric: null, boolean: true, plain: 'y' }
        }
      ],
      stop_reason: 'tool_use'
    });
    const anthropic = AiAssist.getProviderDescriptor('anthropic').orThrow();
    const result = await AiAssist.callProviderCompletion({
      descriptor: anthropic,
      apiKey: 'test-key',
      ...testPrompt.toRequest(),
      modelOverride: '@anthropic:haiku',
      structuredOutput: { mode: 'schema', schema: allRequired, onUnsupported: 'fail' }
    });
    expect(result).toSucceedAndSatisfy((r) => {
      expect(r.structuredOutput).toBe('tool-forced');
    });
    const body = lastRequestBody();
    expect((body.tools as JsonObject[])[0].input_schema).toEqual(objectOf(emitted));
  });
});
