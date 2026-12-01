const storageKey = 'calc-pro-diary';
const today = () => {
  const now = new Date();
  return [now.getFullYear(),String(now.getMonth()+1).padStart(2,'0'),String(now.getDate()).padStart(2,'0')].join('-');
};

export function mountDiary(root, { t, esc, lang }) {
  let entries = [];
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    if (Array.isArray(saved)) entries = saved;
  } catch {}
  const date = value => new Intl.DateTimeFormat(lang,{dateStyle:'long',timeZone:'UTC'}).format(new Date(value+'T00:00:00Z'));
  function save(next) {
    try { localStorage.setItem(storageKey,JSON.stringify(next)); }
    catch { root.querySelector('[role="status"]').textContent=t('diary_storage'); return false; }
    entries = next;
    return true;
  }

  function render(entry) {
    if (!entry) {
      const sorted = [...entries].sort((a,b) => b.date.localeCompare(a.date) || b.updated-a.updated);
      root.innerHTML = `<button type="button" class="diary-primary" data-diary="new">${t('diary_new')}</button>
        <div class="diary-entries">${sorted.length ? sorted.map(note =>
          `<button type="button" class="diary-entry" data-diary="edit" data-id="${esc(note.id)}">
          <small>${esc(date(note.date))}</small><strong>${esc(note.title)}</strong><span>${esc(note.text)}</span></button>`).join('')
          : `<p>${t('diary_empty')}</p>`}</div>`;
      return;
    }
    root.innerHTML = `<form class="settings diary-form">
      <label>${t('diary_date')}<input name="date" type="date" required value="${esc(entry.date)}"></label>
      <label>${t('diary_title')}<input name="title" required maxlength="120" value="${esc(entry.title)}"></label>
      <label>${t('diary_text')}<textarea name="text" rows="10" maxlength="12000">${esc(entry.text)}</textarea></label>
      <div class="toolbar"><button type="button" data-diary="back">${t('back')}</button>
        ${entry.id ? `<button type="button" data-diary="remove" data-id="${esc(entry.id)}">${t('diary_delete')}</button>` : ''}
        <button class="diary-primary" type="submit">${t('save')}</button></div><p role="status"></p></form>`;
    root.querySelector('form').addEventListener('submit', event => {
      event.preventDefault();
      event.stopPropagation();
      const fields = Object.fromEntries(new FormData(event.target));
      if (!fields.title.trim()) { event.target.elements.title.focus(); return; }
      const next = { id:entry.id || crypto.randomUUID(), date:fields.date, title:fields.title.trim(),
        text:fields.text, updated:Date.now() };
      if (save([...entries.filter(note => note.id!==next.id),next])) render();
    });
  }

  root.addEventListener('click',event => {
    const button = event.target.closest('[data-diary]');
    if (!button) return;
    event.stopPropagation();
    const { diary, id } = button.dataset;
    if (diary === 'new') render({ date:today(),title:'',text:'' });
    if (diary === 'edit') render(entries.find(note => note.id===id));
    if (diary === 'back') render();
    if (diary === 'remove' && window.confirm(t('diary_confirm')) && save(entries.filter(note => note.id!==id))) render();
  });
  render();
}
