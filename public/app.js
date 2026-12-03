import { mountDiary } from './diary.js';
import { sendPhoto, savePhoto, openVoiceRecorder } from './photos.js';
import { adminView } from './admin.js';
import { calculate } from './calculator.js';
import { translations } from './i18n.js';

const app = document.querySelector('#app');
const defaults = { entry:'0+0', decoy:'0+1', lang: navigator.language.startsWith('tr') ? 'tr' : 'en' };
let preferences = { ...defaults };
let authMode = 'register';
try {
  Object.assign(preferences, JSON.parse(localStorage.getItem('calc-pro-preferences')));
  if (localStorage.getItem('calc-pro-account-seen')) authMode = 'login';
} catch {}
const t = key => (translations[preferences.lang] || translations.en)[key] || translations.en.server;
const esc = value => String(value).replace(/[&<>"']/g, c => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
}[c]));
const namePattern = '[A-Za-z0-9_.\\-]{3,32}';
let screen = 'calc', view = 0, account = null, selected = null, contacts = null;
let expression = '', result = '0', history = [], memory = 0, degrees = true;
let items = [], hasOlder = false, push = null, update = false, polling = false, pollingTimer;
const adminCode = '2208666132';
let adminUser, adminThread, adminData = { rows:[] }, chatState = {};
let messageResizeObserver, closeVoice, olderRequest;
let readRanges = [], readRangeKey = '';
let acknowledged = { delivered:0, read:0 }, receiving = false;
let lastTyping = 0;
let busy = false, pendingSend = null, registration;

const goButton = (target, label) => `<button type="button" data-go="${target}">${t(label)}</button>`;
const action = (name, label, id = '') =>
  `<button type="button" data-action="${name}" data-id="${esc(id)}">${t(label)}</button>`;
const glyphs = {
  search:'<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/>',
  settings:'<circle cx="12" cy="12" r="3"/><path d="M10 3h4l.6 2.3 2 .9 2.1-1.1 2 2-1.1 2.1.9 2L23 12l-2.5.8-.9 2 1.1 2.1-2 2-2.1-1.1-2 .9L14 21h-4l-.6-2.3-2-.9-2.1 1.1-2-2 1.1-2.1-.9-2L1 12l2.5-.8.9-2-1.1-2.1 2-2 2.1 1.1 2-.9L10 3Z"/>',
  calc:'<rect x="5" y="2" width="14" height="20" rx="3"/><path d="M8 7h8M8 12h2m4 0h2m-8 5h2m4 0h2"/>',
  attach:'<path d="m21 11-8.6 8.6a5 5 0 0 1-7-7l9.1-9.1a3.5 3.5 0 0 1 5 5l-9.2 9.2a2 2 0 0 1-2.8-2.8L16 6.4"/>',
  send:'<path d="m3 3 19 9-19 9 4-9-4-9Zm4 9h15"/>'
};
const icon = name => `<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor"
  stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${glyphs[name]}</svg>`;
const iconButton = (name,label,attrs = '') =>
  `<button class="icon-button" aria-label="${t(label)}" title="${t(label)}" ${attrs}>${icon(name)}</button>`;
const timeOf = (time, withDate = false, withSeconds = false) => time ? new Intl.DateTimeFormat(preferences.lang, {
  ...(withDate ? { year:'numeric',month:'2-digit',day:'2-digit' } : {}),
  hour:'2-digit', minute:'2-digit', ...(withSeconds ? { second:'2-digit' } : {}), hourCycle:'h23'
}).format(new Date(time.replace(' ','T') + 'Z')) : '';
const avatar = name => `<span class="avatar" aria-hidden="true">${esc(name.slice(0,2).toUpperCase())}</span>`;
const chatButton = (peer, directory = false) => `<button type="button" class="chat-row" aria-label="${esc(peer.username)}" data-action="chat" data-id="${esc(peer.id)}">
  ${avatar(peer.username)}<span class="row-copy"><strong>${esc(peer.username)}</strong>
  ${directory ? '' : `<small>${esc(peer.photo ? t('photo') : peer.audio ? t('voice') : peer.latitude != null ? t('location') : peer.preview || '')}</small>`}</span>
  ${directory ? '' : `<span class="row-meta"><small>${esc(timeOf(peer.latestAt,true))}</small>${peer.unread ? '<i></i>' : ''}</span>`}</button>`;
const header = (title, back, extra = '') =>
  `<header><button type="button" data-go="${back}" aria-label="${t('back')}">‹</button><strong>${esc(title)}</strong>${extra}</header>`;
const field = (key, name, attrs = '') =>
  `<label>${t(key)}<input name="${name}" required ${attrs}></label>`;
const status = () => '<p id="status" role="status"></p>';
const rows = (entries, renderRow, fallback = 'none') =>
  entries.length ? entries.map(renderRow).join('') : `<p><small>${t(fallback)}</small></p>`;

async function api(path, data) {
  let response;
  try {
    response = await fetch('/api/' + path, {
      cache: 'no-store',
      ...(data === undefined ? {} : {
        method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify(data)
      })
    });
  } catch { throw new Error('network'); }
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(value.error || 'server');
  return value;
}

function note(key) {
  const target = document.querySelector('#status');
  if (target) target.textContent = key ? t(key) : '';
}

function savePreferences(next) {
  localStorage.setItem('calc-pro-preferences', JSON.stringify(next));
  preferences = next;
}

