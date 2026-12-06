// The Hub's API answers in JSON even on errors, and so does the listener that
// serves while the Hub starts. An HTML answer to an /api/ request therefore
// came from something in front of the Hub: a WAF refusing the request (403),
// or a reverse proxy that could not reach the Hub (502 while it restarts, 504).
// Screens read `body.error` after `response.json()`, so an HTML page used to
// surface as the JSON parser's message ("Unexpected token '<' ..."). Turn it
// into a JSON error that says what happened, keeping the status, so every
// screen shows it through the error handling it already has.

const PROXY_BLOCKED_STATUSES = new Set([401, 403, 405, 406, 413, 429]);

export function proxyErrorMessage(status, translate) {
  return PROXY_BLOCKED_STATUSES.has(status)
    ? translate('err.proxyRefused', { status })
    : translate('err.proxyUnreachable', { status });
}

export function isApiUrl(url) {
  return /(^|\/)api\//.test(String(url).split('?')[0]);
}

export function proxyErrorAsJson(response, url, translate) {
  if (!isApiUrl(url)) return response;
  const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
  if (!contentType.includes('text/html')) return response;
  // A 2xx HTML answer is still not the Hub's: report it as a failure.
  const status = response.ok ? 502 : response.status;
  return new Response(JSON.stringify({ error: proxyErrorMessage(status, translate), proxyError: true }), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}
