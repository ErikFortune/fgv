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
 * Shared low-level HTTP helpers for the AI-assist provider clients (completion,
 * image generation, embedding). Internal to the packlet.
 * @packageDocumentation
 */

import { isJsonObject, type JsonObject, Converters as JsonConverters } from '@fgv/ts-json-base';
import {
  captureAsyncResult,
  type Converter,
  Converters,
  type DetailedResult,
  failWithDetail,
  type Logging,
  type Result,
  type StringOneOf,
  succeed,
  succeedWithDetail
} from '@fgv/ts-utils';

/**
 * Internal API configuration built from a provider descriptor.
 * @internal
 */
export interface IAiApiConfig {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  /**
   * The provider descriptor id, where a wire format shared between providers needs it — the
   * OpenAI-family schema-keyword table differs by provider. Set only when the request goes to the
   * provider's own endpoint, never for a caller-supplied `endpoint`; absent folds every keyword.
   */
  readonly providerId?: string;
}

/**
 * How a provider call failed, coarsely: the provider answered with a non-2xx status
 * (`'http-status'`), the request never got an answer (`'network'`), the caller's abort signal fired
 * (`'aborted'`), or a 2xx answer was not the body the client expected (`'invalid-body'`).
 * @public
 */
export const aiCallFailureKinds = ['http-status', 'network', 'aborted', 'invalid-body'] as const;

/**
 * One of {@link AiAssist.aiCallFailureKinds}.
 * @public
 */
export type AiCallFailureKind = StringOneOf<typeof aiCallFailureKinds>;

/**
 * The fields of a provider's JSON error body that identify the error, read leniently from the
 * shapes the providers document: Anthropic and OpenAI `{ error: { type, code, message } }`, Gemini
 * `{ error: { code, status, message } }`, and a flat `{ code, error: '<message>' }`. Numeric codes
 * are carried as strings. A field the body does not carry, or carries in another shape, is absent.
 * @public
 */
export interface IAiProviderErrorBody {
  /** `error.type` (Anthropic `not_found_error`, OpenAI `invalid_request_error`). */
  readonly type?: string;
  /** `error.code` (OpenAI `model_not_found`, Gemini `404`), or a flat body's top-level `code`. */
  readonly code?: string;
  /** `error.status` (Gemini `NOT_FOUND`). */
  readonly status?: string;
  /** `error.details.error_code`, where a provider carries a finer code there. */
  readonly errorCode?: string;
  /** `error.message`, or a flat body's `error` string. */
  readonly message?: string;
}

/**
 * Why a provider call failed, attached as the detail of a failed
 * {@link AiAssist.callProviderCompletion} result that reached the wire. A failure with no detail
 * was refused before any request was sent.
 * @public
 */
export interface IAiCallFailure {
  /** The coarse failure kind. */
  readonly kind: AiCallFailureKind;
  /** The HTTP status, for `'http-status'` and for an `'invalid-body'` read from the response. */
  readonly status?: number;
  /** The raw response text of a non-2xx answer. */
  readonly body?: string;
  /** The recognized fields of `body`, when it parsed as a provider error body. */
  readonly error?: IAiProviderErrorBody;
}

/**
 * A string-or-number error field, read as a string; anything else is treated as absent.
 * @internal
 */
const lenientErrorField: Converter<string | undefined> = Converters.oneOf<string>([
  Converters.string,
  Converters.number.map((n) => succeed(String(n)))
]).optional('ignoreErrors');

/**
 * The `error` object of a nested provider error body.
 * @internal
 */
interface IWireNestedError {
  readonly type?: string;
  readonly code?: string;
  readonly status?: string;
  readonly message?: string;
  /** `details.error_code`, read from the `details` object. */
  readonly details?: string;
}

const wireNestedError: Converter<IWireNestedError> = Converters.object<IWireNestedError>({
  type: lenientErrorField,
  code: lenientErrorField,
  status: lenientErrorField,
  message: lenientErrorField,
  details: Converters.optionalField('error_code', lenientErrorField).optional('ignoreErrors')
});

const nestedErrorBody: Converter<IAiProviderErrorBody> = Converters.object<{
  readonly error: IWireNestedError;
}>({ error: wireNestedError }).map(({ error }) =>
  succeed({
    type: error.type,
    code: error.code,
    status: error.status,
    errorCode: error.details,
    message: error.message
  })
);

const flatErrorBody: Converter<IAiProviderErrorBody> = Converters.object<{
  readonly code?: string;
  readonly error: string;
}>({ code: lenientErrorField, error: Converters.string }).map(({ code, error }) =>
  succeed({ code, message: error })
);

/**
 * Converter from a provider's raw error response text to {@link AiAssist.IAiProviderErrorBody}.
 * Fails when the text is not JSON or matches neither documented shape.
 * @internal
 */