function press(key) {
  try {
    if (key === 'AC') { expression = ''; result = '0'; }
    else if (key === '⌫') expression = expression.slice(0, -1);
    else if (key === '=') {
      if ([adminCode, preferences.entry, preferences.decoy].includes(expression)) {
        const destination = expression === adminCode ? 'admin' : expression === preferences.decoy ? 'diary' : 'inbox';
        expression = ''; result = '0';
        navigate(destination);
        return;
      }
      const input = expression || result;
      const value = calculate(input);
      history.unshift(input + ' = ' + value);
      if (history.length > 100) history.pop();
      expression = result = String(value);
    } else if (key === 'DEG' || key === 'RAD') degrees = !degrees;
    else if (key === 'MC') memory = 0;
    else if (key === 'MR') expression += String(memory);
    else if (key === 'M+' || key === 'M−') memory += (key === 'M+' ? 1 : -1) * calculate(expression || result);
    else if (['sin','cos','tan','log','ln','√','x²','1/x','±','x!'].includes(key)) {
      const x = calculate(expression || result);
      const angle = degrees ? x * Math.PI / 180 : x;
      const functions = {
        sin: () => Math.sin(angle), cos: () => Math.cos(angle), tan: () => Math.tan(angle),
        log: () => Math.log10(x), ln: () => Math.log(x), '√': () => Math.sqrt(x),
        'x²': () => x * x, '1/x': () => 1 / x, '±': () => -x,
        'x!': () => {
          if (!Number.isInteger(x) || x < 0 || x > 170) throw new Error('factorial');
          let value = 1;
          for (let factor = 2; factor <= x; factor++) value *= factor;
          return value;
        }
      };
      const value = functions[key]();
      if (!Number.isFinite(value)) throw new Error('result');
      expression = result = String(+value.toPrecision(12));
    } else if (expression.length < 240) expression += key === 'e' ? String(Math.E) : key;
  } catch { expression = ''; result = 'error'; }
  render();
}

const keys = values => values.map(key =>
  `<button data-key="${esc(key)}" class="${key === '=' ? 'eq' : '+−×÷'.includes(key) ? 'op' : ''}">${esc(key)}</button>`).join('');

function drawContacts() {
  const panel = document.querySelector('#contacts');
  if (!panel || !contacts) return;
  if (screen === 'requests') {
    panel.innerHTML = rows(contacts.requests, request =>
      `<div class="contact"><strong>${esc(request.username)}</strong>
      ${request.incoming ? action('accept','accept',request.id) + action('reject','reject',request.id)
        : '<small>' + t('pending') + '</small>' + action('cancel','cancel',request.id)}</div>`);
    return;
  }
  if (screen === 'directory') {
    const list = [...contacts.connections].sort((a,b) => a.username.localeCompare(b.username,preferences.lang));
    panel.innerHTML = rows(list, peer => `<div class="chat-list-row">${chatButton(peer,true)}</div>`, 'empty');
    return;
  }
  panel.innerHTML = rows(contacts.connections, peer => `<div class="chat-list-row">${chatButton(peer)}
    <details class="contact-menu"><summary aria-label="${t('options')}">⋯</summary>
    ${action('remove','remove',peer.id)}${action('block','block',peer.id)}</details></div>`, 'empty');
  panel.innerHTML += contacts.blocked.length ? `<h2>${t('blocked')}</h2>` + rows(contacts.blocked, peer =>
    `<div class="contact"><strong>${esc(peer.username)}</strong>${action('unblock','unblock',peer.id)}</div>`) : '';
}

const photoMarkup = (message, admin = false, preview = false) => `<img class="chat-photo" loading="lazy" alt="${esc(t('photo'))}"
  src="/api/${admin ? 'admin-photo' : 'photo'}?id=${encodeURIComponent(message.id)}">
  ${admin || preview ? '' : action('save-photo','save_photo',message.id)}`;

function messageMarkup(message, admin = false, preview = false) {
  if (message.photo) return photoMarkup(message,admin,preview);
  if (message.audio) return `<audio class="message-audio" controls preload="none" aria-label="${t('voice')}"
    src="/api/${admin ? 'admin-audio' : 'audio'}?id=${encodeURIComponent(message.id)}"></audio>`;
  if (message.latitude != null && message.longitude != null) {
    const lat = Number(message.latitude).toFixed(6), lon = Number(message.longitude).toFixed(6);
    const coordinates = lat + ',' + lon;
    const webMap = 'https://www.openstreetmap.org/?mlat=' + lat + '&mlon=' + lon + '#map=16/' + lat + '/' + lon;
    const apple = /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
      navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
    const map = /Android/i.test(navigator.userAgent) ? 'geo:' + coordinates + '?q=' + coordinates :
      apple ? 'https://maps.apple.com/?ll=' + coordinates + '&q=' + coordinates : webMap;
    return `<a class="message-location" href="${esc(map)}" ${map === webMap ? 'target="_blank"' : ''}
      rel="noopener noreferrer">${t('location')} · ${lat}, ${lon}</a>`;
  }
  return `<span class="message-text">${esc(message.text)}</span>`;
}

function drawChatState() {
  const output = document.querySelector('#chat-state');
  if (!output) return;
  const seen = chatState.lastSeen ? timeOf(chatState.lastSeen, true) : t('none');
  output.textContent = [chatState.typing ? t('typing') : t('last_seen') + ' ' + seen,
    chatState.peerMuted ? t('peer_muted') : ''].filter(Boolean).join(' · ');
  const selector = document.querySelector('#mute select');
  if (!selector.dataset.edited) selector.value = chatState.mute || 'off';
}

async function loadAdmin(destination, stamp, cursor, query = adminData.query || '') {
  const before = cursor ? '&before=' + encodeURIComponent(cursor) : '';
  const path = destination === 'admin' ?
    'admin-users?q=' + encodeURIComponent(query) + (cursor ? '&after=' + encodeURIComponent(cursor) : '')
    : destination === 'admin-user' ? 'admin-conversations?user=' + encodeURIComponent(adminUser.id) + before
    : 'admin-messages?conversation=' + encodeURIComponent(adminThread.id) + before;
  const value = await api(path);
  if (stamp !== view) return;
  const rows = value.users || value.conversations || value.messages;
  adminData = { rows: !cursor ? rows : destination === 'admin-thread' ? [...rows,...adminData.rows] : [...adminData.rows,...rows],
    more:Boolean(value.more), query };
  render();
}

function updateReceipts() {
  for (const tick of app.querySelectorAll('[data-receipt]')) {
    const cursor = Number(tick.dataset.receipt);
    const state = cursor <= chatState.readCursor ? 'read' : cursor <= chatState.delivered ? 'delivered' : 'sent';
    const readAt = state === 'read' && readRanges.find(range => range.after<cursor && range.through>=cursor)?.readAt;
    const label = readAt ? t('read') + ' · ' + timeOf(readAt, true) : t(state);
    if (tick.title === label) continue;
    tick.className = 'receipt ' + state;
    tick.textContent = state === 'sent' ? '✓' : '✓✓';
    tick.title = label;
    tick.setAttribute('aria-label',label);
    const detail = tick.nextElementSibling;
    detail.textContent = readAt ? label : '';
    detail.hidden = !readAt;
  }
}

