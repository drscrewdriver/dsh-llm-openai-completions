/**
 * Header injection seam: per-`baseURLPrefix` static + dynamic header rules.
 *
 * A rule matches when `baseURL.startsWith(rule.baseURLPrefix)` (an empty
 * prefix never matches — that would silently touch every request). Matched
 * rules merge their `staticHeaders` first; `dynamicHeaders` then overwrite
 * same-named static headers, but only when the dynamic source value exists
 * (currently the single supported source is `'sessionId'`, mirroring pi-ai:
 * no sessionId → no header). Unmatched baseURLs get zero changes, and the
 * input headers object is never mutated.
 * @module dsh-llm-openai-completions/adapter/headers
 */
/** The only dynamic source identifier currently supported. */
export const DYNAMIC_SOURCE_SESSION_ID = 'sessionId';
/**
 * Apply header rules for a request: static headers first, dynamic headers
 * (same-named ones win) only when their source value is present.
 * Pure function — returns a new headers object.
 */
export function applyHeaderRules(base, rules, baseURL, sessionId) {
    if (!rules || rules.length === 0)
        return base;
    let merged;
    for (const rule of rules) {
        const prefix = rule.baseURLPrefix;
        if (typeof prefix !== 'string' || prefix.length === 0)
            continue;
        if (!baseURL.startsWith(prefix))
            continue;
        merged ??= { ...base };
        for (const [name, value] of Object.entries(rule.staticHeaders ?? {})) {
            merged[name] = value;
        }
        for (const [name, source] of Object.entries(rule.dynamicHeaders ?? {})) {
            if (source !== DYNAMIC_SOURCE_SESSION_ID)
                continue; // unknown source: ignore
            if (sessionId === undefined || sessionId.length === 0)
                continue; // no value → no header
            merged[name] = sessionId;
        }
    }
    return merged ?? base;
}
