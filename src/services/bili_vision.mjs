// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// See LICENSE for the No Claude exclusion (MITNC-1.0 Section 2).
// 视频画面：用 B 站自带的预览雪碧图抽帧，交给她的多模态调用。
// 她看到的是几个不同时间点的画面（连环画），不是连续动作。
import fs from 'node:fs';
import { execFileSync, execSync } from 'node:child_process';

const UA = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Referer: 'https://www.bilibili.com/',
  Origin: 'https://www.bilibili.com',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9',
};

let COOKIE = '';
let cookieAt = 0;

/** 先访问首页拿 buvid3 等 cookie——机房 IP 没有它，videoshot 会 412 */
async function ensureCookie(force = false) {
  if (!force && COOKIE && Date.now() - cookieAt < 30 * 60 * 1000) return COOKIE;
  try {
    const r = await fetch('https://www.bilibili.com/', { headers: UA, signal: AbortSignal.timeout(15000) });
    const list = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
    const jar = list.map((c) => String(c).split(';')[0]).filter(Boolean);
    COOKIE = jar.join('; ');
    cookieAt = Date.now();
  } catch {}
  return COOKIE;
}

function withCookie(extra = {}) {
  return COOKIE ? { ...extra, Cookie: COOKIE } : extra;
}

async function jget(url) {
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      if (!COOKIE) await ensureCookie();
      const r = await fetch(url, { headers: withCookie(UA), signal: AbortSignal.timeout(20000) });
      if (r.ok) return r.json();
      lastErr = new Error('HTTP ' + r.status);
      if (r.status === 412) await ensureCookie(true);   // 被风控：换一次 cookie 再来
      else if (r.status < 500) throw lastErr;
    } catch (e) { lastErr = e; }
    await new Promise((res) => setTimeout(res, 800 * (i + 1)));
  }
  throw lastErr;
}

export async function sprite(bvid) {
  const v = await jget('https://api.bilibili.com/x/web-interface/view?bvid=' + bvid);
  const d = v.data;
  const cid = d.pages?.[0]?.cid;
  const s = await jget(`https://api.bilibili.com/x/player/videoshot?aid=${d.aid}&cid=${cid}`);
  const info = s.data || {};
  const url = (info.image && info.image[0]) || '';
  return {
    title: d.title, up: d.owner?.name, dur: d.duration, cid,
    cover: d.pic, sprite: url.startsWith('//') ? 'https:' + url : url,
    cols: info.img_x_len || 10, rows: info.img_y_len || 10,
    fw: info.img_x_size || 480, fh: info.img_y_size || 270,
  };
}

