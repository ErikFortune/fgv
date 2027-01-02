// Copyright (c) 2026 Erik Fortune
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
 * Anthropic stop reasons that mean a response must be discarded rather than returned.
 *
 * @remarks
 * `schema_enforcement_failed` arrives with HTTP 200 on models later than Claude 5.5 when the reply
 * could not be completed to match the structured-output schema: "`content` can be empty, and the
 * JSON can be cut short or absent", and the documented recovery is to "Discard the response" and
 * send the request again, because "Your request is valid, so it can succeed"
 * (https://platform.claude.com/docs/en/build-with-claude/structured-outputs/troubleshooting,
 * § "The stop reason is `schema_enforcement_failed`", fetched 2027-01-02). It is not a token-limit
 * stop, so raising `maxTokens` does not help.
 * @internal
 */
export const ANTHROPIC_SCHEMA_ENFORCEMENT_FAILED: string = 'schema_enforcement_failed';

/**
 * The failure message for a response that stopped with `schema_enforcement_failed`.
 * @param context - the call site, prefixed to the message.
 * @internal
 */
export function anthropicSchemaEnforcementFailedMessage(context: string): string {
  return (
    `${context}: stop_reason '${ANTHROPIC_SCHEMA_ENFORCEMENT_FAILED}' — the output did not meet the ` +
    'structured-output schema and was discarded. Retry the request; raising maxTokens will not help. ' +
    'If it fails again, check that the prompt and the schema ask for the same keys.'
  );
}
