// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// See LICENSE for the No Claude exclusion (MITNC-1.0 Section 2).
// 记忆重量：没有显式标记时，按文字里的情绪/关系信号估一个 W1-W5。
// 只用于"哪些更容易被想起"，不删任何条目。
import fs from 'node:fs';
import crypto from 'node:crypto';

const require_id = (x) => crypto.createHash('sha1').update(String(x)).digest('hex').slice(0, 10);
import { trace as traceCall } from '../utils/trace.mjs';
import { logMemoryEvent } from '../utils/mem-events.mjs';
const STRONG = ['喜欢', '爱', '舍不得', '塌了一小块', '记住', '永远', '谢谢', '对不起', '哭', '怕', '难受', '心疼', '重要', '第一次', '答应', '承诺', '走了', '不在'];
const MID = ['有点', '闷', '凉', '空', '惦记', '想', '等', '吵', '气', '笑', '安心'];

export function weightOf(text, at = 0) {
  const t = String(text || '');
  let w = 3;
  for (const k of STRONG) if (t.includes(k)) { w += 1; break; }
  for (const k of MID) if (t.includes(k)) { w += 0.5; break; }
  if (/他/.test(t) && /我/.test(t)) w += 0.5;         // 有"他"和"我"同在，多半是关系事件
  if (t.length > 80) w -= 0.3;                        // 流水账略微降权
  if (at) {
    const days = (Date.now() - at) / 86400000;
    if (days > 30) w -= 0.5; else if (days < 2) w += 0.3;
  }
  return Math.max(1, Math.min(5, Math.round(w)));
}

/** 解析 "- 2026-11-05：内容 [h3]" 这种行（[hN] = 被想起过几次，老条目没有就是 0） */
export function parseMemoryLine(line) {
  const m = String(line).match(/^-\s*(\d{4}-\d{2}-\d{2})?[：:]?\s*([\s\S]*?)\s*(?:\[src:(\w+)\])?\s*(?:\[h(\d+)\])?\s*$/);
  if (!m) return null;
  const date = m[1] || '';
  const text = (m[2] || '').trim();
  if (!text) return null;
  const src = m[3] || 'chat';
  const hits = m[4] ? Number(m[4]) : 0;
  const at = date ? new Date(date + 'T12:00:00+08:00').getTime() : 0;
  const id = 'm-' + require_id(date + '|' + text);
  const w = weightOf(text, at);
  // 强度 = 内容重要性 × 被想起的次数（对数）÷ 时间衰减；衰减可逆
  const days = at ? (Date.now() - at) / 86400000 : 0;
  const strength = (w * (1 + Math.log1p(hits))) / (1 + days / 30);
  return { date, text, at, w, hits, strength, src, raw: line, id };
}

export function rankMemory(lines, { coreMin = 4, coreLimit = 18 } = {}) {
  const items = lines.map(parseMemoryLine).filter(Boolean);
  const core = items.filter((x) => x.w >= coreMin).sort((a, b) => b.w - a.w || b.at - a.at).slice(0, coreLimit);
  const coreSet = new Set(core.map((x) => x.text));
  const recent = items
    .filter((x) => !coreSet.has(x.text))
    .sort((a, b) => b.strength - a.strength || b.at - a.at)
    .slice(0, 20);
  return { core, recent, items };
}

/**
 * 模糊提问时，让模型在候选里挑 1-2 条（只回编号）。
 * 失败返回 null，调用方沿用原来的候选。
 */
