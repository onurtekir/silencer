async function decodePhoto(file) {
  try {
    const bitmap = await createImageBitmap(file);
    return { image:bitmap, width:bitmap.width, height:bitmap.height, release:() => bitmap.close() };
  } catch {
    const url = URL.createObjectURL(file);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      return { image, width:image.naturalWidth, height:image.naturalHeight, release:() => URL.revokeObjectURL(url) };
    } catch {
      URL.revokeObjectURL(url);
      throw new Error('photo_format');
    }
  }
}

export async function sendPhoto(file, conversation) {
  if (!file || file.size > 32 * 1024 * 1024) throw new Error('photo_format');
  const { image, width, height, release } = await decodePhoto(file);
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, 1600 / Math.max(width, height));
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext('2d', { alpha:false });
  try { context.drawImage(image, 0, 0, canvas.width, canvas.height); }
  finally { release(); }
  let blob;
  for (const quality of [0.84, 0.65, 0.45]) {
    blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (blob && blob.size <= 768 * 1024) break;
  }
  if (!blob || blob.size > 768 * 1024) throw new Error('photo_format');
  let response;
  try {
    response = await fetch('/api/photo?conversation=' + encodeURIComponent(conversation) + '&id=' + crypto.randomUUID(), {
      method:'POST', headers:{ 'Content-Type':'image/jpeg' }, body:blob, cache:'no-store'
    });
  } catch { throw new Error('network'); }
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'server');
}

export async function savePhoto(id, instructions, closeLabel) {
  const path = '/api/photo?id=' + encodeURIComponent(id);
  if (/iPhone|iPad|iPod/i.test(navigator.userAgent) || navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) {
    const dialog = document.createElement('dialog');
    dialog.className = 'photo-preview';
    const text = document.createElement('p');
    text.textContent = instructions;
    const image = new Image();
    image.src = path;
    image.alt = '';
    const close = document.createElement('button');
    close.textContent = closeLabel;
    close.addEventListener('click', () => dialog.close());
    dialog.append(text, image, close);
    dialog.addEventListener('close', () => dialog.remove(), { once:true });
    document.querySelector('#app').append(dialog);
    dialog.showModal();
    return;
  }
  const response = await fetch(path, { cache:'no-store' });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'server');
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = 'Calc-Pro.jpg';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