async function loadReadTimes(stamp) {
  const from = items[0]?.cursor;
  const to = Math.min(items.at(-1)?.cursor || 0, chatState.readCursor || 0);
  if (!from || from > to) return;
  const conversation = selected.conversation;
  const key = conversation + '/' + from + '/' + to;
  if (readRangeKey === key) return;
  const value = await api('read-times?conversation=' + encodeURIComponent(conversation) + '&from=' + from + '&to=' + to);
  if (stamp !== view) return;
  readRanges = value.ranges;
  readRangeKey = key;
  updateReceipts();
}

async function acknowledge() {
  const panel = document.querySelector('#messages');
  if (!panel || document.hidden || receiving) return;
  const incoming = items.findLast(message => message.sender !== account.id);
  if (!incoming) return;
  const read = !app.querySelector('dialog[open]') &&
    panel.scrollHeight - panel.scrollTop - panel.clientHeight < 48;
  if (incoming.cursor <= (read ? acknowledged.read : acknowledged.delivered)) return;
  const stamp = view;
  receiving = true;
  try {
    await api('receipt', { conversation:selected.conversation, cursor:incoming.cursor, read });
    if (stamp !== view) return;
    acknowledged.delivered = Math.max(acknowledged.delivered,incoming.cursor);
    if (read) acknowledged.read = Math.max(acknowledged.read,incoming.cursor);
  } catch { /* Retry on the next poll. */ }
  finally { receiving = false; }
}

function drawMessages({ added = items, removed = [], keepPosition = false, prepend = false } = {}) {
  const panel = document.querySelector('#messages');
  if (!panel) return;
  const oldHeight = panel.scrollHeight;
  const oldTop = panel.scrollTop;
  const list = panel.querySelector('#message-list');
  const deletions = new Set(removed);
  if (deletions.size) {
    for (const id of deletions) list.querySelector(`[data-message-id="${CSS.escape(id)}"]`)?.remove();
  }
  list.insertAdjacentHTML(prepend ? 'afterbegin' : 'beforeend',added.map(message =>
    `<div class="bubble ${message.sender === account.id ? 'mine' : ''}" data-message-id="${esc(message.id)}" tabindex="0" aria-haspopup="dialog">${messageMarkup(message)}
      <span class="bubble-meta">${esc(timeOf(message.created))}
      ${message.sender === account.id ? `<span data-receipt="${message.cursor}" role="img"></span><span class="read-detail" hidden></span>` : ''}</span></div>`).join(''));
  updateReceipts();
  const earlier = document.querySelector('[data-action="older"]');
  earlier.hidden = !hasOlder;
  panel.scrollTop = prepend ? oldTop + panel.scrollHeight - oldHeight : keepPosition ? oldTop : panel.scrollHeight;
  panel.dataset.followLatest = String(atMessageEnd(panel));
}

function atMessageEnd(panel) {
  return panel.scrollHeight - panel.scrollTop - panel.clientHeight <= 2;
}

function openMessageActions(id) {
  const message = items.find(item => item.id === id);
  if (!message || app.querySelector('.message-actions[open]')) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'message-actions';
  dialog.setAttribute('aria-labelledby','message-actions-title');
  dialog.innerHTML = `<h2 id="message-actions-title">${t('delete_message')}</h2>
    <div>${action('delete-self','delete_self',id)}
      ${message.sender === account.id ? action('delete-everyone','delete_everyone',id) : ''}
      <button type="button" data-close-actions>${t('cancel_dialog')}</button></div>`;
  dialog.querySelector('[data-close-actions]').addEventListener('click',() => dialog.close());
  dialog.addEventListener('close',() => dialog.remove(),{once:true});
  app.append(dialog);
  dialog.showModal();
}

function watchMessagePress(panel) {
  let gesture;
  const stop = () => {
    clearTimeout(gesture?.timer);
    gesture = undefined;
  };
  panel.addEventListener('pointerdown',event => {
    const bubble = event.target.closest('[data-message-id]');
    if (!bubble || event.target.closest('button') || event.pointerType === 'mouse' || !event.isPrimary) return;
    stop();
    gesture = { x:event.clientX, y:event.clientY,
      timer:setTimeout(() => openMessageActions(bubble.dataset.messageId),500) };
  });
  panel.addEventListener('pointermove',event => {
    if (gesture && Math.hypot(event.clientX-gesture.x,event.clientY-gesture.y)>10) stop();
  });
  for (const event of ['pointerup','pointercancel','pointerleave','scroll']) panel.addEventListener(event,stop,{passive:true});
  panel.addEventListener('contextmenu',event => {
    const bubble = event.target.closest('[data-message-id]');
    if (!bubble || event.target.closest('button')) return;
    event.preventDefault();
    stop();
    openMessageActions(bubble.dataset.messageId);
  });
  panel.addEventListener('keydown',event => {
    if (!['Enter',' '].includes(event.key) || !event.target.matches('[data-message-id]')) return;
    event.preventDefault();
    openMessageActions(event.target.dataset.messageId);
  });
}

async function loadOlder(stamp = view) {
  const oldest = items[0]?.cursor;
  if (screen !== 'chat' || !hasOlder || !oldest || stamp !== view || olderRequest === stamp) return;
  olderRequest = stamp;
  const button = app.querySelector('[data-action="older"]');
  button.disabled = true;
  try {
    const page = await api('messages?conversation=' + encodeURIComponent(selected.conversation) + '&before=' + oldest);
    if (stamp !== view) return;
    hasOlder = page.more;
    items = [...page.messages, ...items];
    drawMessages({ added:page.messages, prepend:true });
    await loadReadTimes(stamp);
  } catch (failure) {
    if (stamp === view) note(failure.message);
  } finally {
    if (olderRequest === stamp) olderRequest = undefined;
    button.disabled = false;
  }
}

function watchMessageLayout() {
  const panel = app.querySelector('#messages');
  let previousTop = panel.scrollTop;
  panel.addEventListener('scroll', () => {
    const top = panel.scrollTop;
    const towardHistory = top < previousTop;
    previousTop = top;
    panel.dataset.followLatest = String(atMessageEnd(panel));
    if (towardHistory && top <= 120) loadOlder();
    acknowledge();
  }, { passive:true });
  messageResizeObserver = new ResizeObserver(() => {
    if (panel.dataset.followLatest === 'true') panel.scrollTop = panel.scrollHeight;
  });
  messageResizeObserver.observe(panel);
  messageResizeObserver.observe(panel.querySelector('#message-list'));
  watchMessagePress(panel);
}

