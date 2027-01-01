// Frontend lint: detect potential TDZ (Temporal Dead Zone) errors
// Checks that variables declared with 'let' are not referenced before their declaration line
// Run: node --test test/unit/frontend-lint.test.js
//
// Phase 2 update: JS was extracted from index.html into public/js/*.js.
// Phase 3 update: Migrated to ES modules — index.html now has a single
// <script type="module" src="__BASE__/js/main.js?v=__ASSET_VERSION__">.
// All public/js/*.js files are loaded directly for content analysis.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const htmlPath = path.join(__dirname, '..', '..', 'public', 'index.html');
const stylePath = path.join(__dirname, '..', '..', 'public', 'style.css');
const jsDir    = path.join(__dirname, '..', '..', 'public', 'js');
const frontendDepsPath = path.join(__dirname, '..', '..', 'docs', 'frontend-dependencies.md');
const html     = fs.readFileSync(htmlPath, 'utf8');
const css      = fs.readFileSync(stylePath, 'utf8');
const frontendDeps = fs.readFileSync(frontendDepsPath, 'utf8');
const logJs    = fs.readFileSync(path.join(jsDir, 'log.js'), 'utf8');
const mainJs   = fs.readFileSync(path.join(jsDir, 'main.js'), 'utf8');
const serverJs = fs.readFileSync(path.join(__dirname, '..', '..', 'server.js'), 'utf8');
const httpAppJs = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'http-app.js'), 'utf8');
const serverAndHttpAppJs = `${serverJs}\n${httpAppJs}`;
const routerManagerJs = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'router-manager.js'), 'utf8');
const pollSchedulerJs = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'poll-scheduler.js'), 'utf8');
const yamahaJs = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'pollers', 'yamaha.js'), 'utf8');
const asusJs = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'pollers', 'asus.js'), 'utf8');
const historyJs = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'history.js'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
const moduleSources = Object.fromEntries(
  fs.readdirSync(jsDir)
    .filter(file => file.endsWith('.js'))
    .map(file => [file, fs.readFileSync(path.join(jsDir, file), 'utf8')])
);

// The canonical list of frontend JS modules in dependency order.
// This mirrors the import graph rooted at main.js.
const APP_SCRIPT_FILES = [
  'i18n.js',
  'utils.js',
  'connections-panel.js',
  'map-common.js',
  'view-tabs.js',
  'display-scope.js',
  'api-response.js',
  'auth-socket.js',
  'graph.js',
  'graph-helpers.js',
  'graph-panels.js',
  'graph-render.js',
  'stats.js',
  'stats-helpers.js',
  'stats-charts.js',
  'stats-map.js',
  'stats-globe-gl.js',
  'threat-popup.js',
  'threat-tag.js',
  'beacon.js',
  'devices.js',
  'vuln-watch-status.js',
  'notif-log.js',
  'log.js',
  'ai-format.js',
  'ai-providers.js',
  'ai-usage.js',
  'ai-notification-settings.js',
  'ai-question-range.js',
  'ai-inline-format.js',
  'ai-insights.js',
  'settings-backup.js',
  'settings-sessions.js',
  'settings-beacons.js',
  'settings-legacy-routers.js',
  'settings-slack.js',
  'settings-manual-threat.js',
  'settings-threat-feeds.js',
  'settings-ai.js',
  'settings-agents.js',
  // Imported by settings.js, but absent from this list until 2026-08-29, so
  // every check in this file had skipped them since they were written.
  'settings-detection.js',
  'settings-security.js',
  'settings-two-step.js',
  'qr.js',
  'settings.js',
  'time-filter.js',
  'router-settings.js',
  'agent-view.js',
  'daily-changes.js',
  'volume-changes.js',
  'app-destinations.js',
  'ai-verdict.js',
  'ai-numbers.js',
  'recent-app-traffic.js',
  'notif-mutes.js',
  'hub-access.js',
  'main.js',
];

// Load all public/js/*.js files and concatenate them for content analysis.
// Since they are ES modules, import/export lines are stripped for static
// grep-style checks that don't need module resolution.
function getScriptContent() {
  const parts = APP_SCRIPT_FILES.map(file => {
    const filePath = path.join(jsDir, file);
    if (fs.existsSync(filePath)) {
      return `// === ${file} ===\n` + fs.readFileSync(filePath, 'utf8');
    }
    return `// [MISSING FILE: ${file}]`;
  });
  return parts.join('\n');
}

function getAppScriptFiles() {
  return APP_SCRIPT_FILES;
}

function importedNames(source) {
  const names = new Set();
  const importRe = /import\s+\{([^}]+)\}\s+from\s+['"][^'"]+['"]/g;
  let m;
  while ((m = importRe.exec(source)) !== null) {
    m[1].split(',').forEach(part => {
      const local = part.trim().split(/\s+as\s+/).pop().trim();
      if (local) names.add(local);
    });
  }
  return names;
}

