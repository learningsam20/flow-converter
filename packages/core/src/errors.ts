export type FlowConverterErrorCode =
  | 'EMPTY_INPUT'
  | 'INPUT_TOO_LARGE'
  | 'INVALID_JSON'
  | 'INVALID_YAML'
  | 'UNSAFE_INPUT'
  | 'UNSUPPORTED_FORMAT'
  | 'NESTING_TOO_DEEP'
  | 'INVALID_WORKFLOW'
  | 'LIMIT_EXCEEDED'
  | 'INVALID_URL'
  | 'UNSUPPORTED_CLOUD'
  | 'UNSUPPORTED_OUTPUT_FORMAT'
  | 'EMIT_FAILED'
  | 'VALIDATION_FAILED';

/**
 * Base typed error thrown by flowconverter-core across parsing, validation, and emission.
 */
export class FlowConverterError extends Error {
  readonly code: FlowConverterErrorCode;
  readonly statusCode: number;
  readonly details?: unknown;

  constructor(
    code: FlowConverterErrorCode,
    message: string,
    statusCode = 400,
    details?: unknown,
    cause?: unknown,
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'FlowConverterError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export class FlowParseError extends FlowConverterError {
  constructor(code: FlowConverterErrorCode, message: string, details?: unknown, cause?: unknown) {
    super(code, message, code === 'INPUT_TOO_LARGE' ? 413 : 400, details, cause);
    this.name = 'FlowParseError';
  }
}

export class FlowValidationError extends FlowConverterError {
  constructor(code: FlowConverterErrorCode, message: string, details?: unknown) {
    super(code, message, 422, details);
    this.name = 'FlowValidationError';
  }
}

export class FlowEmitError extends FlowConverterError {
  constructor(code: FlowConverterErrorCode, message: string, details?: unknown, cause?: unknown) {
    super(code, message, 400, details, cause);
    this.name = 'FlowEmitError';
  }
}
