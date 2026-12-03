'use strict';
const APP_VERSION = '1.0';
const MAX_REC_SECONDS = 120;

/* ================= Utilidades puras ================= */

function formatTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m + ':' + (s < 10 ? '0' : '') + s;
}

// Devuelve un buffer nuevo con cada canal invertido (el audio "al revés").
function reverseBuffer(ctx, buffer) {
  const out = ctx.createBuffer(buffer.numberOfChannels, buffer.length, buffer.sampleRate);
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const src = buffer.getChannelData(ch);
    const dst = out.getChannelData(ch);
    const n = src.length;
    for (let i = 0; i < n; i++) dst[i] = src[n - 1 - i];
  }
  return out;
}

// Codifica un AudioBuffer como WAV PCM 16-bit (para compartir/descargar).
function bufferToWav(buffer) {
  const numCh = Math.min(2, buffer.numberOfChannels);
  const sampleRate = buffer.sampleRate;
  const frames = buffer.length;
  const bytesPerSample = 2;
  const blockAlign = numCh * bytesPerSample;
  const dataSize = frames * blockAlign;
  const ab = new ArrayBuffer(44 + dataSize);
  const v = new DataView(ab);
  function writeStr(off, str) { for (let i = 0; i < str.length; i++) v.setUint8(off + i, str.charCodeAt(i)); }
  writeStr(0, 'RIFF');
  v.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, numCh, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * blockAlign, true);
  v.setUint16(32, blockAlign, true);
  v.setUint16(34, 16, true);
  writeStr(36, 'data');
  v.setUint32(40, dataSize, true);
  const chans = [];
  for (let ch = 0; ch < numCh; ch++) chans.push(buffer.getChannelData(ch));
  let off = 44;
  for (let i = 0; i < frames; i++) {
    for (let ch = 0; ch < numCh; ch++) {
      let s = chans[ch][i];
      s = Math.max(-1, Math.min(1, s));
      v.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
      off += 2;
    }
  }
  return new Blob([ab], { type: 'audio/wav' });
}

function pickMime() {
  const opts = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', ''];
  if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) return '';
  for (const o of opts) {
    if (!o) return '';
    try { if (MediaRecorder.isTypeSupported(o)) return o; } catch (e) {}
  }
  return '';
}

/* ================= Estado ================= */

let actx = null;
let phase = 'idle'; // idle | recording | ready
let mediaRecorder = null;
let recChunks = [];
let recStream = null;
let analyser = null;
let liveRAF = null;
let recStartedAt = 0;
let recTimer = null;
let origBuffer = null;
let revBuffer = null;
let playing = null; // { src, kind: 'normal' | 'reverse' }
let playRAF = null;

function audioCtx() {
  if (!actx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    actx = new AC();
  }
  if (actx.state === 'suspended') actx.resume();
  return actx;
}

function $(id) { return document.getElementById(id); }

/* ================= Grabación ================= */

async function startRecording() {
  stopPlayback();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    alert('No pude acceder al micrófono. Revisa el permiso de micrófono para este sitio en los ajustes del navegador.');
    return;
  }
  recStream = stream;
  recChunks = [];
  const mime = pickMime();
  try {
    mediaRecorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
  } catch (e) {
    mediaRecorder = new MediaRecorder(stream);
  }
  mediaRecorder.ondataavailable = e => { if (e.data && e.data.size) recChunks.push(e.data); };
  mediaRecorder.onstop = onRecordingStopped;
  const ctx = audioCtx();
  try {
    analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    const srcNode = ctx.createMediaStreamSource(stream);
    srcNode.connect(analyser);
  } catch (e) { analyser = null; }
  origBuffer = null;
  revBuffer = null;
  phase = 'recording';
  recStartedAt = Date.now();
  mediaRecorder.start(200);
  render();
  drawLiveWave();
  recTimer = setInterval(() => {
    const secs = (Date.now() - recStartedAt) / 1000;
    $('recTime').textContent = formatTime(secs);
    if (secs >= MAX_REC_SECONDS) stopRecording();
  }, 250);
}

