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
 * The `nullableEnum` shape rule: a nullable enum respelled as `anyOf` where a table asks for it,
 * pinned against the exact wire JSON, and proved to accept exactly what the emitted spelling
 * accepts.
 */

import '@fgv/ts-utils-jest';
import { JsonObject, JsonValue } from '../../../packlets/json';
import { JsonSchema } from '../../..';

const passAll: JsonSchema.SchemaKeywordCapabilities = {
  minimum: 'pass',
  exclusiveMinimum: 'pass',
  maximum: 'pass',
  exclusiveMaximum: 'pass',
  multipleOf: 'pass',
  minLength: 'pass',
  maxLength: 'pass',
  pattern: 'pass',
  format: 'pass',
  title: 'pass',
  default: 'pass',
  examples: 'pass',
  nonStringEnum: 'pass',
  untyped: 'pass'
};

const respell: JsonSchema.SchemaKeywordCapabilities = { ...passAll, nullableEnum: 'anyOf' };

const polarity = JsonSchema.enumOf(['supports', 'contradicts'], {
  nullable: true,
  description: 'Polarity.'
});

describe('JsonSchema.adaptSchemaKeywords — nullableEnum', () => {
  test("'anyOf' respells a nullable string enum, annotations on the wrapper where the type was", () => {
    expect(polarity.toJson()).toEqual({
      type: ['string', 'null'],
      enum: ['supports', 'contradicts', null],
      description: 'Polarity.'
    });
    expect(JsonSchema.adaptSchemaKeywords(polarity.toJson(), respell)).toSucceedAndSatisfy((wire) => {
      expect(wire).toEqual({
        anyOf: [{ type: 'string', enum: ['supports', 'contradicts'] }, { type: 'null' }],
        description: 'Polarity.'
      });
      // Byte-stable: the wrapper takes the `type` slot, so the key order is fixed.
      expect(Object.keys(wire as JsonObject)).toEqual(['anyOf', 'description']);
    });
  });

  test("'anyOf' respells nullable numeric, integer and boolean enums the same way", () => {
    const number = JsonSchema.numberEnumOf([0.5, 1], { nullable: true }).orThrow();
    const integer = JsonSchema.integerEnumOf([1, 2], { nullable: true }).orThrow();
    const boolean = JsonSchema.booleanEnumOf([true], { nullable: true }).orThrow();
    expect(JsonSchema.adaptSchemaKeywords(number.toJson(), respell)).toSucceedWith({
      anyOf: [{ type: 'number', enum: [0.5, 1] }, { type: 'null' }]
    });
    expect(JsonSchema.adaptSchemaKeywords(integer.toJson(), respell)).toSucceedWith({
      anyOf: [{ type: 'integer', enum: [1, 2] }, { type: 'null' }]
    });
    expect(JsonSchema.adaptSchemaKeywords(boolean.toJson(), respell)).toSucceedWith({
      anyOf: [{ type: 'boolean', enum: [true] }, { type: 'null' }]
    });
  });

  test("absent and 'pass' send a nullable enum as emitted", () => {
    expect(JsonSchema.adaptSchemaKeywords(polarity.toJson(), passAll)).toSucceedWith(polarity.toJson());
    expect(
      JsonSchema.adaptSchemaKeywords(polarity.toJson(), { ...passAll, nullableEnum: 'pass' })
    ).toSucceedWith(polarity.toJson());
    expect(
      JsonSchema.adaptSchemaKeywords(polarity.toJson(), JsonSchema.unverifiedWireSchemaKeywords)
    ).toSucceedWith(polarity.toJson());
  });

  test('a non-nullable enum, a nullable non-enum and an authored anyOf are untouched', () => {
    const nodes: JsonObject[] = [
      { type: 'string', enum: ['a', 'b'] },
      { type: ['string', 'null'] },
      { anyOf: [{ type: 'string', enum: ['a'] }, { type: 'null' }], description: 'd' }
    ];
    for (const node of nodes) {
      expect(JsonSchema.adaptSchemaKeywords(node, respell)).toSucceedWith(node);
    }
  });

  test('nested nodes are respelled wherever the walker reaches them', () => {
    const schema = JsonSchema.object({
      polarity,
      list: JsonSchema.array(JsonSchema.enumOf(['x'], { nullable: true })),
      maybe: JsonSchema.optional(JsonSchema.enumOf(['y'], { nullable: true }))
    });
    expect(JsonSchema.adaptSchemaKeywords(schema.toJson(), respell)).toSucceedWith({
      type: 'object',
      properties: {
        polarity: {
          anyOf: [{ type: 'string', enum: ['supports', 'contradicts'] }, { type: 'null' }],
          description: 'Polarity.'
        },
        list: { type: 'array', items: { anyOf: [{ type: 'string', enum: ['x'] }, { type: 'null' }] } },
        maybe: { anyOf: [{ type: 'string', enum: ['y'] }, { type: 'null' }] }
      },
      required: ['polarity', 'list'],
      additionalProperties: false
    });
  });

  test('annotations stay on the wrapper; type-scoped constraints and format move to the typed branch', () => {
    expect(
      JsonSchema.adaptSchemaKeywords(
        {
          title: 'T',
          type: ['string', 'null'],
          enum: ['ab', null],
          minLength: 1,
          pattern: '^a',
          format: 'email',
          default: null,
          examples: ['ab'],
          $comment: 'c'
        },
        respell
      )
    ).toSucceedWith({
      title: 'T',
      anyOf: [
        { type: 'string', enum: ['ab'], minLength: 1, pattern: '^a', format: 'email' },
        { type: 'null' }
      ],
      default: null,
      examples: ['ab'],
      $comment: 'c'
    });
  });

  test('keywords are adapted first: a folded constraint is stated on the wrapper, a dropped one is gone', () => {
    const caps: JsonSchema.SchemaKeywordCapabilities = {
      ...respell,
      minimum: 'fold',
      title: 'drop'
    };
    expect(
      JsonSchema.adaptSchemaKeywords(
        { type: ['integer', 'null'], enum: [1, 2, null], minimum: 1, title: 'N', description: 'Count.' },
        caps
      )
    ).toSucceedWith({
      anyOf: [{ type: 'integer', enum: [1, 2] }, { type: 'null' }],
      description: 'Count. Constraints: minimum 1.'
    });
  });

  test('a folded non-string enum leaves no enum, so nothing is respelled', () => {
    const number = JsonSchema.numberEnumOf([0.5, 1], { nullable: true }).orThrow();
    expect(
      JsonSchema.adaptSchemaKeywords(number.toJson(), { ...respell, nonStringEnum: 'fold' })
    ).toSucceedWith({ type: ['number', 'null'], description: 'Constraints: enum [0.5,1,null].' });
  });

  test('one branch left is the node itself, with no anyOf', () => {
    // No `null` member: the `null` in `type` admits nothing the `enum` allows.
    expect(
      JsonSchema.adaptSchemaKeywords({ type: ['string', 'null'], enum: ['a'], description: 'd' }, respell)
    ).toSucceedWith({ type: 'string', enum: ['a'], description: 'd' });
    // Only `null`.
    expect(
      JsonSchema.adaptSchemaKeywords({ description: 'd', type: ['string', 'null'], enum: [null] }, respell)
    ).toSucceedWith({ description: 'd', type: 'null' });
  });

  test('a node the rewrite cannot place exactly is sent as it is', () => {
    for (const node of [
      // An empty enum accepts nothing either way.
      { type: ['string', 'null'], enum: [] },
      // A keyword that would change meaning on the typed branch.
      { type: ['string', 'null'], enum: ['a', null], not: { const: 'b' } },
      // A union of another shape.
      { type: ['string', 'number', 'null'], enum: ['a', 1, null] },
      { type: ['null', 'null'], enum: [null] },
      { type: ['string'], enum: ['a'] },
      { type: ['string', 'number'], enum: ['a', 1] },
      { type: [1, 'null'], enum: [null] }
    ] as JsonObject[]) {
      expect(JsonSchema.adaptSchemaKeywords(node, respell)).toSucceedWith(node);
    }
  });
});

