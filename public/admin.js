export function adminView({ screen, group, thread, data, t, esc, action, header, field, photo, timeOf, numberOf }) {
  const metrics = (entries) => `<dl class="admin-metrics">${entries.map(([key,value]) =>
    `<div><dt>${t(key)}</dt><dd>${esc(numberOf(value))}</dd></div>`).join('')}</dl>`;
  const groupMetrics = row => metrics([
    ['admin_members',row.members], ['admin_chats',row.chats], ['admin_recent',row.recentMessages]
  ]);
  if (screen === 'admin-login') return header(t('admin'),'calc') + `<form id="admin-login" class="settings">
    ${field('password','password','type="password" maxlength="256" autocomplete="current-password"')}
    <button>${t('login')}</button></form>`;
  if (data.loading) return header(t('admin'),screen === 'admin' ? 'calc' : screen === 'admin-group' ? 'admin' : 'admin-group') +
    `<p>${t('loading')}</p>`;
  if (screen === 'admin') {
    const legacy = data.rows.some(row => row.id === 'legacy' && !row.active);
    const totals = data.rows.reduce((sum,row) => ({
      members:sum.members+row.members, chats:sum.chats+row.chats,
      recentMessages:sum.recentMessages+row.recentMessages
    }), { members:0, chats:0, recentMessages:0 });
    return header(t('admin'),'calc',action('admin-logout','logout')) +
      `<section class="admin-panel"><h2>${t('admin_overview')}</h2>
      ${metrics([['groups',data.rows.length],['admin_members',totals.members],
        ['admin_chats',totals.chats],['admin_recent',totals.recentMessages]])}</section>
      <section class="admin-panel"><h2>${t('admin_group_create')}</h2><form id="admin-groups" class="settings">
      ${field('group_label','label','maxlength="80"')}${field('group_code','code','minlength="6" maxlength="64" autocomplete="off"')}
      ${legacy ? `<label><input class="checkbox" type="checkbox" name="legacy">${t('legacy_group')}</label>` : ''}
      <button>${t('save')}</button></form></section>
      <section class="admin-group-list"><h2>${t('groups')}</h2>` +
      (data.rows.length ? data.rows.map(row => `<article class="admin-panel admin-group-card">
        <header><strong>${esc(row.label)}</strong><span class="admin-group-status" data-active="${Boolean(row.active)}">
        ${t(row.active ? 'admin_active' : 'admin_inactive')}</span></header>
        ${groupMetrics(row)}${action('admin-group','admin_view_chats',row.id)}</article>`).join('') : `<p>${t('none')}</p>`) +
      '</section>';
  }
  const history = data.more ? action('admin-older','older') : '';
  if (screen === 'admin-group') return header(group.label,'admin') +
    `<section class="admin-panel">${groupMetrics(group)}</section>
    <section class="admin-group-list"><h2>${t('admin_chats')}</h2>` +
    (data.rows.length ? data.rows.map(row => `<article class="admin-thread-card">
      <div><strong>${esc(row.names)}</strong><small>${row.latestAt
        ? t('admin_last_message') + ' · ' + esc(timeOf(row.latestAt,true)) : t('admin_no_messages')}</small></div>
      ${action('admin-thread','admin_view_chat',row.id)}</article>`).join('') : `<p>${t('empty')}</p>`) +
    history + '</section>';
  return header(thread.names,'admin-group') + history + data.rows.map(row => `<div class="bubble">
    <small>${esc(row.username)} · ${esc(timeOf(row.created,true))}</small><br>${row.photo ? photo(row,true) : esc(row.text)}</div>`).join('');
}
