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

export async function sendPhoto(file, conversation, sender) {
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
    const query = new URLSearchParams({ conversation,id:crypto.randomUUID(),sender });
    response = await fetch('/api/photo?' + query, {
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

export function openVoiceRecorder(container, { t, esc, conversation, onSent }) {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') throw new Error('audio_unavailable');
  const dialog = document.createElement('dialog');
  dialog.className = 'message-actions voice-dialog';
  dialog.innerHTML = `<h2>${esc(t('voice'))}</h2><p role="status">${esc(t('loading'))}</p>
    <audio controls hidden></audio><div>
    <button type="button" data-stop disabled>${esc(t('audio_stop'))}</button>
    <button type="button" data-send hidden>${esc(t('send'))}</button>
    <button type="button" data-close>${esc(t('cancel_dialog'))}</button></div>`;
  const status = dialog.querySelector('[role="status"]');
  const stop = dialog.querySelector('[data-stop]');
  const send = dialog.querySelector('[data-send]');
  let stream, recorder, timer, preview, blob, sending = false, cancelled = false;
  const release = () => {
    clearTimeout(timer);
    stream?.getTracks().forEach(track => track.stop());
  };
  const stopWhenHidden = () => { if (document.hidden && recorder?.state === 'recording') recorder.stop(); };
  const close = () => {
    document.removeEventListener('visibilitychange',stopWhenHidden);
    cancelled = true;
    if (recorder?.state === 'recording') recorder.stop();
    release();
    if (preview) URL.revokeObjectURL(preview);
    dialog.remove();
  };
  dialog.addEventListener('click',event => event.stopPropagation());
  dialog.addEventListener('close',close,{once:true});
  dialog.addEventListener('cancel',event => { if (sending) event.preventDefault(); });
  dialog.querySelector('[data-close]').onclick = () => { if (!sending) dialog.close(); };
  stop.onclick = () => { if (recorder?.state === 'recording') recorder.stop(); };
  const id = crypto.randomUUID();
  send.onclick = async () => {
    if (!blob || sending) return;
    sending = send.disabled = true;
    status.textContent = t('loading');
    try {
      const response = await fetch('/api/audio?conversation=' + encodeURIComponent(conversation) + '&id=' + id,{
        method:'POST',body:blob,headers:{'Content-Type':blob.type},cache:'no-store'
      });
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'server');
      dialog.close();
      onSent();
    } catch (failure) {
      status.textContent = t(failure instanceof TypeError ? 'network' : failure.message);
      sending = send.disabled = false;
    }
  };
  container.append(dialog);
  dialog.showModal();
  document.addEventListener('visibilitychange',stopWhenHidden);
  navigator.mediaDevices.getUserMedia({audio:true}).then(input => {
    stream = input;
    if (cancelled) { release(); return; }
    const mime = ['audio/mp4;codecs=mp4a.40.2','audio/webm;codecs=opus','audio/mp4','audio/ogg;codecs=opus']
      .find(type => MediaRecorder.isTypeSupported(type));
    if (!mime) throw new Error('audio_unavailable');
    recorder = new MediaRecorder(stream,{mimeType:mime,audioBitsPerSecond:48000});
    const chunks = [];
    recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
    recorder.onerror = () => {
      release();
      stop.disabled = true;
      status.textContent = t('audio_format');
    };
    recorder.onstop = () => {
      release();
      if (cancelled) return;
      stop.hidden = true;
      blob = new Blob(chunks,{type:mime});
      if (!blob.size || blob.size>1280*1024) { status.textContent=t('audio_format'); return; }
      preview = URL.createObjectURL(blob);
      const audio = dialog.querySelector('audio');
      audio.src = preview;
      audio.hidden = send.hidden = false;
      status.textContent = t('audio_ready');
    };
    recorder.start();
    stop.disabled = false;
    status.textContent = t('audio_recording');
    timer = setTimeout(() => stop.click(),120000);
  }).catch(failure => {
    release();
    if (!cancelled) status.textContent = t(failure.name === 'NotAllowedError' ? 'audio_permission' : 'audio_unavailable');
  });
  return close;
}
