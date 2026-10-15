// Эфир: the stream dressing around the game — slot-machine gate, ticker, webcam, MemeAlerts-style
// drops and the throw flash. It never touches game state: app.js and shop.js send it
// window events (burmalda:throw / topup / empty / near / round-end / login) and it only reacts.
const $ = (id) => document.getElementById(id);
const html = document.documentElement;
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let D = null;
let muted = false;
try { muted = localStorage.getItem('burmalda-muted') === '1'; } catch { /* optional */ }

/* ================= media players (primed during the lever pull so phones allow sound later) ================= */
const mkVideo = () => { const v = document.createElement('video'); v.playsInline = true; v.preload = 'auto'; v.setAttribute('playsinline', ''); return v; };
// the webcam has two video elements: the next clip loads in one while the other is still on screen
const players = { vids: [mkVideo(), mkVideo(), mkVideo()], auds: [new Audio(), new Audio()], camVids: [mkVideo(), mkVideo()], camAud: new Audio() };
players.camVids.forEach((v) => { v.muted = true; });
function primeAll() {
  const asrc = D?.items[D.webcamSounds[0]]?.src;
  [...players.vids, ...players.auds, players.camAud, ...players.camVids].forEach((m) => {
    const isV = m.tagName === 'VIDEO';
    if (!isV && !asrc) return;
    m.src = isV ? 'memes/ludo.mp4' : asrc; m.muted = true; m.dataset.prime = '1';
    m.play().then(() => { if (m.dataset.prime === '1') { m.pause(); m.currentTime = 0; } }).catch(() => {})
      .finally(() => { if (m.dataset.prime === '1') { delete m.dataset.prime; m.muted = false; } });
  });
}
const take = (m) => { delete m.dataset.prime; return m; };
const freeVid = () => players.vids.find((v) => !v.dataset.busy);
const freeAud = () => players.auds.find((a) => !a.dataset.busy);

/* ================= green-screen keyer and boxes ================= */
function keyInto(ctx, src, w, h, r) {
  if (r) ctx.drawImage(src, r.x, r.y, r.w, r.h, 0, 0, w, h); else ctx.drawImage(src, 0, 0, w, h);
  const img = ctx.getImageData(0, 0, w, h), d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const red = d[i], g = d[i + 1], b = d[i + 2], m = red > b ? red : b, k = g - m;
    if (k > 70) d[i + 3] = 0;
    else if (k > 22) { d[i + 3] = 255 * (70 - k) / 48; d[i + 1] = m; }
    else if (k > 0) d[i + 1] = m + (k >> 2);
  }
  ctx.putImageData(img, 0, 0);
}
/* ================= GPU green-screen keyer =================
   One shared WebGL canvas cuts the green out of a video frame (or a crop of it); the result is copied
   onto the 2D canvas that shows it. Pale and compressed greens are keyed by how green a pixel is
   relative to its own brightness, and the green spill on the edges is pulled back. Without WebGL the
   old per-pixel path is used. */
