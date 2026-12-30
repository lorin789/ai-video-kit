import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const { values: options } = parseArgs({ options: {
  video: { type: 'string' }, port: { type: 'string', default: '3080' },
  output: { type: 'string' }, help: { type: 'boolean' },
} });
if (options.help) {
  console.log('node server.mjs [--video /path/to/video.mp4] [--port 3080] [--output /path/to/export-parent]');
  process.exit();
}
const port = Number(options.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('无效端口');
const host = '127.0.0.1';
const origin = `http://${host}:${port}`;
const root = dirname(fileURLToPath(import.meta.url));
const sources = new Map();
const writes = new Map();
const run = promisify(execFile);
let temp;
let tempPromise;

function error(status, text) {
  return Object.assign(new Error(text), { status });
}

async function probe(path) {
  try {
    const { stdout } = await run('ffprobe', [
      '-v', 'error', '-protocol_whitelist', 'file,pipe', '-select_streams', 'v:0', '-show_entries',
      'stream=width,height,avg_frame_rate,r_frame_rate,nb_frames:stream_side_data=rotation',
      '-of', 'json', path,
    ], { timeout: 15000 });
    const stream = JSON.parse(stdout).streams[0];
    if (!stream) return { probeError: 'ffprobe 未找到视频轨道' };
    const rotated = stream.side_data_list?.some(item => Math.abs(item.rotation) % 180 === 90);
    return {
      width: rotated ? stream.height : stream.width,
      height: rotated ? stream.width : stream.height,
      rate: [stream.avg_frame_rate, stream.r_frame_rate].find(rate => /^\d+\/[1-9]\d*$/.test(rate) && parseInt(rate) > 0),
      frames: Number(stream.nb_frames) || null,
    };
  } catch (err) {
    return { probeError: err.code === 'ENOENT' ? '未找到 ffprobe，请手动设置帧率' : 'ffprobe 探测失败，请手动设置帧率' };
  }
}

async function sourceFor(id, path, name, sourcePath) {
  const slug = name.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}._-]/gu, '-').slice(0, 48) || 'video';
  const folder = resolve(options.output || (sourcePath ? dirname(path) : process.cwd()), 'review_notes', `${slug}-${id.slice(0, 12)}`);
  const info = await stat(path);
  const version = `${info.size}-${Math.round(info.mtimeMs)}`;
  const source = { id, name, path, folder, sourcePath, version, ...await probe(path) };
  sources.set(id, source);
  return source;
}

function describe(source) {
  const { path, ...info } = source;
  return { ...info, reviewPath: path };
}

async function openLocalPath(rawPath) {
  const path = await realpath(resolve(rawPath));
  const info = await stat(path);
  if (!info.isFile()) throw error(400, '请选择一个视频文件');
  const id = createHash('sha256').update(JSON.stringify([path, info.size, info.mtimeMs])).digest('hex');
  return await sourceFor(id, path, basename(path), path);
}

let initial;
if (options.video) {
  initial = await openLocalPath(options.video);
}

async function pickLocalVideo() {
  if (process.platform === 'darwin') {
    const script = [
      'try',
      '  set chosen to choose file with prompt "选择要审阅的视频文件" of type {"public.movie", "mp4", "mov", "m4v", "webm", "mkv", "ogv"}',
      '  return POSIX path of chosen',
      'on error number -128',
      '  return ""',
      'end try',
    ].join('\n');
    const { stdout } = await run('osascript', ['-e', script], { timeout: 120000 });
    const chosen = stdout.trim();
    if (!chosen) return { cancelled: true };
    return describe(await openLocalPath(chosen));
  }
  if (process.platform === 'win32') {
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$dlg = New-Object System.Windows.Forms.OpenFileDialog',
      '$dlg.Title = "选择要审阅的视频文件"',
      '$dlg.Filter = "视频文件|*.mp4;*.mov;*.m4v;*.webm;*.mkv;*.ogv|所有文件|*.*"',
      'if ($dlg.ShowDialog() -eq "OK") { Write-Output $dlg.FileName }',
    ].join('; ');
    const { stdout } = await run('powershell', ['-NoProfile', '-STA', '-Command', ps], { timeout: 120000 });
    const chosen = stdout.trim();
    if (!chosen) return { cancelled: true };
    return describe(await openLocalPath(chosen));
  }
  return { unsupported: true };
}

