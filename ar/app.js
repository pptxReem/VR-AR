import { CARDS, MSG } from './content.js';
import { scoreCode, decide } from './verify.js';
import { RECTS } from './markers.js';

const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const LIMIT = { zoom: [0.4, 2.2], y: [-0.4, 0.5], z: [-0.12, 0.7] };

let THREE, MindARThree, loader, mindar = null;
let session = 0, busy = false;
const models = [null, null, null, null];     // cache: {root, ...}
const loading = [null, null, null, null];
const q = new URLSearchParams(location.search).get('card');
const ONLY = /^[0-3]$/.test(q || '') ? +q : -1;   // opened from a card's QR code
let anchors = [], current = -1, verified = false, votes = [], pinned = -1, pinTimer = 0, restarting = false;
let lastCheck = 0, checkStart = 0, searchSince = 0, hideTimer = 0, successUntil = 0, lastTime = 0;
let paused = false, effects = false, shotBlob = null;

/* ---------- diagnostics (hidden: add ?debug=1 or tap the title 5 times) ---------- */
let debugOn = new URLSearchParams(location.search).has('debug');
const events = []; const diag = { camera: 'off', scores: '-', errors: [] };
const log = (m) => { events.unshift(new Date().toLocaleTimeString('en-GB') + ' ' + m); events.length = Math.min(events.length, 14); };
const fail = (m) => { diag.errors.unshift(String(m)); diag.errors.length = Math.min(diag.errors.length, 5); log('ERROR ' + m); };
addEventListener('error', (e) => fail(e.message));
addEventListener('unhandledrejection', (e) => fail(e.reason?.message || e.reason));
let taps = 0; $('title').onclick = () => { if (++taps >= 5) { debugOn = !debugOn; taps = 0; } };
setInterval(() => {
  $('debug').hidden = !debugOn; if (!debugOn) return;
  const m = models[current];
  const f = (n) => n.toFixed(3);
  $('debug').textContent = [
    `camera: ${diag.camera}`,
    `target: ${current} ${verified ? '(verified)' : ''} pinned:${pinned}`,
    `file: ${current >= 0 ? CARDS[current].file : '-'}`,
    `code scores [heart,solar,volcano,mars]: ${diag.scores}`,
    `models: ${CARDS.map((_, i) => models[i] ? 'ok' : loading[i] ? 'loading' : '-').join(' ')}`,
    m ? `raw size: ${m.raw}\nscale: ${f(m.fit * m.state.zoom)} (zoom ${f(m.state.zoom)})\nposition: y ${f(m.state.y)} z ${f(m.lift + m.state.z)}` : '',
    'errors:', ...diag.errors, 'events:', ...events,
  ].join('\n');
}, 300);

/* ---------- UI helpers ---------- */
function status(key, ok = false) { $('statusText').textContent = MSG[key] || key; $('dot').className = ok ? 'ok' : ''; }
function sheet(which) {
  for (const [s, t] of [['ctrl', 'ctrlTab'], ['info', 'infoTab']]) {
    const open = s === which && $(s).hidden; $(s).hidden = !open; $(t).setAttribute('aria-expanded', open);
  }
}
$('ctrlTab').onclick = () => sheet('ctrl');
$('infoTab').onclick = () => sheet('info');
$('howBtn').onclick = () => { $('how').hidden = !$('how').hidden; $('howBtn').setAttribute('aria-expanded', !$('how').hidden); };

/* ---------- libraries ---------- */
async function loadLibs() {
  if (loader) return;
  THREE = await import('three');
  ({ MindARThree } = await import('mindar-image-three'));
  const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
  const { DRACOLoader } = await import('three/addons/loaders/DRACOLoader.js');
  const { MeshoptDecoder } = await import('three/addons/libs/meshopt_decoder.module.js');
  const draco = new DRACOLoader().setDecoderPath('https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/libs/draco/gltf/');
  loader = new GLTFLoader().setDRACOLoader(draco).setMeshoptDecoder(MeshoptDecoder);
}