function stopRecording() {
  if (recTimer) { clearInterval(recTimer); recTimer = null; }
  if (liveRAF) { cancelAnimationFrame(liveRAF); liveRAF = null; }
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    try { mediaRecorder.stop(); } catch (e) {}
  }
  if (recStream) { recStream.getTracks().forEach(t => t.stop()); recStream = null; }
}

function decodeAudio(ctx, arrayBuffer) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ok = b => { if (!settled) { settled = true; resolve(b); } };
    const bad = err => { if (!settled) { settled = true; reject(err); } };
    try {
      const p = ctx.decodeAudioData(arrayBuffer, ok, bad);
      if (p && typeof p.catch === 'function') p.catch(bad);
    } catch (e) { bad(e); }
  });
}

async function onRecordingStopped() {
  const type = (mediaRecorder && mediaRecorder.mimeType) || 'audio/mp4';
  const blob = new Blob(recChunks, { type });
  recChunks = [];
  if (!blob.size) { phase = 'idle'; render(); drawWave(); return; }
  try {
    const ab = await blob.arrayBuffer();
    const ctx = audioCtx();
    origBuffer = await decodeAudio(ctx, ab.slice(0));
    revBuffer = reverseBuffer(ctx, origBuffer);
    phase = 'ready';
  } catch (e) {
    phase = 'idle';
    alert('No se pudo procesar esa grabación. Inténtalo de nuevo.');
  }
  render();
  drawWave();
}

/* ================= Reproducción ================= */

function playBuffer(buf, kind) {
  const ctx = audioCtx();
  stopPlayback();
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  const info = { src, kind, startedAt: ctx.currentTime, duration: buf.duration };
  playing = info;
  src.onended = () => {
    if (playing === info) { playing = null; stopProgress(); render(); }
  };
  src.start();
  render();
  startProgress(info);
}

function stopPlayback() {
  if (playing) {
    const p = playing;
    playing = null;
    try { p.src.onended = null; p.src.stop(); } catch (e) {}
  }
  stopProgress();
}

function startProgress(info) {
  stopProgress();
  const step = () => {
    if (!playing || playing !== info) return;
    const elapsed = audioCtx().currentTime - info.startedAt;
    const pct = Math.min(100, (elapsed / info.duration) * 100);
    $('progressBar').style.width = pct + '%';
    if (elapsed < info.duration) playRAF = requestAnimationFrame(step);
  };
  playRAF = requestAnimationFrame(step);
}

function stopProgress() {
  if (playRAF) { cancelAnimationFrame(playRAF); playRAF = null; }
  const bar = $('progressBar');
  if (bar) bar.style.width = '0%';
}

function togglePlay(kind) {
  if (!origBuffer || !revBuffer) return;
  if (playing && playing.kind === kind) { stopPlayback(); render(); return; }
  playBuffer(kind === 'reverse' ? revBuffer : origBuffer, kind);
}

/* ================= Compartir ================= */

async function shareReversed() {
  if (!revBuffer) return;
  const wav = bufferToWav(revBuffer);
  const file = new File([wav], 'audio-al-reves.wav', { type: 'audio/wav' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: 'Audio al revés' }); return; }
    catch (e) { if (e && e.name === 'AbortError') return; }
  }
  const url = URL.createObjectURL(wav);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'audio-al-reves.wav';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/* ================= Onda ================= */

