import { type ZodSchema, z } from 'zod';

function stripSchemaKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripSchemaKeys);
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (key === '$schema') continue;
      out[key] = stripSchemaKeys(val);
    }
    return out;
  }
  return value;
}

/**
 * Convert a Zod schema to a plain JSON Schema object with all `$schema` keys
 * recursively stripped (required by SDKs/providers that reject draft markers).
 */
export function zodToCleanJsonSchema(schema: ZodSchema): Record<string, unknown> {
  return stripSchemaKeys(z.toJSONSchema(schema)) as Record<string, unknown>;
}

/**
 * Parse and validate a provider's structured output against a Zod schema.
 * Accepts either a pre-parsed object or a JSON string (optionally wrapped in
 * markdown ```json ... ``` fences). Throws a descriptive error on failure.
 */
export function parseStructuredOutput<T>(schema: ZodSchema<T>, raw: unknown): T {
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const fence = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    const jsonText = fence ? fence[1].trim() : trimmed;
    try {
      candidate = JSON.parse(jsonText);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`structured output validation failed: ${detail}`, { cause: err });
    }
  }
  try {
    return schema.parse(candidate);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`structured output validation failed: ${detail}`, { cause: err });
  }
}