/* ---------- models ---------- */
function loadModel(i) {
  if (models[i]) return Promise.resolve(models[i]);
  if (loading[i]) return loading[i];
  const c = CARDS[i];
  loading[i] = new Promise((resolve, reject) => {
    loader.load('./' + c.file, (gltf) => {
      try { models[i] = buildModel(i, gltf); log(`model ${i} ready`); resolve(models[i]); }
      catch (e) { reject(e); }
      loading[i] = null;
    }, (e) => {
      if (i === current) $('progress').firstElementChild.style.width = (e.total ? Math.min(100, e.loaded / e.total * 100) : 50) + '%';
    }, (e) => { loading[i] = null; reject(e); });
  });
  return loading[i];
}

// Hierarchy: root (user position) > scaler (user zoom) > tilt > spin > fit (normalised) > gltf scene (centred)
function buildModel(i, gltf) {
  const c = CARDS[i], obj = gltf.scene;
  let mixer = null;
  if (gltf.animations.length) {
    mixer = new THREE.AnimationMixer(obj);
    gltf.animations.forEach((a) => mixer.clipAction(a).play());
    mixer.update(0);
  }
  obj.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(obj, true);
  const size = box.getSize(new THREE.Vector3()), center = box.getCenter(new THREE.Vector3());
  const max = Math.max(size.x, size.y, size.z);
  if (!(max > 0) || !isFinite(max)) throw new Error('empty bounding box in ' + c.file);
  const fit = c.size / max;
  const offset = new THREE.Group(); offset.position.copy(center).negate(); offset.add(obj);
  const norm = new THREE.Group(); norm.scale.setScalar(fit); norm.add(offset);
  const spin = new THREE.Group(); spin.add(norm);
  const tilt = new THREE.Group(); tilt.add(spin);
  const scaler = new THREE.Group(); scaler.add(tilt);
  const root = new THREE.Group(); root.add(scaler);
  obj.traverse((o) => { if (o.isMesh) o.frustumCulled = false; });
  const m = { root, scaler, tilt, spin, mixer, fit, half: size.clone().multiplyScalar(fit / 2),
    raw: size.toArray().map((v) => v.toFixed(3)).join(' x '), lift: 0, smoke: null, state: null };
  if (c.volcano) { m.smoke = makeSmoke(m.half); spin.add(m.smoke); }
  reset(m, i); return m;
}

function reset(m, i) { m.state = { zoom: 1, y: 0, z: 0, yaw: 0, tilt: CARDS[i].tilt }; apply(m); }
function apply(m) {
  const s = m.state;
  s.zoom = clamp(s.zoom, ...LIMIT.zoom); s.y = clamp(s.y, ...LIMIT.y); s.z = clamp(s.z, ...LIMIT.z);
  const t = s.tilt * Math.PI / 180;
  m.tilt.rotation.x = t; m.spin.rotation.y = s.yaw; m.scaler.scale.setScalar(s.zoom);
  // keep the lowest point just above the card, allowing for yaw, tilt and zoom
  const depth = m.half.y * Math.abs(Math.sin(t)) + Math.max(m.half.x, m.half.z) * Math.abs(Math.cos(t));
  m.lift = depth * s.zoom + 0.05;
  m.root.position.set(0, s.y, m.lift + s.z);
  $('zoom').value = Math.round(s.zoom * 100); $('pct').textContent = Math.round(s.zoom * 100) + '%';
}

function makeSmoke(half) {
  const cv = document.createElement('canvas'); cv.width = cv.height = 64;
  const g = cv.getContext('2d'), r = g.createRadialGradient(32, 32, 2, 32, 32, 31);
  r.addColorStop(0, '#fff'); r.addColorStop(1, '#fff0'); g.fillStyle = r; g.fillRect(0, 0, 64, 64);
  const map = new THREE.CanvasTexture(cv), group = new THREE.Group();
  for (let k = 0; k < 12; k++) {
    const p = new THREE.Sprite(new THREE.SpriteMaterial({ map, transparent: true, depthWrite: false, color: k < 3 ? 0xff7a30 : 0xb9bccb }));
    p.userData = { phase: k / 12, side: (k % 5 - 2) / 2, half }; group.add(p);
  }
  group.visible = false; return group;
}