const GLK = (() => {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl', { premultipliedAlpha: false, alpha: true, antialias: false, preserveDrawingBuffer: false });
    if (!gl) return null;
    const vs = 'attribute vec2 p; varying vec2 v; void main(){ v = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }';
    const fs = `precision mediump float; varying vec2 v; uniform sampler2D t; uniform vec4 r; uniform float k;
      void main(){
        vec2 uv = vec2(r.x + v.x * r.z, r.y + (1.0 - v.y) * r.w);
        vec4 c = texture2D(t, uv);
        if (k < 0.5) { gl_FragColor = vec4(c.rgb, 1.0); return; }
        float m = max(c.r, c.b), d = c.g - m, rel = d / max(c.g, 0.05);
        float key = smoothstep(0.10, 0.28, rel) * smoothstep(0.03, 0.09, d);
        float g = d > 0.0 ? m + d * 0.15 : c.g;
        gl_FragColor = vec4(c.r, g, c.b, 1.0 - key);
      }`;
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;
    gl.useProgram(prog);
    const buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'p'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    const uR = gl.getUniformLocation(prog, 'r'), uK = gl.getUniformLocation(prog, 'k');
    return {
      canvas,
      lost: () => gl.isContextLost(),
      render(src, rect, w, h, key) {
        if (canvas.width !== w) canvas.width = w;
        if (canvas.height !== h) canvas.height = h;
        gl.viewport(0, 0, w, h);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
        const sw = src.videoWidth || src.width, sh2 = src.videoHeight || src.height;
        gl.uniform4f(uR, rect.x / sw, rect.y / sh2, rect.w / sw, rect.h / sh2);
        gl.uniform1f(uK, key ? 1 : 0);
        gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      },
    };
  } catch { return null; }
})();
// draws `rect` of the video into ctx at (dx, dy, w, h); keyed on the GPU when it can be
const cpuTmp = document.createElement('canvas'), cpuCtx = cpuTmp.getContext('2d', { willReadFrequently: true });
function paint(ctx, src, rect, w, h, key, dx = 0, dy = 0) {
  w = Math.max(1, Math.round(w)); h = Math.max(1, Math.round(h));
  if (!key) { ctx.drawImage(src, rect.x, rect.y, rect.w, rect.h, dx, dy, w, h); return; }
  if (GLK && !GLK.lost()) { GLK.render(src, rect, w, h, true); ctx.drawImage(GLK.canvas, 0, 0, w, h, dx, dy, w, h); return; }
  cpuTmp.width = w; cpuTmp.height = h; keyInto(cpuCtx, src, w, h, rect); ctx.drawImage(cpuTmp, dx, dy);
}
const whenFrame = (v) => new Promise((r) => { if (v.readyState >= 2) return r(); const done = () => r(); v.addEventListener('loadeddata', done, { once: true }); setTimeout(done, 2500); });
// requestAnimationFrame, not requestVideoFrameCallback: the source videos are off-page
function loopFrames(video, fn) {
  let on = true, last = -1;
  const step = () => { if (!on) return; if (video.currentTime !== last) { last = video.currentTime; fn(); } requestAnimationFrame(step); };
  step();
  return () => { on = false; };
}
// boxes measured offline over the whole clip (memes.json: green, cb = picture without black bars, fig = where Mell moves)
// trimmed by a thin edge (4% at the sides, 1.5% top and bottom) so dark borders of tilted frames never show
function boxPx(b, vw, vh) {
  const r = b ? { x: b[0] * vw, y: b[1] * vh, w: b[2] * vw, h: b[3] * vh } : { x: 0, y: 0, w: vw, h: vh };
  return { x: r.x + r.w * 0.04, y: r.y + r.h * 0.015, w: r.w * 0.92, h: r.h * 0.97 };
}
function camCrop(f, cb) {
  // a 4:5 webcam window around the figure, with a little room, standing on the figure's bottom
  const fx = f.x - f.w * 0.12, fw = f.w * 1.24, fy = f.y - f.h * 0.12, fh = f.h * 1.12;
  let W = fw, H = fh; if (W / H < 0.8) W = H * 0.8; else H = W / 0.8;
  if (W > cb.w) { W = cb.w; H = W / 0.8; } if (H > cb.h) { H = cb.h; W = Math.min(cb.w, H * 0.8); }
  return { x: Math.max(cb.x, Math.min(cb.x + cb.w - W, fx + fw / 2 - W / 2)), y: Math.max(cb.y, Math.min(cb.y + cb.h - H, fy + fh - H)), w: W, h: H };
}

/* ================= shuffle bags: no repeats until a pool is used up ================= */
const bags = {};
function draw(key, list) {
  if (!list.length) return null;
  let b = bags[key];
  if (!b || !b.length) b = bags[key] = list.slice().sort(() => Math.random() - 0.5);
  return b.pop();
}