function drawWave() {
  const canvas = $('wave');
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 320;
  const h = canvas.clientHeight || 84;
  if (canvas.width !== Math.round(w * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const mid = h / 2;
  if (!origBuffer) {
    g.strokeStyle = '#E7DCCB';
    g.lineWidth = 2;
    g.beginPath(); g.moveTo(0, mid); g.lineTo(w, mid); g.stroke();
    return;
  }
  const data = origBuffer.getChannelData(0);
  const step = Math.max(1, Math.floor(data.length / w));
  g.fillStyle = '#DE5522';
  for (let x = 0; x < w; x++) {
    let min = 1, max = -1;
    const start = x * step;
    for (let i = 0; i < step; i += 8) {
      const v = data[start + i] || 0;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    const y1 = (1 - max) * mid;
    const y2 = (1 - min) * mid;
    g.fillRect(x, y1, 1, Math.max(1.5, y2 - y1));
  }
}

function drawLiveWave() {
  const canvas = $('wave');
  if (!canvas || !analyser) return;
  const g = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 320;
  const h = canvas.clientHeight || 84;
  if (canvas.width !== Math.round(w * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  const buf = new Uint8Array(analyser.fftSize);
  const draw = () => {
    if (phase !== 'recording') return;
    analyser.getByteTimeDomainData(buf);
    g.clearRect(0, 0, w, h);
    g.fillStyle = '#D93A2B';
    const bars = 36;
    const bw = w / bars;
    for (let i = 0; i < bars; i++) {
      const v = buf[Math.floor((i / bars) * buf.length)] || 128;
      const amp = Math.abs(v - 128) / 128;
      const bh = Math.max(4, amp * h * 1.6);
      g.fillRect(i * bw + bw * 0.22, (h - bh) / 2, bw * 0.56, bh);
    }
    liveRAF = requestAnimationFrame(draw);
  };
  draw();
}

/* ================= Render ================= */

function render() {
  const recording = phase === 'recording';
  const ready = phase === 'ready';
  $('btnRec').classList.toggle('recording', recording);
  $('recIconMic').classList.toggle('hidden', recording);
  $('recIconStop').classList.toggle('hidden', !recording);
  $('recLabel').textContent = recording ? 'Grabando. Toca para detener' : (ready ? 'Toca para grabar otra' : 'Toca para grabar');
  $('recTime').classList.toggle('hidden', !recording && !ready);
  if (ready && origBuffer) $('recTime').textContent = 'Duración ' + formatTime(origBuffer.duration);
  if (recording) $('recTime').textContent = '0:00';
  $('playZone').classList.toggle('hidden', !ready);
  $('waveHint').textContent = ready ? 'Esto es lo que grabaste' : (recording ? 'Escuchando...' : 'Tu grabación aparecerá aquí');
  const playingKind = playing ? playing.kind : null;
  $('btnPlayTxt').textContent = playingKind === 'normal' ? 'Detener' : 'Reproducir';
  $('btnRevTxt').textContent = playingKind === 'reverse' ? 'Detener' : 'Reversa';
  $('btnPlay').classList.toggle('playing', playingKind === 'normal');
  $('btnRev').classList.toggle('playing', playingKind === 'reverse');
}

/* ================= Actualizaciones ================= */

async function checkForUpdate() {
  try {
    const r = await fetch('./version.json?ts=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) return;
    const j = await r.json();
    if (j && j.v && j.v !== APP_VERSION) $('updatePill').classList.remove('hidden');
  } catch (e) {}
}

async function applyUpdate() {
  try {
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map(r => r.unregister()));
    }
    if (window.caches) {
      const keys = await caches.keys();
      await Promise.all(keys.map(k => caches.delete(k)));
    }
  } catch (e) {}
  location.replace('./index.html?upd=' + Date.now());
}

/* ================= Arranque ================= */

function init() {
  $('verTxt').textContent = APP_VERSION;
  $('btnRec').onclick = () => {
    if (phase === 'recording') stopRecording();
    else startRecording();
  };
  $('btnPlay').onclick = () => togglePlay('normal');
  $('btnRev').onclick = () => togglePlay('reverse');
  $('btnShare').onclick = shareReversed;
  $('btnNew').onclick = () => {
    stopPlayback();
    origBuffer = null;
    revBuffer = null;
    phase = 'idle';
    render();
    drawWave();
  };
  $('updateBtn').onclick = applyUpdate;
  window.addEventListener('resize', drawWave);
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
  render();
  drawWave();
  checkForUpdate();
}

init();