/* ---------- AR session ---------- */
async function start() {
  if (busy || mindar) return;
  busy = true; const mine = ++session;
  $('start').disabled = true; $('error').textContent = '';
  try {
    if (!isSecureContext || !navigator.mediaDevices?.getUserMedia) throw { name: 'Insecure' };
    $('welcome').hidden = true; $('hud').hidden = false; $('touch').hidden = false; $('frame').hidden = false;
    status('starting'); diag.camera = 'starting';
    // ask permission first so that a real error name is available
    const probe = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' } } });
    probe.getTracks().forEach((t) => t.stop());
    try { await loadLibs(); } catch (e) { fail(e.message); throw { name: 'Library' }; }
    const head = await fetch('./targets.mind', { method: 'HEAD' });
    if (!head.ok) throw { name: 'Targets' };
    if (mine !== session) return;
    const ar = new MindARThree({ container: $('ar'), imageTargetSrc: './targets.mind', maxTrack: 1,
      uiLoading: 'no', uiScanning: 'no', uiError: 'no',
      filterMinCF: 0.0005, filterBeta: 0.01, warmupTolerance: 3, missTolerance: 8 });
    const { renderer, scene, camera } = ar;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    scene.add(new THREE.HemisphereLight(0xffffff, 0x445077, 2.2));
    const sun = new THREE.DirectionalLight(0xffffff, 2); sun.position.set(0.5, 1, 1); scene.add(sun, camera);
    anchors = CARDS.map((_, i) => {
      const a = ar.addAnchor(i);
      a.onTargetFound = () => onFound(i);
      a.onTargetLost = () => onLost(i);
      return a;
    });
    await ar.start();
    if (mine !== session) { teardown(ar); return; }
    mindar = ar; ar.controller.interestedTargetIndex = ONLY; renderer.setPixelRatio(Math.min(devicePixelRatio, 2)); ar.resize();
    diag.camera = `on ${ar.video.videoWidth}x${ar.video.videoHeight}`; log('camera started');
    searchSince = performance.now(); status('point');
    renderer.setAnimationLoop(() => frame(ar));
  } catch (e) {
    fail(e?.name || e?.message || e || 'start failed');
    stop();
    $('error').textContent = {
      Insecure: 'يجب فتح الموقع عبر رابط HTTPS في متصفح Safari أو Chrome.',
      NotAllowedError: 'لم يُسمح باستخدام الكاميرا. فعّلي إذن الكاميرا من إعدادات المتصفح ثم أعيدي المحاولة.',
      NotFoundError: 'لم يتم العثور على كاميرا في هذا الجهاز.',
      NotReadableError: 'الكاميرا مستخدمة في تطبيق آخر. أغلقيه ثم أعيدي المحاولة.',
      Library: 'تعذر تحميل مكتبات الواقع المعزز. تحققي من الاتصال بالإنترنت ثم حدّثي الصفحة.',
      Targets: 'ملف targets.mind غير موجود بجانب الصفحة.',
    }[e?.name] || 'تعذر تشغيل الكاميرا. حدّثي الصفحة ثم أعيدي المحاولة.';
  } finally { busy = false; $('start').disabled = false; }
}

function teardown(ar) {
  try { ar.renderer.setAnimationLoop(null); } catch {}
  try { ar.video?.srcObject?.getTracks().forEach((t) => t.stop()); } catch {}
  try { ar.stop(); } catch (e) { log('stop: ' + e.message); }
  try { ar.controller?.dispose(); } catch {}
  try { ar.renderer.dispose(); ar.renderer.forceContextLoss(); } catch {}
  $('ar').replaceChildren();
}

function stop() {
  session++;
  models.forEach((m) => m?.root.removeFromParent());
  if (mindar) teardown(mindar); else $('ar').replaceChildren();
  mindar = null; anchors = []; clearCurrent(); pinned = -1; restarting = false; diag.camera = 'off';
  $('hud').hidden = true; $('touch').hidden = true; $('welcome').hidden = false;
}

function clearCurrent() {
  clearTimeout(hideTimer);
  if (current >= 0) models[current]?.root.removeFromParent();
  current = -1; verified = false; votes = [];
  $('dock').hidden = true; $('name').hidden = true; $('progress').hidden = true; $('ctrl').hidden = true; $('info').hidden = true;
  $('ctrlTab').setAttribute('aria-expanded', false); $('infoTab').setAttribute('aria-expanded', false);
}