/* ================= MemeAlerts drops: real footage with its own sound, one at a time ================= */
const CAM_VOL = 0.3, CAM_DUCKED = 0.05;   // all clips are levelled to -16 LUFS; the webcam sits under the memes
const queue = [];
let active = 0, cutDrop = null;
function duck(on) { players.camAud.volume = on ? CAM_DUCKED : CAM_VOL; players.camVids.forEach((v) => { v.volume = on ? CAM_DUCKED : CAM_VOL; }); }
// One meme at a time and no backlog: clicks while a meme plays throw grains but spawn no memes.
// Only forced memes (the gate's intro, the round's end) wait for the screen.
function trigger(ev, opts = {}) {
  if (!D || html.classList.contains('gated')) return;
  if (document.hidden) return;   // no meme drops (and their sound) in a background tab (audit L12)
  if (!opts.force && (active || queue.length)) return;
  queue.push({ ev, ...opts });
  pump();
}
function pump() {
  while (active < 1 && queue.length) {
    const job = queue.shift(); active++; duck(true);
    playDrop(job).catch(() => {}).finally(() => { job.done?.(); active--; if (!active) duck(false); pump(); });
  }
}
function placeDrop(el, w) {
  const vw = innerWidth, vh = innerHeight;
  el.style.left = (Math.random() * Math.max(0, vw - w * 0.85) - w * 0.08) + 'px';
  el.style.top = (40 + Math.random() * Math.max(0, vh - w * 1.1 - 40)) + 'px';
  el.style.width = w + 'px';
  el.style.setProperty('--rot', ((Math.random() * 24) - 12).toFixed(1) + 'deg');
}
async function playDrop(job) {
  const pool = D.pools[job.ev] || { video: [], gif: [], sound: [] };
  let id = job.id;
  if (!id) {
    const voiced = pool.video.filter((i) => D.items[i].voice);
    id = voiced.length ? draw(job.ev + ':voice', voiced) : draw(job.ev + ':fill', [...pool.gif, ...pool.video]);
  }
  if (!id) return;
  const it = D.items[id], v = freeVid();
  if (!it || !v) return;
  take(v); v.dataset.busy = '1';
  const dub = it.k === 'gif' || !it.voice;   // only a fallback GIF or silent clip gets a sound laid over
  const el = document.createElement('div'); el.className = 'drop';
  placeDrop(el, Math.round((it.green ? 280 : 240) + Math.random() * 140) * (innerWidth < 640 ? 0.75 : 1));
  let aud = null;
  v.src = it.src; v.loop = dub; v.muted = dub ? true : muted; v.volume = 1; v.currentTime = 0;
  await whenFrame(v);
  const vw = v.videoWidth || 360, vh = v.videoHeight || 640, cb = boxPx(it.cb, vw, vh);
  const c = document.createElement('canvas'); el.append(c);
  const s = Math.min(1, 360 / cb.w);
  c.width = Math.max(1, Math.round(cb.w * s)); c.height = Math.max(1, Math.round(cb.h * s));
  const ctx = c.getContext('2d');
  const stopLoop = loopFrames(v, () => {
    if (v.readyState < 2) return;
    ctx.clearRect(0, 0, c.width, c.height); paint(ctx, v, cb, c.width, c.height, it.green);
  });
  document.body.append(el);
  let endP;
  if (dub) {
    const sid = D.pairs[id] || draw(job.ev + ':snd', pool.sound.length ? pool.sound : Object.keys(D.items).filter((k) => D.items[k].k === 'sound'));
    aud = freeAud();
    if (aud && sid) { take(aud); aud.dataset.busy = '1'; aud.src = D.items[sid].src; aud.muted = muted; aud.currentTime = 0; aud.play().catch(() => {}); }
    endP = new Promise((r) => { if (aud) aud.onended = r; setTimeout(r, Math.min(12000, ((sid && D.items[sid].d) || 5) * 1000 + 300)); });
  } else {
    endP = new Promise((r) => { v.onended = r; setTimeout(r, 14000); });
  }
  v.play().catch(() => {});
  await Promise.race([endP, new Promise((r) => { cutDrop = r; })]);
  cutDrop = null;
  stopLoop();
  v.pause(); v.onended = null; delete v.dataset.busy;
  if (aud) { aud.pause(); aud.onended = null; delete aud.dataset.busy; }
  el.remove();
}

/* ================= webcam ================= */
// Segments: a long real clip with its own sound (played out), or a whole long song with silent GIFs and
// silent clips shown one after another until the song ends, and now and then a short real clip.
// A clip with its own voice never cuts into a song.
// How one clip follows another (the owner saw clips cut short, small stutters, the seam between clips
// and green flashes):
// - every clip is fetched whole into memory while the one before it plays, so it starts at once and its
//   loops never wait for the network (the site does not answer byte ranges);
// - the next clip loads in the second video element while the current one stays on screen, and they
//   change over on the new clip's first decoded frame with a short cross-fade: no frozen or empty gap;
// - one drawing loop for the webcam, and every clip has a number: an answer for a clip that was already
//   replaced is ignored. (Before, a song ending while a clip was still loading left a second drawing
//   loop running for good: it drew every later clip with the old clip's settings, so green clips
//   flashed their green background at each start, and the work per frame doubled.)
// - a clip's length counts from its first frame and its real duration: a voiced clip plays to its end
//   (the old timer used the rounded length from memes.json and the moment the address was set, so it
//   cut most voiced clips 0.3–2.6 s early); a silent GIF loops whole passes; a silent clip plays once.
const CAM_FADE = 180;   // ms of cross-fade between two clips
const cam = { on: false, paused: false, gen: 0, cur: null, prev: null, fadeAt: 0, block: null, nextFill: null, nextSeg: null, t: 0, raf: 0, ctx: $('camCanvas').getContext('2d') };