describe('the anyOf respelling accepts exactly what the emitted schema accepts', () => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly schema: JsonSchema.ISchemaValidator<unknown>;
    readonly probes: ReadonlyArray<JsonValue>;
  }> = [
    {
      label: 'string',
      schema: polarity,
      probes: ['supports', 'contradicts', null, 'neutral', '', 1, true, ['supports'], { a: 1 }]
    },
    {
      label: 'number',
      schema: JsonSchema.numberEnumOf([0.5, 1], { nullable: true, default: null }).orThrow(),
      probes: [0.5, 1, null, 2, '1', '0.5', false, []]
    },
    {
      label: 'integer',
      schema: JsonSchema.integerEnumOf([1, 2], { nullable: true }).orThrow(),
      probes: [1, 2, null, 3, 1.5, '1', true]
    },
    {
      label: 'boolean',
      schema: JsonSchema.booleanEnumOf([true], { nullable: true }).orThrow(),
      probes: [true, null, false, 'true', 1, 0]
    }
  ];

  test.each(cases)('$label: the authored, emitted and respelled schemas give identical verdicts', (c) => {
    const emitted = c.schema.toJson();
    const respelled = JsonSchema.adaptSchemaKeywords(emitted, respell).orThrow() as JsonObject;
    expect(respelled.anyOf).toBeDefined();
    const fromEmitted = JsonSchema.fromJson(emitted).orThrow();
    const fromRespelled = JsonSchema.fromJson(respelled).orThrow();
    for (const probe of c.probes) {
      const verdict = c.schema.validate(probe).isSuccess();
      expect([probe, fromEmitted.validate(probe).isSuccess()]).toEqual([probe, verdict]);
      expect([probe, fromRespelled.validate(probe).isSuccess()]).toEqual([probe, verdict]);
    }
    // Both verdicts occur, so the comparison is not vacuous.
    expect(c.probes.some((p) => c.schema.validate(p).isSuccess())).toBe(true);
    expect(c.probes.some((p) => c.schema.validate(p).isFailure())).toBe(true);
    expect(c.schema.validate(null)).toSucceed();
  });
});
