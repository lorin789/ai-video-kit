const $ = id => document.getElementById(id);
const video = $('video');
const canvas = $('overlay');
const ink = canvas.getContext('2d');
const speedOptions = [0.5, 1, 1.5, 2];
const tags = [...$('tags').querySelectorAll('button')];
const scopeButtons = [...document.querySelectorAll('[data-scope]')];
let source;
let fps = 60;
let frame = 0;
let pendingFrame = null;
let lastFrame = 0;
let tool = 'box';
let notes = [];
let revision = null;
let activeNote = null;
let draft = emptyDraft();
let stroke = null;
let drawingPointer = null;
let busy = true;
let ready = false;
let dirty = false;
let dragDepth = 0;
let watchTimer = null;
let candidateVersion = null;
let dismissedVersion = null;
const snapshots = new Map();
const thumbUrls = new Map();

function clearThumbs() {
  for (const url of thumbUrls.values()) URL.revokeObjectURL(url);
  thumbUrls.clear();
}

function emptyDraft() {
  return { scope: 'frame', frame: null, shapes: [], tags: new Set() };
}

function status(message, failed = false) {
  $('status').textContent = message;
  $('status').dataset.error = failed;
}

async function api(path, body) {
  const response = await fetch('/api/' + path, body === undefined ? {} : { method: 'POST', body });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '本地服务请求失败');
  return data;
}

function rate(value) {
  if (!/^\d+(?:\.\d+|\/[1-9]\d*)?$/.test(String(value))) return 0;
  const [left, right = 1] = String(value).split('/').map(Number);
  const result = left / right;
  return result >= 1 && result <= 240 ? result : 0;
}

function timecode(number, base = fps) {
  const nominal = Math.round(base);
  const seconds = Math.floor(number / nominal);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60, number % nominal]
    .map(part => String(part).padStart(2, '0')).join(':');
}

function pathFor(kind) {
  return source.id + '/' + kind;
}

function renderFrame() {
  $('time').value = timecode(frame);
  $('frame').value = '#' + frame;
  $('seek').value = frame;
  $('duration').value = timecode(lastFrame + (ready ? 1 : 0));
  draw();
}

function setFrame(number) {
  frame = Math.max(0, Math.min(lastFrame, number));
  renderFrame();
}

function syncFrame() {
  if (ready && pendingFrame === null) setFrame(Math.floor(video.currentTime * fps + 0.00001));
}

function seekTo(number) {
  if (!ready) return;
  video.pause();
  pendingFrame = Math.max(0, Math.min(lastFrame, number));
  setFrame(pendingFrame);
  // Seek inside a CFR frame, clear of floating-point and media timescale boundaries.
  const target = (pendingFrame + 0.5) / fps;
  video.currentTime = Math.min(target, Math.max(0, video.duration - 0.0001));
}

function seeked() {
  if (!video.seeking) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('定位超时，请重试'));
    }, 5000);
    const done = () => { cleanup(); resolve(); };
    function cleanup() {
      clearTimeout(timer);
      video.removeEventListener('seeked', done);
    }
    video.addEventListener('seeked', done);
  });
}

function configureRate(value) {
  fps = rate(value);
  $('fps').value = value;
  const detected = rate(source.rate);
  lastFrame = Math.max(0, detected === fps && source.frames
    ? source.frames - 1 : Math.ceil(video.duration * fps - 0.001) - 1);
  $('seek').max = Math.max(lastFrame, 1);
  $('spec').textContent = `${source.width || video.videoWidth}×${source.height || video.videoHeight} · ${Number(fps.toFixed(3))} fps`;
  $('spec').title = source.rate ? `ffprobe 源帧率 ${source.rate}` : source.probeError || '手动帧率基准';
}

function fitStage() {
  if (!ready) return;
  const monitor = $('monitor');
  const scale = Math.min(monitor.clientWidth / video.videoWidth, monitor.clientHeight / video.videoHeight);
  $('stage').style.width = video.videoWidth * scale + 'px';
  $('stage').style.height = video.videoHeight * scale + 'px';
}
new ResizeObserver(fitStage).observe($('monitor'));