// clips kept in memory as blob: addresses, the latest few
const clipCache = new Map();
const inUse = (url) => !!url && [...players.camVids, players.camAud].some((m) => m.src === url);
function fetchClip(src) {
  let e = clipCache.get(src);
  if (e) { clipCache.delete(src); clipCache.set(src, e); return e; }
  e = { url: null, p: null };
  e.p = fetch(src).then((r) => (r.ok ? r.blob() : null))
    .then((b) => { if (b && b.size && clipCache.get(src) === e) e.url = URL.createObjectURL(b); })
    .catch(() => {});
  clipCache.set(src, e);
  for (const [k, old] of clipCache) {
    if (clipCache.size <= 8) break;
    if (old === e || inUse(old.url)) continue;
    if (old.url) URL.revokeObjectURL(old.url);
    clipCache.delete(k);
  }
  return e;
}
// resolves true on the first decoded frame, false when the clip cannot be shown
function firstFrame(v) {
  return new Promise((res) => {
    const done = (ok) => {
      clearTimeout(to);
      v.removeEventListener('loadeddata', check); v.removeEventListener('playing', check); v.removeEventListener('error', bad);
      res(ok);
    };
    const check = () => { if (v.readyState >= 2 && v.videoWidth) done(true); };
    const bad = () => done(false);
    const to = setTimeout(() => done(v.readyState >= 2 && !!v.videoWidth), 8000);
    v.addEventListener('loadeddata', check); v.addEventListener('playing', check); v.addEventListener('error', bad);
    check();
  });
}