function json(res, value) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(value));
}

const videoTypes = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime',
  '.webm': 'video/webm', '.ogv': 'video/ogg', '.mkv': 'video/x-matroska',
};
async function serveVideo(req, res, source) {
  const { size } = await stat(source.path);
  const range = req.headers.range;
  let start = 0;
  let end = size - 1;
  res.setHeader('Accept-Ranges', 'bytes');
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match && (match[1] || match[2])) {
      start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
      if (match[1] && match[2]) end = Math.min(end, Number(match[2]));
    }
    if (!match || (!match[1] && !match[2]) || start > end || !Number.isSafeInteger(start)) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
      return;
    }
    res.statusCode = 206;
    res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
  }
  res.setHeader('Content-Type', videoTypes[extname(source.name).toLowerCase()] || 'application/octet-stream');
  res.setHeader('Content-Length', Math.max(0, end - start + 1));
  if (req.method === 'HEAD' || !size) res.end();
  else await pipeline(createReadStream(source.path, { start, end }), res);
}

async function openVideo(req, name) {
  if (!name || basename(name) !== name || name.length > 255) throw error(400, '无效视频文件名');
  tempPromise ??= mkdtemp(join(tmpdir(), 'video-review-')).then(path => (temp = path));
  const path = join(await tempPromise, randomUUID() + extname(name));
  const hash = createHash('sha256').update(name + '\0');
  const fingerprint = new Transform({
    transform(chunk, encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(req, fingerprint, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
    const id = hash.digest('hex');
    if (sources.has(id)) {
      await rm(path);
      return sources.get(id);
    }
    return await sourceFor(id, path, name, null);
  } catch (err) {
    await rm(path, { force: true });
    throw err;
  }
}

async function savedReview(source) {
  try {
    return JSON.parse(await readFile(join(source.folder, 'review_notes.json'), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return { revision: null, notes: [] };
    throw err;
  }
}

async function body(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw error(413, '数据过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function atomicWrite(path, data) {
  const tempPath = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tempPath, data, { flag: 'wx', mode: 0o600 });
    await rename(tempPath, path);
  } finally {
    await rm(tempPath, { force: true });
  }
}

const imageId = /^[0-9a-f-]{36}$/;
async function saveReview(req, source) {
  let review;
  try {
    review = JSON.parse(await body(req, 8 * 1024 * 1024));
  } catch (err) {
    throw err.status ? err : error(400, '无效的批注 JSON');
  }
  if (!Array.isArray(review?.notes) || review.notes.some(note => !imageId.test(note?.id))) {
    throw error(400, '无效的批注列表');
  }
  const previous = writes.get(source.id) || Promise.resolve();
  const write = previous.catch(() => {}).then(async () => {
    const saved = await savedReview(source);
    if (review.revision !== saved.revision) throw error(409, '此视频的批注已被另一页面更新，请刷新后再编辑');
    for (const note of review.notes) {
      if (note.scope === 'global') {
        delete note.screenshotPath;
        continue;
      }
      const screenshotPath = join(source.folder, note.id + '.png');
      await stat(screenshotPath).catch(() => { throw error(400, '缺少批注截图'); });
      note.screenshotPath = screenshotPath;
    }
    const record = {
      version: 1, revision: randomUUID(), source: describe(source), reviewRate: review.reviewRate,
      videoWidth: review.videoWidth, videoHeight: review.videoHeight, notes: review.notes,
    };
    await mkdir(source.folder, { recursive: true });
    await atomicWrite(join(source.folder, 'review_notes.json'), JSON.stringify(record, null, 2) + '\n');
    return record;
  });
  writes.set(source.id, write);
  try {
    return await write;
  } finally {
    if (writes.get(source.id) === write) writes.delete(source.id);
  }
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
  try {
    if (req.headers.host !== `${host}:${port}` || (req.headers.origin && req.headers.origin !== origin)) {
      throw error(403, '请使用本机启动地址');
    }
    if (req.method === 'POST' && req.headers.origin !== origin && req.headers['sec-fetch-site'] !== 'same-origin') {
      throw error(403, '仅接受审片页面发起的写入');
    }
    const url = new URL(req.url, origin);
    const route = url.pathname;
    const assets = new Map([['/', ['index.html', 'text/html']], ['/app.js', ['app.js', 'text/javascript']], ['/style.css', ['style.css', 'text/css']]]);
    if (req.method === 'GET' && assets.has(route)) {
      const [file, type] = assets.get(route);
      res.setHeader('Content-Type', type + '; charset=utf-8');
      res.end(await readFile(join(root, file)));
      return;
    }
    if (req.method === 'GET' && route === '/api/config') return json(res, { initial: initial ? describe(initial) : null });
    if (req.method === 'POST' && route === '/api/pick') return json(res, await pickLocalVideo());
    if (req.method === 'POST' && route === '/api/open') return json(res, describe(await openVideo(req, url.searchParams.get('name'))));
    const match = /^\/api\/([a-f0-9]{64})\/(info|stat|reload|video|notes|image)(?:\/([a-f0-9-]+))?$/.exec(route);
    const source = match && sources.get(match[1]);
    if (!source) throw error(404, '未找到资源');
    const [, , kind, screenshot] = match;
    if (kind === 'video' && ['GET', 'HEAD'].includes(req.method)) return await serveVideo(req, res, source);
    if (kind === 'info' && req.method === 'GET') return json(res, describe(source));
    if (kind === 'stat' && req.method === 'GET') {
      if (!source.sourcePath) return json(res, { version: source.version, watchable: false });
      try {
        const info = await stat(source.path);
        if (!info.isFile() || info.size === 0) return json(res, { pending: true, watchable: true });
        const version = `${info.size}-${Math.round(info.mtimeMs)}`;
        return json(res, { version, size: info.size, mtimeMs: info.mtimeMs, watchable: true });
      } catch {
        return json(res, { pending: true, watchable: true });
      }
    }
    if (kind === 'reload' && req.method === 'POST') {
      const info = await stat(source.path);
      if (!info.isFile() || info.size === 0) throw error(409, '视频文件正在写入，请稍后重试');
      const probed = await probe(source.path);
      source.version = `${info.size}-${Math.round(info.mtimeMs)}`;
      source.width = probed.width;
      source.height = probed.height;
      source.rate = probed.rate;
      source.frames = probed.frames;
      source.probeError = probed.probeError;
      return json(res, describe(source));
    }
    if (kind === 'notes' && req.method === 'GET') return json(res, await savedReview(source));
    if (kind === 'notes' && req.method === 'POST') return json(res, await saveReview(req, source));
    if (kind === 'image' && req.method === 'GET' && imageId.test(screenshot)) {
      const pngPath = join(source.folder, screenshot + '.png');
      const png = await readFile(pngPath).catch(() => { throw error(404, '未找到批注截图'); });
      res.setHeader('Content-Type', 'image/png');
      res.end(png);
      return;
    }
    if (kind === 'image' && req.method === 'POST' && imageId.test(screenshot)) {
      const png = await body(req, 64 * 1024 * 1024);
      if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw error(400, '无效的 PNG');
      await mkdir(source.folder, { recursive: true });
      await atomicWrite(join(source.folder, screenshot + '.png'), png);
      return json(res, { saved: true });
    }
    throw error(404, '未找到资源');
  } catch (err) {
    if (res.destroyed || res.headersSent) return;
    res.statusCode = err.status || 500;
    if (!err.status) console.error(err);
    json(res, { error: err.status ? err.message : '本地操作失败，请查看终端' });
  }
});

server.listen(port, host, () => console.log(`审片台已启动 ${origin}`));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    server.close(async () => {
      if (temp) await rm(temp, { recursive: true, force: true });
      process.exit();
    });
    server.closeAllConnections();
  });
}