function updateControls() {
  const pendingCount = notes.filter(note => !note.done).length;
  for (const id of ['fps', 'seek', 'play', 'back', 'forward', 'speed', 'new', 'note', 'add']) $(id).disabled = !ready || busy;
  for (const button of [...tags, ...scopeButtons, ...document.querySelectorAll('[data-tool]')]) button.disabled = !ready || busy;
  $('undo').disabled = busy || draft.scope === 'global' || draft.shapes.length === 0;
  $('clear').disabled = $('undo').disabled;
  $('save').disabled = !ready || busy || (!notes.length && !dirty);
  $('copy').disabled = !ready || busy || !pendingCount;
  $('open').disabled = busy;
  canvas.classList.toggle('ready', ready && video.paused && !busy && draft.scope === 'frame');
}

function renderDraft() {
  for (const button of scopeButtons) button.setAttribute('aria-pressed', button.dataset.scope === draft.scope);
  if (draft.scope === 'global') {
    $('draft-location').textContent = '整片全局';
    $('note').placeholder = '写下整条视频的全局意见（如字幕字号、整体音量、配色）…';
  } else {
    $('draft-location').textContent = draft.frame === null ? '' : timecode(draft.frame);
    $('note').placeholder = '在暂停帧上圈出要改的位置，写下修改意见…';
  }
  for (const button of tags) button.setAttribute('aria-pressed', draft.tags.has(button.textContent));
  updateControls();
  draw();
}

function renderNotes() {
  notes.sort((a, b) => {
    const ag = a.scope === 'global' ? 0 : 1;
    const bg = b.scope === 'global' ? 0 : 1;
    if (ag !== bg) return ag - bg;
    return (a.seconds ?? -1) - (b.seconds ?? -1);
  });
  const pendingCount = notes.filter(note => !note.done).length;
  const doneCount = notes.length - pendingCount;
  $('count').textContent = doneCount ? `${pendingCount}/${notes.length}` : notes.length;
  $('notes').replaceChildren();
  $('markers').replaceChildren();
  if (!notes.length) {
    const empty = document.createElement('p');
    empty.textContent = '添加批注后，全局意见会置顶，帧批注可从时间轴跳回对应画面。';
    $('notes').append(empty);
  }
  for (const note of notes) {
    const isGlobal = note.scope === 'global';
    if (!isGlobal) {
      const marker = document.createElement('button');
      marker.className = 'marker' + (note.done ? ' is-done' : '');
      marker.style.left = Math.min(100, 100 * note.seconds * fps / Math.max(1, lastFrame)) + '%';
      marker.title = note.timecode + (note.done ? '（已改）' : '') + ' · ' + (note.text || note.tags.join(' / ') || '画面标注');
      marker.setAttribute('aria-label', marker.title);
      marker.disabled = busy;
      marker.addEventListener('click', () => jumpToNote(note));
      $('markers').append(marker);
    }

    const card = document.createElement('div');
    card.className = 'note-card' + (isGlobal ? ' is-global' : '') + (note.done ? ' is-done' : '');
    const toggle = document.createElement('button');
    toggle.className = 'note-toggle';
    toggle.textContent = note.done ? '✓' : '○';
    toggle.title = note.done ? '标为待改' : '标为已改';
    toggle.setAttribute('aria-pressed', Boolean(note.done));
    toggle.setAttribute('aria-label', (note.done ? '标为待改：' : '标为已改：') + (isGlobal ? '全局意见' : note.timecode));
    toggle.disabled = busy;
    toggle.addEventListener('click', () => {
      note.done = !note.done;
      dirty = true;
      status(note.done ? '已标为「已改」（复制 AI 指令时自动跳过）' : '已重新标为「待改」');
      renderNotes();
      draw();
    });
    const go = document.createElement('button');
    go.className = 'note-go';
    go.setAttribute('aria-current', note.id === activeNote);
    go.disabled = busy;
    if (!isGlobal) {
      const thumb = document.createElement('img');
      thumb.className = 'note-thumb';
      thumb.alt = '';
      thumb.loading = 'lazy';
      thumb.src = thumbUrls.get(note.id) || `/api/${pathFor('image/' + note.id)}`;
      thumb.addEventListener('error', () => { thumb.hidden = true; }, { once: true });
      go.append(thumb);
    }
    const meta = document.createElement('span');
    meta.className = 'note-meta';
    const at = document.createElement('span');
    at.className = 'note-time';
    at.textContent = isGlobal ? '全局意见' : `${note.timecode}  ·  #${note.frame}`;
    const text = document.createElement('span');
    text.className = 'note-text';
    text.textContent = [note.tags.join(' / '), note.text].filter(Boolean).join(' · ') || '画面标注';
    meta.append(at, text);
    go.append(meta);
    go.addEventListener('click', () => {
      if (isGlobal) {
        activeNote = note.id;
        renderNotes();
        draw();
      } else {
        jumpToNote(note);
      }
    });
    const remove = document.createElement('button');
    remove.className = 'note-remove';
    remove.textContent = '×';
    remove.setAttribute('aria-label', '删除 ' + (isGlobal ? '全局意见' : note.timecode + ' 的批注'));
    remove.disabled = busy;
    remove.addEventListener('click', () => {
      notes = notes.filter(item => item !== note);
      snapshots.delete(note.id);
      if (thumbUrls.has(note.id)) {
        URL.revokeObjectURL(thumbUrls.get(note.id));
        thumbUrls.delete(note.id);
      }
      if (activeNote === note.id) activeNote = null;
      dirty = true;
      status('批注列表有未保存的修改');
      renderNotes();
      draw();
    });
    card.append(toggle, go, remove);
    $('notes').append(card);
  }
  updateControls();
}