function camPools() {
  // Without memes.json (or without this pool) the webcam simply stays empty (audit L4).
  const pool = D.pools?.webcam_idle ?? { video: [], gif: [] }, its = D.items;
  const voiced = pool.video.filter((i) => its[i].voice);
  return {
    long: voiced.filter((i) => (its[i].d || 0) >= 9),
    short: voiced.filter((i) => (its[i].d || 0) < 9),
    filler: [...pool.gif, ...pool.video.filter((i) => !its[i].voice)],
  };
}
// the next segment is chosen one step ahead, so its clip is already in memory when it is needed
function pickSeg() {
  const { long, short, filler } = camPools(), r = Math.random();
  if (r < 0.45 && long.length) return { voice: draw('camLong', long) };
  if (r < 0.85 && filler.length && D.webcamSounds.length) return { song: draw('camAud', D.webcamSounds) };
  if (short.length || long.length) return { voice: draw('camShort', short.length ? short : long) };
  return null;
}
function prefetchAhead() {
  const { filler } = camPools();
  if (!cam.nextFill && filler.length) cam.nextFill = draw('camFill', filler);
  if (!cam.nextSeg) cam.nextSeg = pickSeg();
  if (cam.nextFill) fetchClip(D.items[cam.nextFill].src);
  const s = cam.nextSeg;
  if (s) fetchClip(D.items[s.voice || s.song].src);
}
function camNext() {
  if (!cam.on || !D || cam.paused) return;
  const { filler } = camPools();
  if (cam.block && !cam.block.done && filler.length) {
    const id = cam.nextFill || draw('camFill', filler); cam.nextFill = null;
    camShow(id, false); return;
  }
  cam.block = null;
  const seg = cam.nextSeg || pickSeg(); cam.nextSeg = null;
  if (!seg) return;
  if (seg.voice) { players.camAud.pause(); players.camAud.onended = null; camShow(seg.voice, true); } else camSong(seg.song);
}
const songLeft = () => { const a = players.camAud; return Number.isFinite(a.duration) ? a.duration - a.currentTime : Infinity; };
function camSong(sid) {
  const it = D.items[sid], a = take(players.camAud), block = { done: false }, e = fetchClip(it.src);
  cam.block = block;
  a.src = e.url || it.src; a.muted = muted; a.volume = active ? CAM_DUCKED : CAM_VOL; a.currentTime = 0;
  a.onended = () => { block.done = true; if (cam.block === block) songOver(); };
  a.play().catch(() => {});
  camNext();
}
// the song is over: a GIF that is about to finish its pass finishes it, otherwise the next segment starts now
function songOver() {
  const c = cam.cur;
  if (c && !c.voice && c.gen === cam.gen && !c.hold) {
    const left = c.dur - c.v.currentTime;
    if (Number.isFinite(left) && left <= 2.5) { c.want = c.passes; c.v.loop = false; return; }
  }
  camNext();
}
function clipDone() {
  const c = cam.cur;
  // a silent clip that ends in the song's last moments stays on (looping) until the song ends,
  // instead of a new clip flashing up for a second
  if (c && !c.voice && cam.block && !cam.block.done && songLeft() < 2.5) { c.hold = true; c.v.loop = true; c.v.play().catch(() => {}); return; }
  camNext();
}
function camShow(id, voice) {
  const it = id && D.items[id];
  if (!it) return;
  const gen = ++cam.gen, out = cam.cur, e = fetchClip(it.src);
  clearTimeout(cam.t);
  if (out) { out.v.onended = null; out.v.muted = true; }   // the clip on air keeps its picture, not its sound
  const v = idleVid();
  if (cam.prev?.v === v) cam.prev = null;   // a cross-fade still drawing this element ends now
  take(v); v.onended = null;
  // the clip may already wait in this element, decoded (prepareNext); else wait a little for the clip
  // in memory; a clip not fetched yet plays from the network
  const ready = v.dataset.prep === it.src && v.readyState >= 2;
  delete v.dataset.prep;
  if (!ready) v.pause();
  (ready ? Promise.resolve() : Promise.race([e.p, wait(1500)])).then(() => {
    if (gen !== cam.gen) return null;
    if (!ready) v.src = e.url || it.src;
    v.loop = false; v.muted = muted || !voice; v.volume = active ? CAM_DUCKED : CAM_VOL;
    v.play().catch((err) => {
      // a voiced clip the browser will not start with sound yet is shown silently
      if (gen === cam.gen && err?.name === 'NotAllowedError' && !v.muted) { v.muted = true; v.play().catch(() => {}); }
    });
    return firstFrame(v);
  }).then((ok) => {
    if (gen !== cam.gen || ok === null) return;
    if (!ok) { cam.t = setTimeout(camNext, 300); return; }   // a broken clip is skipped
    onAir(gen, v, it, voice);
  });
}
const idleVid = () => players.camVids[cam.cur && cam.cur.v === players.camVids[0] ? 1 : 0];
// what comes after the clip on air, judged as clipDone and camNext will judge it
function expectedNext(left) {
  const b = cam.block;
  if (b && !b.done && songLeft() > left + 2.5) return cam.nextFill;
  const s = cam.nextSeg;
  return s ? (s.voice || cam.nextFill) : null;
}
// Shortly before the clip on air ends, the next one is put in the other element and decoded to its first
// frame, so the change is instant. A wrong guess (the song ended early) costs nothing: camShow loads.
function prepareNext() {
  const c = cam.cur;
  if (!c || c.prepared || cam.prev) return;
  const left = c.voice ? c.dur - c.v.currentTime : (c.want - c.passes) * c.dur + c.dur - c.v.currentTime;
  if (!(left < 2.2)) return;
  const id = expectedNext(left), it = id && D.items[id], e = it && clipCache.get(it.src);
  if (!e?.url) return;
  const v = idleVid();
  c.prepared = true;
  if (v.dataset.prep === it.src) return;
  take(v); v.onended = null; v.pause(); v.muted = true; v.loop = false;
  v.src = e.url; v.dataset.prep = it.src;
}
function onAir(gen, v, it, voice) {
  const vw = v.videoWidth, vh = v.videoHeight, cb = boxPx(it.cb, vw, vh);
  const crop = it.green ? camCrop(it.fig ? boxPx(it.fig, vw, vh) : cb, cb) : null;
  const out = cam.cur, dur = v.duration;
  if (out && out.v !== v) { cam.prev = out; cam.fadeAt = performance.now(); } else cam.prev = null;
  // a silent GIF loops whole passes, about 7 s in all; a silent clip and a voiced clip play once
  const want = !voice && Number.isFinite(dur) && dur > 0 ? Math.max(1, Math.round(7 / dur)) : 1;
  const c = cam.cur = { v, it, cb, crop, voice, dur, gen, last: -1, passes: 1, want, hold: false, prepared: false };
  v.loop = want > 1;
  v.onended = () => { if (gen === cam.gen) clipDone(); };
  // a guard, not the length: a voiced clip stops at 30 s (music edits play whole), a clip that stops
  // moving for 10 s is skipped
  let seen = -1, still = 0;
  const watch = () => {
    if (gen !== cam.gen) return;
    const t = v.currentTime;
    if (voice && !it.music && t >= 30) { camNext(); return; }
    still = t === seen && !v.ended && !c.hold ? still + 1 : 0; seen = t;
    if (still >= 40) { camNext(); return; }
    prepareNext();
    cam.t = setTimeout(watch, 250);
  };
  cam.t = setTimeout(watch, 250);
  prefetchAhead();
}
// one loop draws the webcam; it draws only when the picture changes
function drawClip(c, CW, CH) {
  const { v, cb, crop } = c;
  if (!crop) {   // plain clip: fill the box, crop the sides
    const s = Math.max(CW / cb.w, CH / cb.h), dw = cb.w * s, dh = cb.h * s;
    cam.ctx.drawImage(v, cb.x, cb.y, cb.w, cb.h, (CW - dw) / 2, (CH - dh) / 2, dw, dh); return;
  }
  const s = Math.min(CW / crop.w, CH / crop.h), dw = crop.w * s, dh = crop.h * s;
  paint(cam.ctx, v, crop, dw, dh, true, (CW - dw) / 2, CH - dh);
}
function camFrame() {
  cam.raf = requestAnimationFrame(camFrame);
  const c = cam.cur;
  if (!c || c.v.readyState < 2) return;
  const p = cam.prev, k = p ? (performance.now() - cam.fadeAt) / CAM_FADE : 1;
  if (p && k >= 1) { if (p.v !== c.v) p.v.pause(); cam.prev = null; c.last = -1; }
  const t = c.v.currentTime;
  if (t === c.last && !(p && k < 1)) return;
  if (t < c.last - 0.2 && ++c.passes >= c.want && !c.hold) c.v.loop = false;   // one more pass done
  c.last = t;
  const cv = cam.ctx.canvas, CW = cv.width, CH = cv.height;
  cam.ctx.clearRect(0, 0, CW, CH);
  if (p && k < 1 && p.v.readyState >= 2) {
    cam.ctx.globalAlpha = 1 - k; drawClip(p, CW, CH);
    cam.ctx.globalAlpha = k; drawClip(c, CW, CH);
    cam.ctx.globalAlpha = 1;
  } else drawClip(c, CW, CH);
}
function startCam() {
  if (cam.on || !D) return;
  cam.on = true;
  if (document.hidden) { cam.paused = true; return; }   // opened in a background tab: start on first look
  if (!cam.raf) cam.raf = requestAnimationFrame(camFrame);
  camNext();
}
// A background tab neither plays nor downloads clips (audit L12): the webcam stops
// and continues with a fresh clip when the player comes back.
function pauseCam() {
  if (!cam.on || cam.paused) return;
  cam.paused = true;
  cam.gen++;   // whatever was loading is dropped
  clearTimeout(cam.t);
  cancelAnimationFrame(cam.raf); cam.raf = 0;
  cam.block = null; cam.prev = null;
  players.camVids.forEach((v) => { v.pause(); v.onended = null; });
  players.camAud.pause(); players.camAud.onended = null;
}
function resumeCam() {
  if (!cam.on || !cam.paused) return;
  cam.paused = false;
  if (!cam.raf) cam.raf = requestAnimationFrame(camFrame);
  camNext();
}
document.addEventListener('visibilitychange', () => { if (document.hidden) pauseCam(); else resumeCam(); });

