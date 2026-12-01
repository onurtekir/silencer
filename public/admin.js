export function adminView({ screen, user, thread, data, t, esc, action, header, field, photo, timeOf, numberOf }) {
  if (screen === 'admin-login') return header(t('admin'),'calc') + `<form id="admin-login" class="settings">
    ${field('password','password','type="password" maxlength="256" autocomplete="current-password"')}
    <button>${t('login')}</button></form>`;
  const back = screen === 'admin' ? 'calc' : screen === 'admin-user' ? 'admin' : 'admin-user';
  if (data.loading) return header(t('admin'),back) + `<p>${t('loading')}</p>`;
  const more = data.more ? action('admin-older','older') : '';
  if (screen === 'admin') return header(t('admin_users'),'calc',action('admin-logout','logout')) +
    `<form id="admin-search" class="admin-directory-search"><input type="search" name="query"
      value="${esc(data.query || '')}" maxlength="32" aria-label="${t('contact_search')}">
      <button>${t('search')}</button></form><section class="admin-list">` +
    (data.rows.length ? data.rows.map(row => `<article class="admin-thread-card">
      <strong>${esc(row.username)}</strong>${action('admin-user','admin_view_chats',row.id)}</article>`).join('') : `<p>${t('none')}</p>`) +
    more + '</section>';
  if (screen === 'admin-user') return header(user.username,'admin') +
    `<p><small>${t('admin_counts')}</small></p><section class="admin-list">` +
    (data.rows.length ? data.rows.map(row => `<article class="admin-thread-card">
      <div><strong>${esc(user.username)} – ${esc(row.target)}</strong>
      <small>${esc(numberOf(row.unread))}/${esc(numberOf(row.total))} · ${esc(timeOf(row.latestAt,true,true))}</small></div>
      ${action('admin-thread','admin_view_chat',row.id)}</article>`).join('') : `<p>${t('empty')}</p>`) + more + '</section>';
  return header(user.username + ' – ' + thread.target,'admin-user') + more + data.rows.map(row => `<div class="bubble">
    <small>${esc(row.username)} · ${esc(timeOf(row.created,true,true))}</small><br>${row.photo ? photo(row,true) : esc(row.text)}</div>`).join('');
}