function jumpToNote(note) {
  activeNote = note.id;
  seekTo(Math.floor(note.seconds * fps + 0.00001));
  if (note.fps !== fps) {
    // Preserve the original sampling instant if the reviewer changed the grid.
    video.currentTime = Math.min((note.frame + 0.5) / note.fps, video.duration - 0.0001);
  }
  renderNotes();
}

function resetDraft() {
  draft = emptyDraft();
  stroke = null;
  drawingPointer = null;
  $('note').value = '';
  renderDraft();
}

function startNote(focus = false) {
  if (!ready || busy) return;
  if (draft.scope === 'frame') {
    video.pause();
    if (draft.frame === null) draft.frame = frame;
  }
  activeNote = null;
  renderNotes();
  renderDraft();
  if (focus) $('note').focus();
}

function setScope(scope) {
  if (!ready || busy || draft.scope === scope) return;
  if (scope === 'global' && draft.shapes.length && !confirm('切换到全局意见会清空当前未添加的画面框选，是否继续？')) return;
  draft.scope = scope;
  if (scope === 'global') {
    draft.frame = null;
    draft.shapes = [];
  } else {
    video.pause();
    draft.frame = frame;
  }
  renderDraft();
}

function shapeOn(ctx, shape, width, height) {
  const x = shape.a.x * width;
  const y = shape.a.y * height;
  const u = shape.b.x * width;
  const v = shape.b.y * height;
  const size = Math.max(2, Math.min(width, height) * 0.0048);
  ctx.save();
  ctx.lineWidth = size;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = '#ff4a58';
  ctx.fillStyle = '#ff4a58';
  ctx.shadowColor = '#000a';
  ctx.shadowBlur = size;
  if (shape.type === 'box') {
    ctx.strokeRect(x, y, u - x, v - y);
  } else if (shape.type === 'arrow') {
    const angle = Math.atan2(v - y, u - x);
    const head = size * 4;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(u, v);
    ctx.lineTo(u - head * Math.cos(angle - Math.PI / 6), v - head * Math.sin(angle - Math.PI / 6));
    ctx.moveTo(u, v);
    ctx.lineTo(u - head * Math.cos(angle + Math.PI / 6), v - head * Math.sin(angle + Math.PI / 6));
    ctx.stroke();
  } else {
    ctx.beginPath();
    ctx.arc(x, y, size * 3, 0, 2 * Math.PI);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(x, y, size * 0.75, 0, 2 * Math.PI);
    ctx.fill();
  }
  ctx.restore();
}

