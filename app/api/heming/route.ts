import type { NextRequest } from 'next/server';
import { DatabaseSync } from 'node:sqlite';

/**
 * /api/heming —— 双盘合盘参考。
 *
 * 开源版原本没有这个路由；这里用本地离线断语库（v4.0）取两人的本命盘断语，
 * 再加上两张盘的命宫 / 夫妻宫 / 官禄宫主星对照，拼成一份「结构化合盘参考」。
 * 它不是 AI 生成的关系分析，只是把两张盘的既有断语摆到一起，方便对照。
 */

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DB_PATH = process.env.ZIWEI_DB_PATH || 'E:\\ziwei-data\\ziwei.db';

interface StarLike { name: string; type?: string; siHua?: string }
interface PalaceLike { name?: string; isMingGong?: boolean; stars?: StarLike[] }
interface ChartLike {
  birthInfo?: { year?: number; month?: number; day?: number; hour?: number; gender?: string; name?: string };
  palaces?: PalaceLike[];
  wuxingJuName?: string;
  mingZhu?: string;
  shenZhu?: string;
}

function chartKey(chart: ChartLike | undefined): string | null {
  const b = chart?.birthInfo;
  if (!b) return null;
  const { year, month, day, hour, gender } = b;
  if (!year || !month || !day || hour === undefined || hour === null) return null;
  if (gender !== 'male' && gender !== 'female') return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${year}-${pad(month)}-${pad(day)}-${hour}-${gender}`;
}

function majorStars(chart: ChartLike | undefined, palaceName: string): string {
  const p = chart?.palaces?.find(x => x.name === palaceName);
  if (!p) return '未知';
  const stars = (p.stars ?? []).filter(s => s.type === 'major');
  if (stars.length === 0) return '空宫';
  return stars.map(s => `${s.name}${s.siHua ? `化${s.siHua}` : ''}`).join('、');
}

function sideLabel(chart: ChartLike | undefined, tag: string): string {
  const b = chart?.birthInfo;
  if (!b) return tag;
  const g = b.gender === 'female' ? '女' : '男';
  const name = b.name ? `${b.name}` : tag;
  return `${name}（${b.year}-${b.month}-${b.day} ${b.hour}时 ${g}命）`;
}

let db: DatabaseSync | null = null;
let dbError: string | null = null;

function getDb(): DatabaseSync | null {
  if (db) return db;
  if (dbError) return null;
  try {
    db = new DatabaseSync(DB_PATH, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 15000');
    return db;
  } catch (e) {
    dbError = e instanceof Error ? e.message : String(e);
    return null;
  }
}

function readTopic(key: string | null, topic: string): string | null {
  if (!key) return null;
  const handle = getDb();
  if (!handle) return null;
  try {
    const row = handle.prepare('SELECT c FROM charts WHERE k = ?').get(key) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const topics = JSON.parse(String(row.c)) as Record<string, string>;
    return topics[topic] ?? null;
  } catch {
    return null;
  }
}

function sseStream(text: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const CHUNK = 180;
  return new ReadableStream({
    async start(controller) {
      for (let i = 0; i < text.length; i += CHUNK) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ delta: { text: text.slice(i, i + CHUNK) } })}\n\n`)
        );
        await new Promise(r => setTimeout(r, 12));
      }
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
}

export async function POST(req: NextRequest) {
  let body: { chartA?: ChartLike; chartB?: ChartLike; question?: string };
  try {
    body = await req.json();
  } catch {
    return new Response('bad request', { status: 400 });
  }

  const { chartA, chartB, question } = body;
  if (!chartA || !chartB) {
    return new Response(sseStream('缺少一方命盘，没法合盘。'), {
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' },
    });
  }

  const a = sideLabel(chartA, '甲方');
  const b = sideLabel(chartB, '乙方');

  const lines: string[] = [];
  lines.push('**【合盘对照】**');
  lines.push('');
  lines.push(`- 甲方：${a} · 五行局 ${chartA.wuxingJuName ?? '—'} · 命主 ${chartA.mingZhu ?? '—'}`);
  lines.push(`- 乙方：${b} · 五行局 ${chartB.wuxingJuName ?? '—'} · 命主 ${chartB.mingZhu ?? '—'}`);
  lines.push('');
  lines.push('**【三方主星对照】**');
  lines.push('');
  lines.push(`| 宫位 | 甲方 | 乙方 |`);
  lines.push('|---|---|---|');
  for (const p of ['命宫', '夫妻宫', '官禄宫', '财帛宫']) {
    lines.push(`| ${p} | ${majorStars(chartA, p)} | ${majorStars(chartB, p)} |`);
  }
  lines.push('');
  if (question) {
    lines.push(`**【你的问题】** ${question}`);
    lines.push('');
  }

  const loveA = readTopic(chartKey(chartA), 'love');
  const loveB = readTopic(chartKey(chartB), 'love');
  const ovA = readTopic(chartKey(chartA), 'overview');
  const ovB = readTopic(chartKey(chartB), 'overview');

  if (!loveA && !loveB && !ovA && !ovB) {
    lines.push(
      '两方命盘都不在离线断语库里（覆盖 1950–2026 真实日期），下面只能给主星对照。' +
        '要真正的关系分析，需要自己接一个 AI 接口。'
    );
  } else {
    if (ovA) lines.push(`**【甲方命格】**`, '', ovA, '');
    if (ovB) lines.push(`**【乙方命格】**`, '', ovB, '');
    if (loveA) lines.push(`**【甲方感情婚姻】**`, '', loveA, '');
    if (loveB) lines.push(`**【乙方感情婚姻】**`, '', loveB, '');
    lines.push(
      '---',
      '',
      '**说明**：上面是两段各自的本命断语，属于「摆事实」，不是 AI 做的关系推演 —— ' +
        '真正的合盘要看两盘命宫、夫妻宫的星曜互涉与四化飞化，需要接 AI 接口或人工判读。'
    );
  }

  lines.push('', '**数据来源**：紫微斗数开源解读数据集 v4.0 · github.com/Renhuai123/ziwei-doushu · 作者王多鱼AI · CC BY 4.0');

  return new Response(sseStream(lines.join('\n')), {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}