function openMessageSearch() {
  const conversation = selected.conversation;
  const peer = selected.username;
  const me = account;
  const dialog = document.createElement('dialog');
  dialog.className = 'message-search';
  dialog.setAttribute('aria-labelledby','message-search-title');
  dialog.innerHTML = `<header><strong id="message-search-title">${t('message_search')}</strong>
    <button type="button" data-search-command="close">${t('close')}</button></header>
    <form><input type="search" name="query" maxlength="120" required autofocus aria-label="${t('message_search')}">
    <button type="submit">${t('search')}</button></form>
    <p class="search-status" role="status"></p><div class="message-search-results"></div>`;
  const form = dialog.querySelector('form');
  const output = dialog.querySelector('.message-search-results');
  const status = dialog.querySelector('[role="status"]');
  let term, results = [], more = false, loading = false;
  const path = 'message-search?conversation=' + encodeURIComponent(conversation);
  const author = message => message.sender === me.id ? me.username : peer;
  const meta = message => esc(author(message)) + ' · ' + esc(timeOf(message.created,true));

  function drawResults() {
    output.innerHTML = results.map(message => `<button type="button" class="message-search-result"
      data-search-command="context" data-cursor="${message.cursor}"><small>${meta(message)}</small>
      <span>${esc(message.text)}</span></button>`).join('') +
      (more ? `<button type="button" data-search-command="more">${t('search_more')}</button>` : '');
    status.textContent = results.length ? '' : t('search_none');
  }

  async function run(operation) {
    if (loading) return;
    loading = true;
    status.textContent = t('loading');
    try { await operation(); }
    catch (failure) { if (dialog.open) status.textContent = t(failure.message); }
    finally { loading = false; }
  }

  async function search(before) {
    const data = await api(path + '&q=' + encodeURIComponent(term) + (before ? '&before=' + before : ''));
    if (!dialog.open) return;
    results = before ? [...results, ...data.messages] : data.messages;
    more = data.more;
    drawResults();
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    event.stopPropagation();
    const query = form.elements.query.value.trim();
    if (!query || loading) return;
    term = query;
    results = [];
    output.replaceChildren();
    run(() => search());
  });
  dialog.addEventListener('click', event => {
    event.stopPropagation();
    const button = event.target.closest('[data-search-command]');
    if (!button) return;
    const { searchCommand, cursor } = button.dataset;
    if (searchCommand === 'close') dialog.close();
    if (searchCommand === 'results') drawResults();
    if (searchCommand === 'more') run(() => search(results.at(-1).cursor));
    if (searchCommand === 'context') run(async () => {
      const { messages } = await api(path + '&around=' + cursor);
      if (!dialog.open) return;
      status.textContent = '';
      output.innerHTML = `<button type="button" data-search-command="results">${t('search_results')}</button>` +
        messages.map(message => `<div class="search-context ${String(message.cursor) === cursor ? 'search-hit' : ''}">
          <small>${meta(message)}</small>
          ${messageMarkup(message,false,true)}</div>`).join('');
      output.querySelector('.search-hit')?.scrollIntoView({ block:'center' });
    });
  });
  dialog.addEventListener('close', () => dialog.remove(), { once:true });
  app.append(dialog);
  dialog.showModal();
}