function onFound(i) {
  log('targetFound ' + i);
  if (current === i && verified) { clearTimeout(hideTimer); $('frame').hidden = true; show(i); return; }
  clearCurrent(); current = i; checkStart = performance.now(); status('checking');
}

function onLost(i) {
  log('targetLost ' + i);
  if (i !== current) return;
  models[i]?.root.removeFromParent();
  $('frame').hidden = false; searchSince = performance.now(); status('point');
  releasePin(2500);
  if (!verified) clearCurrent();
  else hideTimer = setTimeout(clearCurrent, 1500);   // short grace period so the panel does not flicker
}

function releasePin(delay) {
  clearTimeout(pinTimer);
  if (pinned < 0) return;
  pinTimer = setTimeout(() => {
    if (mindar && !anchors.some((a) => a.visible)) { pinned = -1; mindar.controller.interestedTargetIndex = ONLY; log('pin released'); }
  }, delay);
}

// MindAR matched card `wrong`, but the central code belongs to card `right`: restart matching restricted to `right`.
async function redirect(right) {
  const ar = mindar, mine = session;
  if (!ar || restarting) return;
  restarting = true; log(`mismatch: tracker=${current} code=${right}; redirecting`);
  ar.controller.stopProcessVideo(); clearCurrent(); status('checking');
  await new Promise((r) => setTimeout(r, 600));
  if (mine !== session) return;
  anchors.forEach((a) => { a.visible = false; a.group.visible = false; });
  pinned = right; ar.controller.interestedTargetIndex = right;
  ar.controller.processVideo(ar.video);
  restarting = false; searchSince = performance.now(); releasePin(5000);
}

/* ---------- code verification ---------- */
const sampler = document.createElement('canvas');
const sctx = sampler.getContext('2d', { willReadFrequently: true });
function verify(ar, i) {
  const video = ar.video, a = anchors[i];
  if (!video?.videoWidth || !a.group.visible) return;
  const w = video.videoWidth, h = video.videoHeight;
  if (sampler.width !== w) { sampler.width = w; sampler.height = h; }
  sctx.drawImage(video, 0, 0, w, h);
  const data = sctx.getImageData(0, 0, w, h).data;
  ar.scene.updateMatrixWorld(true); ar.camera.updateMatrixWorld(true);
  const cw = $('ar').clientWidth, ch = $('ar').clientHeight;
  const left = parseFloat(video.style.left) || 0, top = parseFloat(video.style.top) || 0;
  const vw = parseFloat(video.style.width) || cw, vh = parseFloat(video.style.height) || ch;
  const v = new THREE.Vector3();
  const dims = TARGET_ASPECT[i];
  const project = (u, t) => {
    v.set(u - 0.5, (0.5 - t) * dims, 0).applyMatrix4(a.group.matrixWorld).project(ar.camera);
    return [(((v.x + 1) / 2) * cw - left) / vw * w, (((1 - v.y) / 2) * ch - top) / vh * h];
  };
  const scores = scoreCode(i, (u, t) => {
    const [x, y] = project(u, t), xi = x | 0, yi = y | 0;
    if (!(xi >= 0 && yi >= 0 && xi < w && yi < h)) return null;
    const k = (yi * w + xi) * 4;
    return 0.299 * data[k] + 0.587 * data[k + 1] + 0.114 * data[k + 2];
  });
  diag.scores = scores ? scores.map((s) => s.toFixed(2)).join(', ') : 'unreadable';
  let d = decide(scores);
  // QR route: on the teacher's screen the QR sits over the central code, so for the locked card
  // a code that resembles none of the four is accepted; a readable code of another card still is not.
  if (d < 0 && ONLY === i && scores && Math.max(...scores) < 0.45) d = i;
  if (d < 0) { votes = []; return; }
  votes.push(d); if (votes.length > 3) votes.shift();
  if (votes.length === 3 && votes.every((x) => x === d)) {
    if (d === i && (ONLY < 0 || d === ONLY)) accept(i); else redirect(ONLY < 0 ? d : ONLY);
  }
}
const TARGET_ASPECT = [514 / 761, 508 / 776, 521 / 760, 527 / 775];

