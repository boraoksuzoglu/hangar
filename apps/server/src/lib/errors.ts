// Stable, machine-readable API errors.
//
// Every error the API answers has the shape
//   { code, message, params?, error }
// where `code` is an UPPER_SNAKE id from the catalog below (stable across
// releases and languages), `message` is the English text with `params`
// filled in, and `error` is the same text, kept as an alias through 0.x for
// scripts and older panels.
//
// The catalog is locales/en/errors.json: code → English message template with
// {{param}} placeholders (i18next syntax). locales/tr/errors.json holds the
// Turkish texts. The panel imports both files by relative path and translates
// by code; anything else (CLI, curl, MCP clients) reads `message`.
//
// No imports besides the JSON catalog, so any module can use this one without
// creating an import cycle.

import catalog from '../locales/en/errors.json' with { type: 'json' };

export type ErrorCode = keyof typeof catalog;
export type ErrorParams = Record<string, string | number | boolean>;

export const ERROR_MESSAGES: Readonly<Record<ErrorCode, string>> = catalog;

export function isErrorCode(code: unknown): code is ErrorCode {
  return typeof code === 'string' && Object.hasOwn(ERROR_MESSAGES, code);
}

/** Fills {{name}} placeholders; unknown names become ''. */
export function formatMessage(template: string, params?: ErrorParams): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) =>
    params && Object.hasOwn(params, k) ? String(params[k]) : '',
  );
}

export class HttpError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly params?: ErrorParams;
  constructor(status: number, code: ErrorCode, params?: ErrorParams) {
    super(formatMessage(ERROR_MESSAGES[code], params));
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    if (params && Object.keys(params).length) this.params = params;
  }
}

/** A quota limit was reached (403). */
export class QuotaError extends HttpError {
  constructor(code: ErrorCode, params?: ErrorParams) {
    super(403, code, params);
    this.name = 'QuotaError';
  }
}

export type ErrorBody = { code: ErrorCode; message: string; params?: ErrorParams; error: string };

export function errorBody(code: ErrorCode, params?: ErrorParams): ErrorBody {
  const message = formatMessage(ERROR_MESSAGES[code], params);
  return { code, message, ...(params && Object.keys(params).length ? { params } : {}), error: message };
}

/**
 * The response for any thrown value. HttpErrors answer as they are; anything
 * else is a bug or an infrastructure failure and answers 500 INTERNAL_ERROR
 * without its message (which may carry paths, SQL or tokens): the caller logs
 * the original.
 */
export function toErrorResponse(err: unknown): { status: number; body: ErrorBody; internal: boolean } {
  if (err instanceof HttpError) {
    const message = err.message;
    return {
      status: err.status,
      body: { code: err.code, message, ...(err.params ? { params: err.params } : {}), error: message },
      internal: false,
    };
  }
  return { status: 500, body: errorBody('INTERNAL_ERROR'), internal: true };
}
