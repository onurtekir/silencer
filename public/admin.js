export function adminView({ screen, group, thread, data, t, esc, action, header, field, photo }) {
  if (screen === 'admin-login') return header(t('admin'),'calc') + `<form id="admin-login" class="settings">
    ${field('password','password','type="password" maxlength="256" autocomplete="current-password"')}
    <button>${t('login')}</button></form>`;
  if (data.loading) return header(t('admin'),screen === 'admin' ? 'calc' : screen === 'admin-group' ? 'admin' : 'admin-group') +
    `<p>${t('loading')}</p>`;
  if (screen === 'admin') {
    const legacy = data.rows.some(row => row.id === 'legacy' && !row.active);
    return header(t('admin'),'calc',action('admin-logout','logout')) + `<form id="admin-groups" class="settings">
      ${field('group_label','label','maxlength="80"')}${field('group_code','code','minlength="6" maxlength="64" autocomplete="off"')}
      ${legacy ? `<label><input class="checkbox" type="checkbox" name="legacy">${t('legacy_group')}</label>` : ''}
      <button>${t('save')}</button></form><h2>${t('groups')}</h2>` + data.rows.map(row =>
      `<div class="contact"><strong>${esc(row.label)}</strong><small>${row.members}</small>${action('admin-group','inbox',row.id)}</div>`).join('');
  }
  const history = data.more ? action('admin-older','older') : '';
  if (screen === 'admin-group') return header(group.label,'admin') + data.rows.map(row =>
    `<div class="contact"><strong>${esc(row.names)}</strong>${action('admin-thread','inbox',row.id)}</div>`).join('') + history;
  return header(thread.names,'admin-group') + history + data.rows.map(row => `<div class="bubble">
    <small>${esc(row.username)} · ${esc(row.created)}</small><br>${row.photo ? photo(row,true) : esc(row.text)}</div>`).join('');
}