async function accept(i) {
  verified = true; log('verified ' + i);
  const c = CARDS[i], mine = session;
  $('name').textContent = c.ar; $('name').hidden = false; $('frame').hidden = true;
  status('found', true);
  if (!models[i]) {
    successUntil = performance.now() + 700;
    $('progress').hidden = false; $('progress').firstElementChild.style.width = '5%';
    setTimeout(() => { if (current === i && !models[i] && loading[i]) status('loading'); }, 700);
  }
  try {
    await loadModel(i);
    if (mine !== session || current !== i || !verified) return;
    $('progress').hidden = true; if (anchors[i].visible) show(i);
  } catch (e) {
    fail(`${c.file}: ${e.message || 'load failed'}`);
    if (current === i) { $('progress').hidden = true; status(`تعذر تحميل المجسم. تأكدي من وجود الملف ${c.file}`); }
  }
}

function show(i) {
  const m = models[i], c = CARDS[i];
  if (!m) return;
  anchors[i].group.add(m.root); apply(m);
  $('name').textContent = c.ar; $('name').hidden = false;
  if ($('dock').hidden) {
    $('info').innerHTML = `<h2>${c.ar}</h2><small dir="ltr">${c.en}</small><p>${c.desc}</p><ul>${c.facts.map((f) => `<li>${f}</li>`).join('')}</ul><p class="q">سؤال للملاحظة: ${c.q}</p>`;
    $('dock').hidden = false;
  }
  fxLabel();
  status('found', true);
  setTimeout(() => { if (current === i && anchors[i]?.visible) status('explore', true); }, Math.max(1200, successUntil - performance.now()));
}

function frame(ar) {
  const now = performance.now(), dt = Math.min(0.05, (now - lastTime) / 1000 || 0); lastTime = now;
  if (current >= 0 && !verified && anchors[current]?.visible && now - lastCheck > 120) {
    lastCheck = now; verify(ar, current);
    if (!verified && now - checkStart > 5000) status('fail');
  } else if (current < 0 && !restarting && now - searchSince > 12000) status('fail');
  const m = models[current];
  if (m && verified && !paused) animate(m, current, dt, now / 1000);
  ar.renderer.render(ar.scene, ar.camera);
}

function animate(m, i, dt, t) {
  const c = CARDS[i];
  m.mixer?.update(dt);
  if (c.spin) { m.state.yaw += dt * 0.3; m.spin.rotation.y = m.state.yaw; }
  if (c.heart) {
    const p = (t % 0.86) / 0.86, beat = Math.exp(-(((p - 0.12) / 0.05) ** 2)) + 0.6 * Math.exp(-(((p - 0.34) / 0.06) ** 2));
    m.scaler.scale.setScalar(m.state.zoom * (effects ? 1 + 0.035 * beat : 1));
  }
  if (m.smoke) {
    m.smoke.visible = effects;
    if (effects) for (const p of m.smoke.children) {
      const { phase, side, half } = p.userData, k = (t * 0.22 + phase) % 1;
      p.position.set(side * k * half.x * 0.25, half.y + k * 0.2, 0);
      p.scale.setScalar(0.025 + k * 0.07); p.material.opacity = 0.45 * Math.sin(Math.PI * k);
    }
  }
}

/* ---------- controls ---------- */
function fxLabel() {
  const c = CARDS[current]; const b = $('fxBtn');
  b.hidden = !(c && (c.heart || c.volcano));
  if (!b.hidden) b.textContent = c.heart ? (effects ? 'إيقاف النبض' : 'تأثير النبض') : (effects ? 'إخفاء الدخان' : 'دخان توضيحي');
}
const actions = {
  zoomIn: (s) => (s.zoom += 0.15), zoomOut: (s) => (s.zoom -= 0.15),
  near: (s) => (s.z += 0.07), far: (s) => (s.z -= 0.07),
  up: (s) => (s.y += 0.06), down: (s) => (s.y -= 0.06),
  left: (s) => (s.yaw -= Math.PI / 8), right: (s) => (s.yaw += Math.PI / 8),
  tilt: (s) => (s.tilt = s.tilt >= 75 ? 0 : s.tilt + 25),
};
$('ctrl').addEventListener('click', (e) => {
  const act = e.target.closest('[data-act]')?.dataset.act; if (!act) return;
  const m = models[current];
  if (act === 'stop') return stop();
  if (act === 'rescan') return rescan();
  if (act === 'full') return document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen().catch((x) => fail(x.message));
  if (act === 'anim') { paused = !paused; $('animBtn').textContent = paused ? 'استئناف الحركة' : 'إيقاف الحركة'; return; }
  if (!m) return;
  if (act === 'fx') { effects = !effects; if (!effects) { apply(m); if (m.smoke) m.smoke.visible = false; } fxLabel(); return; }
  if (act === 'reset') return reset(m, current);
  actions[act]?.(m.state); apply(m);
});
if (!document.documentElement.requestFullscreen) $('fullBtn').hidden = true;
$('zoom').oninput = () => { const m = models[current]; if (m) { m.state.zoom = $('zoom').value / 100; apply(m); } };

