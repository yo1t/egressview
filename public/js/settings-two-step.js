import { t, tVars } from './i18n.js?v=__ASSET_VERSION__';
import { _BASE } from './utils.js?v=__ASSET_VERSION__';
import { apiFetch } from './auth-socket.js?v=__ASSET_VERSION__';
import { qrSvg } from './qr.js?v=__ASSET_VERSION__';

// Two-step sign-in for the local administrator (P3-226): off, setting up, the
// backup codes shown once, on, and confirming a change. One section that draws
// whichever of these it is in.

function element(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(label, onClick, variant = '') {
  const node = element('button', `connect-btn settings-inline-button ${variant}`.trim(), label);
  node.type = onClick ? 'button' : 'submit';
  if (onClick) node.addEventListener('click', onClick);
  return node;
}

function actions(...buttons) {
  const row = element('div', 'settings-actions-row two-step-actions');
  row.append(...buttons);
  return row;
}

function field(id, labelText, attributes) {
  const box = element('div', 'two-step-field');
  const label = element('label', 'two-step-label', labelText);
  label.htmlFor = id;
  const input = element('input', 'form-input');
  input.id = id;
  Object.entries(attributes).forEach(([name, value]) => input.setAttribute(name, value));
  input.required = true;
  box.append(label, input);
  return { box, input };
}

const passwordField = label => field('two-step-password', label, {
  type: 'password', autocomplete: 'current-password', maxlength: '256',
});

function grouped(secret) {
  return secret.match(/.{1,4}/g).join(' ');
}

function localDate(time) {
  const date = new Date(time);
  const two = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

export function initTwoStepSettings({ onChange = () => {} } = {}) {
  const section = document.getElementById('two-step-section');
  const tokenCode = document.getElementById('token-code-group');
  let state = null;
  // What is on screen beyond plain on/off. The backup codes stay until they
  // are dismissed: reopening the settings must not take them away unsaved.
  let view = { name: 'status' };

  async function request(path, body) {
    const response = await apiFetch(`${_BASE}/api/auth/two-step${path}`, body === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error || t('settings.error.generic')), { reason: data.reason });
    return data;
  }

  function show(next, message = '', ok = false) {
    view = next;
    render();
    if (message) say(message, ok);
  }

  function say(message, ok = false) {
    const status = section.querySelector('.settings-status');
    status.textContent = message;
    status.className = `settings-status is-visible ${ok ? 'ok' : 'err'}`;
  }

  // One request at a time from a form, with its buttons off meanwhile.
  function onSubmit(form, work) {
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const buttons = [...form.querySelectorAll('button')];
      buttons.forEach(node => { node.disabled = true; });
      try {
        await work();
      } catch (error) {
        if (error.reason === 'setup_expired') show({ name: 'status' }, error.message);
        else say(error.message);
      } finally {
        buttons.forEach(node => { node.disabled = false; });
      }
    });
  }

  function renderOff() {
    const start = button(t('settings.twoStep.start'), async () => {
      start.disabled = true;
      try {
        const setup = await request('/setup', {});
        show({ name: 'setup', setup });
      } catch (error) {
        start.disabled = false;
        say(error.message);
      }
    });
    return [
      element('p', 'two-step-text', t('settings.twoStep.intro')),
      actions(start),
      element('p', 'two-step-note', t('settings.twoStep.googleNote')),
    ];
  }

  function renderSetup({ setup }) {
    const form = element('form');
    form.autocomplete = 'off';
    const scan = element('div', 'two-step-field');
    const picture = element('div', 'two-step-qr');
    picture.append(qrSvg(setup.uri, t('settings.twoStep.qrAlt')));
    scan.append(
      element('div', 'two-step-label', t('settings.twoStep.scan')),
      picture,
      element('p', 'two-step-note', t('settings.twoStep.keyNote')),
      element('p', 'two-step-key', grouped(setup.secret)),
    );
    const code = field('two-step-code', t('settings.twoStep.code'), {
      type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '9',
    });
    code.input.classList.add('two-step-digits');
    const password = passwordField(t('settings.twoStep.password'));
    const others = element('label', 'settings-check-label two-step-check');
    const box = element('input', 'settings-checkbox-accent');
    box.type = 'checkbox';
    box.checked = true;
    others.append(box, element('span', '', t('settings.twoStep.revokeOthers')));
    form.append(scan, code.box, password.box, others, actions(
      button(t('settings.twoStep.enable')),
      button(t('settings.twoStep.cancel'), () => show({ name: 'status' }), 'two-step-quiet'),
    ), element('p', 'two-step-note', t('settings.twoStep.enableNote')));
    onSubmit(form, async () => {
      const data = await request('/enable', {
        currentPassword: password.input.value,
        code: code.input.value,
        revokeOtherSessions: box.checked,
      });
      await showCodes(data.backupCodes);
      onChange();
    });
    return [form];
  }

  async function showCodes(codes) {
    // Drawn before anything else is asked of the server: these exist nowhere
    // else, so a failed refresh must not cost the operator the only sight of them.
    state = { ...state, enabled: true };
    show({ name: 'codes', codes });
  }

  function renderCodes({ codes }) {
    const list = element('ul', 'two-step-codes');
    list.append(...codes.map(code => element('li', '', code)));
    const text = [
      tVars('settings.twoStep.fileHeader', { host: location.host, date: localDate(Date.now()) }), '', ...codes, '',
    ].join('\n');
    return [
      element('div', 'two-step-warning', t('settings.twoStep.saveCodes')),
      element('p', 'two-step-text', t('settings.twoStep.codesNote')),
      list,
      actions(
        button(t('settings.twoStep.copy'), async () => {
          try {
            await navigator.clipboard.writeText(codes.join('\n'));
            say(t('settings.twoStep.copied'), true);
          } catch {
            say(t('settings.twoStep.copyFailed'));
          }
        }),
        button(t('settings.twoStep.download'), () => {
          const link = element('a');
          link.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
          link.download = 'egressview-backup-codes.txt';
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
        }, 'two-step-quiet'),
        button(t('settings.twoStep.done'), () => { view = { name: 'status' }; loadTwoStep(); }, 'two-step-quiet'),
      ),
    ];
  }

  function renderOn() {
    const row = (name, value) => {
      const line = element('div', 'two-step-row');
      line.append(element('span', '', name), element('span', '', value));
      return line;
    };
    const parts = [
      element('p', 'two-step-text', t('settings.twoStep.onNote')),
      row(t('settings.twoStep.since'), state.enabledAt ? localDate(state.enabledAt) : '—'),
      row(t('settings.twoStep.left'), tVars('settings.twoStep.leftValue', {
        total: state.backupCodesTotal, left: state.backupCodesLeft,
      })),
    ];
    if (!state.backupCodesLeft) parts.push(element('div', 'two-step-warning', t('settings.twoStep.leftNone')));
    parts.push(
      actions(
        button(t('settings.twoStep.renew'), () => show({ name: 'confirm', change: 'renew' }), 'two-step-quiet'),
        button(t('settings.twoStep.disable'), () => show({ name: 'confirm', change: 'disable' }), 'two-step-danger'),
      ),
      element('p', 'two-step-note', t('settings.twoStep.tokenNote')),
      element('p', 'two-step-note', t('settings.twoStep.lostNote')),
    );
    return parts;
  }

  function renderConfirm({ change }) {
    const turningOff = change === 'disable';
    const form = element('form');
    const password = passwordField(t('settings.twoStep.confirmPassword'));
    const code = field('two-step-code', t('settings.twoStep.confirmCode'), {
      type: 'text', autocomplete: 'one-time-code', maxlength: '20',
    });
    form.append(
      element('p', 'two-step-text', t(turningOff ? 'settings.twoStep.disableNote' : 'settings.twoStep.renewNote')),
      password.box, code.box,
      actions(
        button(t(turningOff ? 'settings.twoStep.disable' : 'settings.twoStep.renew'), null, turningOff ? 'two-step-danger' : ''),
        button(t('settings.twoStep.cancel'), () => show({ name: 'status' }), 'two-step-quiet'),
      ),
    );
    onSubmit(form, async () => {
      const body = { currentPassword: password.input.value, code: code.input.value };
      if (turningOff) {
        await request('/disable', body);
        view = { name: 'status' };
        await loadTwoStep();
        say(t('settings.twoStep.disabled'), true);
      } else {
        await showCodes((await request('/backup-codes', body)).backupCodes);
      }
    });
    return [form];
  }

  function render() {
    if (!state) return;
    const heading = element('div', 'pane-title settings-subsection-title two-step-title', t('settings.twoStep.section'));
    heading.append(element(
      'span', `two-step-state${state.enabled ? ' is-on' : ''}`, t(state.enabled ? 'settings.twoStep.on' : 'settings.twoStep.off')
    ));
    const draw = { setup: renderSetup, codes: renderCodes, confirm: renderConfirm }[view.name] ||
      (state.enabled ? renderOn : renderOff);
    section.replaceChildren(heading, ...draw(view), element('div', 'settings-status'));
    tokenCode.hidden = !state.enabled;
  }

  async function loadTwoStep() {
    try {
      state = await request('');
    } catch (error) {
      // Not an administrator, or no answer: say nothing about on or off.
      if (!state) section.replaceChildren(element('p', 'two-step-note', error.message));
      return;
    }
    // Another browser may have turned it on or off since this was drawn.
    if (view.name === 'setup' && state.enabled) view = { name: 'status' };
    if (view.name === 'confirm' && !state.enabled) view = { name: 'status' };
    if (view.name === 'status') render();
  }

  window.addEventListener('egressview:language-change', () => render());
  return { loadTwoStep };
}
