import type { ToolDefinition, ToolJsonSchemaProperty } from './types.js';

function isObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Validate the JSON-schema subset advertised by ToolDefinition without coercing model input. */
function validateValue(
  value: unknown,
  schema: ToolJsonSchemaProperty,
  location: string,
  depth = 0,
): string | undefined {
  if (depth > 32) return `${location} exceeds the supported argument nesting depth.`;

  switch (schema.type) {
    case 'object': {
      if (!isObject(value)) return `${location} must be an object.`;
      for (const key of schema.required ?? []) {
        if (!Object.hasOwn(value, key)) return `${location}.${key} is required.`;
      }
      for (const [key, child] of Object.entries(value)) {
        const property = schema.properties?.[key];
        if (!property || !Object.hasOwn(schema.properties ?? {}, key)) {
          if (schema.additionalProperties === false) return `${location}.${key} is not allowed.`;
          continue;
        }
        const error = validateValue(child, property, `${location}.${key}`, depth + 1);
        if (error) return error;
      }
      break;
    }
    case 'array': {
      if (!Array.isArray(value)) return `${location} must be an array.`;
      if (schema.items) {
        for (let index = 0; index < value.length; index++) {
          const error = validateValue(value[index], schema.items, `${location}[${index}]`, depth + 1);
          if (error) return error;
        }
      }
      break;
    }
    case 'integer':
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
        return `${location} must be a finite safe integer.`;
      }
      break;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return `${location} must be a finite number.`;
      break;
    case 'string':
    case 'boolean':
      if (typeof value !== schema.type) return `${location} must be a ${schema.type}.`;
      break;
  }

  if (schema.enum && !schema.enum.some((candidate) => candidate === value)) {
    return `${location} must be one of: ${schema.enum.join(', ')}.`;
  }
  return undefined;
}

export function validateToolArguments(tool: ToolDefinition, args: unknown): string | undefined {
  try {
    const error = validateValue(args, tool.parameters, 'args');
    if (error) return error;
    return tool.validateArgs?.(args as Record<string, unknown>);
  } catch (error) {
    return `Argument validation failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}