async function rescan() {
  clearTimeout(pinTimer);
  stop(); await start();
}

const pointers = new Map(); let gap = 0;
const spread = () => { const [a, b] = [...pointers.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
$('touch').addEventListener('pointerdown', (e) => {
  $('touch').setPointerCapture(e.pointerId); pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size === 2) gap = spread();
});
$('touch').addEventListener('pointermove', (e) => {
  const p = pointers.get(e.pointerId); if (!p) return;
  const dx = e.clientX - p.x; p.x = e.clientX; p.y = e.clientY;
  const m = models[current]; if (!m || !verified) return;
  if (pointers.size === 1) m.state.yaw += dx * 0.011;
  else if (pointers.size === 2) { const g = spread(); if (gap > 0) m.state.zoom *= g / gap; gap = g; }
  apply(m);
});
for (const t of ['pointerup', 'pointercancel']) $('touch').addEventListener(t, (e) => { pointers.delete(e.pointerId); gap = 0; });

/* ---------- screenshot ---------- */
$('shot').onclick = () => {
  const ar = mindar; if (!ar?.video?.videoWidth) return;
  try {
    const canvas = ar.renderer.domElement, video = ar.video;
    const cw = $('ar').clientWidth, ch = $('ar').clientHeight, k = canvas.width / cw;
    const out = document.createElement('canvas'); out.width = canvas.width; out.height = canvas.height;
    const g = out.getContext('2d');
    g.drawImage(video, parseFloat(video.style.left) * k || 0, parseFloat(video.style.top) * k || 0,
      (parseFloat(video.style.width) || cw) * k, (parseFloat(video.style.height) || ch) * k);
    ar.renderer.render(ar.scene, ar.camera);           // render and copy in the same task
    g.drawImage(canvas, 0, 0);
    out.toBlob((b) => {
      if (!b) return fail('toBlob returned null');
      shotBlob = b; URL.revokeObjectURL($('previewImg').src);
      $('previewImg').src = URL.createObjectURL(b); $('preview').hidden = false;
    }, 'image/png');
  } catch (e) { fail(e.message); status('تعذر التقاط الصورة، استخدمي لقطة شاشة الجهاز.'); }
};
$('save').onclick = async () => {
  const file = new File([shotBlob], 'AR-Lab.png', { type: 'image/png' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a'); a.href = $('previewImg').src; a.download = file.name; a.click();
};
$('closePreview').onclick = () => ($('preview').hidden = true);

/* ---------- lifecycle ---------- */
$('start').onclick = start;
$('exit').onclick = stop;
document.addEventListener('visibilitychange', () => { if (document.hidden && mindar) stop(); });
let resizeTimer;
addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (!mindar) return;
    const v = mindar.video;
    // the camera stream swaps width/height on rotation: restart the session so tracking stays calibrated
    if (`on ${v.videoWidth}x${v.videoHeight}` !== diag.camera) rescan(); else mindar.resize();
  }, 500);
});