function draw() {
  ink.clearRect(0, 0, canvas.width, canvas.height);
  if (!video.paused) return;
  const note = notes.find(item => item.id === activeNote && item.scope !== 'global');
  const shapes = draft.scope === 'frame' && draft.frame === frame ? draft.shapes
    : note && frame === Math.floor(note.seconds * fps + 0.00001) ? note.shapes : [];
  for (const shape of shapes) shapeOn(ink, shape, canvas.width, canvas.height);
  if (stroke) shapeOn(ink, stroke, canvas.width, canvas.height);
}

function point(event) {
  const rect = canvas.getBoundingClientRect();
  const clamp = value => Math.max(0, Math.min(1, value));
  return { x: clamp((event.clientX - rect.left) / rect.width), y: clamp((event.clientY - rect.top) / rect.height) };
}

canvas.addEventListener('pointerdown', event => {
  if (!canvas.classList.contains('ready') || event.button !== 0 || !event.isPrimary || stroke) return;
  if (draft.frame !== null && draft.frame !== frame) {
    status('已有其他帧的草稿，先添加批注后再标注新画面', true);
    return;
  }
  startNote();
  const a = point(event);
  stroke = { type: tool, a, b: a };
  drawingPointer = event.pointerId;
  canvas.setPointerCapture(event.pointerId);
  draw();
});
canvas.addEventListener('pointermove', event => {
  if (!stroke || drawingPointer !== event.pointerId) return;
  stroke.b = point(event);
  draw();
});
canvas.addEventListener('pointerup', event => {
  if (!stroke || drawingPointer !== event.pointerId) return;
  stroke.b = point(event);
  if (stroke.type === 'pin' || Math.hypot(stroke.a.x - stroke.b.x, stroke.a.y - stroke.b.y) > 0.003) draft.shapes.push(stroke);
  stroke = null;
  drawingPointer = null;
  renderDraft();
});
for (const event of ['pointercancel', 'lostpointercapture']) canvas.addEventListener(event, ({ pointerId }) => {
  if (pointerId !== drawingPointer) return;
  stroke = null;
  drawingPointer = null;
  draw();
});

function coordinates(shape, width, height) {
  const { a, b, type } = shape;
  const convert = (sx, sy, round) => {
    if (type === 'box') {
      const x = round(Math.min(a.x, b.x) * sx);
      const y = round(Math.min(a.y, b.y) * sy);
      return { x, y, w: round(Math.max(a.x, b.x) * sx) - x, h: round(Math.max(a.y, b.y) * sy) - y };
    }
    const start = { x: round(a.x * sx), y: round(a.y * sy) };
    return type === 'pin' ? start : { ...start, toX: round(b.x * sx), toY: round(b.y * sy) };
  };
  return {
    ...shape,
    percent: convert(100, 100, value => Number(value.toFixed(3))),
    pixels: convert(width, height, Math.round),
  };
}

