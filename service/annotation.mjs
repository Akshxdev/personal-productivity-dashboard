/**
 * The annotation line: what a one-line note about an event is, and what it is
 * not. This is the whole rule, in one module with no dependencies, because the
 * page's input and the service's route must enforce the same thing — the cap,
 * the collapse, and the sentence a refused note reads with — and the page has
 * no business loading the Log's reading code to find it out.
 *
 * `service/log.mjs` re-exports both names, so a service caller still has one
 * import for the Log.
 */

export const MAX_ANNOTATION_LENGTH = 280;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function str(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * @param {string} error
 * @param {string} detail
 * @returns {{ ok: false, error: string, detail: string }}
 */
function invalid(error, detail) {
  return { ok: false, error, detail };
}

/**
 * Collapse one line's worth of text: control characters become spaces, runs of
 * whitespace become one space, and the edges are trimmed. This is what makes an
 * annotation one line even when the caller sent a newline.
 *
 * @param {string} text
 * @returns {string}
 */
export function collapse(text) {
  return text
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The body of `POST /api/events/:id/annotation`: one line, no JSON, no
 * newlines. A caller that sends whitespace or a second paragraph is refused
 * with the rule, not silently trimmed into something they did not write.
 *
 * `annotationId` is optional and is the caller's own name for the write. A
 * caller that times out and asks again sends the same one, and the second ask
 * finds the row the first one wrote instead of appending a duplicate.
 *
 * @param {unknown} input
 * @returns {{
 *   ok: true, value: string, annotationId: string | null,
 * } | { ok: false, error: string, detail: string }}
 */
export function validateAnnotation(input) {
  if (!isRecord(input)) {
    return invalid('invalid_body', 'Expected a JSON object.');
  }
  if (typeof input.text !== 'string') {
    return invalid('invalid_annotation', 'text must be a string.');
  }

  const annotationId = input.annotationId === undefined ? null : str(input.annotationId);
  if (input.annotationId !== undefined && (annotationId === null || annotationId.length > 120)) {
    return invalid(
      'invalid_annotation',
      'annotationId must be a non-empty string of at most 120 characters.',
    );
  }

  const text = collapse(input.text);
  if (text.length === 0) {
    return invalid('invalid_annotation', 'An annotation needs a line of text.');
  }
  if (text.length > MAX_ANNOTATION_LENGTH) {
    return invalid(
      'invalid_annotation',
      `An annotation must be at most ${MAX_ANNOTATION_LENGTH} characters.`,
    );
  }
  return { ok: true, value: text, annotationId };
}