/* ================= throw flash ================= */
let ac = null;
function audio() { if (!ac) { try { ac = new (window.AudioContext || window.webkitAudioContext)(); } catch { ac = null; } } if (ac?.state === 'suspended') ac.resume(); return ac; }
function tone(freq, dur, type = 'square', vol = 0.06, when = 0) {
  const a = audio(); if (!a || muted) return;
  const t = a.currentTime + when, o = a.createOscillator(), g = a.createGain();
  o.type = type; o.frequency.setValueAtTime(freq, t); g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(a.destination); o.start(t); o.stop(t + dur + 0.02);
}
function throwFx(n) {
  const fx = $('fx'), H = fx.clientHeight, W = fx.clientWidth;
  const x = W * (0.5 + (Math.random() - 0.5) * 0.12), land = H * 0.74;
  const g = document.createElement('span'); g.className = 'fx-grain'; g.style.left = x + 'px'; g.style.setProperty('--land', land + 'px'); fx.append(g);
  setTimeout(() => {
    g.remove();
    const r = document.createElement('span'); r.className = 'fx-ring'; r.style.left = x + 'px'; r.style.top = land + 'px'; fx.append(r);
    for (let i = 0; i < 16; i++) {
      const sp = document.createElement('span'); sp.className = 'fx-spark';
      const a = Math.PI + Math.random() * Math.PI, d = 50 + Math.random() * 110;
      sp.style.left = x + 'px'; sp.style.top = land + 'px';
      sp.style.setProperty('--dx', Math.cos(a) * d + 'px'); sp.style.setProperty('--dy', Math.sin(a) * d * 0.9 + 'px');
      fx.append(sp); setTimeout(() => sp.remove(), 750);
    }
    const num = document.createElement('span'); num.className = 'fx-num'; num.textContent = n ? '+1 · №' + n : '+1';
    num.style.left = x + 'px'; num.style.top = (land - 70) + 'px'; fx.append(num);
    setTimeout(() => { r.remove(); num.remove(); }, 1050);
    const f = $('frame'); f.classList.remove('hit', 'shake'); void f.offsetWidth; f.classList.add('hit', 'shake');
  }, reduce ? 0 : 420);
}

