const ADAPTIVE_TIERS = [200_000, 400_000, 512_000, 1_048_576, 2_097_152];
const EFFORT_RE = /-(xhigh|high|medium|low|max|thinking|minimal)$/i;
const DATE_SUFFIX_RE = /-(?:preview-)?(?:\d{4}-\d{2}-\d{2}|\d{8}|\d{2}-\d{2})$/i;
const EXPLICIT_WINDOW_RE = /-(2m|1m)$/i;

function titleCaseToken(tok) {
  const lower = tok.toLowerCase();
  if (lower === 'gpt') return 'GPT';
  if (lower === 'xhigh') return 'XHigh';
  if (lower === 'deepseek') return 'DeepSeek';
  if (/^\d/.test(tok)) return tok;
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

/**
 * Normalize a raw model ID by stripping provider prefixes, date suffixes, and effort qualifiers.
 */
export function normalizeModelId(rawModel) {
  const raw = String(rawModel || '').trim();
  if (!raw || raw === 'unknown') {
    return { id: 'unknown', baseId: 'unknown', displayName: 'unknown', effort: '' };
  }

  const withoutProvider = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
  let cleaned = withoutProvider.replace(DATE_SUFFIX_RE, '');

  let effort = '';
  const effortMatch = EFFORT_RE.exec(cleaned);
  if (effortMatch) {
    effort = titleCaseToken(effortMatch[1]);
    cleaned = cleaned.slice(0, effortMatch.index);
  }

  // Strip a date suffix that appeared before the effort qualifier as well
  cleaned = cleaned.replace(DATE_SUFFIX_RE, '');

  const baseId = cleaned.toLowerCase() || withoutProvider.toLowerCase();
  const displayBase = baseId
    .replace(/(\d)-(\d)/g, '$1.$2')
    .split('-')
    .filter(Boolean)
    .map(titleCaseToken)
    .join(' ');

  return {
    id: withoutProvider,
    baseId,
    displayName: effort ? `${displayBase} (${effort})` : displayBase,
    effort,
  };
}

/**
 * Infer default context window size from a normalized model ID.
 */
export function inferBaseContextWindow(rawModel) {
  const { baseId } = normalizeModelId(rawModel);
  if (!baseId || baseId === 'unknown') return 200_000;

  const winMatch = EXPLICIT_WINDOW_RE.exec(baseId);
  if (winMatch) {
    return winMatch[1].toLowerCase() === '2m' ? 2_097_152 : 1_048_576;
  }

  if (/^gemini-4-(?:neon|carbon|hydrogen|argon)\b/.test(baseId)) return 512_000;
  if (baseId.startsWith('gemini')) return 1_048_576;
  if (/^gpt-4\.1\b|^gpt-4-1\b/.test(baseId)) return 1_048_576;
  if (/^gpt-5\b/.test(baseId)) return 400_000;
  if (/^gpt-4o\b/.test(baseId)) return 128_000;
  if (baseId.startsWith('claude') || /^o[1-9]\b/.test(baseId)) return 200_000;
  return 200_000;
}

/**
 * Compute model-aware context ceiling with a 1.18x adaptive guard against minor pre-compaction overshoots.
 */
export function getModelContextWindow(rawModel, observedMaxTokens = 0) {
  const baseWindow = inferBaseContextWindow(rawModel);
  const observed = Number(observedMaxTokens || 0);
  if (observed > baseWindow * 1.18) {
    return ADAPTIVE_TIERS.find((tier) => tier >= observed) || Math.ceil(observed / 100_000) * 100_000;
  }
  return baseWindow;
}

/**
 * Return full normalized metadata and effective context ceiling for a model ID.
 */
export function getModelMeta(rawModel, observedMaxTokens = 0) {
  const norm = normalizeModelId(rawModel);
  const contextWindow = getModelContextWindow(rawModel, observedMaxTokens);
  return {
    id: norm.id,
    base_id: norm.baseId,
    display_name: norm.displayName,
    effort: norm.effort,
    context_window: contextWindow,
  };
}