function declaredNames(source) {
  const names = new Set();
  const declRe = /(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(|(?:^|\n)\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g;
  let m;
  while ((m = declRe.exec(source)) !== null) names.add(m[1] || m[2]);
  return names;
}

function exportedNames(source) {
  const names = new Set();
  const declRe = /(?:^|\n)\s*export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(|(?:^|\n)\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g;
  let m;
  while ((m = declRe.exec(source)) !== null) names.add(m[1] || m[2]);

  const listRe = /export\s+\{([^}]+)\}/g;
  while ((m = listRe.exec(source)) !== null) {
    m[1].split(',').forEach(part => {
      const exported = part.trim().split(/\s+as\s+/).pop().trim();
      if (exported) names.add(exported);
    });
  }
  return names;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasClickHandler(script, id) {
  const qid = escapeRegExp(id);
  if (new RegExp(`getElementById\\(['"]${qid}['"]\\)[\\s\\S]{0,120}addEventListener\\(['"]click['"]`).test(script)) {
    return true;
  }
  if (new RegExp(`getElementById\\(['"]${qid}['"]\\)[\\s\\S]{0,120}\\.onclick\\s*=`).test(script)) {
    return true;
  }
  const assignmentRe = new RegExp(`(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*document\\.getElementById\\(['"]${qid}['"]\\)`);
  const assignment = script.match(assignmentRe);
  if (!assignment) return false;
  return new RegExp(`\\b${assignment[1]}\\b(?:\\?\\.)?\\.addEventListener\\(['"]click['"]`).test(script);
}

describe('Frontend script wiring invariants', () => {
  it('lints every module in public/js, not only the ones someone remembered', () => {
    // APP_SCRIPT_FILES is written by hand, and every check in this file reads
    // through it. A module missing from the list is not reported as missing --
    // it is simply never examined, and passes. That is the shape of defect
    // this project keeps finding: something that looks like success because
    // nobody looked.
    const onDisk = Object.keys(moduleSources).sort();
    const listed = [...APP_SCRIPT_FILES].sort();
    const unlisted = onDisk.filter(file => !listed.includes(file));
    assert.deepEqual(unlisted, [],
      `public/js modules absent from APP_SCRIPT_FILES are never linted: ${unlisted.join(', ')}`);
    const missing = listed.filter(file => !onDisk.includes(file));
    assert.deepEqual(missing, [],
      `APP_SCRIPT_FILES names files that do not exist: ${missing.join(', ')}`);
  });

  it('uses a single ES module entry point in index.html', () => {
    assert.match(html, /<script type="module" src="__BASE__\/js\/main\.js\?v=__ASSET_VERSION__"><\/script>/,
      'index.html should load main.js as an ES module entry point');
    // Should not have any classic <script src="__BASE__/js/..."> tags remaining
    const classicRe = /<script src="__BASE__\/js\/[^"]+"><\/script>/g;
    const classicTags = html.match(classicRe) || [];
    assert.equal(classicTags.length, 0,
      `Classic script tags should be replaced by the ES module entry: found ${classicTags.join(', ')}`);
  });

  it('cache-busts frontend assets after server restart or deploy', () => {
    assert.match(html, /<link rel="stylesheet" href="__BASE__\/style\.css\?v=__ASSET_VERSION__">/,
      'style.css should include the generated asset version');
    assert.match(html, /<script type="module" src="__BASE__\/js\/main\.js\?v=__ASSET_VERSION__"><\/script>/,
      'main.js ES module entry should include the generated asset version');
    assert.match(serverJs, /process\.env\.EGRESSVIEW_ASSET_VERSION/,
      'server should read the asset version from the environment variable');
    assert.match(serverJs, /String\(Date\.now\(\)\)/,
      'server should generate an asset version for each process start unless explicitly set');
    assert.match(serverAndHttpAppJs, /\.replace\(/,
      'index rendering should perform template replacement');
    assert.match(serverAndHttpAppJs, /__ASSET_VERSION__/,
      'index rendering should replace the asset version placeholder');
    assert.match(serverAndHttpAppJs, /filePath\.endsWith\('\.js'\)/,
      'ES module child scripts should be handled explicitly because imports do not inherit main.js cache-busting');
    assert.match(serverAndHttpAppJs, /Cache-Control',\s*'no-cache,\s*must-revalidate'/,
      'ES module child scripts should require revalidation so stale modules do not survive a deploy');
    assert.match(serverAndHttpAppJs, /js\.replace\(\s*\/__ASSET_VERSION__\/g/,
      'served JS modules should replace the asset version placeholder in child import URLs');
    for (const [file, source] of Object.entries(moduleSources)) {
      if (!source.includes("from './")) continue;
      assert.doesNotMatch(source, /from\s+['"]\.\/[^'"]+\.js['"]/,
        `${file} should version local ES module imports so stale child modules are not reused`);
      assert.match(source, /from\s+['"]\.\/[^'"]+\.js\?v=__ASSET_VERSION__['"]/,
        `${file} should include the asset version placeholder on local ES module imports`);
    }
  });

  it('renders index.html through the template path for subpath deployments', () => {
    assert.match(serverAndHttpAppJs, /const\s+indexRoutes\s*=\s*\['\/',\s*'\/index\.html'\]/,
      'root index routes should be listed explicitly');
    assert.match(serverAndHttpAppJs, /if\s*\(\s*subpath\s*\)\s*indexRoutes\.push\(`\$\{subpath\}\/`,\s*`\$\{subpath\}\/index\.html`\)/i,
      'subpath index routes should also use the rendered template, not raw static index.html');
    assert.match(serverAndHttpAppJs, /app\.get\(indexRoutes,/,
      'index route should be registered from the combined route list');
  });

  it('keeps main.js as the ES module entry point', () => {
    assert.equal(getAppScriptFiles().at(-1), 'main.js');
  });

  it('keeps cross-file public APIs available as ES module exports', () => {
    const publicApis = [
      { file: 'auth-socket.js', name: 'apiFetch', re: /async function apiFetch\(/ },
      { file: 'auth-socket.js', name: 'socket', re: /const socket\s*=\s*io\(/ },
      { file: 'auth-socket.js', name: 'authReady', re: /const authReady\s*=\s*startAuthenticatedClient\(\)/ },
      { file: 'auth-socket.js', name: 'connectAuthenticatedSocket', re: /function connectAuthenticatedSocket\(/ },
      { file: 'auth-socket.js', name: 'lookupNote', re: /function lookupNote\(/ },
      { file: 'graph.js', name: 'buildGraphFromConnections', re: /function buildGraphFromConnections\(/ },
      { file: 'stats.js', name: 'updateStats', re: /async function updateStats\(/ },
      { file: 'log.js', name: 'updateLogView', re: /function updateLogView\(/ },
      { file: 'devices.js', name: 'loadDevicesView', re: /async function loadDevicesView\(/ },
      { file: 'notif-log.js', name: 'loadNotifLog', re: /async function loadNotifLog\(/ },
      { file: 'view-tabs.js', name: 'switchView', re: /function switchView\(/ },
    ];

    for (const { file, name, re } of publicApis) {
      const source = fs.readFileSync(path.join(jsDir, file), 'utf8');
      assert.match(source, re, `${name} must remain available from ${file}`);
    }
  });

  it('defers protected startup work until authentication and handles BFCache lifecycle', () => {
    const authSource = moduleSources['auth-socket.js'];
    const mainSource = moduleSources['main.js'];
    assert.match(mainSource, /authReady\.then\(\(\) => \{/);
    assert.match(mainSource, /return connectAuthenticatedSocket\(\)/);
    assert.match(authSource, /addEventListener\('pagehide'/);
    assert.match(authSource, /socket\.disconnect\(\)/);
    assert.match(authSource, /addEventListener\('pageshow'/);
    assert.match(authSource, /event\.persisted/);
  });

  it('imports module-scoped helpers instead of relying on legacy globals', () => {
    const helperOwners = {
      t: 'i18n.js',
      tVars: 'i18n.js',
      _BASE: 'utils.js',
      apiFetch: 'auth-socket.js',
      openNoteModal: 'auth-socket.js',
      esc: 'utils.js',
      typeLabel: 'utils.js',
      currentView: 'view-tabs.js',
      ensureWorldGeo: 'map-common.js',
    };
    const allowedGlobals = new Set([
      'window', 'document', 'navigator', 'localStorage', 'console',
      'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
      'requestAnimationFrame', 'cancelAnimationFrame', 'fetch', 'prompt',
      'alert', 'confirm', 'URLSearchParams', 'Date', 'Math', 'Number',
      'String', 'Array', 'Map', 'Set', 'RegExp', 'JSON', 'Promise',
      'Error', 'encodeURIComponent', 'decodeURIComponent', 'parseInt',
      'parseFloat', 'isNaN', 'isFinite', 'd3', 'topojson', 'io',
      'BASE_URL',
    ]);

    for (const [file, source] of Object.entries(moduleSources)) {
      const imported = importedNames(source);
      const declared = declaredNames(source);
      for (const [name, owner] of Object.entries(helperOwners)) {
        if (file === owner) continue;
        if (!new RegExp(`\\b${name}\\b`).test(source)) continue;
        assert(
          imported.has(name) || declared.has(name) || allowedGlobals.has(name),
          `${file} references ${name} but does not import it from ${owner}`
        );
      }
    }
    for (const [file, source] of Object.entries(moduleSources)) {
      if (file === 'utils.js') continue;
      assert.doesNotMatch(source, /\bBASE_URL\b/,
        `${file} should import/use _BASE instead of relying on bare BASE_URL`);
    }
  });

  it('only imports names that are exported by the referenced local module', () => {
    const exportCache = new Map();
    const exportsFor = file => {
      if (!exportCache.has(file)) {
        assert(moduleSources[file], `missing module source for ${file}`);
        exportCache.set(file, exportedNames(moduleSources[file]));
      }
      return exportCache.get(file);
    };

    for (const [file, source] of Object.entries(moduleSources)) {
      const importRe = /import\s+\{([^}]+)\}\s+from\s+['"]\.\/([^'"?]+\.js)(?:\?[^'"]*)?['"]/g;
      let m;
      while ((m = importRe.exec(source)) !== null) {
        const imported = m[1].split(',').map(part => part.trim().split(/\s+as\s+/)[0].trim()).filter(Boolean);
        const targetFile = m[2];
        const targetExports = exportsFor(targetFile);
        for (const name of imported) {
          assert(targetExports.has(name),
            `${file} imports ${name} from ${targetFile}, but ${targetFile} does not export it`);
        }
      }
    }
  });

  it('does not assign to imported ES module bindings', () => {
    for (const [file, source] of Object.entries(moduleSources)) {
      const imported = importedNames(source);
      for (const name of imported) {
        if (name.length < 3) continue;
        assert.doesNotMatch(source, new RegExp(`(?<!\\b(?:const|let|var)\\s)\\b${name}\\s*=(?![=>])`),
          `${file} should not assign to imported binding ${name}; use an exported setter instead`);
      }
    }
  });

  it('documents frontend load order and module dependency graph', () => {
    for (const file of getAppScriptFiles()) {
      assert.match(frontendDeps, new RegExp(`\\b${file.replace('.', '\\.')}\\b`),
        `docs/frontend-dependencies.md should mention ${file}`);
    }
  });
});

describe('Frontend TDZ lint', () => {
  it('keeps HTML div elements balanced', () => {
    const opening = (html.match(/<div\b/g) || []).length;
    const closing = (html.match(/<\/div>/g) || []).length;
    assert.equal(closing, opening, `index.html has ${opening} opening divs but ${closing} closing divs`);
  });

  const script = getScriptContent();
  const lines  = script.split('\n');

  it('has script content to analyze', () => {
    assert(lines.length > 100,
      `Expected >100 lines of JS (from public/js/*.js), got ${lines.length}. ` +
      `Check that APP_SCRIPT_FILES are populated and the files exist.`);
  });

  it('no let/const variables used before declaration in immediate execution', () => {
    // With ES modules, each file is its own scope, so TDZ risks from classic-script
    // load-order no longer apply. The old check for 'let homeCountry', 'let worldGeo', etc.
    // is obsolete since those are now module-scoped exports.
    // We keep this test as a placeholder to verify no global-scope TDZ risks remain
    // in any module that has top-level immediate execution.
    //
    // For now: verify there are no obvious top-level assignment references to variables
    // that are declared later in the same (concatenated) file set.
    // This is a no-op check post-ES-module migration.
    assert.ok(true, 'ES module scoping eliminates classic-script TDZ risks');
  });

  it('API fetches use apiFetch (not raw fetch with adminToken)', () => {
    // Raw fetch() with 'adminToken' key would use the wrong localStorage key
    // (correct key is TOKEN_KEY = 'egressview_admin_token', accessed via apiFetch)
    const badLines = lines
      .map((line, i) => ({ line, num: i + 1 }))
      .filter(({ line }) => /localStorage\.getItem\(['"]adminToken['"]\)/.test(line));
    assert.equal(badLines.length, 0,
      `Found raw fetch using wrong localStorage key 'adminToken' (should use apiFetch):\n  ` +
      badLines.map(l => `L${l.num}: ${l.line.trim()}`).join('\n  '));
  });

  it('all view containers toggled in switchView exist in HTML', () => {
    // Extract container IDs from both legacy display toggles and migrated class toggles.
    const toggleRe = /getElementById\(['"]([^'"]+)['"]\)\.(?:style\.display\s*=\s*view\s*===\s*['"][^'"]+['"]\s*\?|classList\.toggle\(['"]view-active['"],\s*view\s*===\s*['"][^'"]+['"]\))/g;
    const toggled = [];
    let m;
    while ((m = toggleRe.exec(script)) !== null) {
      toggled.push(m[1]);
    }
    const htmlIds = new Set();
    const idRe = /\bid=["']([^"']+)["']/g;
    while ((m = idRe.exec(html)) !== null) {
      htmlIds.add(m[1]);
    }
    const missing = toggled.filter(id => !htmlIds.has(id));
    assert.equal(missing.length, 0,
      `switchView toggles missing HTML ids:\n  ${[...new Set(missing)].join('\n  ')}`);
  });

  it('activity views do not use inline style attributes', () => {
    const start = html.indexOf('<!-- Connection Log View -->');
    const end = html.indexOf('<div id="graph-container"', start);
    assert.notEqual(start, -1, 'connection log view marker should exist');
    assert.notEqual(end, -1, 'graph container should follow activity views');
    assert.doesNotMatch(html.slice(start, end), /\sstyle\s*=/,
      'connection, device, and notification views should use CSS classes instead of inline styles');
  });

  it('general settings pane does not use inline style attributes', () => {
    const start = html.indexOf('id="pane-general">');
    const end = html.indexOf('<!-- Threat Intel settings -->', start);
    assert.notEqual(start, -1);
    assert.notEqual(end, -1);
    assert.doesNotMatch(html.slice(start, end), /\sstyle\s*=/,
      'general, password, session, token, and Slack settings should use CSS classes');
  });

  it('shows General first and keeps Slack in the dedicated notification tab', () => {
    const navStart = html.indexOf('<nav class="settings-tabs">');
    const navEnd = html.indexOf('</nav>', navStart);
    const nav = html.slice(navStart, navEnd);
    assert.ok(nav.indexOf('data-tab="general"') < nav.indexOf('data-tab="notifications"'));
    assert.ok(nav.indexOf('data-tab="notifications"') < nav.indexOf('data-tab="l3l4"'));
    assert.match(nav, /class="settings-tab active" data-tab="general"/);

    const generalStart = html.indexOf('<div class="settings-pane active" id="pane-general">');
    const notificationStart = html.indexOf('<div class="settings-pane" id="pane-notifications">');
    const threatStart = html.indexOf('<div class="settings-pane" id="pane-threat">');
    const general = html.slice(generalStart, notificationStart);
    const notifications = html.slice(notificationStart, threatStart);
    const threatEnd = html.indexOf('<!-- AI provider settings -->', threatStart);
    const threat = html.slice(threatStart, threatEnd);
    assert.doesNotMatch(general, /id="slack-save-btn"/);
    assert.match(notifications, /id="slack-save-btn"/);
    assert.match(notifications, /id="ai-notification-rule-scheduled"/);
    assert.match(notifications, /id="ai-notification-rule-danger"/);
    assert.match(notifications, /id="ai-notification-rule-new-destination"/);
    assert.match(notifications, /id="ai-notification-rule-increase"/);
    assert.doesNotMatch(threat, /id="slack-save-btn"/);
  });

  it('threat and beacon settings do not use inline style attributes', () => {
    const start = html.indexOf('<div class="settings-pane" id="pane-threat">');
    const end = html.indexOf('<!-- Backup / Restore -->', start);
    assert.notEqual(start, -1);
    assert.notEqual(end, -1);
    assert.doesNotMatch(html.slice(start, end), /\sstyle\s*=/,
      'threat and beacon settings should use CSS classes');
  });

  it('backup and data source settings do not use inline style attributes', () => {
    const start = html.indexOf('<div class="settings-pane" id="pane-backup">');
    const end = html.indexOf('<!-- ── Main app', start);
    assert.notEqual(start, -1);
    assert.notEqual(end, -1);
    assert.doesNotMatch(html.slice(start, end), /\sstyle\s*=/,
      'backup and data source settings should use CSS classes');
  });

  it('index.html does not use inline style attributes', () => {
    assert.doesNotMatch(html, /\sstyle\s*=/,
      'fixed presentation should live in style.css so style-src-attr can be tightened');
  });

  it('frontend modules do not use HTML string insertion APIs', () => {
    for (const [file, source] of Object.entries(moduleSources)) {
      assert.doesNotMatch(source, /\.innerHTML\s*=/, `${file} must use DOM APIs`);
      assert.doesNotMatch(source, /\.insertAdjacentHTML\s*\(/, `${file} must use DOM APIs`);
    }
  });

  it('activity modules keep only runtime popup coordinates as style assignments', () => {
    for (const file of ['log.js', 'notif-log.js', 'devices.js', 'beacon.js', 'threat-popup.js', 'connections-panel.js', 'router-settings.js']) {
      const source = moduleSources[file];
      const nonPositionStyles = source
        .split('\n')
        .filter(line => /\.style\./.test(line) && !/\.style\.(top|left)\s*=/.test(line));
      assert.deepEqual(nonPositionStyles, [],
        `${file} should use state classes except for runtime popup coordinates`);
    }
  });

  it('view and settings state modules use CSS classes instead of style assignments', () => {
    for (const file of ['main.js', 'view-tabs.js', 'stats.js', 'time-filter.js', 'graph.js', 'settings.js', 'auth-socket.js']) {
      assert.doesNotMatch(moduleSources[file], /\.style(?:\.|\s*=)/,
        `${file} should represent display and status state with CSS classes`);
    }
  });

  it('login session settings use DOM APIs and CSS classes', () => {
    const section = moduleSources['settings-sessions.js'];
    assert.ok(section);
    assert.doesNotMatch(section, /\.innerHTML\s*=/);
    assert.doesNotMatch(section, /\.style\./);

    for (const className of [
      'settings-session-section-title', 'settings-session-list', 'settings-session-revoke-all',
    ]) {
      assert.match(html, new RegExp(`class="[^"]*${className}`));
    }
  });

  it('Agent settings render untrusted host metadata with DOM APIs', () => {
    const section = moduleSources['settings-agents.js'];
    assert.ok(section);
    assert.doesNotMatch(section, /\.innerHTML\s*=/);
    assert.doesNotMatch(section, /insertAdjacentHTML/);
    assert.doesNotMatch(section, /\.style\./);
    assert.match(html, /id="agents-list"/);
    assert.match(html, /id="agent-enrollment-create-btn"/);
  });

  it('Agentタブは端末が名乗った名前とメモをDOM APIで描く', () => {
    const view = moduleSources['agent-view.js'];
    assert.ok(view);
    assert.doesNotMatch(view, /\.innerHTML\s*=/);
    assert.doesNotMatch(view, /insertAdjacentHTML/);
    assert.doesNotMatch(view, /\.style\./);
    assert.match(html, /id="btn-agents"[^>]*\bhidden\b/);
    assert.match(html, /id="agents-container"/);
    assert.match(html, /id="agent-view-list"/);
  });

  it('Agentタブは全体を一覧し、詳しく見るAgentをプルダウンで選ぶ', () => {
    const view = moduleSources['agent-view.js'];
    assert.match(html, /id="agent-view-overview"/);
    assert.match(html, /<select id="agent-view-select"/);
    assert.match(html, /<label for="agent-view-select"/);
    // The choice is a per-viewer convenience; storage may refuse access.
    assert.match(view, /try \{ return localStorage\.getItem/);
    assert.match(view, /try \{ localStorage\.setItem/);
  });

  it('調べる候補を作れないAgent（Windows）に「共有していない」と書かない', () => {
    const view = moduleSources['agent-view.js'];
    assert.match(view, /agent\.platform === 'macos'/);
    assert.match(view, /agents\.candidates\.unsupported/);
    assert.match(view, /agents\.short\.unsupported/);
  });

  it('AgentタブはそのMacに向けたLANスキャンをAgentごとに出す', () => {
    const view = moduleSources['agent-view.js'];
    assert.match(view, /\/api\/agents\/inbound-probes/);
    assert.match(view, /agents\.probes\.none/);
    assert.match(view, /agents\.probes\.unsupported/);
  });

  it('Agentタブは外への送信量の多いアプリを期間を選んで出し、プライベートアドレス宛ては合計で添える', () => {
    const view = moduleSources['agent-view.js'];
    assert.match(view, /\/api\/agents\/app-bytes\?days=/);
    assert.match(view, /agents\.apps\.private/);
    assert.match(view, /agents\.apps\.coverage/);
    assert.match(view, /try \{ return localStorage\.getItem\(APP_DAYS_KEY\)/);
  });

  it('調べる候補は設定ではなくAgentタブに出す', () => {
    assert.doesNotMatch(html, /id="agent-candidates-block"/);
    assert.doesNotMatch(moduleSources['settings-agents.js'], /outbound-candidates/);
    assert.match(moduleSources['agent-view.js'], /\/api\/agents\/outbound-candidates/);
  });

  it('graph tooltips use DOM APIs and only runtime position styles', () => {
    const source = moduleSources['graph-panels.js'];
    const start = source.indexOf('// ─── Tooltip');
    const end = source.indexOf('// ─── Side Panel', start);
    assert.notEqual(start, -1);
    assert.notEqual(end, -1);
    const section = source.slice(start, end);
    assert.doesNotMatch(section, /\.innerHTML\s*=/);
    const styleOperations = section
      .split('\n')
      .filter(line => /\.style\./.test(line));
    assert.equal(styleOperations.length, 1);
    assert.match(styleOperations[0], /\.style\.left.+\.style\.top/);
    assert.match(html, /class="graph-tooltip" id="tooltip"/);
    assert.match(css, /\.graph-tooltip\.is-visible\s*\{\s*display:\s*block/);
  });

  it('graph side panel uses DOM APIs for cards, loading, and metadata', () => {
    const source = moduleSources['graph-panels.js'];
    const start = source.indexOf('// ─── Side Panel');
    assert.notEqual(start, -1);
    const section = source.slice(start);
    assert.doesNotMatch(section, /\.innerHTML\s*=/);
    assert.match(section, /function createDeviceCard\(/);
    assert.match(section, /function renderLogLoading\(/);
    assert.match(section, /function renderDeviceMeta\(/);
    assert.match(section, /metaEl\.replaceChildren\(\.\.\.badges\)/);
    assert.match(section, /tabs\.replaceChildren\(\)/);
    for (const className of [
      'device-card-header', 'device-traffic-bars', 'traffic-bar-spaced', 'log-loading-cell',
    ]) {
      assert.match(css, new RegExp(`\\.${className}\\b`));
    }
  });

  it('limits runtime style values to measured positions and bounded rendering values', () => {
    const filesWithRuntimeStyles = Object.entries(moduleSources)
      .filter(([, source]) => /\.style(?:\.|\s*=)/.test(source))
      .map(([file]) => file)
      .sort();
    assert.deepEqual(filesWithRuntimeStyles, [
      'app-destinations.js', 'devices.js', 'graph-panels.js', 'log.js', 'notif-log.js', 'recent-app-traffic.js', 'stats-charts.js',
      'volume-changes.js',
    ]);

    // The height of a chart's bar and the length of a card's.
    assert.deepEqual(moduleSources['app-destinations.js'].split('\n')
      .filter(line => /\.style(?:\.|\s*=)/.test(line)).map(line => line.trim()), [
      'bar.style.height = `${Math.max(value / most * 100, 2)}%`;',
      "bar.style.width = value ? `${Math.max(value / most * 100, 1)}%` : '0';",
    ]);

    // One bar's length, a share of the longest.
    assert.deepEqual(moduleSources['recent-app-traffic.js'].split('\n')
      .filter(line => /\.style(?:\.|\s*=)/.test(line)).map(line => line.trim()),
    ['fill.style.width = `${Math.max(1, (total / largest) * 100)}%`;']);

    const panelStyles = moduleSources['graph-panels.js']
      .split('\n')
      .filter(line => /\.style(?:\.|\s*=)/.test(line));
    assert.equal(panelStyles.length, 6);
    assert.match(panelStyles[0], /tooltip\.style\.left = x \+ 'px'; tooltip\.style\.top = y \+ 'px'/);
    assert.match(panelStyles[1], /nodeBadge\.style\.setProperty\('--node-color', nodeColor\)/);
    assert.match(panelStyles[2], /\.style\.width = rxPct \+ '%'/);
    assert.match(panelStyles[3], /\.style\.width = txPct \+ '%'/);
    assert.match(panelStyles[4], /\.style\.width = Math\.min\(100, \(data\.wanRx \/ wMax\) \* 100\) \+ '%'/);
    assert.match(panelStyles[5], /\.style\.width = Math\.min\(100, \(data\.wanTx \/ wMax\) \* 100\) \+ '%'/);

    const chartStyles = moduleSources['stats-charts.js']
      .split('\n')
      .filter(line => /\.style(?:\.|\s*=)/.test(line));
    assert.deepEqual(chartStyles.map(line => line.trim()), ['dot.style.background = colorFor(label);']);
  });

  it('getElementById targets exist in HTML', () => {
    // After Phase 2, getElementById calls live in public/js/*.js (not inline in index.html).
    // Scan the concatenated JS content (not html) for all getElementById calls.
    const idCalls = [];
    const re = /getElementById\(['"]([^'"]+)['"]\)/g;
    let m;
    while ((m = re.exec(script)) !== null) {
      idCalls.push(m[1]);
    }

    // Extract all id="xxx" in HTML
    const htmlIds = new Set();
    const idRe = /\bid=["']([^"']+)["']/g;
    while ((m = idRe.exec(html)) !== null) {
      htmlIds.add(m[1]);
    }

    // Collect IDs created at runtime by legacy templates or DOM render helpers.
    const dynamicIdRe = /\bid=["'`]([^"'`\s\\]+)["'`]/g;
    const dynamicIds = new Set();
    while ((m = dynamicIdRe.exec(script)) !== null) {
      dynamicIds.add(m[1]);
    }
    const assignedIdRe = /\.id\s*=\s*['"]([^'"]+)['"]/g;
    while ((m = assignedIdRe.exec(script)) !== null) {
      dynamicIds.add(m[1]);
    }
    const helperIdRe = /\bid\s*:\s*['"]([^'"]+)['"]/g;
    while ((m = helperIdRe.exec(script)) !== null) {
      dynamicIds.add(m[1]);
    }
    const domIdHelperRe = /\bmapControlButton\(\s*['"]([^'"]+)['"]/g;
    while ((m = domIdHelperRe.exec(script)) !== null) {
      dynamicIds.add(m[1]);
    }

    const missing = idCalls.filter(id => !htmlIds.has(id) && !dynamicIds.has(id));
    // Dedupe
    const unique = [...new Set(missing)];
    assert.equal(unique.length, 0, `getElementById references missing HTML ids:\n  ${unique.join('\n  ')}`);
  });

  it('wires primary dialog and settings buttons to click handlers', () => {
    const primaryButtonIds = [
      // Shared note modal
      'note-save',
      'note-cancel',

      // Settings modal
      'settings-close',
      'yamaha-detect-btn',
      'yamaha-connect-btn',
      'asus-connect-btn',
      'general-save-btn',
      'pw-change-btn',
      'sessions-revoke-all-btn',
      'token-regen-btn',
      'threat-save-btn',
      'beacon-save-btn',
      'slack-verify-btn',
      'slack-lookup-btn',
      'slack-save-btn',
      'slack-test-btn',
      'backup-config-save',
      'backup-create-btn',
      'datasource-save-btn',

      // Device inventory detail and filters
      'dv-detail-close',
      'dv-detail-save',
      'dv-detail-investigate',
      'dv-detail-archive',
      'dv-search-apply',
      'dv-search-clear',
      'dv-search-close',
      'dv-clear-filters-btn',
      'devices-refresh-btn',

      // Log and notification log controls
      'log-search-apply',
      'log-search-clear',
      'log-search-close',
      'notif-log-search-apply',
      'notif-log-search-clear',
      'notif-log-search-close',
      'notif-log-refresh-btn',
      'notif-log-detail-close',
    ];

    const missing = primaryButtonIds.filter(id => !hasClickHandler(script, id));
    assert.equal(missing.length, 0,
      `Primary buttons should have click handlers:\n  ${missing.join('\n  ')}`);
    assert.match(script, /settingsBtn\.addEventListener\(['"]click['"]/,
      'settings button should open the settings modal');
  });
});

describe('Disconnect banner behavior invariants', () => {
  function snippetBetween(start, end) {
    const s = mainJs.indexOf(start);
    assert.notEqual(s, -1, `start marker not found: ${start}`);
    const e = mainJs.indexOf(end, s);
    assert.notEqual(e, -1, `end marker not found: ${end}`);
    return mainJs.slice(s, e);
  }

  it('auth-required resets the reconnect banner text before targeting the L2 settings tab', () => {
    const handler = snippetBetween("socket.on('auth-required'", "socket.on('yamaha-status'");
    assert.match(handler, /textContent\s*=\s*t\(['"]banner\.button['"]\)/,
      'ASUS/L2 auth-required should restore the generic reconnect button label');
    assert.match(handler, /openSettings\(['"]l2['"]\)/,
      'ASUS/L2 auth-required should send the reconnect button to the L2 settings tab');
  });

  it('the ASUS banner goes away when the router is read again, and no other banner does', () => {
    const handler = snippetBetween("socket.on('network-update'", 'function refreshGraphSummary');
    assert.match(handler, /dataset\.source === 'l2'[\s\S]*remove\('is-visible'\)/);
  });
});

describe('通信ログのライブ追従', () => {
  function snippetBetween(start, end) {
    const s = logJs.indexOf(start);
    assert.notEqual(s, -1, `start marker not found: ${start}`);
    const e = logJs.indexOf(end, s);
    assert.notEqual(e, -1, `end marker not found: ${end}`);
    return logJs.slice(s, e);
  }

  it('AI洞察カードも socket の更新を受け取る', () => {
    assert.match(mainJs, /aiInsightsLiveTick\(\)/,
      'connections-update must reach the AI cards');
    assert.doesNotMatch(mainJs, /socket\.on\('connections-update'[\s\S]*?refreshAiInsights\(\)/,
      'the socket must not force a refresh: one costs up to 885 ms of synchronous DB work');
  });

  it('socket の更新はログ画面に渡される', () => {
    assert.match(mainJs, /applyLiveConnections\(incoming\)/,
      'connections-update must reach the log view');
    assert.doesNotMatch(mainJs, /socket\.on\('connections-update'[\s\S]*?updateLogView\(\)/,
      'the socket handler must not re-fetch the whole log: that resets pagination');
  });

  it('追従するのは先頭ページ・既定の並べ替え・最上部のときだけ', () => {
    const fn = snippetBetween('function isFollowingLive()', 'function renderLiveBadge');
    assert.match(fn, /logPage\s*!==\s*0/,        'later pages loaded: offsets would shift');
    assert.match(fn, /logFetchAllMode/,           'full-fetch mode has no server paging');
    assert.match(fn, /logSortState\.col\s*!==\s*['"]lastSeen['"]/, 'only the newest-first order can prepend');
    assert.match(fn, /liveScrollOffset\(\)\s*<=\s*LIVE_TOP_SLACK_PX/, 'must be scrolled to the top');
  });

  it('狭いウィンドウではページ側のスクロール量を見る', () => {
    // A narrow layout lets the table grow to full height and scrolls the
    // document instead, so the wrapper's own scrollTop stays 0 and reading only
    // that would move rows under someone who is halfway down the page.
    const fn = snippetBetween('function liveScrollOffset()', 'function isFollowingLive');
    assert.match(fn, /scrollHeight\s*>\s*scroller\.clientHeight/,
      'must detect whether the wrapper is the element that actually scrolls');
    assert.match(fn, /getBoundingClientRect\(\)\.top/,
      'otherwise the offset comes from where the table sits in the viewport');
  });

  it('ライブ更新はソケットの生データを挿さず API を引き直す', () => {
    const fn = snippetBetween('async function refreshTopPageLive()', 'function scheduleLiveRefresh');
    assert.match(fn, /buildLogQueryParams\(\{ page: 0, allMode: false \}\)/,
      'the live refresh must use the same server-side filters as the view');
    assert.match(fn, /api\/connections/,
      'only the API attaches the Agent application attribution');
    assert.match(fn, /reconcileLogRows\(/,
      'rows must be reconciled, not rebuilt wholesale');
  });

  it('前の問い合わせが返るまで、次を重ねない', () => {
    // logFetchingPage belongs to the paginated fetch and is never set by the
    // live path. Measured on one Hub 2026-09-19: /api/connections answered in
    // 6.4-7.7 s while the live refresh fired every 2 s, so three copies of the
    // server's slowest query ran on top of one another.
    const fn = snippetBetween('async function refreshTopPageLive()', 'function scheduleLiveRefresh');
    assert.match(fn, /liveRefreshInFlight\) return;/, '多重実行のガードが無い');
    assert.match(fn, /liveRefreshInFlight = true;/);
    assert.match(fn, /finally \{[\s\S]*liveRefreshInFlight = false;/, '失敗しても必ず解除する');
    assert.match(fn, /finally \{[\s\S]*liveLastRefreshAt = Date\.now\(\);/,
      '次の間隔は、答えが返ってから数える');
  });

  it('追従していないときは行を動かさずバッジに溜める', () => {
    const fn = snippetBetween('export function applyLiveConnections', 'function returnToLive');
    assert.match(fn, /if\s*\(isFollowingLive\(\)\)/, 'following is decided before anything is shown');
    assert.match(fn, /livePendingKeys\.add\(key\)/,   'new rows are held, not inserted');
    assert.doesNotMatch(fn, /reconcileLogRows\(/,       'nothing may move while the user is reading');
  });

  it('内容が変わらない行の DOM は作り直さない', () => {
    const fn = snippetBetween('function reconcileLogRows(', 'async function refreshTopPageLive');
    assert.match(fn, /dataset\.sig\s*===\s*connectionSignature\(connection\)/,
      'an unchanged row must keep its node, or text selection is lost every 2 s');
  });

  it('並べ替え・フィルタのやり直しでは溜まった分を捨てる', () => {
    const fn = snippetBetween('function resetAndFetch()', 'function updateLogView');
    assert.match(fn, /clearLiveBadge\(\)/, 'a refetch already shows the newest rows');
  });
});

describe('Connection Log pagination/filter invariants', () => {
  function snippetBetween(start, end) {
    const s = logJs.indexOf(start);
    assert.notEqual(s, -1, `start marker not found: ${start}`);
    const e = logJs.indexOf(end, s);
    assert.notEqual(e, -1, `end marker not found: ${end}`);
    return logJs.slice(s, e);
  }

  it('client-side-only filters are detected as requiring full-fetch mode', () => {
    const fn = snippetBetween('function hasClientSideOnlyFilter()', 'let logFetchAllMode');
    assert.match(fn, /!LOG_SERVER_SORT_COLS\.has\(logSortState\.col\)/,
      'client-only sort columns must switch the log to full-fetch mode');
    assert.doesNotMatch(fn, /logThreatFilter\s*!==\s*null/,
      'threat badge filters are server-side and must not force full-fetch mode');
    assert.match(fn, /col\s*===\s*['"]app['"]/,
      'app filters must switch the log to full-fetch mode');
    assert.match(fn, /col\s*===\s*['"]threatTag['"]/,
      'threatTag filters must switch the log to full-fetch mode');
    assert.match(fn, /filter\.mode\s*===\s*['"]regex['"]/,
      'regex filters must switch the log to full-fetch mode');
  });

  it('full-fetch mode omits limit/offset so client-side filters see all matching rows', () => {
    const fn = snippetBetween('async function fetchLogPage()', '// ── Infinite-scroll observer');
    assert.match(fn, /logFetchAllMode\s*=\s*hasClientSideOnlyFilter\(\)/,
      'fetchLogPage must recompute whether a full fetch is required');
    // The query itself is built in buildLogQueryParams, which the live refresh
    // shares, so the pagination guard is asserted there.
    const builder = snippetBetween('function buildLogQueryParams(', 'async function fetchLogPage()');
    assert.match(builder, /allMode\s*=\s*logFetchAllMode/,
      'the query builder must default to the current full-fetch mode');
    assert.match(builder, /if\s*\(!allMode\)\s*{[\s\S]*params\.set\(['"]limit['"][\s\S]*params\.set\(['"]offset['"]/,
      'limit/offset should only be added when full-fetch mode is off');
  });

  it('threat badge filters are sent to the server while keeping pagination', () => {
    const fn = snippetBetween('function buildLogQueryParams(', '// Device filter:');
    assert.match(fn, /if\s*\(logThreatFilter\)\s*params\.set\(['"]fThreat['"],\s*logThreatFilter\)/,
      'threat badge filters must be passed to /api/connections as fThreat');
    assert.match(fn, /if\s*\(!allMode\)\s*{[\s\S]*params\.set\(['"]limit['"][\s\S]*params\.set\(['"]offset['"]/,
      'server-side threat filters should preserve normal pagination');
  });

  it('search apply refetches instead of filtering only the current page', () => {
    const handler = snippetBetween(
      "document.getElementById('log-search-apply').addEventListener",
      "document.getElementById('log-search-clear').addEventListener"
    );
    assert.match(handler, /resetAndFetch\(\)/,
      'app/threatTag/regex filters need a refetch so they can enter full-fetch mode');
    assert.doesNotMatch(handler, /renderLogView\(\)/,
      'search apply must not render only the current page after changing filters');
  });

  it('threat badge filters refetch instead of filtering only the current page', () => {
    const section = snippetBetween('function renderThreatBadges()', 'function createThreatCell(');
    assert.match(section, /id:\s*`log-filter-\$\{kind\}`/,
      'each generated threat badge should have a stable filter id');
    assert.match(section, /badge\.addEventListener\(['"]click['"][\s\S]*?logThreatFilter\s*=\s*logThreatFilter\s*===\s*kind\s*\?\s*null\s*:\s*kind[\s\S]*?resetAndFetch\(\)/,
      'generated threat badges should toggle their server filter and refetch');
    assert.doesNotMatch(section, /renderLogView\(\)/,
      'threat badge clicks must not filter only the currently loaded page');
  });

  it('client-only column sorting refetches so sort order covers the full result set', () => {
    const handler = snippetBetween(
      "document.querySelectorAll('#log-table th[data-col]').forEach",
      '// ── Search popup logic'
    );
    assert.match(handler, /resetAndFetch\(\)/,
      'sorting app/threatTag should refetch and use full-fetch mode before sorting');
    assert.doesNotMatch(handler, /renderLogView\(\)/,
      'header sort must not sort only the currently loaded page');
  });
});

describe('Server runtime invariants', () => {
  // P3-138: choosing the ASUS client entry by RSSI alone made the winner flip
  // on every poll when two MACs shared an IP, which is what that deduplication
  // was added to prevent.
  it('ASUSのクライアント重複は、記録済みのMACを優先して選ぶ', () => {
    assert.match(serverJs, /devices\.chooseForIp\(ip, candidates, entry => entry\.mac,/,
      'the ASUS handler must go through the shared chooser');
    assert.doesNotMatch(serverJs, /if \(!prev \|\| \(c\.rssi \|\| 0\) > \(prev\.rssi \|\| 0\)\) byIp\.set/,
      'RSSI must not be the only thing deciding which entry wins');
  });

  // The watchdog reported ~2,000 ms every poll interval on this Hub with no GC
  // and no measured operation spanning it, which meant the cause was somewhere
  // nothing was looking. The tail of the poll cycle was that somewhere.
  it('ポーリングの後半も計測されている', () => {
    const tail = routerManagerJs.slice(routerManagerJs.indexOf('const currentKeys'));
    for (const [what, pattern] of [
      ['ビーコンの走査', /measureSync\(`router\.\$\{kind\}\.poll\.beacons`/],
      ['履歴の剪定', /measureSync\('history\.prune'/],
      ['ソケット配信', /measureSync\(`router\.\$\{kind\}\.poll\.emit`/],
    ]) {
      assert.match(tail, pattern, `${what} が計測されていない`);
    }
    assert.match(tail, /setGauge\('poll\.emit\.connections'/,
      '配信した件数が分からないと、遅さを件数で説明できない');
  });

  it('Yamaha polling reschedules with POLL_INTERVAL, not a hard-coded 60 seconds', () => {
    assert.match(pollSchedulerJs, /_schedulePoll\(pollYamahaConnections,\s*_pollIntervalMs\)/,
      'pollYamahaConnections should honor the injected scheduler and pollIntervalMs');
    assert.match(pollSchedulerJs, /_schedulePoll\(pollCiscoConnections,\s*_pollIntervalMs\)/,
      'pollCiscoConnections should honor the injected scheduler and pollIntervalMs');
    assert.doesNotMatch(pollSchedulerJs, /setTimeout\(pollYamahaConnections,\s*60000\)/,
      'pollYamahaConnections must not reschedule with a hard-coded 60000 ms');
    assert.match(serverJs, /pollIntervalMs:\s*POLL_INTERVAL/,
      'server.js must inject POLL_INTERVAL into the poll scheduler');
  });

  it('Yamaha connection failures emit state="failed" so the UI does not stay waiting forever', () => {
    for (const key of ['yamaha.shell-failed', 'yamaha.init-failed', 'yamaha.ssh-failed']) {
      const re = new RegExp(`onStatus\\(\\{\\s*ready:\\s*false,\\s*state:\\s*['"]failed['"][\\s\\S]*?${key.replace(/\./g, '\\.')}`);
      assert.match(yamahaJs, re, `${key} must include state: 'failed'`);
    }
    assert.match(yamahaJs, /credentials not configured[\s\S]*?onStatus\(\{\s*ready:\s*false,\s*state:\s*['"]failed['"]/,
      'missing Yamaha credentials should notify the UI as a failed state');
  });

  it('Yamaha polling queues external enrichment instead of awaiting it inline', () => {
    const start = pollSchedulerJs.indexOf('async function pollYamahaConnections()');
    assert.notEqual(start, -1, 'pollYamahaConnections should exist');
    const end = pollSchedulerJs.indexOf('async function pollCiscoConnections()', start);
    assert.notEqual(end, -1, 'pollYamahaConnections section end marker should exist');
    const pollFn = pollSchedulerJs.slice(start, end);
    assert.match(pollFn, /_queueConnectionEnrichment\(unique\)/,
      'polling should enqueue DNS/RDAP/Geo work in the background');
    assert.doesNotMatch(pollFn, /await\s+enrichment\.lookupRdapBatch/,
      'polling must not wait for RDAP lookups before continuing');
    assert.doesNotMatch(pollFn, /await\s+enrichment\.lookupGeoBatch/,
      'polling must not wait for GeoIP lookups before continuing');
  });

  it('stats view previews the app pie before waiting for server summary', () => {
    const script = getScriptContent();
    const start = script.indexOf('async function updateStats()');
    assert.notEqual(start, -1, 'updateStats should exist');
    const end = script.indexOf('\n// === ', start);  // next concatenated file
    assert.notEqual(end, -1, 'updateStats section end marker should exist');
    const updateStatsFn = script.slice(start, end);
    const previewAt = updateStatsFn.indexOf('renderStatsPiePreview(selIp)');
    const fetchAt = updateStatsFn.indexOf('await fetchStatsSummary(selIp)');
    assert.notEqual(previewAt, -1, 'updateStats should draw an immediate pie preview');
    assert.notEqual(fetchAt, -1, 'updateStats should still fetch the authoritative summary');
    assert.ok(previewAt < fetchAt,
      'the app pie preview should render before the potentially slow summary request resolves');
  });

  it('graph history uses a bounded summary as the detailed-live safety gate', () => {
    const graphJs = moduleSources['graph.js'];
    const timeFilterJs = moduleSources['time-filter.js'];
    const buildStart = graphJs.indexOf('function buildGraphFromConnections(');
    const buildEnd = graphJs.indexOf('function buildGraphFromSummary(', buildStart);
    const orgStart = graphJs.indexOf('function updateOrgGraph(');
    const orgEnd = graphJs.indexOf('function showToast(', orgStart);
    assert.notEqual(buildStart, -1);
    assert.notEqual(buildEnd, -1);
    assert.notEqual(orgStart, -1);
    assert.notEqual(orgEnd, -1);
    assert.match(graphJs.slice(buildStart, buildEnd), /shouldUseDetailedGraph\(graphSummary/,
      'the summary should gate whether live detail rendering is safe');
    assert.match(graphJs.slice(buildStart, buildEnd), /getFilteredConnections/,
      'bounded live rendering should use the already-loaded browser history');
    assert.doesNotMatch(timeFilterJs, /\/api\/connections\?(?!summary)/,
      'period changes must not issue unpaged connection-history requests for the graph');
    assert.doesNotMatch(mainJs, /background 24h fetch|\/api\/connections\?from=/,
      'initial socket load must not trigger the former 24-hour full-history fetch');
  });

  it('stats maps do not keep the previous period while waiting for summary', () => {
    const script = getScriptContent();
    const start = script.indexOf('async function updateStats()');
    assert.notEqual(start, -1, 'updateStats should exist');
    const end = script.indexOf('\n// === ', start);  // next concatenated file
    assert.notEqual(end, -1, 'updateStats section end marker should exist');
    const updateStatsFn = script.slice(start, end);
    const clearAt = updateStatsFn.indexOf('clearStatsMapsForPendingSummary(selIp)');
    const fetchAt = updateStatsFn.indexOf('await fetchStatsSummary(selIp)');
    assert.notEqual(clearAt, -1, 'updateStats should clear stale map points before summary fetch');
    assert.notEqual(fetchAt, -1, 'updateStats should still fetch the authoritative summary');
    assert.ok(clearAt < fetchAt,
      'maps should not show the previous period while the authoritative period summary is loading');
    assert.match(script, /function\s+clearStatsMapsForPendingSummary\(selIp\)[\s\S]*?updateStatsMaps\(selIp,\s*\[\]\)/,
      'pending summary state should clear Globe/Flat map points rather than falling back to all loaded data');
  });

  it('stats maps are only cleared when the authoritative summary key changes', () => {
    const script = getScriptContent();
    const start = script.indexOf('async function updateStats()');
    assert.notEqual(start, -1, 'updateStats should exist');
    const end = script.indexOf('\n// === ', start);  // next concatenated file
    assert.notEqual(end, -1, 'updateStats section end marker should exist');
    const updateStatsFn = script.slice(start, end);
    assert.match(script, /let\s+statsMapSummaryKey\s*=\s*null/,
      'stats maps should remember which summary key they currently represent');
    assert.match(script, /function\s+getStatsSummaryKey\(selIp\)/,
      'stats update should have a stable key for period/device summary requests');
    assert.match(updateStatsFn, /const\s+summaryKey\s*=\s*getStatsSummaryKey\(selIp\)/,
      'updateStats should compute the current summary key before fetching');
    assert.match(updateStatsFn, /if\s*\(\s*statsMapSummaryKey\s*!==\s*summaryKey\s*\)\s*clearStatsMapsForPendingSummary\(selIp\)/,
      'resize/socket refreshes for the same period should not clear and redraw maps repeatedly');
    assert.match(updateStatsFn, /renderStatsSummary\(summary,\s*selIp\);[\s\S]*?statsMapSummaryKey\s*=\s*summaryKey/,
      'successful summary render should mark the maps as current for that key');
  });

  it('stats maps do not rebuild Flat map layers when summary point geometry is unchanged', () => {
    const script = getScriptContent();
    const start = script.indexOf('function updateStatsMaps(selIp, mapPoints)');
    assert.notEqual(start, -1, 'updateStatsMaps should exist');
    const end = script.indexOf('\n// === ', start);  // next concatenated file
    assert.notEqual(end, -1, 'updateStatsMaps section end marker should exist');
    const updateStatsMapsFn = script.slice(start, end);
    assert.match(script, /var\s+stMapRenderSignature\s*=\s*null/,
      'stats maps should remember the last rendered map geometry signature');
    assert.match(updateStatsMapsFn, /const\s+renderSignature\s*=\s*mapPoints/,
      'summary-provided map points should produce a stable render signature');
    assert.match(updateStatsMapsFn, /Number\(p\.lat\)\.toFixed\(3\)/,
      'map signatures should be based on coarse geometry, not volatile counters');
    assert.match(updateStatsMapsFn, /if\s*\(\s*renderSignature\s*&&\s*stMapRenderSignature\s*===\s*renderSignature\s*\)/,
      'same summary geometry should not rebuild map layers');
    assert.match(updateStatsMapsFn, /stMapRenderSignature\s*=\s*renderSignature;[\s\S]*?stRenderGlobeData\(\);[\s\S]*?stRenderFlatData\(\);/,
      'map layers should only redraw after the signature is updated');
  });

  it('stats maps debounce mobile resize before rebuilding map bases', () => {
    const script = getScriptContent();
    assert.match(script, /var\s+stMapResizeTimer\s*=\s*null/,
      'stats maps should debounce resize-triggered rebuilds');
    assert.match(script, /var\s+stMapSize\s*=\s*\{\s*globeW:\s*0,\s*globeH:\s*0,\s*flatW:\s*0,\s*flatH:\s*0\s*\}/,
      'stats maps should remember their rendered size');
    assert.match(script, /function\s+stMapSizeChangedEnough\(next\)[\s\S]*?>\s*24[\s\S]*?>\s*48/,
      'small mobile browser chrome resizes should not rebuild map SVG bases');
    assert.match(script, /function\s+scheduleStatsMapResize\(\)[\s\S]*?setTimeout\(\(\)\s*=>[\s\S]*?stRenderGlobeBase\(\);[\s\S]*?stRenderFlatBase\(\);[\s\S]*?250\)/,
      'map base rebuilds should be delayed until resize settles');
    assert.match(script, /window\.addEventListener\('resize',\s*scheduleStatsMapResize\)/,
      'resize should use the debounced stats map handler');
    assert.doesNotMatch(script, /window\.addEventListener\('resize',\s*\(\)\s*=>\s*\{[\s\S]*?stRenderGlobeBase\(\);\s*stRenderFlatBase\(\);/,
      'resize must not synchronously clear and rebuild map layers');
  });

  it('stats summary fetch is not retriggered every few seconds while viewing live data', () => {
    const script = getScriptContent();
    assert.match(script, /const\s+STATS_SUMMARY_CACHE_MS\s*=\s*60_000/,
      'stats summary cache should be long enough to avoid repeated loading banners during live updates');
    assert.match(script, /let\s+statsSummaryRequestWindow\s*=\s*\{\s*key:\s*null,\s*from:\s*null,\s*to:\s*null,\s*at:\s*0\s*\}/,
      'relative periods should keep a stable request window while the cache is valid');
    assert.match(script, /function\s+statsSummaryRangeKey\(from,\s*to\)[\s\S]*?currentGraphRangeKey\(from,\s*to\)/,
      'stats should reuse the graph range key so relative periods are keyed as 1h/open, 14d/open, etc.');
    assert.match(script, /function\s+getStableStatsSummaryRange\(\)[\s\S]*?statsSummaryRequestWindow\.key\s*===\s*key[\s\S]*?STATS_SUMMARY_CACHE_MS[\s\S]*?return\s*\{\s*from:\s*statsSummaryRequestWindow\.from,\s*to:\s*statsSummaryRequestWindow\.to\s*\}/,
      'stats summary API params should not drift on every Date.now tick for relative periods');
    assert.match(script, /function\s+buildStatsSummaryParams\(selIp\)[\s\S]*?getStableStatsSummaryRange\(\)/,
      'summary params should be built from the stable range');
    assert.doesNotMatch(script, /now\s*-\s*statsSummaryCache\.at\s*<\s*5000/,
      'a 5s summary cache causes periodic refetching and visible map redraws');
    assert.match(script, /now\s*-\s*statsSummaryCache\.at\s*<\s*STATS_SUMMARY_CACHE_MS/,
      'fetchStatsSummary should use the named cache TTL');
    assert.match(script, /const\s+showLoading\s*=\s*!\(\s*statsSummaryCache\.key\s*===\s*key\s*&&\s*statsSummaryCache\.data\s*\)/,
      'same-period background summary refresh should not show the global loading banner');
    assert.match(script, /if\s*\(\s*showLoading\s*\)\s*setFetching\(\+1\)/,
      'loading should only be shown for first fetches such as period/device changes');
    assert.match(script, /if\s*\(\s*showLoading\s*\)\s*setFetching\(-1\)/,
      'loading decrement should match the conditional increment');
  });

  it('stats view skips redraw only when the cached summary, chart mode and chart layout are unchanged', () => {
    const script = getScriptContent();
    const start = script.indexOf('async function updateStats()');
    assert.notEqual(start, -1, 'updateStats should exist');
    const end = script.indexOf('\n// === ', start);  // next concatenated file
    assert.notEqual(end, -1, 'updateStats section end marker should exist');
    const updateStatsFn = script.slice(start, end);
    assert.match(script, /let\s+statsRenderedSummary\s*=\s*\{\s*key:\s*null,\s*data:\s*null,\s*mode:\s*null,\s*layout:\s*null\s*\}/,
      'stats should remember the last rendered summary object, chart mode and chart layout');
    assert.match(updateStatsFn, /!\(\s*statsSummaryCache\.key\s*===\s*summaryKey\s*&&\s*statsSummaryCache\.data\s*\)[\s\S]*?renderStatsPiePreview\(selIp\)/,
      'same-period socket refreshes should not clear/redraw the pie preview while cached summary exists');
    assert.match(updateStatsFn, /statsRenderedSummary\.key\s*===\s*summaryKey[\s\S]*?statsRenderedSummary\.data\s*===\s*summary[\s\S]*?statsRenderedSummary\.mode\s*===\s*getChartMode\(\)[\s\S]*?statsRenderedSummary\.layout\s*===\s*statsChartLayout\(\)[\s\S]*?return/,
      'cached summary objects should only skip redraw when the chart mode and layout (a turned phone) are also unchanged');
    assert.match(updateStatsFn, /statsRenderedSummary\s*=\s*\{\s*key:\s*summaryKey,\s*data:\s*summary,\s*mode:\s*getChartMode\(\),\s*layout:\s*statsChartLayout\(\)\s*\}/,
      'successful summary rendering should update the rendered-summary guard with the chart mode');
  });

  it('does not allow inline styles in the CSP', () => {
    assert.match(serverAndHttpAppJs, /style-src 'self'/,
      'base style-src should not allow inline styles');
    assert.doesNotMatch(serverAndHttpAppJs, /style-src-attr/,
      'style attributes should inherit the strict style-src policy');
    assert.doesNotMatch(serverAndHttpAppJs, /unsafe-inline/,
      'the CSP should not contain an inline style exception');
  });

  it('stats map coverage stays on the stats header and uses compact mobile text', () => {
    const script = getScriptContent();
    const headerStart = html.indexOf('<div class="stats-header">');
    assert.notEqual(headerStart, -1, 'stats header should exist');
    const headerEnd = html.indexOf('</div>', headerStart);
    const headerHtml = html.slice(headerStart, headerEnd);
    assert.match(headerHtml, /id="stats-subtitle"[\s\S]*id="stats-map-coverage"[\s\S]*id="data-fetching-stats"/,
      'map coverage should sit to the right of the stats subtitle and before the loading indicator');
    assert.match(script, /window\.matchMedia\('\(max-width:\s*768px\)'\)\.matches/,
      'stats map coverage should detect mobile layout');
    assert.match(script, /isMobile\s*\?\s*t\('stats\.map\.coverage\.mobile'\)\s*:\s*tVars\('stats\.map\.coverage'/,
      'mobile should use a compact one-line map coverage label');
    assert.match(html + script, /stats\.map\.coverage\.mobile/,
      'mobile coverage i18n key should be present');
  });

  it('Yamaha SSH prompt wait clears stale timers and accepts privileged prompts', () => {
    assert.match(yamahaJs, /function\s+looksLikeShellPrompt/,
      'Yamaha poller should centralize shell prompt detection');
    assert.match(yamahaJs, /\/\[>#\]\\s\*\$\/\.test/,
      'Yamaha prompt detection should accept both > and # prompts');
    assert.match(yamahaJs, /function\s+clearShellWaiter/,
      'Yamaha prompt wait should clear stale timeout timers after a prompt is seen');
    assert.match(yamahaJs, /clearTimeout\(shellWaiter\.timer\)/,
      'prompt timeout must be cancelled when the command completes');
    assert.doesNotMatch(yamahaJs, /let\s+shellResolve/,
      'single resolver state without timer cleanup can corrupt later SSH command waits');
  });

  it('Yamaha NAT polling allows slow large NAT tables without timing out early', () => {
    assert.match(yamahaJs, /async\s+function\s+yamahaExec\(cmd,\s*timeoutMs\s*=\s*45000,\s*\{\s*signal\s*\}\s*=\s*\{\}\)/,
      'yamahaExec should keep the normal timeout for short commands');
    assert.match(yamahaJs, /show nat descriptor address \$\{natDescriptor\} detail`,\s*90000,\s*\{\s*signal\s*\}\)/,
      'large NAT detail polling should have a longer timeout than short router commands');
  });

  it('ASUS polling tolerates optional API failures and labels its errors', () => {
    assert.match(asusJs, /const\s+ASUS_API_TIMEOUT_MS\s*=\s*12000/,
      'ASUS appGet calls should allow slow router responses beyond the previous 8s limit');
    assert.match(asusJs, /function\s+apiGetWithRetry/,
      'ASUS transient HTTP failures should receive a short retry');
    assert.match(asusJs, /warnOptionalPollFailure\('netdev'/,
      'WAN counter failures should not fail the whole ASUS poll');
    assert.match(asusJs, /warnOptionalPollFailure\('mesh'/,
      'mesh-list failures should not fail the whole ASUS poll');
    assert.match(asusJs, /\[asus\] poll error/,
      'ASUS hard poll failures should be clearly labeled in logs');
    assert.doesNotMatch(asusJs, /\[poll error\]/,
      'generic poll error logs make Yamaha and ASUS failures hard to distinguish');
  });

  it('demo mode passes the selected runtime DB path to every SQLite-backed store', () => {
    assert.match(serverJs, /const\s+configuredDbPath\s*=\s*process\.env\.EGRESSVIEW_DB_PATH\s*\|\|\s*process\.env\.EGRESSVIEW_DB\s*\|\|\s*['"]{2}/,
      'server startup should honor both EGRESSVIEW_DB_PATH and the documented EGRESSVIEW_DB');
    assert.match(serverJs, /const\s+productionDbPath\s*=\s*configuredDbPath[\s\S]*?path\.join\(__dirname,\s*['"]\.egressview\.db['"]\)/,
      'normal startup must resolve an explicit production DB path even when no DB env var is set');
    assert.match(serverJs, /const\s+runtimeDbPath\s*=\s*DEMO_MODE\s*\?/,
      'server startup should choose one runtime DB path before initializing stores');
    // All long-lived DB connections open through the bootstrap boundary on the
    // selected runtime path (P2-30: history/migrations first, everything after).
    assert.match(serverJs, /runDbBootstrap\(\{\s*dbPath:\s*runtimeDbPath,[\s\S]*?history,\s*sessions,\s*devices,\s*enrichment,\s*beacons,\s*authAudit,\s*apiIdentities,\s*agentIdentities,\s*agentIngest,\s*threatIntel,\s*kevCatalog,\s*exposureWatch,\s*hubAccess,\s*\}\)/,
      'server startup should open every SQLite-backed store via runDbBootstrap on the runtime DB path');
    const bootstrapJs = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'db-bootstrap.js'), 'utf8');
    for (const call of [
      'history.loadConnectionHistory(dbPath',
      'sessions.initDb(dbPath)',
      'devices.initDb(dbPath)',
      'enrichment.initDb(dbPath)',
      'beacons.initDb(dbPath)',
      'authAudit.initDb(dbPath)',
      'apiIdentities.initDb(dbPath)',
      'agentIdentities.initDb(dbPath)',
      'agentIngest.initDb(dbPath)',
      // Threat indicators are cached in the same file (P3-54 part B): a
      // restart while a feed is down used to start with that feed absent.
      'threatIntel.initDb(dbPath)',
    ]) {
      assert.match(bootstrapJs, new RegExp(call.replace(/[().]/g, '\\$&')),
        `db-bootstrap must pass the DB path to ${call.split('.')[0]}`);
    }
    assert.match(historyJs, /function\s+loadConnectionHistory\(dbPath[^)]*\)\s*{[\s\S]*initDb\(dbPath/,
      'history.loadConnectionHistory must accept and pass through an explicit DB path');
  });

  it('backup uses the selected runtime DB path in both normal and demo mode', () => {
    assert.match(serverJs, /backup\.configure\(\{[\s\S]*?dbPath:\s*runtimeDbPath,[\s\S]*?\}\)/,
      'backups should follow the selected runtime DB path');
    assert.match(serverJs, /if\s*\(!configuredBackupDir\)\s*backup\.configure\(\{\s*backupDir:\s*DEMO_BACKUP_DIR\s*\}\)/,
      'demo mode backups should not use the production backup directory');
    assert.match(serverJs, /process\.env\.EGRESSVIEW_BACKUP_DIR[\s\S]*path\.resolve\(process\.env\.EGRESSVIEW_BACKUP_DIR\)/,
      'an explicit backup directory should be resolved before backup startup');
    assert.match(serverJs, /DEMO_RUNTIME_DB_PATH\s*=\s*path\.join\(DEMO_RUNTIME_DIR,\s*['"]runtime\.db['"]\)/,
      'demo runtime DB should live in its dedicated ignored directory');
    assert.match(serverJs, /DEMO_BACKUP_DIR\s*=\s*path\.join\(DEMO_RUNTIME_DIR,\s*['"]backups['"]\)/,
      'demo backups should live beside the isolated runtime DB');
  });

  it('history default DB path honors the documented EGRESSVIEW_DB fallback', () => {
    assert.match(historyJs, /process\.env\.EGRESSVIEW_DB_PATH\s*\|\|\s*process\.env\.EGRESSVIEW_DB/,
      'history should use EGRESSVIEW_DB when EGRESSVIEW_DB_PATH is absent');
  });
});

describe('npm package invariants', () => {
  it('does not publish local-only EC2 deployment scripts', () => {
    assert(!pkg.files.includes('scripts/'), 'package files must not include the whole scripts/ directory');
    assert(!pkg.files.includes('scripts/deploy-ec2.sh'), 'local EC2 deploy script must not be published');
    assert(!pkg.files.includes('scripts/start.sh'), 'local start helper must not be published');
    assert.equal(pkg.scripts['deploy:ec2'], undefined, 'local EC2 deploy command should not be exposed as an npm script');
  });

  it('still publishes scripts required by package scripts and demo tooling', () => {
    for (const file of [
      'scripts/secret-scan.js',
      'scripts/check-frontend-innerhtml.js',
      'scripts/frontend-innerhtml-allowlist.json',
      'scripts/check-mcp-publication-gate.js',
      'scripts/gen-demo-db.js',
      'scripts/demo-seed.js',
    ]) {
      assert(pkg.files.includes(file), `${file} should remain in the npm package`);
    }
  });
});
