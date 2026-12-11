import type { NextRequest } from 'next/server';
import { DatabaseSync } from 'node:sqlite';

/**
 * /api/interpret —— 用本地离线断语库（v4.0 数据集，674,976 张命盘 × 13 主题）
 * 代替线上 AI 接口。开源版原本没有这个路由，这里补上，让命盘页的解读面板
 * 不填任何 API Key 也能出内容。
 *
 * 数据来源：紫微斗数开源解读数据集 v4.0
 * https://github.com/Renhuai123/ziwei-doushu （作者：王多鱼AI，CC BY 4.0）
 */

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DB_PATH = process.env.ZIWEI_DB_PATH || 'E:\\ziwei-data\\ziwei.db';

type TopicKey =
  | 'overview' | 'personality' | 'love' | 'career' | 'wealth' | 'health'
  | 'family' | 'children' | 'move' | 'friends' | 'home' | 'spirit' | 'parents';

const TOPIC_LABEL: Record<TopicKey, string> = {
  overview: '命格总览', personality: '性格特质', love: '感情婚姻',
  career: '事业职业', wealth: '财富运势', health: '健康状况',
  family: '兄弟合伙', children: '子女缘分', move: '迁移外出',
  friends: '人际贵人', home: '田宅不动产', spirit: '精神福德',
  parents: '父母长辈',
};

/** 宫位名 → 13 主题（数据集的维度划分） */
const PALACE_TO_TOPIC: Record<string, TopicKey> = {
  '命宫': 'overview',
  '兄弟宫': 'family', '兄弟': 'family',
  '夫妻宫': 'love', '夫妻': 'love',
  '子女宫': 'children', '子女': 'children',
  '财帛宫': 'wealth', '财帛': 'wealth',
  '疾厄宫': 'health', '疾厄': 'health',
  '迁移宫': 'move', '迁移': 'move',
  '交友宫': 'friends', '交友': 'friends', '仆役宫': 'friends', '仆役': 'friends',
  '官禄宫': 'career', '官禄': 'career',
  '田宅宫': 'home', '田宅': 'home',
  '福德宫': 'spirit', '福德': 'spirit',
  '父母宫': 'parents', '父母': 'parents',
};

/** 用户自由提问时的关键词兜底 */
const KEYWORD_RULES: [RegExp, TopicKey][] = [
  [/感情|婚姻|恋爱|桃花|分手|结婚|对象|另一半/, 'love'],
  [/工作|事业|职业|升职|跳槽|创业|老板|同事|学业|考试/, 'career'],
  [/钱|财运|赚钱|收入|投资|理财|存款|破财/, 'wealth'],
  [/健康|身体|生病|疾病|医院|养生|作息/, 'health'],
  [/性格|脾气|心态|情绪|習慣|习惯/, 'personality'],
  [/子女|孩子|生育|下属/, 'children'],
  [/父母|长辈|爸爸|妈妈/, 'parents'],
  [/兄弟|姐妹|合伙/, 'family'],
  [/搬家|出国|外地|迁移|出行/, 'move'],
  [/朋友|贵人|小人|人际/, 'friends'],
  [/房子|房产|不动产|家宅/, 'home'],
  [/精神|福报|修行|内心/, 'spirit'],
];

interface ChartLike {
  birthInfo?: { year?: number; month?: number; day?: number; hour?: number; gender?: string };
}

