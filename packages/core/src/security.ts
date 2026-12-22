import { FlowParseError, FlowValidationError } from './errors.js';

export const SECURITY_LIMITS = {
  MAX_INPUT_BYTES: 2 * 1024 * 1024, // 2 MiB
  MAX_NODES: 2000,
  MAX_EDGES: 5000,
  MAX_NESTING_DEPTH: 16,
  MAX_OBJECT_DEPTH: 48,
} as const;

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHARS_RE = /[\r\n\0]/;

/**
 * Recursively clones and strips prototype-pollution keys (`__proto__`, `constructor`, `prototype`)
 * while bounding object depth to defend against deeply nested YAML/JSON bombs.
 */
export function sanitizeParsedObject<T>(value: T, depth = 0): T {
  if (depth > SECURITY_LIMITS.MAX_OBJECT_DEPTH) {
    throw new FlowParseError(
      'NESTING_TOO_DEEP',
      `Input exceeds maximum object nesting depth of ${SECURITY_LIMITS.MAX_OBJECT_DEPTH}.`,
    );
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeParsedObject(item, depth + 1)) as unknown as T;
  }
  const clean: Record<string, unknown> = Object.create(null);
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (UNSAFE_KEYS.has(key)) continue;
    clean[key] = sanitizeParsedObject(val, depth + 1);
  }
  // Convert null-prototype map to normal safe plain object for standard JSON/YAML serialization
  return { ...clean } as T;
}

/**
 * Validates that a URL uses an allowed web scheme (http/https) or a cloud template expression
 * (`${...}`, `@{...}`, `{{...}}`) and contains no CRLF or null-byte control characters.
 */
export function assertSafeUrl(rawUrl: string, context = 'URL'): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new FlowValidationError('INVALID_URL', `${context} must not be empty.`);
  }
  if (CONTROL_CHARS_RE.test(trimmed)) {
    throw new FlowValidationError('INVALID_URL', `${context} contains illegal control characters.`);
  }
  // Allow parameterized cloud expressions
  if (/^(\$\{|@\{|\{\{)/.test(trimmed)) {
    return trimmed;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new FlowValidationError('INVALID_URL', `${context} "${trimmed}" is not a valid HTTP/HTTPS URL.`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new FlowValidationError(
      'INVALID_URL',
      `${context} protocol "${parsed.protocol}" is not permitted; use https:// or http://.`,
    );
  }
  return trimmed;
}

/**
 * Strips CR/LF/NUL characters from HTTP header names and values to prevent header injection.
 */
export function sanitizeHeaders(headers: unknown): Record<string, string> | undefined {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return undefined;
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (UNSAFE_KEYS.has(k)) continue;
    const safeKey = String(k).replace(/[\r\n\0:]/g, '').trim();
    if (!safeKey) continue;
    clean[safeKey] = String(v ?? '').replace(/[\r\n\0]/g, ' ').trim();
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

/**
 * Fast short-circuiting recursive check for a substring in object string values
 * without allocating a full JSON.stringify() copy of the workflow AST.
 */
export function containsStringToken(value: unknown, token: string, depth = 0): boolean {
  if (depth > SECURITY_LIMITS.MAX_OBJECT_DEPTH || value === null || value === undefined) {
    return false;
  }
  if (typeof value === 'string') {
    return value.includes(token);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (containsStringToken(value[i], token, depth + 1)) return true;
    }
    return false;
  }
  if (typeof value === 'object') {
    for (const val of Object.values(value as Record<string, unknown>)) {
      if (containsStringToken(val, token, depth + 1)) return true;
    }
  }
  return false;
}