async function addNote() {
  const text = $('note').value.trim();
  const isGlobal = draft.scope === 'global';
  if (!ready || busy || (!text && !draft.tags.size && (isGlobal || !draft.shapes.length))) {
    status(isGlobal ? '请填写全局意见或选择标签' : '请填写意见、选择标签或在画面上标注');
    return;
  }
  if (isGlobal) {
    const id = crypto.randomUUID();
    const note = {
      id, scope: 'global', frame: null, fps, seconds: -1, timecode: '全局', text,
      tags: [...draft.tags], shapes: [], done: false,
    };
    notes.push(note);
    dirty = true;
    activeNote = id;
    resetDraft();
    renderNotes();
    status('全局意见已加入列表，尚未保存');
    return;
  }
  startNote();
  busy = true;
  renderNotes();
  try {
    if (frame !== draft.frame) seekTo(draft.frame);
    await seeked();
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) throw new Error('画面仍在加载，请重试');
    const capture = document.createElement('canvas');
    capture.width = video.videoWidth;
    capture.height = video.videoHeight;
    const ctx = capture.getContext('2d');
    ctx.drawImage(video, 0, 0);
    const shapes = draft.shapes.map(shape => coordinates(shape, capture.width, capture.height));
    for (const shape of shapes) shapeOn(ctx, shape, capture.width, capture.height);
    const png = await new Promise(resolve => capture.toBlob(resolve, 'image/png'));
    if (!png) throw new Error('无法生成截图');
    const id = crypto.randomUUID();
    const at = draft.frame;
    const note = {
      id, scope: 'frame', frame: at, fps, seconds: at / fps, timecode: timecode(at), text,
      tags: [...draft.tags], shapes, done: false, screenshotPath: source.folder + '/' + id + '.png',
    };
    snapshots.set(id, png);
    thumbUrls.set(id, URL.createObjectURL(png));
    notes.push(note);
    dirty = true;
    activeNote = id;
    resetDraft();
    status('批注已加入时间轴，尚未保存');
  } catch (err) {
    status(err.message, true);
  } finally {
    busy = false;
    renderNotes();
  }
}

async function save() {
  if (!dirty) return;
  for (const [id, png] of snapshots) await api(pathFor('image/' + id), png);
  const review = await api(pathFor('notes'), JSON.stringify({
    revision, notes, reviewRate: $('fps').value, videoWidth: video.videoWidth, videoHeight: video.videoHeight,
  }));
  revision = review.revision;
  notes = review.notes;
  snapshots.clear();
  clearThumbs();
  dirty = false;
}