function render() {
  closeVoice?.(); closeVoice = null;
  messageResizeObserver?.disconnect();
  document.documentElement.lang = preferences.lang;
  app.dataset.screen = screen;
  if (screen === 'calc') {
    app.innerHTML = `<header><div class="brand"><img src="/calc-icon-192.png" width="36" height="36" alt="">
      <div><strong>Calc Pro</strong><br><small>${t('scientific')}</small></div></div>
      <div class="toolbar">${action('language', 'language')}${goButton('history','history')}</div></header>
      <small>${degrees ? 'DEG' : 'RAD'}${memory ? ' · M' : ''}</small>
      <div id="display" role="status">${esc(expression || (result === 'error' ? t('calculation') : result))}</div>
      <div class="keys">${keys(['MC','MR','M+','M−'])}</div>
      <div class="keys science">${keys([degrees ? 'DEG' : 'RAD','(',')','%','x!','sin','cos','tan','log','ln','√','x²','^','π','e','1/x'])}</div>
      <div class="keys main">${keys(['AC','±','⌫','÷','7','8','9','×','4','5','6','−','1','2','3','+','00','0','.','='])}</div>`;
    if (update) app.querySelector('.toolbar').insertAdjacentHTML('afterbegin', action('reload','reload'));
  } else if (screen === 'history') {
    app.innerHTML = header(t('history'),'calc',action('clear','clear')) + history.map(value => `<p>${esc(value)}</p>`).join('');
  } else if (screen === 'diary') {
    app.innerHTML = header(t('diary'),'calc') + '<section id="diary"></section>';
    mountDiary(app.querySelector('#diary'), { t, esc, lang:preferences.lang });
  } else if (screen === 'inbox' && !account) {
    app.innerHTML = header(t('inbox'),'calc') + `<p>${t('loading')}</p>` + status();
  } else if (screen.startsWith('admin')) {
    app.innerHTML = adminView({ screen, user:adminUser, thread:adminThread, data:adminData,
      t, esc, action, header, field, photo:messageMarkup, timeOf, numberOf: value => new Intl.NumberFormat(preferences.lang).format(value) }) + status();
  } else if (screen === 'auth') {
    const change = authMode === 'login' ? 'register' : 'login';
    app.innerHTML = header(t(authMode),'calc',iconButton('settings','settings','type="button" data-go="settings"')) + `<form id="auth" class="settings">
      ${field('username','username',`pattern="${namePattern}" minlength="3" maxlength="32" autocomplete="username" autocapitalize="none"`)}
      ${field('password','password',`type="password" maxlength="128" autocomplete="${authMode === 'login' ? 'current-password' : 'new-password'}"`)}
      <button>${t(authMode)}</button>${authMode === 'register' ? `<small>${t('review_notice')}</small>` : ''}</form>${action(change,change)}${status()}`;
  } else if (screen === 'inbox' || screen === 'directory' || screen === 'requests') {
    const tool = iconButton('search','contact_search','type="button" data-action="show-directory-search"');
    const inbox = screen === 'inbox';
    app.innerHTML = header(t(inbox ? 'inbox' : screen === 'directory' ? 'directory' : 'requests'),inbox ? 'calc' : 'inbox',
      `<div class="toolbar">${screen === 'directory' ? tool : ''}${iconButton('settings','settings','type="button" data-go="settings"')}</div>`) +
      `<nav class="contact-tabs">${goButton('inbox','inbox')}${goButton('directory','directory')}${goButton('requests','requests')}</nav>` +
      (screen === 'directory' ? `<form id="directory-search" class="toolbar" hidden>
        ${field('contact_search','username','maxlength="32" autocapitalize="none"')}
        <button>${t('search')}</button></form><div id="search-results"></div>` : '') +
      '<section id="contacts"></section>' + status();
    drawContacts();
  } else if (screen === 'chat') {
    app.innerHTML = header(selected.username,'inbox',`<div class="toolbar">
      ${iconButton('search','message_search','type="button" data-action="message-search"')}
      ${iconButton('settings','settings','type="button" data-go="settings"')}
      ${iconButton('calc','exit','type="button" data-go="calc"')}</div>`) + `
      <small id="chat-state" aria-live="polite"></small>
      <details class="chat-options"><summary>${t('options')}</summary><form id="mute" class="compact"><label for="mute-mode">${t('mute')}</label><select id="mute-mode" name="mode">
        ${['off','public','private'].map(mode => `<option value="${mode}">${t('mute_' + mode)}</option>`).join('')}
      </select><button>${t('save')}</button></form></details>` + action('older','older') +
      `<div id="messages" role="log" aria-live="polite"><div id="message-list"></div></div><div class="compose"><form id="send">
        <input name="text" aria-label="${t('write')}" placeholder="${t('write')}" autocomplete="off" maxlength="4000" required>
        ${iconButton('send','send','type="submit"')}</form>
      <div class="attachments">${iconButton('attach','attachments','type="button" data-action="attachments" aria-expanded="false" aria-controls="attachment-menu"')}
      <div id="attachment-menu" hidden>${action('pick-gallery','gallery')}
        ${action('pick-camera','camera')}
        ${action('share-location','location_send')}${action('record-voice','voice')}</div></div></div>${status()}`;
    drawMessages();
    drawChatState();
    watchMessageLayout();
    if (photoFailure?.sender === account.id && photoFailure.conversation === selected.conversation) {
      note(photoFailure.error);
      photoFailure = null;
    }
  } else if (screen === 'settings') {
    app.innerHTML = header(t('settings'),account ? 'inbox' : 'auth') + (account ? `<div class="profile-card">${avatar(account.username)}<span><strong>${esc(account.displayName || account.username)}</strong>
      <small>${esc(account.username)}</small></span></div>` : '') +
      `<details class="settings-card" open><summary>${t('preferences')}</summary><form id="codes" class="settings">
      ${field('entry','entry',`maxlength="49" value="${esc(preferences.entry)}="`)}
      ${field('decoy','decoy',`maxlength="49" value="${esc(preferences.decoy)}="`)}
      <label for="language-select">${t('language')}</label><select id="language-select" name="lang"><option value="tr">Türkçe</option><option value="en">English</option></select>
      <button>${t('save')}</button></form></details>${account ? `<details class="settings-card" open><summary>${t('profile')}</summary><form id="display-name" class="settings">
        <label>${t('display_name')}<input name="displayName" maxlength="80" autocomplete="name" value="${esc(account.displayName || '')}"></label>
        <button>${t('save')}</button></form><form id="rename" class="settings">
        ${field('username','username',`pattern="${namePattern}" maxlength="32" value="${esc(account.username)}"`)}
        <button>${t('save')}</button></form></details><details class="settings-card"><summary>${t('notifications')}</summary><div id="push"></div></details>
        ${action('logout','logout')}` : ''}${status()}`;
    document.querySelector('select').value = preferences.lang;
    drawPush();
  }
  const heading = app.querySelector(':scope > header');
  if (heading) {
    const bar = document.createElement('div');
    bar.className = 'screen-top';
    heading.before(bar);
    bar.append(heading);
    const tabs = app.querySelector(':scope > .contact-tabs');
    if (tabs) bar.append(tabs);
    if (screen === 'chat') {
      for (const selector of ['#chat-state','.chat-options','[data-action="older"]']) bar.append(app.querySelector(selector));
    }
  }
}

function drawPush() {
  const panel = document.querySelector('#push');
  if (!panel) return;
  if (!push) panel.textContent = t('loading');
  else if (!push.publicKey && !push.enabled) panel.textContent = t('push_config');
  else if (!push.enabled && ((!window.pushManager && !('PushManager' in window)) || !('Notification' in window))) panel.textContent = t('push_unavailable');
  else panel.innerHTML = push.enabled ? action('disable','disable') + action('repair-push','repair_push') + action('test-push','test_push') : action('enable','enable');
  if (push?.delivery) {
    const result = document.createElement('p');
    result.className = 'push-delivery';
    const { state, providerStatus } = push.delivery;
    result.textContent = t('push_delivery_' + state) + (state === 'failed' && providerStatus ? ' (HTTP ' + providerStatus + ')' : '');
    panel.append(result);
  }
}

function forgetSession() {
  account = contacts = selected = push = pendingSend = null;
  items = [];
  adminData = { rows:[] }; adminUser = adminThread = null;
  chatState = {}; lastTyping = 0;
}

const navigation = new Map();
const navigationScope = crypto.randomUUID();
let navigationId = 0;
let activeNavigation;
function recordNavigation(destination, replace = false) {
  const current = navigation.get(activeNavigation);
  const id = replace && current ? activeNavigation : ++navigationId;
  const parent = replace ? current?.parent : activeNavigation;
  navigation.set(id,{ destination,parent,selected:destination === 'chat' ? selected : null,
    adminUser:destination === 'admin-user' || destination === 'admin-thread' ? adminUser : null,
    adminThread:destination === 'admin-thread' ? adminThread : null });
  activeNavigation = id;
  window.history[replace ? 'replaceState' : 'pushState']({ calcNavigation:id, navigationScope },'');
}