export async function frames(bvid, n = 4) {
  const info = await sprite(bvid);
  if (!info.sprite) throw new Error('这个视频拿不到预览图');
  await ensureCookie();
  const r = await fetch(info.sprite, { headers: withCookie(UA), signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error('预览图下载失败 ' + r.status);
  const dir = `/tmp/hframes-${bvid}`;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const raw = `${dir}/sprite.jpg`;
  fs.writeFileSync(raw, Buffer.from(await r.arrayBuffer()));
  const total = info.cols * info.rows;
  // 候选取 12 个点，筛掉纯黑和糊的，再补一张 UP 主挑的封面
  const CAND = 12;
  const step = Math.max(1, Math.floor(total / (CAND + 1)));
  const coverPath = `${dir}/cover.jpg`;
  let coverOk = false;
  try {
    if (info.cover) {
      const cr = await fetch(info.cover.startsWith('//') ? 'https:' + info.cover : info.cover, { headers: withCookie(UA), signal: AbortSignal.timeout(15000) });
      if (cr.ok) { fs.writeFileSync(coverPath, Buffer.from(await cr.arrayBuffer())); coverOk = true; }
    }
  } catch {}

  const py = `
import json
from PIL import Image, ImageStat
im = Image.open(${JSON.stringify(raw)})
cols, rows, fw, fh = ${info.cols}, ${info.rows}, ${info.fw}, ${info.fh}
total = cols * rows
cands = []
for i in range(${CAND}):
    k = min(total - 1, (i + 1) * ${step})
    x = (k % cols) * fw; y = (k // cols) * fh
    tile = im.crop((x, y, x + fw, y + fh)).convert('L')
    st = ImageStat.Stat(tile)
    mean = st.mean[0]; std = st.stddev[0]
    cands.append({'k': k, 'x': x, 'y': y, 'mean': mean, 'std': std})

def usable(c):
    # 纯黑（几乎没信息）和糊成一片（对比度极低）都不要
    return c['mean'] >= 20 and c['std'] >= 12

ok = [c for c in cands if usable(c)]
if len(ok) < ${n}:
    # 筛完不够就用对比度最高的补
    ok = sorted(cands, key=lambda c: -c['std'])[:${n}]
ok = ok[:${n}]

out = []
for i, c in enumerate(ok):
    im.crop((c['x'], c['y'], c['x'] + fw, c['y'] + fh)).save(${JSON.stringify(dir)} + f'/f{i}.jpg', quality=88)
    out.append({'i': i, 'mean': round(c['mean'], 1), 'std': round(c['std'], 1)})
print(json.dumps(out))
`;
  let picked = [];
  try {
    const r = execFileSync('python3', ['-c', py], { timeout: 40000 });
    picked = JSON.parse(String(r).trim() || '[]');
  } catch (e) { throw new Error('切帧失败：' + e.message); }

  const out = [];
  picked.forEach((p, i) => {
    const path = `${dir}/f${i}.jpg`;
    if (fs.existsSync(path)) out.push({ path, at: Math.round(((p.k ?? (i + 1) * step) / total) * info.dur) });
  });
  if (coverOk) out.push({ path: coverPath, at: null, cover: true });
  return { info, frames: out, dir };
}

export function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

// ---------- 真帧：从视频流里按时间点取画面（比雪碧图清楚，能自己挑秒数） ----------

/** 拿 cid（playurl 必须带） */
async function getCid(bvid) {
  try {
    const j = await jget(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`);
    const d = j && j.data;
    return (d && (d.cid || (d.pages && d.pages[0] && d.pages[0].cid))) || 0;
  } catch { return 0; }
}

/** 取 DASH 视频轨直链（带签名，约 2 小时有效） */
async function videoStream(bvid, cid, qn = 64) {
  await ensureCookie();
  const u = `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${cid}&qn=${qn}&fnval=16&fourk=1`;
  const j = await jget(u);
  const dash = j && j.data && j.data.dash;
  if (!dash || !Array.isArray(dash.video) || !dash.video.length) return null;
  // 优先要 720p 左右的那档，没有就取最高的
  const sorted = dash.video.slice().sort((a, b) => (b.height || 0) - (a.height || 0));
  const pick = sorted.find((v) => (v.height || 0) <= 720) || sorted[0];
  const url = pick.baseUrl || pick.base_url;
  return url ? { url, height: pick.height || 0 } : null;
}

/** 把视频轨拉到本地（ffmpeg 直接读 https 会崩，先落盘再抽帧） */
async function downloadStream(url, dest) {
  const args = [
    '-sL', '--max-time', '180', '--max-filesize', '300000000',
    '-H', 'Referer: https://www.bilibili.com/',
    '-H', `User-Agent: ${UA['User-Agent']}`,
    '-o', dest, url,
  ];
  if (COOKIE) args.splice(1, 0, '-H', `Cookie: ${COOKIE}`);
  execFileSync('curl', args, { timeout: 190000, stdio: 'ignore' });
  return fs.existsSync(dest) && fs.statSync(dest).size > 100000;
}


/** 场景转场时间点：优先 PySceneDetect（更准），不可用就退回 ffmpeg 的 scene 分数 */
function sceneTimes(file, threshold = 0.3, max = 40, durSec = 0) {
  // 太短的视频不值得开 Python 扫一遍（要 20 秒以上），直接交给均匀采样
  const fromPython = durSec > 90 ? sceneTimesPy(file, max) : [];
  if (fromPython.length) return fromPython;
  try {
    const out = execSync(
      `ffmpeg -hide_banner -i ${JSON.stringify(file)} -vf "select='gt(scene,${threshold})',showinfo" -vsync vfr -f null - 2>&1`,
      { timeout: 120000, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' }
    );
    const ts = [];
    for (const m of out.matchAll(/pts_time:\s*([0-9.]+)/g)) {
      const v = Number(m[1]);
      if (Number.isFinite(v) && v >= 0) ts.push(v);
      if (ts.length >= max) break;
    }
    return [...new Set(ts.map((x) => Math.round(x)))].sort((a, b) => a - b);
  } catch { return []; }
}

/** 用 PySceneDetect 找转场（装了就用，每帧降采样到 320 宽省内存） */
function sceneTimesPy(file, max = 40) {
  try {
    const py = `
import json, sys
from scenedetect import open_video, SceneManager
from scenedetect.detectors import ContentDetector
v = open_video(sys.argv[1])
sm = SceneManager()
sm.add_detector(ContentDetector(threshold=27.0, min_scene_len=15))
# 跳帧检测：每 3 帧看 1 帧，速度约三倍，转场位置仍够准
sm.detect_scenes(v, show_progress=False, frame_skip=3)
print(json.dumps([round(tc[0].get_seconds(), 1) for tc in sm.get_scene_list()]))
`;
    const out = execFileSync('python3', ['-c', py, file], { timeout: 180000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' });
    const cuts = JSON.parse(out.trim() || '[]').filter((t) => t > 2).slice(0, max);
    return [...new Set(cuts.map((x) => Math.round(x)))].sort((a, b) => a - b);
  } catch { return []; }
}

/** 转场点 → 场景区间（不取切点本身，取区间内部，避开黑场过渡） */
function sceneRanges(dur, scenes, end) {
  const cuts = [0, ...scenes.filter((t) => t > 2 && t < end - 2), Math.round(end)];
  const out = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const a = cuts[i], b = cuts[i + 1];
    if (b - a >= 2) out.push([a, b]);
  }
  return out;
}

/** 候选时间点：每个场景取"中间"，再加 1/4、3/4 兜底；均匀网格补齐 */
function candidateTimes(dur, want, scenes) {
  const n = Math.max(4, Math.min(30, want));
  const end = dur > 0 ? dur : (scenes.length ? scenes[scenes.length - 1] + 5 : 60);
  const list = [];
  for (const [a, b] of sceneRanges(dur, scenes, end)) {
    const len = b - a;
    for (const f of [0.5, 0.25, 0.75]) list.push(Math.round(a + len * f));
  }
  const grid = Math.max(2, n);
  for (let i = 0; i < grid; i++) list.push(Math.round((end * (i + 0.5)) / grid));
  const seen = [];
  for (const t of list) {
    if (t < 0 || t >= end) continue;
    if (seen.some((x) => Math.abs(x - t) < 2)) continue;
    seen.push(t);
  }
  return seen.sort((a, b) => a - b);
}

/** 从本地文件按秒数取一帧（不联网，稳定） */
function grabAt(file, sec, out) {
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error',
    '-ss', String(Math.max(0, sec)),
    '-i', file,
    '-frames:v', '1', '-q:v', '3', '-y', out,
  ], { timeout: 30000, stdio: 'ignore' });
  return fs.existsSync(out) && fs.statSync(out).size > 2000;
}

/**
 * 她真正看到的帧：按时间均匀取样，覆盖整段视频。
 * 任何环节失败都退回雪碧图（宁可糊，也不能让她这次什么都看不见）。
 */
/** 她标过"白给"的秒数（同一个视频） */
function uselessSeconds(bvid) {
  try {
    const f = (process.env.QQBOT_ROOT || '/srv/digitallife') + '/bot/frame-feedback.jsonl';
    const out = [];
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let d; try { d = JSON.parse(line); } catch { continue; }
      if (d.bvid && d.bvid === bvid && Array.isArray(d.idx)) out.push(...d.idx);
    }
    return out;
  } catch { return []; }
}

export async function realFrames(bvid, { cid, durSec = 0, want = 12, qn = 64 } = {}) {
  const n = Math.max(4, Math.min(24, Number(want) || 12));
  const dur = Number(durSec) || 0;
  const c = Number(cid) || (await getCid(bvid));
  if (!c) return null;
  let stream = null;
  try { stream = await videoStream(bvid, c, qn); } catch { stream = null; }
  if (!stream) return null;           // 交给调用方退回雪碧图

  const dir = `/tmp/realframes-${bvid}-${Date.now()}`;
  fs.mkdirSync(dir, { recursive: true });
  await ensureCookie();
  const src = `${dir}/src.m4s`;
  let ready = false;
  try { ready = await downloadStream(stream.url, src); } catch { ready = false; }
  if (!ready) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} return null; }

  const total = dur > 0 ? dur : 0;
  const scenes = sceneTimes(src, 0.3, 40, total);  // 转场时间点（>90 秒才扫，否则均匀）
  const cand = candidateTimes(total, n * 2, scenes);
  const useless = uselessSeconds(bvid);          // 她标过的"白给"帧（按序号，对应下一次同一视频的候选）
  // 把整段分成 n 个时间段，每段里挑一张最有信息的——保证覆盖，又不留空段
  const end = total > 0 ? total : (cand[cand.length - 1] || 60);
  const out = [];
  for (let b = 0; b < n; b++) {
    const lo = (end * b) / n, hi = (end * (b + 1)) / n;
    const inside = cand.filter((t) => t >= lo && t < hi);
    let tries = inside.length ? inside.slice(0, 3) : [Math.round((lo + hi) / 2)];
    if (useless.length) tries = tries.filter((t) => !useless.some((u) => Math.abs(u - t) < 3));
    for (const t of tries) {
      const p = `${dir}/f${String(out.length).padStart(2, '0')}.jpg`;
      let ok = false;
      try { ok = grabAt(src, t, p); } catch { ok = false; }
      if (!ok) continue;
      let size = 0;
      try { size = fs.statSync(p).size } catch {}
      if (size < 6000) { try { fs.unlinkSync(p) } catch {} continue; }   // 黑屏/纯色：没信息，换下一张
      out.push({ i: out.length, at: t, path: p, height: stream.height, size });
      break;
    }
  }
  try { fs.unlinkSync(src); } catch {}
  if (out.length < 3) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} return null; }
  return { info: { dir, height: stream.height, count: out.length }, frames: out, dir, real: true };
}