function code(value) {
  const text = String(value).replaceAll('\n', ' ');
  const length = Math.max(0, ...Array.from(text.matchAll(/`+/g), match => match[0].length));
  const wrapper = '`'.repeat(length + 1);
  return length ? wrapper + ' ' + text + ' ' + wrapper : wrapper + text + wrapper;
}

function prompt() {
  const pending = notes.filter(note => !note.done);
  const doneCount = notes.length - pending.length;
  const globalNotes = pending.filter(note => note.scope === 'global');
  const frameNotes = pending.filter(note => note.scope !== 'global');
  const lines = ['# 视频修改指令', '', '请按以下待改批注修改视频，并在对应位置复核画面。', '',
    '- 视频路径 ' + code(source.reviewPath),
    `- 规格 ${video.videoWidth}×${video.videoHeight} · 源帧率 ${source.rate || '未探测'} · 当前审片基准 ${$('fps').value} fps`,
    '- 帧号从 0 开始。坐标原点为画面左上角，百分比相对视频画面尺寸。', '',
  ];
  if (!source.sourcePath) lines.splice(5, 0, '- 原文件 ' + code(source.name) + '。上述路径为审片服务运行期间保留的本地副本。');
  if (doneCount) lines.splice(lines.length - 1, 0, `- 已跳过 ${doneCount} 条标为「已改」的批注。`);
  if (globalNotes.length) {
    lines.push('## 全局修改意见', '');
    for (const note of globalNotes) {
      const parts = [];
      if (note.tags.length) parts.push('[' + note.tags.join(' / ') + ']');
      if (note.text) parts.push(note.text.replaceAll('\n', ' '));
      lines.push('- ' + parts.join(' '));
    }
    lines.push('');
  }
  for (const note of frameNotes) {
    lines.push(`## ${note.timecode} · #${note.frame} · ${note.seconds.toFixed(6)} s · ${note.fps} fps`, '');
    if (note.tags.length) lines.push('- 标签 ' + note.tags.join(' / '));
    if (note.text) {
      lines.push('- 修改意见');
      for (const line of note.text.split('\n')) lines.push('  ' + line);
    }
    const types = { box: '矩形', arrow: '箭头', pin: '标点' };
    for (const shape of note.shapes) {
      const format = (coords, suffix) => Object.entries(coords).map(([key, value]) => key + ':' + value + suffix).join(', ');
      lines.push(`- ${types[shape.type]} · 像素 ${code(format(shape.pixels, ''))} · 归一化 ${code(format(shape.percent, '%'))}`);
    }
    lines.push('- 标注截图 ' + code(note.screenshotPath), '');
  }
  return lines.join('\n');
}

async function exportReview(copy) {
  if (busy || !ready) return;
  busy = true;
  renderNotes();
  try {
    await save();
    if (!copy) {
      status('已保存 review_notes.json 与批注截图');
      return;
    }
    const text = prompt();
    try {
      await navigator.clipboard.writeText(text);
      status('已保存截图，AI 修改指令已复制');
    } catch {
      const dialog = $('prompt');
      dialog.querySelector('textarea').value = text;
      dialog.showModal();
      dialog.querySelector('textarea').select();
      status('已保存截图，可在弹窗手动复制指令');
    }
  } catch (err) {
    status(err.message, true);
  } finally {
    busy = false;
    renderNotes();
  }
}

function metadata() {
  return new Promise((resolve, reject) => {
    const done = () => { cleanup(); resolve(); };
    const fail = () => { cleanup(); reject(new Error('浏览器无法播放此视频，请使用浏览器支持的编码，例如 H.264 MP4')); };
    function cleanup() {
      video.removeEventListener('loadedmetadata', done);
      video.removeEventListener('error', fail);
    }
    video.addEventListener('loadedmetadata', done);
    video.addEventListener('error', fail);
  });
}

function stopWatching() {
  if (watchTimer) {
    clearInterval(watchTimer);
    watchTimer = null;
  }
  candidateVersion = null;
  dismissedVersion = null;
  $('reload-banner').hidden = true;
}

function startWatching() {
  stopWatching();
  if (!source?.sourcePath) return;
  watchTimer = setInterval(async () => {
    if (!ready || busy || !source?.sourcePath) return;
    try {
      const info = await api(pathFor('stat'));
      if (info.pending || !info.watchable) {
        candidateVersion = null;
        return;
      }
      if (info.version === source.version || info.version === dismissedVersion) {
        candidateVersion = null;
        $('reload-banner').hidden = true;
        return;
      }
      if (candidateVersion === info.version) {
        $('reload-banner').hidden = false;
      } else {
        candidateVersion = info.version;
      }
    } catch {
      // Ignore transient polling failures while service is busy or restarting.
    }
  }, 2500);
}

async function reloadVideo() {
  if (!ready || busy || !source?.sourcePath) return;
  const keepFrame = frame;
  const keepRate = $('fps').value;
  busy = true;
  renderNotes();
  try {
    status('正在重载二稿视频…');
    const refreshed = await api(pathFor('reload'), '');
    source = refreshed;
    candidateVersion = null;
    dismissedVersion = null;
    $('reload-banner').hidden = true;
    const loaded = metadata();
    video.src = '/api/' + pathFor('video') + '?v=' + encodeURIComponent(source.version);
    await loaded;
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    configureRate([keepRate, source.rate, '60'].find(rate));
    fitStage();
    seekTo(Math.min(keepFrame, lastFrame));
    status('已重载二稿画面，已保留当前帧与全部批注');
  } catch (err) {
    status(err.message, true);
  } finally {
    busy = false;
    renderNotes();
  }
}

async function loadSource(info) {
  stopWatching();
  source = info;
  ready = false;
  video.pause();
  $('stage').hidden = true;
  $('empty').hidden = false;
  $('empty').textContent = '正在载入视频…';
  $('name').textContent = info.name;
  $('spec').textContent = '等待载入';
  $('fps').value = '';
  frame = 0;
  lastFrame = 0;
  pendingFrame = null;
  notes = [];
  revision = null;
  activeNote = null;
  dirty = false;
  snapshots.clear();
  clearThumbs();
  resetDraft();
  renderNotes();
  renderFrame();
  $('live-badge').hidden = !info.sourcePath;
  const loaded = metadata();
  video.src = '/api/' + pathFor('video') + (info.version ? '?v=' + encodeURIComponent(info.version) : '');
  await loaded;
  if (!Number.isFinite(video.duration) || video.duration <= 0) throw new Error('视频没有可定位的时长');
  const review = await api(pathFor('notes'));
  const value = [review.reviewRate, info.rate, '60'].find(rate);
  notes = review.notes;
  revision = review.revision;
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  ready = true;
  configureRate(value);
  $('stage').hidden = false;
  $('empty').hidden = true;
  fitStage();
  setFrame(0);
  renderNotes();
  startWatching();
  sessionStorage.setItem('review-source', info.id);
  status(notes.length ? '已恢复 ' + notes.length + ' 条已保存批注'
    : info.probeError || (info.sourcePath ? '暂停画面即可开始标注（支持二稿热重载）' : '视频已载入，截图保存至本地导出目录'));
}

async function openFile(file) {
  if (!file || busy) return;
  if ((dirty || draft.shapes.length || draft.tags.size || $('note').value.trim()) &&
      !confirm('切换视频会丢弃未保存的批注或草稿，是否继续？')) return;
  busy = true;
  renderNotes();
  try {
    status('正在将本地文件载入审片服务…');
    const info = await api('open?name=' + encodeURIComponent(file.name), file);
    await loadSource(info);
  } catch (err) {
    status(err.message, true);
    if (!ready) $('empty').textContent = '请选择浏览器支持的视频文件';
  } finally {
    busy = false;
    renderNotes();
  }
}

async function pickVideo() {
  if (busy) return;
  if ((dirty || draft.shapes.length || draft.tags.size || $('note').value.trim()) &&
      !confirm('切换视频会丢弃未保存的批注或草稿，是否继续？')) return;
  busy = true;
  renderNotes();
  try {
    status('请在系统弹窗中选择视频文件…');
    const result = await api('pick', '');
    if (result.cancelled) {
      status('');
      return;
    }
    if (result.unsupported) {
      busy = false;
      renderNotes();
      $('file').click();
      return;
    }
    await loadSource(result);
  } catch (err) {
    status(err.message, true);
    if (!ready) $('empty').textContent = '请选择浏览器支持的视频文件';
  } finally {
    busy = false;
    renderNotes();
  }
}

$('open').addEventListener('click', pickVideo);
$('file').addEventListener('change', () => {
  openFile($('file').files[0]);
  $('file').value = '';
});
window.addEventListener('dragenter', event => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  dragDepth++;
  $('drop').hidden = false;
});
window.addEventListener('dragover', event => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) $('drop').hidden = true;
});
window.addEventListener('drop', event => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  dragDepth = 0;
  $('drop').hidden = true;
  openFile(event.dataTransfer.files[0]);
});