export async function rerank(query, candidates) {
  if (!candidates || candidates.length < 3) return null;
  try {
    const root = process.env.QQBOT_ROOT || process.cwd();
    const cfg = JSON.parse(fs.readFileSync(`${root}/bot/config.json`, 'utf8'));
    const key = process.env.DEEPSEEK_API_KEY || (cfg.deepseek && cfg.deepseek.apiKey);
    if (!key) return null;
    const list = candidates.map((c, i) => `${i + 1}. ${String(c.text).slice(0, 80)}`).join('\n');
    const r = await fetch(`${(cfg.deepseek.baseUrl || 'https://api.deepseek.com').replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: cfg.deepseek.model || 'deepseek-chat',
        messages: [
          { role: 'system', content: '从候选里挑出最可能回答这个问题的 1-2 条。只输出 JSON：{"pick":[编号]}' },
          { role: 'user', content: `问题：${query.slice(0, 100)}\n候选：\n${list}` },
        ],
        temperature: 0,
        max_tokens: 30,
        response_format: { type: 'json_object' },
      }),
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) return null;
    const j = await r.json();
    traceCall({ kind: 'rerank', model: cfg.deepseek.model || 'deepseek-chat', messages: [{ role: 'user', content: query }], raw: j.choices?.[0]?.message?.content || '' });
    const pick = JSON.parse(j.choices?.[0]?.message?.content || '{}').pick;
    if (!Array.isArray(pick) || !pick.length) return null;
    const chosen = pick.map((n) => candidates[Number(n) - 1]).filter(Boolean);
    try { logMemoryEvent('retrieved', chosen.map((c) => c.id), 'rerank-' + Date.now()); } catch {}
    return chosen;
  } catch { return null; }
}

/** 被注进上下文 = 被想起一次：把 memory.md 里对应行的 [hN] 加一。
 *  只改行尾标记，不动正文；写失败就跳过（记忆不能因为计数坏了而丢）。 */
export function bumpHits(items) {
  if (!items || !items.length) return 0;
  try {
    const p2 = (process.env.LIFE_DIR || '/var/lib/digitallife') + '/memory.md';
    const lines = fs.readFileSync(p2, 'utf8').split('\n');
    const want = new Map(items.map((x) => [String(x.text).trim(), x]));
    let changed = 0;
    for (let i = 0; i < lines.length; i++) {
      const m = parseMemoryLine(lines[i]);
      if (!m || !want.has(m.text)) continue;
      const h = m.hits + 1;
      // 统一成：正文 [src:x] [hN]（先清干净再追加，避免出现两个 [hN]）
      const body = lines[i]
        .replace(/\s*\[h\d+\]/g, '')
        .replace(/\s*\[src:\w+\]/g, '')
        .trimEnd();
      lines[i] = `${body} [src:${m.src}] [h${h}]`;
      changed++;
    }
    if (changed) fs.writeFileSync(p2, lines.join('\n'));
    return changed;
  } catch { return 0; }
}

// ---------- 三态记忆选择（实验开关：MEM_TRISTATE=1 才启用；关掉就走原来的 rankMemory） ----------
const MEM_EVENTS = () => (process.env.LIFE_DIR || '/var/lib/digitallife') + '/mem-events.jsonl';

function loadRecallEvents() {
  const map = new Map();
  try {
    for (const line of fs.readFileSync(MEM_EVENTS(), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (!e.id || !e.at) continue;
      if (!map.has(e.id)) map.set(e.id, []);
      map.get(e.id).push(e.at);
    }
  } catch {}
  return map;
}

/** 三态：tracked（有事件）/ legacy_unknown（体系之前、无记录）/ idle（体系之后确实没被调用） */
export function selectMemoryTristate(lines, opts = {}) {
  const FLOOR = Number(opts.floor !== undefined ? opts.floor : (process.env.MEM_FLOOR || -0.5));
  const DECAY = 0.5, NOW = Date.now(), DAY = 86400000;
  const events = loadRecallEvents();
  let epoch = Infinity;
  for (const arr of events.values()) for (const t of arr) if (t < epoch) epoch = t;
  if (!Number.isFinite(epoch)) epoch = NOW;

  const items = lines.map(parseMemoryLine).filter(Boolean).map((it) => {
    const ev = events.get(it.id) || [];
    let base, state;
    if (ev.length) {
      let sum = 0;
      for (const t of ev) sum += Math.pow(Math.max(0.2, (NOW - t) / DAY), -DECAY);
      base = Math.log(sum); state = 'tracked';
    } else if (it.at && it.at < epoch) {
      base = -DECAY * Math.log(Math.max(1, (NOW - it.at) / DAY));
      state = 'legacy_unknown';
    } else {
      base = -DECAY * Math.log(Math.max(1, (NOW - (it.at || NOW)) / DAY));
      state = 'idle';
    }
    let score = base;
    if (state === 'legacy_unknown') score = Math.max(score, FLOOR);   // 严格下限
    return { ...it, state, score, ev: ev.length };
  });

  const coreLimit = opts.coreLimit || 18;
  const core = items.filter((x) => x.w >= 4).sort((a, b) => b.score - a.score || b.at - a.at).slice(0, coreLimit);
  const coreSet = new Set(core.map((x) => x.id));
  // 最近记得的：按分数取 12 条 + 给 legacy_unknown 预留 8 个名额（否则旧记忆永远挤不进来）
  const rest = items.filter((x) => !coreSet.has(x.id));
  const byScore = rest.slice().sort((a, b) => b.score - a.score || b.at - a.at).slice(0, 12);
  const chosen = new Set(byScore.map((x) => x.id));
  const legacyQuota = rest
    .filter((x) => x.state === 'legacy_unknown' && !chosen.has(x.id))
    .sort((a, b) => b.w - a.w || b.at - a.at)
    .slice(0, 8);
  const recent = byScore.concat(legacyQuota);

  return { core, recent, items };
}
