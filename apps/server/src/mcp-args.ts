/**
 * Some MCP clients send booleans, numbers, arrays and objects as text ("true",
 * "3600", '["a"]'). Turn such values back into the type the tool's schema asks
 * for; anything that does not parse is left as it is (the tool rejects it).
 */
export function coerceArgs(schema: unknown, args: Record<string, unknown>): Record<string, unknown> {
  const props = (schema as { properties?: Record<string, { type?: string | string[] }> } | undefined)?.properties;
  if (!props || !args || typeof args !== 'object') return args;
  const out: Record<string, unknown> = { ...args };
  for (const [k, v] of Object.entries(args)) {
    if (typeof v !== 'string' || !props[k]) continue;
    const types = ([] as string[]).concat(props[k].type ?? []);
    if (types.includes('string')) continue;
    const t = v.trim();
    if (types.includes('boolean') && (t === 'true' || t === 'false')) out[k] = t === 'true';
    else if ((types.includes('integer') || types.includes('number')) && /^-?\d+(\.\d+)?$/.test(t)) out[k] = Number(t);
    else if (types.includes('null') && t === 'null') out[k] = null;
    else if ((types.includes('array') && t.startsWith('[')) || (types.includes('object') && t.startsWith('{'))) {
      try {
        out[k] = JSON.parse(t);
      } catch {
        /* left as text */
      }
    }
  }
  return out;
}