/* ================= game signals ================= */
addEventListener('burmalda:throw', (e) => { throwFx(e.detail?.number); trigger('throw'); });
addEventListener('burmalda:topup', () => trigger('topup'));
addEventListener('burmalda:empty', () => trigger('empty'));
// signed back in to a profile that already existed: a "hello again" meme
addEventListener('burmalda:login', () => trigger('load', { force: true }));
addEventListener('burmalda:near', () => trigger('near_full'));
addEventListener('burmalda:round-end', (e) => {
  const win = !!e.detail?.win;
  $('winnerOverlay').classList.toggle('lose', !win);
  $('winnerBig').textContent = win ? 'ЗАНОС' : 'ЗАНОС НЕ У ТЕБЯ';
  queue.length = 0; cutDrop?.();   // the round's end takes over whatever is on screen
  trigger(win ? 'win' : 'lose', { force: true });
});

/* ================= sound switch ================= */
function renderMute() {
  $('muteButton').textContent = muted ? 'Звук: выкл' : 'Звук: вкл';
  $('muteButton').setAttribute('aria-pressed', String(muted));
}
$('muteButton').addEventListener('click', () => {
  muted = !muted; try { localStorage.setItem('burmalda-muted', muted ? '1' : '0'); } catch { /* optional */ }
  renderMute();
  players.camAud.muted = muted; if (cam.cur) cam.cur.v.muted = muted || !cam.cur.voice;
  players.auds.forEach((a) => { a.muted = muted; }); players.vids.forEach((v) => { if (!v.loop) v.muted = muted; });
});
renderMute();