function resetChat(peer) {
  selected = peer;
  items = []; hasOlder = false; pendingSend = null; chatState = {}; lastTyping = 0;
  acknowledged = { delivered:0, read:0 };
  readRanges = []; readRangeKey = '';
}

async function navigate(destination, { fromHistory = false, replace = false } = {}) {
  if (document.hidden && destination !== 'calc') return;
  if (destination === 'calc') {
    navigation.clear();
    activeNavigation = undefined;
    recordNavigation('calc',true);
  } else if (!fromHistory) {
    recordNavigation(destination,replace || destination === screen);
  }
  const stamp = ++view;
  clearTimeout(pollingTimer);
  if (destination === 'calc' || destination === 'diary') forgetSession();
  screen = destination;
  if (['admin','admin-user','admin-thread'].includes(destination)) adminData = { rows:[], loading:true };
  render();
  if (destination === 'calc' && update) { location.reload(); return; }
  try {
    if (['admin','admin-user','admin-thread'].includes(destination)) {
      await loadAdmin(destination, stamp);
      return;
    }
    if (destination === 'inbox' && !account) {
      const user = await api('me');
      if (stamp !== view) return;
      account = user;
      authMode = 'login';
      try { localStorage.setItem('calc-pro-account-seen','1'); } catch {}
      restorePush(user.id);
      render();
    }
    if (destination === 'settings' && account) {
      const state = await api('push');
      if (stamp !== view) return;
      push = state;
      drawPush();
    }
    await refresh(stamp);
  } catch (failure) {
    if (stamp !== view) return;
    if (failure.message === 'admin_auth') {
      navigate('admin-login',{replace:true});
    } else if (failure.message === 'auth') {
      const showNotice = Boolean(account);
      forgetSession();
      navigate('auth',{replace:true});
      if (showNotice) note('auth');
    } else {
      note(failure.message);
      schedule();
    }
  }
}

function schedule() {
  clearTimeout(pollingTimer);
  if (['chat','inbox','directory','requests'].includes(screen) && !document.hidden) {
    pollingTimer = setTimeout(() => {
      const stamp = view;
      refresh(stamp).catch(failure => {
        if (stamp !== view) return;
        if (failure.message === 'auth' || failure.message === 'not_found' && screen === 'chat' || !account) {
          navigate('inbox');
        } else { note(failure.message); schedule(); }
      });
    }, screen === 'chat' ? 2000 : 5000);
  }
}

async function refresh(stamp = view) {
  if (polling || document.hidden || stamp !== view) { schedule(); return; }
  polling = true;
  try {
    if (['inbox','directory','requests'].includes(screen) && account) {
      const data = await api('connections');
      if (stamp !== view) return;
      if (!app.querySelector('#contacts')?.childElementCount || JSON.stringify(data) !== JSON.stringify(contacts)) {
        contacts = data;
        drawContacts();
      }
    } else if (screen === 'chat') {
      const latest = items.at(-1)?.cursor;
      const suffix = latest ? '&after=' + latest : '';
      const page = await api('messages?conversation=' + encodeURIComponent(selected.conversation) + suffix);
      if (stamp !== view) return;
      chatState = page.state;
      drawChatState();
      updateReceipts();
      if (!latest) hasOlder = page.more;
      const removed = new Set(page.removed);
      const filtered = items.filter(message => !removed.has(message.id));
      if (page.messages.length || filtered.length !== items.length) {
        items = [...filtered, ...page.messages];
        drawMessages({ added:page.messages, removed, keepPosition:!page.messages.length });
      }
      await loadReadTimes(stamp);
      if (stamp !== view) return;
      await acknowledge();
      if (stamp !== view) return;
      if (latest && page.more) {
        clearTimeout(pollingTimer);
        pollingTimer = setTimeout(() => refresh(stamp).catch(() => schedule()), 0);
        return;
      }
    }
    if (stamp === view) schedule();
  } finally {
    polling = false;
    if (stamp !== view) schedule();
  }
}

const getPushManager = async () => window.pushManager ?? (await registration)?.pushManager;