/* ---------- card gallery: tap the code on a card to view its model (no camera) ---------- */
CARDS.forEach((c, i) => {
  const [x, y, w, h, W, H] = RECTS[i];
  const box = document.createElement('figure');
  box.innerHTML = `<img src="cards/${i}.jpg" width="${W}" height="${H}" alt="بطاقة ${c.ar}"><button class="code" aria-label="عرض مجسم ${c.ar}"></button>`;
  const b = box.querySelector('button');
  Object.assign(b.style, { left: (x - w * 0.1) * 100 + '%', top: (y - h * 0.1) * 100 + '%', width: w * 120 + '%', height: h * 120 + '%' });
  b.onclick = () => openViewer(i);
  $('cardList').append(box);
});
$('cardsBtn').onclick = () => { $('welcome').hidden = true; $('gallery').hidden = false; };
$('galleryClose').onclick = () => { $('gallery').hidden = true; $('welcome').hidden = false; };

let view = null, viewId = 0;
function closeViewer() {
  viewId++; $('viewer').hidden = true;
  if (!view) return;
  view.renderer.setAnimationLoop(null); view.observer.disconnect(); view.controls.dispose();
  view.model?.root.removeFromParent();
  view.renderer.dispose(); view.renderer.forceContextLoss(); $('stage').replaceChildren(); view = null;
}
$('viewerClose').onclick = closeViewer;

async function openViewer(i) {
  closeViewer(); const mine = ++viewId, c = CARDS[i];
  $('viewer').hidden = false; $('viewerTitle').textContent = c.ar;
  $('viewerNote').hidden = false; $('viewerNote').textContent = MSG.loading;
  try {
    await loadLibs();
    const { OrbitControls } = await import('three/addons/controls/OrbitControls.js');
    const m = await loadModel(i);
    if (mine !== viewId) return;
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2)); $('stage').append(renderer.domElement);
    const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(40, 1, 0.01, 50);
    scene.add(new THREE.HemisphereLight(0xffffff, 0x445077, 2.2));
    const sun = new THREE.DirectionalLight(0xffffff, 2); sun.position.set(0.5, 1, 1); scene.add(sun);
    reset(m, i); m.root.position.set(0, 0, 0); scene.add(m.root);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enablePan = false; controls.enableDamping = true;
    const resize = () => {
      const w = $('stage').clientWidth, h = $('stage').clientHeight;
      renderer.setSize(w, h); camera.aspect = w / h; camera.updateProjectionMatrix();
    };
    resize();
    const half = Math.tan(THREE.MathUtils.degToRad(20)) * Math.min(1, camera.aspect);
    const dist = (c.size * 0.65) / Math.sin(Math.atan(half));
    camera.position.set(0, 0, dist); controls.minDistance = dist * 0.5; controls.maxDistance = dist * 2.5;
    const observer = new ResizeObserver(resize); observer.observe($('stage'));
    view = { renderer, controls, observer, model: m };
    $('viewerNote').textContent = 'اسحبي للتدوير، وقرّبي بإصبعين للتكبير.';
    let last = performance.now();
    renderer.setAnimationLoop((now) => {
      const dt = Math.min(0.05, (now - last) / 1000); last = now;
      animate(m, i, dt, now / 1000); controls.update(); renderer.render(scene, camera);
    });
  } catch (e) {
    fail(e.message || e);
    if (mine === viewId) $('viewerNote').textContent = `تعذر عرض المجسم. تأكدي من الاتصال بالإنترنت ومن وجود الملف ${c.file}`;
  }
}

if (ONLY >= 0) {
  document.querySelector('#welcome .desc').textContent = `اضغطي «تشغيل الواقع المعزز»، ثم وجّهي الكاميرا نحو بطاقة ${CARDS[ONLY].ar} المعروضة أمامك.`;
  const img = Object.assign(document.createElement('img'), { src: `cards/${ONLY}.jpg`, alt: CARDS[ONLY].ar });
  img.style.cssText = 'width:100%;border-radius:12px';
  document.querySelector('#welcome .desc').after(img);
  loadLibs().then(() => loadModel(ONLY)).catch((e) => fail(e.message || e));   // warm up while the student reads
}

if (ONLY >= 0) {
  const alt = Object.assign(document.createElement('a'), { href: `model.html?card=${ONLY}`, textContent: 'عرض المجسم بدون كاميرا' });
  alt.style.cssText = 'color:#65d9ff;font-size:14px';
  document.querySelector('#start').after(alt);
  // arriving from the card's QR code: ask for the camera straight away (the browser still shows its permission prompt)
  if (new URLSearchParams(location.search).has('auto')) start();
}
