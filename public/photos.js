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

export async function savePhoto(id) {
  const response = await fetch('/api/photo?id=' + encodeURIComponent(id), { cache:'no-store' });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'server');
  const file = new File([await response.blob()], 'Calc-Pro.jpg', { type:'image/jpeg' });
  if (navigator.canShare?.({ files:[file] })) {
    try { await navigator.share({ files:[file] }); return; }
    catch (failure) {
      if (failure.name === 'AbortError') return;
      if (failure.name !== 'NotAllowedError') throw failure;
    }
  }
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