export const aiProviderErrorBodyText: Converter<IAiProviderErrorBody> = JsonConverters.stringifiedJson(
  Converters.oneOf<IAiProviderErrorBody>([nestedErrorBody, flatErrorBody])
);

/**
 * The classification detail for a non-2xx response, with the body parsed where it can be.
 * @internal
 */
function httpStatusFailure(status: number, body: string): IAiCallFailure {
  const error = aiProviderErrorBodyText.convert(body).orDefault();
  return { kind: 'http-status', status, body, ...(error !== undefined ? { error } : {}) };
}

/**
 * Issue one request and parse a JSON object body, or fail.
 *
 * @remarks
 * The single implementation behind {@link fetchJson}, {@link fetchGetJson} and
 * {@link fetchMultipart} — the three differed *only* in how they built their
 * `RequestInit` and what they logged, and carried byte-identical copies of
 * everything after the `fetch` call. Non-2xx responses, network errors, invalid
 * JSON and non-object JSON bodies are all surfaced as `Result.fail`.
 * @internal
 */
async function _fetchAndParseJson(
  url: string,
  init: RequestInit,
  requestLabel: string,
  logger?: Logging.ILogger
): Promise<DetailedResult<JsonObject, IAiCallFailure>> {
  /* c8 ignore next 1 - optional logger */
  logger?.detail(`AI API request: ${requestLabel}`);

  // `captureAsyncResult` normalizes both a synchronous throw and a rejected
  // promise, and its `_errorMessage` is the same `instanceof Error` shaping this
  // used to spell out by hand — so the failure text is unchanged and the
  // defensive `c8 ignore` on the non-Error branch is no longer needed here.
  const fetched: Result<Response> = await captureAsyncResult(() => fetch(url, init)).withErrorFormat(
    (msg) => `AI API request failed: ${msg}`
  );
  if (fetched.isFailure()) {
    /* c8 ignore next 1 - optional logger */
    logger?.error(fetched.message);
    // A fired abort signal rejects the fetch like any network error; the signal is what tells them apart.
    return failWithDetail(fetched.message, { kind: init.signal?.aborted === true ? 'aborted' : 'network' });
  }
  const response: Response = fetched.value;

  if (!response.ok) {
    const errorText = await response.text().catch(() => 'unknown error');
    /* c8 ignore next 1 - optional logger */
    logger?.error(`AI API returned ${response.status}: ${errorText}`);
    return failWithDetail(
      `AI API returned ${response.status}: ${errorText}`,
      httpStatusFailure(response.status, errorText)
    );
  }

  /* c8 ignore next 1 - optional logger */
  logger?.detail(`AI API response: ${response.status}`);

  let json: unknown;
  try {
    json = await response.json();
  } catch {
    /* c8 ignore next 1 - optional logger */
    logger?.error('AI API returned invalid JSON response');
    return failWithDetail('AI API returned invalid JSON response', {
      kind: 'invalid-body',
      status: response.status
    });
  }

  if (!isJsonObject(json)) {
    /* c8 ignore next 1 - optional logger */
    logger?.error('AI API returned non-object JSON response');
    return failWithDetail('AI API returned non-object JSON response', {
      kind: 'invalid-body',
      status: response.status
    });
  }
  return succeedWithDetail(json);
}

/**
 * Makes a JSON POST request and returns the parsed object body, or a failure.
 * @internal
 */
export async function fetchJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  logger?: Logging.ILogger,
  signal?: AbortSignal
): Promise<DetailedResult<JsonObject, IAiCallFailure>> {
  return _fetchAndParseJson(
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal
    },
    `POST ${url}`,
    logger
  );
}

/**
 * Makes an HTTP GET request and returns the parsed JSON, or a failure.
 * @internal
 */
export async function fetchGetJson(
  url: string,
  headers: Record<string, string>,
  logger?: Logging.ILogger,
  signal?: AbortSignal
): Promise<DetailedResult<JsonObject, IAiCallFailure>> {
  return _fetchAndParseJson(url, { method: 'GET', headers, signal }, `GET ${url}`, logger);
}

/**
 * Makes a multipart/form-data POST request and returns the parsed JSON, or a
 * failure. The Content-Type header (with boundary) is set automatically by
 * `fetch` from the `FormData` body — callers must NOT pass it explicitly.
 * @internal
 */
export async function fetchMultipart(
  url: string,
  headers: Record<string, string>,
  body: FormData,
  logger?: Logging.ILogger,
  signal?: AbortSignal
): Promise<DetailedResult<JsonObject, IAiCallFailure>> {
  return _fetchAndParseJson(
    url,
    { method: 'POST', headers, body, signal },
    `POST ${url} (multipart)`,
    logger
  );
}
