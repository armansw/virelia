// Remote control screens.
//   On a computer: Settings > Remote control (on/off, pairing, devices,
//   folders), the "someone is connected" indicator and "Continue remotely".
//   On a hub: "My devices", pairing this browser, and a computer's chats shown
//   in the normal chat UI with a bar that says where they run.
// Text from other devices is only ever set as text, never as HTML.
import { canCheckUser, forgetAccount, forgetComputer, lookupPairing, myDeviceId, openComputer, pair, pairedComputer, randomId } from './remote.js';
import { formatCode, normalizeCode } from './remote-crypto.js';
import { qrSvg } from './qr.js';

const RISK =
  'Code access lets this device run agents that change files in the folders you list, and approve commands. ' +
  "Encryption protects the traffic, but the page on the phone comes from the hub: if the hub were taken over, that page could show you one action and ask for another, and for 15 minutes after a check it could approve routine actions without you seeing it. Give it only if you trust the hub's operator.";
const STAYS_HERE = 'Chats stay on the computer. The hub passes encrypted messages along and keeps no copy, so nothing is available here while the computer is off or offline.';

export function createRemoteUi(h) {
  const { api, appState, $, node, button, showToast, relTime } = h;
  const run = (fn) => async (...a) => {
    try {
      await fn(...a);
    } catch (err) {
      showToast(err.message);
    }
  };
  const field = (label, input) => {
    const l = node('label', 'field');
    l.append(node('span', '', label), input);
    return l;
  };
  const input = (value, attrs = {}) => Object.assign(document.createElement('input'), { type: 'text', value, ...attrs });
  function toggle(title, sub, checked, onChange) {
    const l = node('label', 'worker-check');
    const left = node('div', 'worker-check-left');
    const box = node('div');
    box.append(node('div', 'picker-option-title', title), node('div', 'picker-option-sub', sub));
    left.append(box);
    const sw = node('span', 'switch');
    const cb = Object.assign(document.createElement('input'), { type: 'checkbox', checked });
    cb.addEventListener('change', () => onChange(cb.checked, cb));
    sw.append(cb, node('span', 'switch-track'));
    l.append(left, sw);
    return l;
  }
  const section = (title, sub) => {
    const s = node('div', 'panel-section');
    const head = node('div');
    head.append(node('h3', '', title));
    if (sub) head.append(node('p', 'panel-sub', sub));
    s.append(head);
    return s;
  };
  const actions = (...els) => {
    const a = node('div', 'form-actions remote-actions');
    a.append(...els.filter(Boolean));
    return a;
  };
  const HERE = 'Do this at the computer: open Virelia there, or from another machine through an SSH tunnel (ssh -L).';
  const pill = (text, ok) => node('span', `conn-status-pill ${ok ? 'is-ok' : 'is-off'}`, text);

  // ================================================================ computer
  let st = null;
  let drawn = null; // the status on screen
  let connections = null;
  const local = (path, method, json = {}) => api(`/api/remote${path}`, method === 'GET' ? {} : { method, json });
  const put = (json) => local('', 'PUT', json).then(setStatus);

  function setStatus(next) {
    st = next;
    for (const el of document.querySelectorAll('.remote-active')) {
      el.hidden = !st.active.length;
      el.lastElementChild.textContent = st.active.length === 1 ? (el.classList.contains('mobile-only') ? st.active[0] : `Connected: ${st.active[0]}`) : `${st.active.length} devices connected`;
      el.title = `Connected remotely: ${st.active.join(', ')}`;
    }
    // Do not redraw for nothing, over a choice being made, or under someone's
    // fingers.
    const choosing = drawn?.pairing?.state === 'confirm' && st.pairing?.state === 'confirm' && $('remote-allow');
    if (!$('spanel-remote')?.hidden && !choosing && JSON.stringify(st) !== JSON.stringify(drawn) && !$('remote-panel')?.contains(document.activeElement?.closest?.('input[type=text], textarea') || null)) renderPanel();
  }
  async function refreshPanel() {
    [st, connections] = await Promise.all([local('', 'GET'), local('/connections', 'GET').then((r) => r.connections).catch(() => null)]);
    renderPanel();
  }
  const STATUS = {
    off: ['Off', false], unlinked: ['Not paired yet', false], connecting: ['Connecting…', false], online: ['Online', true], offline: ['Hub unreachable', false], removed: ['Removed from the hub', false],
  };
  function renderPanel() {
    const root = $('remote-panel');
    if (!root || !st) return;
    drawn = st;
    if (!st.local) return root.replaceChildren(...awaySections());
    const main = section('Remote control', 'Use this computer from your phone or another browser through a Virelia hub. This computer only makes outgoing connections; nothing is opened on your network.');
    const hub = input(st.hubUrl, { type: 'url', placeholder: 'https://hub.example.com', autocomplete: 'off', spellcheck: false, id: 'remote-hub-url' });
    const name = input(st.name, { maxLength: 60, autocomplete: 'off', id: 'remote-name' });
    main.append(
      toggle('Allow remote control', st.enabled ? 'Paired devices can reach this computer.' : 'Off. Nobody can reach this computer through a hub.', st.enabled, run(async (on, cb) => {
        try {
          await put({ enabled: on, ...(hub.value.trim() ? { hubUrl: hub.value.trim() } : {}), name: name.value });
          renderPanel();
        } catch (err) {
          cb.checked = !on;
          throw err;
        }
      })),
    );
    const grid = node('div', 'form-grid');
    grid.append(field('Hub address', hub), field('Name of this computer', name));
    main.append(grid);
    const save = button('Save', 'btn-secondary', run(async () => {
      const moving = st.hubUrl && hub.value.trim().replace(/\/+$/, '') !== st.hubUrl && st.controllers.length;
      if (moving && !confirm('Changing the hub removes every paired device. Continue?')) return;
      await put({ hubUrl: hub.value.trim(), name: name.value });
      renderPanel();
      showToast('Saved');
    }));
    const [label, ok] = STATUS[st.status] || STATUS.off;
    const row = actions(save, node('span', 'remote-spacer'), pill(label, ok));
    main.append(row);
    if (st.enabled && st.statusNote) main.append(node('p', 'panel-sub', st.statusNote));
    if (st.linked) main.append(node('p', 'panel-sub', `Linked to ${st.accountName} at ${new URL(st.hubUrl).host}.`));
    const parts = [main];
    if (st.enabled) parts.push(pairingSection(), devicesSection(), chatsSection(), foldersSection());
    root.replaceChildren(...parts);
  }

  // Seen from elsewhere (a public address, another machine): look, and take
  // access away. Everything else happens at the computer.
  function awaySections() {
    const main = section('Remote control', st.enabled ? 'On. Paired devices can reach this computer through its hub.' : 'Off. Nobody can reach this computer through a hub.');
    const [label, ok] = STATUS[st.status] || STATUS.off;
    main.append(node('p', 'remote-away', `Turning it on, pairing, access levels, folders and sharing are not available from here. ${HERE}`));
    main.append(actions(st.enabled ? button('Turn off remote control', 'btn-danger', run(async () => {
      if (!confirm('Turn off remote control? It can only be turned on again at the computer.')) return;
      await put({ enabled: false });
      renderPanel();
    })) : null, node('span', 'remote-spacer'), pill(label, ok)));
    return st.controllers.length ? [main, devicesSection()] : [main];
  }

  function pairingSection() {
    const s = section('Pair a device', 'Sign in to the hub on the other device, then scan the code or type it there. A code works once, for 5 minutes.');
    const p = st.pairing;
    if (!p || p.state === 'failed') {
      if (p?.error) s.append(node('p', 'remote-warn', p.error));
      s.append(actions(button(p ? 'Try again' : 'Pair a device', 'btn-primary', run(async () => {
        await local('/pair', 'POST').then(setStatus);
        renderPanel();
      }))));
      return s;
    }
    if (p.state === 'waiting') {
      const box = node('div', 'remote-pair');
      const qr = node('div', 'remote-qr');
      qr.innerHTML = qrSvg(p.url); // our own encoder's markup, no outside text in it
      const text = node('div', 'remote-pair-text');
      text.append(node('div', 'picker-option-sub', 'Code'), node('div', 'remote-code mono', p.code), node('p', 'panel-sub', `On the other device open ${new URL(p.url).host}, choose My devices, then Add a computer. Do not share this code.`), node('p', 'panel-sub remote-wait', 'Waiting for the device…'));
      box.append(qr, text);
      s.append(box, actions(button('Cancel', 'btn-secondary', run(async () => {
        await local('/pair/cancel', 'POST').then(setStatus);
        renderPanel();
      }))));
      return s;
    }
    // confirm / finishing
    const c = p.controller;
    s.append(node('p', 'remote-ask', `Allow "${c.name}" to use this computer?`), node('p', 'panel-sub', `It is signed in to the hub as ${c.accountName}. Only allow it if you are pairing this device right now.`));
    // One question: what this device may do. Code asks for its folders here too.
    let level = 'chat';
    const more = node('div', 'remote-code-more');
    more.hidden = true;
    const area = Object.assign(document.createElement('textarea'), { className: 'text-area-field mono', rows: 2, value: st.folders.join('\n'), placeholder: '/home/me/projects/site', spellcheck: false, id: 'remote-pair-folders' });
    more.append(field('Folders it may work in, one per line', area));
    const recent = (st.suggestedFolders || []).filter((f) => !st.folders.includes(f));
    if (recent.length) {
      const chips = node('div', 'preset-chips');
      for (const f of recent) {
        const chip = node('button', 'preset-chip mono', f);
        chip.type = 'button';
        chip.addEventListener('click', () => {
          area.value = [...area.value.split('\n').filter(Boolean), f].join('\n');
          chip.remove();
        });
        chips.append(chip);
      }
      more.append(node('div', 'picker-option-sub', 'Recently used'), chips);
    }
    more.append(node('p', 'panel-sub', RISK));
    const choice = (value, title, sub, disabled) => {
      const l = node('label', 'strategy-card');
      const r = Object.assign(document.createElement('input'), { type: 'radio', name: 'remote-level', value, checked: value === 'chat', disabled });
      r.addEventListener('change', () => {
        level = value;
        more.hidden = value !== 'code';
      });
      const t = node('div');
      t.append(node('div', 'picker-option-title', title), node('div', 'picker-option-sub', sub));
      l.append(r, t);
      return l;
    };
    const levels = node('div', 'strategy-grid remote-levels');
    levels.append(
      choice('chat', 'Chat only', st.chatScope === 'all' ? 'Reads and continues your ordinary chats, without tools: no files, no commands.' : 'Chats you share, without tools: no files, no commands.'),
      choice('code', 'Chat and code', c.passkey ? 'Also code sessions and approvals, in folders you choose.' : 'Needs a device with Face ID, a fingerprint or a screen lock check.', !c.passkey),
    );
    s.append(levels, more);
    let noPasskey = null;
    if (!c.passkey) {
      noPasskey = Object.assign(document.createElement('input'), { type: 'checkbox', id: 'remote-no-passkey' });
      const l = node('label', 'remote-risk');
      l.append(noPasskey, node('span', '', 'This device cannot check who is using it. Allow it anyway, for chat only. Anyone who gets into that browser can use it until you remove it here.'));
      s.append(l);
    }
    const allow = button('Allow', 'btn-primary', run(async () => {
      allow.disabled = true;
      try {
        await local('/pair/confirm', 'POST', { level, acknowledgeRisk: level === 'code', allowWithoutPasskey: Boolean(noPasskey?.checked), ...(level === 'code' ? { folders: area.value.split('\n') } : {}) }).then(setStatus);
        showToast('Device added');
      } finally {
        allow.disabled = false;
      }
      renderPanel();
    }));
    allow.id = 'remote-allow';
    s.append(actions(allow, button('Refuse', 'btn-secondary', run(async () => {
      await local('/pair/cancel', 'POST').then(setStatus);
      renderPanel();
    }))));
    return s;
  }

  function devicesSection() {
    const s = section('Paired devices', `Removing a device cuts it off at once, also when the hub is down. Devices not used for ${st.expireDays} days are removed.`);
    const list = node('div', 'stack-list');
    if (!st.controllers.length) list.append(node('div', 'empty-inline', 'No devices yet.'));
    for (const c of st.controllers) {
      const card = node('div', 'list-card');
      const info = node('div', 'remote-device');
      const title = node('div', 'remote-device-name', c.name);
      if (c.active) title.append(pill('Connected', true));
      info.append(title, node('div', 'picker-option-sub', `${c.level === 'code' ? 'Chat and code' : 'Chat only'} · ${c.passkey ? 'checks who is using it' : 'no device check'} · last used ${ago(c.lastSeenAt)}`));
      const change = c.passkey && (st.local || c.level === 'code')
        ? button(c.level === 'code' ? 'Limit to chat' : 'Allow code…', 'btn-secondary', run(async () => {
            const code = c.level !== 'code';
            if (code && !st.folders.length) throw new Error('List at least one folder under "Folders for code" first.');
            if (code && !confirm(`Allow code access for "${c.name}"?\n\n${RISK}`)) return;
            await local(`/controllers/${c.id}`, 'PATCH', { level: code ? 'code' : 'chat', acknowledgeRisk: code }).then(setStatus);
            renderPanel();
          }))
        : null;
      card.append(info, actions(change, button('Remove', 'btn-danger', run(async () => {
        await local(`/controllers/${c.id}`, 'DELETE').then(setStatus);
        renderPanel();
        showToast(`${c.name} was removed`);
      }))));
      list.append(card);
    }
    s.append(list);
    if (st.controllers.length > 1) {
      s.append(actions(button('Sign out all devices', 'btn-danger', run(async () => {
        if (!confirm('Remove every paired device? Each one has to be paired again.')) return;
        await local('/controllers', 'DELETE').then(setStatus);
        renderPanel();
      }))));
    }
    if (!st.local) return s;
    const grid = node('div', 'form-grid');
    const hours = document.createElement('select');
    for (const [v, t] of [[12, '12 hours'], [168, '7 days'], [720, '30 days']]) hours.append(new Option(t, v, false, v === st.unlockHours));
    const days = input(String(st.expireDays), { type: 'number', min: 1, max: 365 });
    hours.addEventListener('change', run(() => put({ unlockHours: Number(hours.value) })));
    days.addEventListener('change', run(() => put({ expireDays: Number(days.value) })));
    grid.append(field('Check who is using a device again after', hours), field('Remove unused devices after (days)', days));
    s.append(grid, toggle('Ask every time', 'Every approval from a device needs its own check. Off: one check allows routine approvals for 15 minutes; dangerous commands and anything outside the listed folders always need their own.', st.askEveryTime, run((on) => put({ askEveryTime: on }))));
    return s;
  }

  function chatsSection() {
    const s = section('Chats', 'Chats that used tools, files, commands or a project folder are only for devices with code access to that folder, unless you share one with "Continue remotely" in its details.');
    s.append(toggle('Show my ordinary chats', st.chatScope === 'all' ? 'Paired devices can read and continue all chats that are only conversation.' : 'Off. Devices see only chats started remotely and chats you share.', st.chatScope === 'all', run(async (on) => {
      await put({ chatScope: on ? 'all' : 'shared' });
      renderPanel();
    })));
    if (st.chatScope !== 'all') s.append(toggle('Share all new chats', 'Every chat you start on this computer from now on can be read and continued on paired devices.', st.shareNewChats, run((on) => put({ shareNewChats: on }))));
    if (connections?.length) {
      s.append(node('div', 'picker-option-title', 'Models devices may use'));
      const list = node('div', 'stack-list');
      for (const c of connections) {
        list.append(toggle(c.label, c.reason ? `Not available for chat only: ${c.reason}` : 'Available for chat only, with every tool off.', !st.hiddenConnections.includes(c.id), run((on) =>
          put({ hiddenConnections: on ? st.hiddenConnections.filter((x) => x !== c.id) : [...st.hiddenConnections, c.id] }))));
      }
      s.append(list);
    }
    return s;
  }

  function foldersSection() {
    const s = section('Folders for code', 'Devices with code access work only in these folders and the folders inside them. One full path per line.');
    const area = Object.assign(document.createElement('textarea'), { className: 'text-area-field mono', rows: 3, value: st.folders.join('\n'), placeholder: '/home/me/projects/site', spellcheck: false, id: 'remote-folders' });
    area.setAttribute('aria-label', 'Folders for code');
    s.append(area, actions(button('Save folders', 'btn-secondary', run(async () => {
      await put({ folders: area.value.split('\n') });
      renderPanel();
      showToast('Folders saved');
    }))));
    return s;
  }
  const ago = (iso) => {
    const r = relTime(iso);
    return r === 'now' ? 'just now' : `${r} ago`;
  };

  /** "Continue remotely" in the chat's details; null when it does not apply. */
  function shareRow(session) {
    if (!st?.enabled || appState.remote || !session || (session.serverId || 'local') !== 'local') return null;
    const shared = Boolean(session.remote?.shared);
    const box = node('div', 'remote-share');
    if (!st.local && !shared) {
      box.append(node('div', 'picker-option-title', 'Continue remotely'), node('p', 'panel-sub', HERE));
      return box;
    }
    box.append(node('div', 'picker-option-title', shared ? 'Shared with your paired devices' : 'Continue remotely'));
    box.append(node('p', 'panel-sub', shared
      ? 'Both sides see this chat live and can write in it.'
      : `${st.chatScope === 'all' && session.kind === 'chat' ? 'Ordinary chats are already on your devices. Share this one to keep it there after it uses tools or files. ' : ''}Paired devices, chat-only ones too, will be able to read everything in this chat so far, and continue it. Devices with code access keep its tools if its folder is on your list; on chat-only devices it runs without tools.`));
    box.append(actions(button(shared ? 'Stop sharing' : 'Continue remotely', shared ? 'btn-secondary' : 'btn-primary', run(async () => {
      const r = await local('/share', 'POST', { sessionId: session.id, shared: !shared });
      session.remote = r.session.remote;
      $('picker-dialog').close();
      showToast(shared ? 'No longer shared' : 'You can continue this chat on your paired devices');
    }))));
    return box;
  }

  // ================================================================= hub
  let account = '';
  let devices = [];
  let pendingCode = '';

  async function refreshDevices() {
    const r = await api('/api/devices');
    account = r.account;
    devices = r.devices;
    await renderDevices();
  }
  async function renderDevices() {
    const root = $('devices-panel');
    if (!root) return;
    const mineId = await myDeviceId(account);
    const paired = new Map();
    for (const d of devices) if (d.kind === 'computer') paired.set(d.id, Boolean(await pairedComputer(account, d.id)) && devices.some((x) => x.id === mineId));
    const comps = section('Computers', STAYS_HERE);
    const list = node('div', 'stack-list');
    const computers = devices.filter((d) => d.kind === 'computer');
    if (!computers.length) list.append(node('div', 'empty-inline', 'No computers yet. On the computer, open Settings, then Remote control, and choose Pair a device.'));
    for (const d of computers) {
      const card = node('div', 'list-card');
      const info = node('div', 'remote-device');
      const title = node('div', 'remote-device-name', d.name);
      title.append(pill(d.online ? 'Online' : 'Offline', d.online));
      info.append(title, node('div', 'picker-option-sub', !paired.get(d.id) ? 'Not paired with this browser' : d.online ? 'Ready' : `Last seen ${ago(d.lastSeenAt)}. Turn it on and start Virelia to use it.`));
      const open = paired.get(d.id) ? button('Open', 'btn-primary', run(() => openDevice(d))) : button('Pair', 'btn-secondary', () => $('device-code')?.focus());
      card.append(info, actions(open, button('Rename', 'btn-secondary', run(async () => {
        const name = prompt('Name', d.name);
        if (!name?.trim()) return;
        await api(`/api/devices/${d.id}`, { method: 'PATCH', json: { name } });
        await refreshDevices();
      })), button('Remove', 'btn-danger', run(async () => {
        if (!confirm(`Remove "${d.name}" from your account? Its chats stay on the computer.`)) return;
        await api(`/api/devices/${d.id}`, { method: 'DELETE', json: {} });
        await forgetComputer(account, d.id);
        await refreshDevices();
      }))));
      list.append(card);
    }
    comps.append(list);

    const others = section('Browsers and phones', 'Devices paired with your computers.');
    const list2 = node('div', 'stack-list');
    const ctl = devices.filter((d) => d.kind === 'controller');
    if (!ctl.length) list2.append(node('div', 'empty-inline', 'None yet.'));
    for (const d of ctl) {
      const card = node('div', 'list-card');
      const info = node('div', 'remote-device');
      info.append(node('div', 'remote-device-name', `${d.name}${d.id === mineId ? ' (this one)' : ''}`), node('div', 'picker-option-sub', `Last used ${ago(d.lastSeenAt)}`));
      card.append(info, actions(button('Remove', 'btn-danger', run(async () => {
        await api(`/api/devices/${d.id}`, { method: 'DELETE', json: {} });
        if (d.id === mineId) await forgetAccount(account);
        await refreshDevices();
      }))));
      list2.append(card);
    }
    others.append(list2);
    if (ctl.length) {
      others.append(actions(button('Sign out all devices', 'btn-danger', run(async () => {
        if (!confirm('Sign out everywhere and remove every paired browser and phone? Each one has to be paired again at the computer.')) return;
        await api('/api/devices/signout-all', { method: 'POST', json: {} });
        await forgetAccount(account);
        h.sessionEnded('Signed out on every device.');
      }))));
    }
    root.replaceChildren(comps, addSection(), others);
  }

  const guessName = () => {
    const ua = navigator.userAgent;
    const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android phone' : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows PC' : /Linux/.test(ua) ? 'Linux PC' : 'Browser';
    const br = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
    return br ? `${os}, ${br}` : os;
  };
  function addSection() {
    const s = section('Add a computer', 'On the computer: Settings, Remote control, Pair a device. Then scan the QR code with this device or type the code.');
    const form = node('form', 'remote-form');
    const code = input(pendingCode, { id: 'device-code', className: 'mono', placeholder: 'XXXX-XXXX-XXXX-XXXX-XXXX', autocomplete: 'off', spellcheck: false, maxLength: 40 });
    code.setAttribute('autocapitalize', 'characters');
    const name = input(guessName(), { id: 'device-name', maxLength: 60, autocomplete: 'off' });
    const note = node('p', 'panel-sub');
    note.id = 'pair-note';
    const go = node('button', 'btn btn-primary', 'Continue');
    go.type = 'submit';
    go.id = 'btn-pair';
    const without = button('Pair without the check (chat only)', 'btn-secondary', () => start(false));
    without.id = 'btn-pair-plain';
    without.hidden = true;
    form.append(field('Code', code), field('Name of this device', name), note, actions(go, without));
    s.append(form);
    let info = null;
    const busy = (on) => {
      go.disabled = without.disabled = on;
    };
    async function start(passkey) {
      busy(true);
      try {
        const done = await pair(api, info, {
          name: name.value.trim() || guessName(),
          passkey,
          onWaiting: () => (note.textContent = `Now confirm this device at ${info.name}.`),
        });
        pendingCode = '';
        info = null;
        showToast(`${done.name} is paired`);
        await refreshDevices();
        const d = devices.find((x) => x.id === done.id);
        if (d) await openDevice({ ...d, name: done.name });
      } catch (err) {
        if (['NotAllowedError', 'NotSupportedError', 'SecurityError', 'InvalidStateError', 'ConstraintError'].includes(err.name) || err.code === 'NO_PASSKEY') {
          note.textContent = 'This device did not confirm who you are. Try again, or pair without the check: then it can only chat, and the computer has to allow it.';
          without.hidden = false;
        } else {
          note.textContent = err.message;
          info = null;
          go.textContent = 'Continue';
        }
        busy(false);
      }
    }
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (info) return start(true);
      const clean = normalizeCode(code.value);
      if (!clean) return void (note.textContent = 'The code has 20 letters and digits. Check it at the computer.');
      busy(true);
      note.textContent = 'Looking for the computer…';
      try {
        code.value = formatCode(clean);
        info = await lookupPairing(api, clean);
        // The next tap creates the passkey: browsers want a fresh gesture.
        if (await canCheckUser()) {
          note.textContent = `Found "${info.name}". Next, this device checks that it is you (Face ID, fingerprint or screen lock). The computer will ask for this check later too.`;
          go.textContent = `Pair with ${info.name}`;
        } else {
          note.textContent = `Found "${info.name}". This device has no Face ID, fingerprint or screen lock check, so it can only chat, and the computer has to allow it.`;
          go.hidden = true;
          without.hidden = false;
        }
      } catch (err) {
        note.textContent = err.message;
      }
      busy(false);
    });
    if (pendingCode) setTimeout(() => code.isConnected && !info && form.requestSubmit(), 0);
    return s;
  }

  // ----------------------------------------------------- an open computer
  const BAR = {
    connecting: 'Connecting…', reconnecting: 'Reconnecting… what you send is delivered when it is back.', offline: 'The computer is offline. Its chats are there, not here; they come back when it does.',
    off: 'Remote control is turned off at the computer.', ready: '', locked: 'Locked',
  };
  async function openDevice(d) {
    const { appState: a } = h;
    h.disconnect();
    Object.assign(a, { sessions: [], activeSession: null, activeSessionId: null, connections: [], servers: [], approvals: [], hosted: null, attachments: [], shellMode: false });
    a.remote = { id: d.id, name: d.name, state: 'connecting', level: 'chat', loaded: false };
    document.body.classList.remove('is-hosted');
    document.body.classList.add('is-remote');
    a.remote.client = openComputer({
      token: () => a.token, account, computerId: d.id,
      onState: (state, info) => a.remote?.id === d.id && onState(state, info),
      onEvent: (name, data) => a.remote?.id === d.id && h.onServerEvent(name, data),
    });
    drawRemote();
    await h.switchView('chat', { keepActiveThread: true });
  }
  async function leave() {
    appState.remote?.client.close();
    appState.remote = null;
    document.body.classList.remove('is-remote', 'is-remote-code');
    $('remote-gate').hidden = true;
    $('remote-bar').hidden = true;
    await h.boot();
    await h.switchView('devices');
  }
  let loading = null;
  function onState(state, info) {
    const r = appState.remote;
    Object.assign(r, { state, message: info.message || '', level: info.level || r.level, name: info.name || r.name, folders: info.folders || [], unlockHours: info.unlockHours });
    document.body.classList.toggle('is-remote-code', r.level === 'code');
    if (state === 'signed_out') {
      appState.remote = null;
      document.body.classList.remove('is-remote', 'is-remote-code');
      $('remote-gate').hidden = $('remote-bar').hidden = true;
      return h.sessionEnded('Your session has ended. Sign in again.');
    }
    drawRemote();
    if (state === 'ready') {
      // First open, and after every reconnect: the computer's saved state is
      // the truth, so nothing is lost or shown twice.
      loading = (loading || Promise.resolve()).then(async () => {
        if (appState.remote !== r) return;
        const { user } = await api('/api/me');
        appState.user = { ...user, workspaceDir: r.folders?.[0] || '' };
        appState.dirs = r.folders || [];
        appState.codeServerId = 'local';
        appState.codeCwd = r.folders?.[0] || '';
        await h.refreshConnections();
        const open = appState.activeSessionId;
        await h.refreshSessions(false);
        if (open && appState.sessions.some((s) => s.id === open)) await h.selectSession(open, { openView: false });
        else if (!appState.sessions.length) await h.createNewSession('chat');
        if (appState.view === 'code') h.renderCodeView();
        r.loaded = true;
        drawRemote();
      }).catch((err) => appState.remote === r && showToast(err.message));
    }
  }
  function drawRemote() {
    const r = appState.remote;
    if (!r) return;
    const bar = $('remote-bar');
    bar.hidden = false;
    bar.dataset.state = r.state;
    const text = node('div', 'remote-bar-text');
    text.append(node('strong', '', `Running on ${r.name}`));
    if (BAR[r.state]) text.append(node('span', '', BAR[r.state]));
    else text.append(node('span', '', r.level === 'code' ? 'Tools work in the folders set there.' : 'Chat only, no access to its files.'));
    bar.replaceChildren(node('span', 'remote-dot'), text, button('Leave', 'btn-secondary', run(leave)));

    // Locked, gone, or nothing loaded yet: cover the chat with a plain page.
    const gate = $('remote-gate');
    const gone = ['removed', 'expired', 'not_paired'].includes(r.state);
    const show = r.state === 'locked' || gone || !r.loaded;
    gate.hidden = !show;
    if (!show) return;
    const box = node('div', 'auth-box');
    const title = r.state === 'locked' ? 'Confirm it is you' : gone ? 'This device has no access' : r.state === 'offline' ? `${r.name} is offline` : r.state === 'off' ? 'Remote control is off' : `Opening ${r.name}…`;
    box.append(node('h2', '', title));
    const message = r.state === 'locked'
      ? `${r.name} asks this device to check who is using it, then stays open for ${(r.unlockHours || 168) >= 48 ? `${Math.round((r.unlockHours || 168) / 24)} days` : `${r.unlockHours} hours`}.`
      : r.message || (r.state === 'offline' ? 'Turn the computer on and start Virelia. This page connects by itself.' : r.state === 'off' ? 'Turn it on at the computer, in Settings, Remote control.' : r.state === 'reconnecting' ? 'The connection is slow or was interrupted. Trying again.' : 'Setting up an encrypted connection.');
    box.append(node('p', '', message));
    if (r.state === 'locked') {
      const b = button('Unlock', 'btn-primary btn-full', run(async () => {
        b.disabled = true;
        try {
          await r.client.unlock();
        } finally {
          b.disabled = false;
        }
      }));
      b.id = 'btn-remote-unlock';
      box.append(b);
    } else if (r.state === 'offline') box.append(node('p', '', STAYS_HERE));
    if (gone) {
      box.append(button('Pair again', 'btn-primary btn-full', run(async () => {
        await forgetComputer(account, r.id);
        await leave();
        $('device-code')?.focus();
      })));
    }
    box.append(button('Back to my devices', 'btn-secondary btn-full', run(leave)));
    gate.replaceChildren(box);
  }

  // The app's API calls while a computer is open: the same paths, sent to it
  // through the channel, with only the fields it accepts from here.
  async function remoteApi(path, opts = {}) {
    const { client } = appState.remote;
    const method = (opts.method || 'GET').toUpperCase();
    const p = path.split('?')[0];
    let body = opts.json;
    if (method === 'POST' && p === '/api/sessions') {
      const code = body.kind === 'session';
      body = { kind: code ? 'session' : 'chat', title: String(body.title || '').slice(0, 80), mode: body.mode || 'auto', clientId: randomId(12), ...(code ? { cwd: body.cwd || '', readOnly: Boolean(body.readOnly) } : {}) };
    } else if (method === 'POST' && p.endsWith('/messages')) {
      if (body.isShell || body.attachments?.length) throw new Error('Files and direct commands are only available at the computer.');
      body = { text: body.text, forceTier: body.forceTier || null, thinking: body.thinking || 'auto', webSearch: body.webSearch || 'auto', clientId: randomId(12) };
    } else if (method === 'PATCH') {
      body = Object.fromEntries(Object.entries(body || {}).filter(([k]) => ['title', 'mode', 'readOnly'].includes(k)));
      if (body.title) body.title = body.title.slice(0, 80);
      if (!Object.keys(body).length) throw new Error('This can only be changed at the computer.');
    } else if (method === 'GET' || method === 'DELETE') body = undefined;
    return client.request(method, p, body);
  }

  /** Approving from here: the exact action, then a device check bound to it. */
  async function approve(id) {
    const { client } = appState.remote;
    const c = await client.challenge(id);
    const a = c.action;
    // Routine, and the person was checked a moment ago: one tap is enough.
    if (!c.exact && c.windowUntil > Date.now()) return send(false);
    async function send(exact) {
      const r = await client.approve(id, c, { exact });
      if (r.ok === false) throw new Error(r.error || 'The computer did not run it.');
      showToast('Approved');
      return true;
    }
    const what = a.type === 'bash' ? 'Run this command' : a.type === 'write' ? `Write this file: ${a.target}` : a.type === 'web' ? 'Search the web for' : a.type;
    return new Promise((ok) => {
      const box = node('div', 'remote-approve');
      box.append(node('p', 'picker-option-title', `${what} on ${appState.remote.name}?`));
      if (a.cwd) box.append(node('p', 'panel-sub', `In ${a.cwd}`));
      box.append(node('pre', 'approval-cmd', a.type === 'write' ? a.content : a.target));
      box.append(node('p', 'panel-sub', c.exact ? 'This one needs its own check.' : 'After this check, routine approvals need only a tap for 15 minutes.'));
      const go = button('Check and allow', 'btn-primary', async () => {
        go.disabled = true;
        try {
          if (!c.exact) await client.openWindow();
          await send(c.exact);
          $('picker-dialog').close();
          ok(true);
        } catch (err) {
          showToast(err.message);
          $('picker-dialog').close();
          ok(false);
        }
      });
      go.id = 'btn-remote-approve';
      box.append(actions(go, button('Not now', 'btn-secondary', () => {
        $('picker-dialog').close();
        ok(false);
      })));
      h.openPicker('Allow this action', '');
      $('picker-body').append(box);
    });
  }

  return {
    setStatus,
    refreshPanel,
    /** Quiet load at start-up, for the indicator and "Continue remotely". */
    loadStatus: () => local('', 'GET').then(setStatus).catch(() => {}),
    shareRow,
    refreshDevices,
    takeCode(code) {
      pendingCode = formatCode(normalizeCode(code));
      return Boolean(pendingCode);
    },
    hasCode: () => Boolean(pendingCode),
    hasComputers: () => api('/api/devices').then((r) => r.devices.some((d) => d.kind === 'computer')).catch(() => false),
    remoteApi,
    approve,
    closeRemote: () => appState.remote?.client.close(),
  };
}