/* ================= gate: slot machine ================= */
// his words flash by while the reels spin; БУР·МАЛ·ДА appears only on the final stop
const SYMBOLS = ['АМ', 'БЕМ', 'ИЗИ', 'ЩАВ', 'ДЭП', 'ЧТООО', 'БРАВО', 'ХРЮ', 'ВОЗНЯ', 'ИКСЫ', '67'];
const IDLE = ['67', 'ЗАНОС', 'ИЗИ'];
const FINAL = ['БУР', 'МАЛ', 'ДА'];
const reels = [...document.querySelectorAll('.reel')];
let busy = false, pendingPull = false;
const ratchet = () => { for (let i = 0; i < 6; i++) tone(180 + i * 25, 0.03, 'square', 0.05, i * 0.035); };
const thunk = () => { tone(90, 0.18, 'sine', 0.25); tone(140, 0.06, 'square', 0.05); };
const jackpot = () => [523, 659, 784, 1047, 784, 1047, 1319].forEach((f, i) => tone(f, 0.16, 'square', 0.05, i * 0.09));
function fill(strip, final, n) {
  strip.replaceChildren(); const seq = [];
  for (let i = 0; i < n; i++) seq.push(SYMBOLS[(Math.random() * SYMBOLS.length) | 0]);
  seq.push(final);
  for (const sym of seq) { const d = document.createElement('div'); d.className = 'sym' + (sym.length > 3 ? ' small' : ''); d.textContent = sym; strip.append(d); }
  return seq.length;
}
reels.forEach((r, i) => fill(r.querySelector('.strip'), IDLE[i], 0));
function spin() {
  return new Promise((done) => {
    const h = reels[0].getBoundingClientRect().height;
    const tick = setInterval(() => tone(900 + Math.random() * 300, 0.015, 'square', 0.025), 55);
    reels.forEach((r, i) => {
      const s = r.querySelector('.strip'), n = fill(s, FINAL[i], 18 + i * 7), dur = reduce ? 10 : 1300 + i * 520;
      s.style.transition = 'none'; s.style.transform = 'translateY(0)'; r.classList.add('spin'); s.getBoundingClientRect();
      s.style.transition = `transform ${dur}ms cubic-bezier(.12,.6,.25,1.04)`; s.style.transform = `translateY(${-(n - 1) * h}px)`;
      setTimeout(() => { r.classList.remove('spin'); thunk(); if (i === 2) { clearInterval(tick); done(); } }, dur);
    });
  });
}
const L = 100, PIVOT = 128; let theta = 0;
function drawLever() {
  const y = PIVOT - L * Math.cos(theta);
  $('rod').style.top = Math.min(PIVOT, y) + 'px'; $('rod').style.height = Math.max(4, Math.abs(PIVOT - y)) + 'px';
  $('knob').style.top = (y - 26) + 'px'; $('knob').style.transform = `scale(${1 - Math.abs(Math.sin(theta)) * 0.25})`;
}
drawLever();
function animateTheta(to, ms) {
  return new Promise((res) => {
    const from = theta, t0 = performance.now();
    const step = (t) => { const k = Math.min(1, (t - t0) / ms), e = 1 - Math.pow(1 - k, 3); theta = from + (to - from) * e; drawLever(); if (k < 1) requestAnimationFrame(step); else res(); };
    requestAnimationFrame(step);
  });
}
let drag = null;
const leverEl = $('lever');
leverEl.addEventListener('pointerdown', (e) => { if (busy) return; audio(); drag = { y0: e.clientY, dy: 0, moved: false }; try { leverEl.setPointerCapture(e.pointerId); } catch { /* fine */ } e.preventDefault(); });
leverEl.addEventListener('pointermove', (e) => { if (!drag) return; const dy = e.clientY - drag.y0; drag.dy = dy; if (Math.abs(dy) > 12) drag.moved = true; theta = Math.max(0, Math.min(Math.PI, (dy / (2 * L)) * Math.PI)); drawLever(); });
// a tap, or any pull downwards, works; only pushing the lever up cancels
const release = () => { if (!drag) return; const pulled = !drag.moved || drag.dy > 0; drag = null; if (pulled) pull(); else animateTheta(0, 300); };
leverEl.addEventListener('pointerup', release);
leverEl.addEventListener('pointercancel', release);
leverEl.addEventListener('lostpointercapture', release);
addEventListener('pointerup', release);
addEventListener('blur', () => { if (drag) release(); });
$('knob').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pull(); } });
$('spinBtn').addEventListener('click', () => pull());
async function pull() {
  if (busy) return;
  if (!D) { pendingPull = true; return; }
  busy = true; audio(); primeAll();
  $('spinBtn').disabled = true; ratchet();
  await animateTheta(Math.PI, reduce ? 1 : 180);
  const back = animateTheta(0, reduce ? 1 : 650);
  await spin(); await back;
  $('machine').classList.add('win'); jackpot();
  await wait(reduce ? 50 : 1100);
  html.classList.add('entering'); html.classList.remove('gated');
  await wait(reduce ? 50 : 950);
  html.classList.remove('entering');
  startCam();
  trigger('load', { id: 'ludo', force: true });
}

/* ================= ticker + boot ================= */
// the game (app.js, burmalda:ticker) adds the jar's number and count and the last round's winner, as in the prototype
let tickerExtra = [];
function ticker() {
  const base = D?.ticker || [];
  const parts = [...base, ...tickerExtra];
  document.querySelectorAll('[data-ticker]').forEach((row) => {
    row.replaceChildren();
    for (let k = 0; k < 2; k++) parts.forEach((p, i) => { const s = document.createElement('span'); s.textContent = p; if (i >= base.length) s.dataset.part = String(i - base.length); row.append(s); const d = document.createElement('span'); d.textContent = '■'; row.append(d); });
  });
}
addEventListener('burmalda:ticker', (e) => {
  const next = Array.isArray(e.detail?.parts) ? e.detail.parts.map(String) : null;
  if (!next) return;
  const same = next.length === tickerExtra.length;
  tickerExtra = next;
  // same shape: only the words change, the line keeps running
  if (same) document.querySelectorAll('[data-ticker] [data-part]').forEach((s) => { s.textContent = tickerExtra[Number(s.dataset.part)] ?? ''; });
  else ticker();
});
ticker();
fetch('./memes/memes.json').then((r) => r.json()).then((data) => {
  D = data;
  D.items.ludo = { id: 'ludo', k: 'video', t: 'Ну что, начинаем наше лудо-приключение', src: 'memes/ludo.mp4', green: true, voice: true, d: 5.2 };
  ticker();
  if (!html.classList.contains('gated')) startCam();   // ?intro=0: no gate, the webcam starts at once
  if (pendingPull) { pendingPull = false; pull(); }
}).catch(() => {
  // no memes: the gate still lets you in, the game works without them (audit L4: every pool exists, empty)
  D = { items: {}, pools: { webcam_idle: { video: [], gif: [], sound: [] } }, pairs: {}, webcamSounds: [], ticker: [] };
  if (pendingPull) { pendingPull = false; pull(); }
});