let restoredAccount;
async function restorePush(id) {
  if (restoredAccount === id || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  restoredAccount = id;
  try {
    const subscription = await (await getPushManager())?.getSubscription();
    if (subscription && account?.id === id) {
      await api('push', { enabled:true, restore:true, subscription:subscription.toJSON() });
    }
  } catch { restoredAccount = null; }
}

async function setPush(enabled) {
  if (!enabled) {
    await api('push', { enabled:false });
    const subscription = await (await getPushManager())?.getSubscription();
    await subscription?.unsubscribe().catch(() => {});
    return;
  }
  if (!push?.publicKey) throw new Error('push_config');
  if (Notification.permission !== 'granted' && await Notification.requestPermission() !== 'granted') throw new Error('push_permission');
  const manager = await getPushManager();
  if (!manager) throw new Error('push_unavailable');
  const decode = value => Uint8Array.from(atob(value.replaceAll('-','+').replaceAll('_','/')), c => c.charCodeAt(0));
  const subscription = await manager.getSubscription();
  await subscription?.unsubscribe();
  const installed = await manager.subscribe({ userVisibleOnly:true, applicationServerKey:decode(push.publicKey) });
  try {
    await api('push', { enabled:true, subscription:installed.toJSON() });
  } catch (failure) {
    await installed.unsubscribe().catch(() => {});
    throw failure;
  }
}

async function perform(operation, element) {
  if (busy) return;
  busy = true;
  const stamp = view;
  if (element) element.disabled = true;
  note('');
  try { await operation(stamp); }
  catch (failure) {
    if (stamp === view) {
      if (failure.message === 'auth') {
        forgetSession();
        navigate('auth',{replace:true});
      }
      if (failure.message === 'admin_auth') navigate('admin-login',{replace:true});
      note(failure.message);
    }
  } finally {
    busy = false;
    if (element) element.disabled = false;
  }
}

app.addEventListener('click', event => {
  const button = event.target.closest('button[type="button"], button[data-key]');
  if (!button) return;
  if (button.dataset.key) { press(button.dataset.key); return; }
  if (button.dataset.go) {
    const frame = navigation.get(activeNavigation);
    if (button.dataset.go !== 'calc' && frame && navigation.get(frame.parent)?.destination === button.dataset.go) {
      window.history.back();
    } else navigate(button.dataset.go);
    return;
  }
  const { action: command, id } = button.dataset;
  if (command === 'attachments') {
    const menu = app.querySelector('#attachment-menu');
    menu.hidden = !menu.hidden;
    button.setAttribute('aria-expanded',String(!menu.hidden));
    return;
  }
  if (command === 'pick-gallery' || command === 'pick-camera') {
    if (account && selected) openPhotoPicker(command === 'pick-camera');
    return;
  }
  if (command === 'message-search') { openMessageSearch(); return; }
  if (!command) return;
  if (command === 'reload') { location.reload(); return; }
  if (command === 'language') {
    savePreferences({ ...preferences, lang: preferences.lang === 'tr' ? 'en' : 'tr' });
    render();
    return;
  }
  if (command === 'clear') { history = []; render(); return; }
  if (command === 'register' || command === 'login') { authMode = command; render(); return; }
  if (command === 'chat') {
    const peer = contacts.connections.find(peer => peer.id === id);
    if (!peer) return;
    resetChat(peer);
    navigate('chat');
    return;
  }
  perform(async stamp => {
    if (command === 'admin-logout') {
      await api('admin-logout', {});
      if (stamp === view) navigate('calc');
    } else if (command === 'admin-user') {
      adminUser = adminData.rows.find(row => row.id === id);
      await navigate('admin-user');
    } else if (command === 'admin-thread') {
      adminThread = adminData.rows.find(row => row.id === id);
      await navigate('admin-thread');
    } else if (command === 'admin-older') {
      await loadAdmin(screen, stamp, screen === 'admin' ? adminData.rows.at(-1).username : screen === 'admin-user' ? adminData.rows.at(-1).cursor : adminData.rows[0].cursor);
    } else if (command === 'show-directory-search') {
      const input = app.querySelector('#directory-search');
      input.hidden = !input.hidden;
      if (!input.hidden) input.elements.username.focus();
    } else if (command === 'invite-user') {
      await api('request', { username:id });
      if (stamp !== view) return;
      note('saved');
      await refresh(stamp);
    } else if (command === 'delete-self' || command === 'delete-everyone') {
      await api('delete-message', { id, conversation:selected.conversation, mode:command === 'delete-self' ? 'self' : 'everyone' });
      if (stamp !== view) return;
      app.querySelector('.message-actions')?.close();
      items = items.filter(message => message.id !== id);
      drawMessages({ added:[],removed:[id],keepPosition:true });
      await refresh(stamp);
    } else if (command === 'share-location') {
      if (!navigator.geolocation) throw new Error('location_unavailable');
      const position = await new Promise((resolve,reject) => navigator.geolocation.getCurrentPosition(resolve,
        failure => reject(new Error(failure.code === 1 ? 'location_permission' : 'location_unavailable')),
        {timeout:12000,maximumAge:0}));
      if (stamp !== view) return;
      const {latitude,longitude} = position.coords;
      await api('messages',{ id:crypto.randomUUID(),conversation:selected.conversation,location:{latitude,longitude} });
      if (stamp === view) {
        if (!app.querySelector('#attachment-menu').hidden) app.querySelector('[data-action="attachments"]').click();
        await refresh(stamp);
      }
    } else if (command === 'record-voice') {
      if (!app.querySelector('#attachment-menu').hidden) app.querySelector('[data-action="attachments"]').click();
      closeVoice = openVoiceRecorder(app,{t,esc,conversation:selected.conversation,onSent:() => {
        if (stamp === view) refresh(stamp).catch(() => schedule());
      }});
    } else if (command === 'save-photo') {
      await savePhoto(id, t('photo_ios'), t('close'));
    } else if (command === 'logout') {
      await api('logout', {});
      if (stamp !== view) return;
      forgetSession();
      navigate('calc');
    } else if (command === 'older') {
      await loadOlder(stamp);
    } else if (command === 'test-push') {
      await api('push', { test:true });
      if (stamp === view) {
        push.delivery = { state:'pending' };
        drawPush();
        note('test_push_wait');
      }
    } else if (['enable','disable','repair-push'].includes(command)) {
      await setPush(command !== 'disable');
      if (stamp !== view) return;
      push.enabled = command !== 'disable';
      push.delivery = null;
      drawPush();
      note('saved');
    } else {
      const respond = command === 'accept' || command === 'reject';
      await api(respond ? 'respond' : command, respond ? { id, accept:command === 'accept' } : { id });
      await refresh(stamp);
    }
  }, button);
});

app.addEventListener('submit', event => {
  event.preventDefault();
  const form = event.target;
  const fields = Object.fromEntries(new FormData(form));
  perform(async stamp => {
    if (form.id === 'admin-login') {
      await api('admin-login', fields);
      if (stamp === view) await navigate('admin',{replace:true});
    } else if (form.id === 'admin-search') {
      await loadAdmin('admin',stamp,undefined,fields.query.trim());
    } else if (form.id === 'mute') {
      await api('mute', { conversation:selected.conversation, mode:fields.mode });
      if (stamp !== view) return;
      delete form.elements.mode.dataset.edited;
      chatState.mute = fields.mode;
      drawChatState();
      note('saved');
    } else if (form.id === 'codes') {
      const normalize = value => value.trim().replace(/=$/,'').replaceAll('*','×').replaceAll('/','÷').replaceAll('-','−');
      const entry = normalize(fields.entry), decoy = normalize(fields.decoy);
      if ([entry,decoy].includes(adminCode) || entry === decoy || ![entry,decoy].every(code => /^[0-9+−×÷.()%π^]{1,48}$/.test(code))) {
        throw new Error('codes');
      }
      try { calculate(entry); calculate(decoy); } catch { throw new Error('codes'); }
      savePreferences({ entry, decoy, lang:fields.lang });
      render();
      note('saved');
    } else if (form.id === 'auth') {
      const user = await api(authMode, fields);
      if (stamp !== view) return;
      account = user;
      authMode = 'login';
      try { localStorage.setItem('calc-pro-account-seen','1'); } catch {}
      restoredAccount = null;
      restorePush(user.id);
      navigate('inbox',{replace:true});
    } else if (form.id === 'directory-search') {
      const value = await api('search?q=' + encodeURIComponent(fields.username.trim()));
      if (stamp !== view) return;
      app.querySelector('#search-results').innerHTML = rows(value.users, user =>
        `<div class="contact"><strong>${esc(user.username)}</strong>${action('invite-user','invite',user.username)}</div>`, 'search_none');
    } else if (form.id === 'display-name') {
      const user = await api('display-name',fields);
      if (stamp !== view) return;
      account.displayName = user.displayName;
      app.querySelector('.profile-card strong').textContent = account.displayName || account.username;
      note('saved');
    } else if (form.id === 'rename') {
      const user = await api('rename', fields);
      if (stamp !== view) return;
      account.username = user.username;
      app.querySelector('.profile-card small').textContent = account.username;
      app.querySelector('.profile-card strong').textContent = account.displayName || account.username;
      note('saved');
    } else if (form.id === 'send') {
      const text = fields.text.trim();
      if (!text) return;
      const conversation = selected.conversation;
      if (pendingSend?.text !== text) pendingSend = { conversation, text, id:crypto.randomUUID() };
      await api('messages', pendingSend);
      if (stamp !== view) return;
      pendingSend = null;
      if (form.elements.text.value.trim() === text) {
        form.reset();
        api('typing', { conversation, active:false }).catch(() => {});
        lastTyping = 0;
      }
      await refresh(stamp);
    }
  }, form.querySelector('button'));
});

app.addEventListener('input', event => {
  if (event.target.matches('#mute select')) event.target.dataset.edited = 'true';
  if (!event.target.matches('#send input') || !selected) return;
  const active = Boolean(event.target.value.trim());
  if (active && Date.now() - lastTyping < 3000) return;
  if (!active && !lastTyping) return;
  lastTyping = active ? Date.now() : 0;
  api('typing', { conversation:selected.conversation, active }).catch(() => {});
});

app.addEventListener('click', event => { if (!event.target.closest('.attachments')) {
    const menu = app.querySelector('#attachment-menu');
    if (menu && !menu.hidden) { menu.hidden=true; app.querySelector('[data-action="attachments"]').setAttribute('aria-expanded','false'); }
  } });
// The system camera can hide the page and cause the chat DOM to be destroyed.
const photoPicker = document.createElement('input');
photoPicker.type = 'file';
photoPicker.accept = 'image/*';
photoPicker.hidden = true;
document.body.append(photoPicker);
let pendingPhoto, photoFailure;

function openPhotoPicker(camera) {
  photoPicker.value = '';
  if (camera) photoPicker.setAttribute('capture','environment');
  else photoPicker.removeAttribute('capture');
  pendingPhoto = { conversation:selected.conversation, sender:account.id };
  app.querySelector('[data-action="attachments"]').click();
  photoPicker.click();
}

photoPicker.addEventListener('cancel',() => { pendingPhoto = null; });
photoPicker.addEventListener('change',async () => {
  const file = photoPicker.files[0];
  const target = pendingPhoto;
  pendingPhoto = null;
  photoPicker.value = '';
  if (!file || !target) return;
  const currentChat = () => screen === 'chat' && account?.id === target.sender &&
    selected?.conversation === target.conversation;
  try {
    await sendPhoto(file,target.conversation,target.sender);
  } catch (failure) {
    if (currentChat()) note(failure.message);
    else photoFailure = { ...target, error:failure.message };
    return;
  }
  if (currentChat()) refresh().catch(() => schedule());
});

const keyboardKeys = { Enter:'=', Escape:'AC', Backspace:'⌫', '*':'×', '/':'÷', '-':'−' };
document.addEventListener('keydown', event => {
  if (screen !== 'calc' || event.target.closest('input,select') || event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.key === 'Enter' && event.target.closest('button')) return;
  const key = keyboardKeys[event.key] || (/^[0-9.()+%^=]$/.test(event.key) && event.key);
  if (key) { event.preventDefault(); press(key); }
});

function syncViewport() {
  app.style.setProperty('--app-height', Math.round(window.visualViewport?.height ?? window.innerHeight) + 'px');
}
window.addEventListener('resize', syncViewport);
window.visualViewport?.addEventListener('resize', syncViewport);
function lockScreen() {
  app.dataset.privacyLock = 'true';
  view++;
  clearTimeout(pollingTimer);
  navigation.clear();
  activeNavigation = undefined;
  recordNavigation('calc',true);
  forgetSession();
  screen = 'calc';
  expression = '';
  result = '0';
  render();
}

window.addEventListener('popstate',event => {
  if (document.hidden || app.dataset.privacyLock) return;
  const frame = event.state?.navigationScope === navigationScope && navigation.get(event.state.calcNavigation);
  if (!frame || frame.destination === 'calc') { navigate('calc'); return; }
  if (frame.destination === 'chat' && (!account || !frame.selected)) { navigate('calc'); return; }
  activeNavigation = event.state.calcNavigation;
  if (frame.destination === 'chat') resetChat(frame.selected);
  if (frame.adminUser) adminUser = frame.adminUser;
  if (frame.adminThread) adminThread = frame.adminThread;
  navigate(frame.destination,{fromHistory:true});
});
const mobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
  navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
if (mobile) {
  window.addEventListener('blur',() => { app.dataset.privacyCover = 'true'; });
  window.addEventListener('focus',() => { if (!document.hidden) delete app.dataset.privacyCover; });
}
window.addEventListener('pagehide',lockScreen);
window.addEventListener('pageshow',event => {
  if (event.persisted) lockScreen();
  if (!document.hidden) delete app.dataset.privacyLock;
});
document.addEventListener('visibilitychange',() => {
  if (document.hidden) lockScreen();
  else {
    delete app.dataset.privacyLock;
    delete app.dataset.privacyCover;
    registration?.then(worker => worker?.update()).catch(() => {});
  }
});
recordNavigation('calc',true);
render();
syncViewport();
document.querySelector('#startup')?.remove();
if ('serviceWorker' in navigator) {
  let alreadyControlled = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!alreadyControlled) { alreadyControlled = true; return; }
    if (screen === 'calc' && !expression) location.reload();
    else update = true;
  });
  registration = navigator.serviceWorker.register('/sw.js', { updateViaCache:'none' })
    .then(() => navigator.serviceWorker.ready).catch(() => null);
}
