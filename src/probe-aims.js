'use strict';

// What a refused request was looking for, as far as its address tells.
//
// Most probes are not aimed at a vulnerability with a number: they look for
// files left behind and for doors that many products share. So the first table
// is of what is being looked for. The second names a vulnerability, only for an
// address that belongs to one product. An address that tells
// nothing stays unnamed. Worked out when the list is read, so visits recorded
// earlier are named too, and nothing more has to be kept.

// Built by scripts/build-probe-cves.py.
const { addresses: PROBE_CVES } = require('./data/probe-cves.json');

// First match wins: files that hold secrets come before the product they
// belong to. Paths are at most 200 characters (request-context.js).
const RULES = [
  ['keys', /service-?account|access-?tokens?\.json|\/gcloud\/|\/[\w.-]*credentials?\b|\/[\w.-]*secrets?(?:_token)?(?:\.\w+)?$|private-key|\/token\.json$|\.ppk$|\/\.(?:ssh|aws|kube|docker|azure|config|m2|boto|npmrc|pypirc|netrc|pgpass|htpasswd|my\.cnf|s3cfg|msmtprc|esmtprc|composer-auth|circleci\/ssh)|\/_netrc|authorized_keys|known_hosts|\/id_(?:rsa|dsa|ecdsa|ed25519)|\.(?:pem|key|pfx|p12)$/],
  ['source', /\/(?:cvs|_darcs)\/|\/\.(?:git|svn|hg|bzr|vscode|idea|github|gitlab-ci|ds_store)|\/(?:package(?:-lock)?|composer)\.(?:json|lock)$|\/asset-manifest\.json$|\.map$/],
  ['backup', /\.(?:sql|bak|old|zip|tar|gz|tgz|rar|7z|dump|sqlite3?|db|backup|swp)$/],
  ['config', /\/[\w.-]*\.env(?:[._-]?\w+)*(?:$|\/)|\/env(?:-config)?(?:\.\w+){0,3}$|\/wp-config|\/(?:runtime-|app)?config(?:uration)?(?:\.\w+){1,3}$|\/[\w.-]{0,40}[._-]?config(?:uration)?\.(?:json|js|ts|ya?ml|properties|txt)$|\/config\/[\w.-]+\.(?:ya?ml|json|php|js|ini|toml)$|_history$|\/databases?\.(?:ya?ml|php|json)$|\/appsettings|\/launchsettings|\/web\.config|\/settings\.(?:json|xml|py|php)$|\/application(?:-\w+)?\.(?:properties|ya?ml)$|\/(?:parameters|values)\.ya?ml$|\/docker-compose|\/dockerrun|\/local\.xml$|firebase|google-services|aws-exports|amplifyconfiguration|terraform|\.tf(?:state|vars)$|\/keycloak\.json$|ftpconfig|\/s?ftp-?(?:config|sync)|\/proc\/self\//],
  ['wordpress', /\/wp-(?:admin|content|includes|json|login)|\/wordpress(?:\/|$)|\/xmlrpc\.php$|wlwmanifest/],
  ['vpn', /\/\+cscoe?t?\+|\/remote\/(?:login|info|fgt)|\/dana-(?:na|ws)|\/global-protect|\/ssl-?vpn|\/sonicui\/|\/sonicos\/|\/logon\/logonpoint|\/my\.policy$/],
  ['mail', /\/(?:owa|ecp|autodiscover|mapi|ews)(?:\/|$)|\/_layouts\/|\/_vti_|\/wsman$|\/zimbra/],
  ['router', /\/boaform|\/hnap1|\/gponform|\/cgi-bin\/|\/goform|\/setup\.cgi$|\/isapi\/|\/onvif|\/webpages\/login|\/device\.rsp$/],
  ['ai', /\/(?:mcp|sse)\/?$|\/v1\/(?:models|chat|completions|messages)|\/api\/(?:tags|generate|chat)$|\/ollama|\/langflow/],
  ['dev', /\/@(?:vite|fs|id|react-refresh)|\/__(?:vite|webpack)|\/_next\/|\/_ignition/],
  ['debug', /phpinfo|\/info\.php$|\/_profiler|\/actuator|\/server-(?:status|info)$|\/telescope|\/metrics$|\/trace\.axd$|\/elmah\.axd$|\/debug(?:\/|$)/],
  ['apiDocs', /swagger|openapi|api-docs|\/graphi?ql|\/redoc/],
  ['api', /\/api(?:\/|$)/],
  ['login', /\/(?:admin|administrator|login|signin|manager|console|dashboard|portal|phpmyadmin|pma|cpanel|whm)(?:[/._-]|$)/],
  ['program', /\/[\w.-]{1,64}\.(?:php\d?|phtml|aspx?|jsp)$/],
];

// Named for what the file holds, whichever product it was left behind by.
const FILES = new Set(['keys', 'source', 'backup', 'config', 'apiDocs', 'hub']);

const AIMS = ['hub', ...RULES.map(([id]) => id)];

/**
 * @param {string} path without the query string
 * @param {number} status what this Hub answered
 * @returns {string|null} one of AIMS
 */
function aimOf(path, status) {
  // This Hub answers 404 for an API it does not have, so any other refusal
  // means the visitor knew the name of a real one.
  if (status !== 404 && status !== 405 && /\/api\/[\w/-]+$/.test(path)) return 'hub';
  const lower = path.toLowerCase();
  const rule = RULES.find(([, pattern]) => pattern.test(lower));
  return rule ? rule[0] : null;
}

/**
 * The product and vulnerabilities an address is known for, or null. The same
 * address is not proof of an attack: what tells may be in the query string or
 * the body, which are not kept.
 *
 * `entrance` means the address only shows whether the product is there.
 *
 * @param {string} path without the query string
 * @param {string|null} aim what aimOf() said
 * @returns {{product: string, cves: string[], entrance: boolean}|null}
 */
function vulnerabilityOf(path, aim) {
  if (FILES.has(aim)) return null;
  const known = path.replace(/\/{2,}/g, '/').toLowerCase();
  if (!Object.hasOwn(PROBE_CVES, known)) return null;
  const [product, cves, entrance] = PROBE_CVES[known];
  return { product, cves, entrance: entrance === 1 };
}

module.exports = { aimOf, vulnerabilityOf, AIMS };