/** 由命盘反推数据集主键 k，如 1950-01-01-0-male */
function chartKey(chart: ChartLike | undefined): string | null {
  const b = chart?.birthInfo;
  if (!b) return null;
  const { year, month, day, hour, gender } = b;
  if (!year || !month || !day || hour === undefined || hour === null) return null;
  if (gender !== 'male' && gender !== 'female') return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${year}-${pad(month)}-${pad(day)}-${hour}-${gender}`;
}

/** 从对话内容判断该取哪个主题 */
function pickTopic(text: string): { topic: TopicKey; guessed: boolean } {
  // 1) 面板固定的主题提示词
  const fixed: [RegExp, TopicKey][] = [
    [/命格总览/, 'overview'],
    [/感情婚姻运/, 'love'],
    [/深度分析事业运/, 'career'],
    [/深度分析财运/, 'wealth'],
    [/分析健康运势/, 'health'],
    [/解析性格特质/, 'personality'],
  ];
  for (const [re, topic] of fixed) if (re.test(text)) return { topic, guessed: false };

  // 2) 点宫位：「请重点分析【夫妻宫】」
  const palace = text.match(/请重点分析【(.+?)】/);
  if (palace && PALACE_TO_TOPIC[palace[1]]) {
    return { topic: PALACE_TO_TOPIC[palace[1]], guessed: false };
  }

  // 3) 点四化：提示词里带「落在【财帛宫】」
  const landing = text.match(/落在【(.+?)】/);
  if (landing && PALACE_TO_TOPIC[landing[1]]) {
    return { topic: PALACE_TO_TOPIC[landing[1]], guessed: true };
  }

  // 4) 自由提问：关键词兜底
  for (const [re, topic] of KEYWORD_RULES) if (re.test(text)) return { topic, guessed: true };

  return { topic: 'overview', guessed: true };
}

let db: DatabaseSync | null = null;
let dbError: string | null = null;

function getDb(): DatabaseSync | null {
  if (db) return db;
  if (dbError) return null;
  try {
    db = new DatabaseSync(DB_PATH, { readOnly: true });
    // 导入脚本运行时库可能被写锁占用，读端等一会儿再报错
    db.exec('PRAGMA busy_timeout = 15000');
    return db;
  } catch (e) {
    dbError = e instanceof Error ? e.message : String(e);
    return null;
  }
}

function sseStream(text: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const CHUNK = 180;
  return new ReadableStream({
    async start(controller) {
      for (let i = 0; i < text.length; i += CHUNK) {
        const delta = text.slice(i, i + CHUNK);
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ delta: { text: delta } })}\n\n`));
        // 让前端有一点逐字出现的感觉，同时降低单次写入压力
        await new Promise(r => setTimeout(r, 12));
      }
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
}

function sseResponse(text: string): Response {
  return new Response(sseStream(text), {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}

export async function POST(req: NextRequest) {
  let body: { chart?: ChartLike; messages?: { role: string; content: string }[] };
  try {
    body = await req.json();
  } catch {
    return new Response('bad request', { status: 400 });
  }

  const lastUser = [...(body.messages ?? [])].reverse().find(m => m.role === 'user');
  const { topic, guessed } = pickTopic(lastUser?.content ?? '');
  const key = chartKey(body.chart);

  if (!key) {
    return sseResponse('这个命盘缺少出生年月日时或性别字段，没法在离线断语库里定位。');
  }

  const handle = getDb();
  if (!handle) {
    return sseResponse(
      `**离线断语库打不开**\n\n路径：${DB_PATH}\n\n${dbError ?? '文件不存在或尚未导入完成'}`
    );
  }

  let row: Record<string, unknown> | undefined;
  try {
    row = handle.prepare('SELECT c FROM charts WHERE k = ?').get(key) as
      | Record<string, unknown>
      | undefined;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const friendly = /locked|busy/i.test(msg)
      ? '断语库正在导入数据（写锁占用），等导入跑完再试。进度看 E:\\ziwei-data\\import_log.txt。'
      : msg;
    return sseResponse(`查询出错：${friendly}`);
  }

  if (!row) {
    return sseResponse(
      `**这张盘不在离线数据集里**\n\n数据键：${key}\n\n` +
        `数据集覆盖 1950–2026 年所有真实日期 × 12 时辰 × 男女。若你的出生年份不在此区间，` +
        `或出生地做了真太阳时校正（数据集按时辰序号直排、未做经度校正），就会对不上。`
    );
  }

  let topics: Record<string, string> = {};
  try {
    topics = JSON.parse(String(row.c)) as Record<string, string>;
  } catch {
    /* 内容损坏时走下面的兜底 */
  }

  const content = topics[topic];
  if (!content) {
    return sseResponse(`**${TOPIC_LABEL[topic]}** 这一维在数据里为空（键 ${key}）。`);
  }

  const header = guessed
    ? `**【${TOPIC_LABEL[topic]} · 本命盘断语】**\n\n`
    : '';
  const footer =
    `\n\n---\n\n**数据来源**：紫微斗数开源解读数据集 v4.0（674,976 张命盘 × 13 维）` +
    ` · github.com/Renhuai123/ziwei-doushu · 作者王多鱼AI · CC BY 4.0`;

  return sseResponse(header + content + footer);
}