function play() {
  if (!ready || busy) return;
  if (video.paused) video.play().catch(err => status(err.message, true));
  else video.pause();
}

function changeSpeed(value) {
  video.playbackRate = value;
  $('speed').value = value;
}

function step(delta) {
  if (!busy) seekTo(frame + delta);
}

$('seek').addEventListener('input', () => seekTo(Number($('seek').value)));
$('play').addEventListener('click', play);
$('back').addEventListener('click', () => step(-1));
$('forward').addEventListener('click', () => step(1));
$('speed').addEventListener('change', () => changeSpeed(Number($('speed').value)));
$('fps').addEventListener('change', () => {
  const value = $('fps').value.trim();
  if (!rate(value) || draft.frame !== null) {
    $('fps').value = $('fps').dataset.previous || String(fps);
    status(draft.frame !== null ? '请先添加当前帧的草稿，再切换帧率' : '请输入 1–240 之间的数值或分数', true);
    return;
  }
  configureRate(value);
  pendingFrame = null;
  syncFrame();
  renderNotes();
  if (notes.length) dirty = true;
  status('审片帧率基准已更新');
});
$('fps').addEventListener('focus', () => { $('fps').dataset.previous = $('fps').value; });
video.addEventListener('seeked', () => {
  const target = pendingFrame;
  pendingFrame = null;
  if (target === null) syncFrame();
  else setFrame(target);
});
for (const event of ['play', 'pause', 'ended']) video.addEventListener(event, () => {
  $('play').textContent = video.paused ? '▶' : 'Ⅱ';
  $('play').setAttribute('aria-label', video.paused ? '播放' : '暂停');
  updateControls();
  draw();
});
if (video.requestVideoFrameCallback) {
  const update = (_, metadata) => {
    if (ready && pendingFrame === null && !video.paused && !video.seeking) {
      setFrame(Math.round(metadata.mediaTime * fps));
    }
    video.requestVideoFrameCallback(update);
  };
  video.requestVideoFrameCallback(update);
} else {
  video.addEventListener('timeupdate', syncFrame);
}

$('new').addEventListener('click', () => startNote(true));
for (const button of scopeButtons) button.addEventListener('click', () => setScope(button.dataset.scope));
$('reload-now').addEventListener('click', reloadVideo);
$('reload-dismiss').addEventListener('click', () => {
  dismissedVersion = candidateVersion;
  $('reload-banner').hidden = true;
});
$('note').addEventListener('input', () => {
  if (draft.scope === 'frame' && draft.frame === null) startNote();
});
$('add').addEventListener('click', addNote);
$('undo').addEventListener('click', () => { draft.shapes.pop(); renderDraft(); });
$('clear').addEventListener('click', () => {
  draft.shapes = [];
  if (!draft.tags.size && !$('note').value.trim()) resetDraft();
  else renderDraft();
});
for (const button of tags) button.addEventListener('click', () => {
  startNote();
  const tag = button.textContent;
  if (draft.tags.has(tag)) draft.tags.delete(tag);
  else draft.tags.add(tag);
  renderDraft();
});
for (const button of document.querySelectorAll('[data-tool]')) button.addEventListener('click', () => {
  tool = button.dataset.tool;
  for (const item of document.querySelectorAll('[data-tool]')) item.setAttribute('aria-pressed', item === button);
});

$('copy').addEventListener('click', () => exportReview(true));
$('save').addEventListener('click', () => exportReview(false));
function theme(value) {
  document.documentElement.dataset.theme = value;
  $('theme').textContent = value === 'dark' ? '☼' : '☾';
  $('theme').setAttribute('aria-label', value === 'dark' ? '切换到浅色模式' : '切换到深色模式');
  localStorage.setItem('review-theme', value);
}
$('theme').addEventListener('click', () => theme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'));
theme(localStorage.getItem('review-theme') || 'dark');

window.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.isComposing || !ready || busy || $('prompt').open) return;
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && event.target === $('note')) {
    event.preventDefault();
    addNote();
    return;
  }
  if (event.metaKey || event.ctrlKey || event.altKey || event.target.closest('textarea, select, [contenteditable], input:not(#seek)')) return;
  const key = event.key.toLowerCase();
  if (key === ' ' && event.target.closest('button')) return;
  if (![' ', 'arrowleft', 'arrowright', 'j', 'k', 'l', 'm'].includes(key)) return;
  event.preventDefault();
  if ([' ', 'm'].includes(key) && event.repeat) return;
  if (key === ' ') play();
  if (key === 'arrowleft' || key === 'arrowright') step((key === 'arrowleft' ? -1 : 1) * (event.shiftKey ? 10 : 1));
  if (key === 'm') startNote(true);
  if (key === 'k') changeSpeed(1);
  if (key === 'j' || key === 'l') {
    const index = speedOptions.indexOf(video.playbackRate) + (key === 'j' ? -1 : 1);
    changeSpeed(speedOptions[Math.max(0, Math.min(speedOptions.length - 1, index))]);
  }
});
window.addEventListener('beforeunload', event => {
  if (!dirty && !draft.shapes.length && !draft.tags.size && !$('note').value.trim()) return;
  event.preventDefault();
  event.returnValue = '';
});

updateControls();
try {
  const { initial } = await api('config');
  const previous = sessionStorage.getItem('review-source');
  const selected = previous && previous !== initial?.id ? await api(previous + '/info').catch(() => null) : initial;
  if (selected || initial) await loadSource(selected || initial);
  else renderNotes();
} catch (err) {
  $('empty').textContent = '视频载入失败';
  status(err.message, true);
} finally {
  busy = false;
  renderNotes();
}
