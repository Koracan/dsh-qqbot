import { describe, it, expect } from 'vitest';
import {
  containsBotName,
  createValueScorer,
  lexicalScore,
  NAMED_FLOOR,
  stripMentions,
  OTHER_MENTION_PENALTY,
} from './value-scorer.ts';
import { checkModelAssets, defaultModelDir } from './local-embedder.ts';

describe('stripMentions', () => {
  it('剥掉 QQ 原生 mention 标记', () => {
    expect(stripMentions('<@!1234567890> 不知道')).toBe('不知道');
  });

  it('剥掉 openid 形式的 mention 标记', () => {
    expect(stripMentions('<@49C7A1D43E0018DF6F5E9DAB9C823E28> 在吗')).toBe('在吗');
  });

  it('剥掉手写的 @bot', () => {
    expect(stripMentions('@bot 帮我看下')).toBe('帮我看下');
  });

  it('正文为空时返回空串', () => {
    expect(stripMentions('   ')).toBe('');
  });
});

describe('lexicalScore', () => {
  it('提问 → 高分', () => {
    const { score } = lexicalScore('这个功能怎么开启啊');
    expect(score).toBeGreaterThanOrEqual(0.5);
  });

  it('求助 → 高分', () => {
    const { score } = lexicalScore('能帮我写个脚本吗');
    expect(score).toBeGreaterThanOrEqual(0.5);
  });

  it('短应答 → 低分', () => {
    const { score } = lexicalScore('好的');
    expect(score).toBeLessThan(0.5);
  });

  it('纯表情 → 低分', () => {
    const { score } = lexicalScore('😄');
    expect(score).toBeLessThan(0.5);
  });

  it('群友互聊的陈述 → 低分', () => {
    const { score } = lexicalScore('今天天气不错');
    expect(score).toBeLessThan(0.5);
  });

  it('直接呼叫 → 达到阈值', () => {
    const { score } = lexicalScore('在吗');
    expect(score).toBeGreaterThanOrEqual(0.5);
  });

  it('孤零零的问号不算提问信号（群里噪音）', () => {
    expect(lexicalScore('?').score).toBeLessThan(0.5);
    expect(lexicalScore('？').score).toBeLessThan(0.5);
  });

  it('带正文的问句仍算提问', () => {
    expect(lexicalScore('在吗?').score).toBeGreaterThanOrEqual(0.5);
  });

  it('孤零零的问号不算提问信号（群里噪音）', () => {
    expect(lexicalScore('?').score).toBeLessThan(0.5);
    expect(lexicalScore('？').score).toBeLessThan(0.5);
  });

  it('带正文的问句仍算提问', () => {
    expect(lexicalScore('在吗?').score).toBeGreaterThanOrEqual(0.5);
  });

  it('空文本 → 0 分且无置信度', () => {
    const { score, confidence, matched } = lexicalScore('');
    expect(score).toBe(0);
    expect(confidence).toBe(0);
    expect(matched).toEqual([]);
  });

  it('孤零零的问号不算提问信号（群里噪音）', () => {
    expect(lexicalScore('?').score).toBeLessThan(0.5);
    expect(lexicalScore('？').score).toBeLessThan(0.5);
  });

  it('带正文的问句仍算提问', () => {
    expect(lexicalScore('在吗?').score).toBeGreaterThanOrEqual(0.5);
  });

  it('mention 标记不影响词法判定（两侧同样处理）', () => {
    const plain = lexicalScore('在吗').score;
    const withMention = lexicalScore('<@!1234567890> 在吗').score;
    expect(withMention).toBe(plain);
  });
});

describe('createValueScorer', () => {
  const scorer = createValueScorer({ enabled: false, threshold: 0.5 });

  it('普通寒暄不唤醒 agent', async () => {
    const result = await scorer.score({ text: '好的' });
    expect(result?.worth).toBe(false);
  });

  it('提问唤醒 agent', async () => {
    const result = await scorer.score({ text: '帮我查下明天的天气' });
    expect(result?.worth).toBe(true);
  });

  it('@ 了机器人 → 必回（分数拉满）', async () => {
    const result = await scorer.score({ text: '好的', mentioned: true });
    expect(result?.worth).toBe(true);
    expect(result?.score).toBe(1);
  });

  it('@ 了别人 → 扣分（不是「没被 @ 就扣分」）', async () => {
    const base = await scorer.score({ text: '帮我查下明天的天气' });
    const penalized = await scorer.score({ text: '帮我查下明天的天气', mentionedOthers: true });
    expect(base?.score).toBeGreaterThan(0.5);
    expect(penalized?.score).toBeCloseTo((base?.score ?? 0) - OTHER_MENTION_PENALTY, 5);
  });

  it('没被 @ 不扣分', async () => {
    const plain = await scorer.score({ text: '帮我查下明天的天气' });
    const notMentioned = await scorer.score({ text: '帮我查下明天的天气', mentioned: false });
    expect(notMentioned?.score).toBe(plain?.score);
  });

  it('空文本 → undefined（调用方按「未知」处理）', async () => {
    expect(await scorer.score({ text: '   ' })).toBeUndefined();
  });

  it('阈值可调：高分阈值下普通提问不再唤醒', async () => {
    const strict = createValueScorer({ enabled: false, threshold: 0.99 });
    const result = await strict.score({ text: '帮我查下明天的天气' });
    expect(result?.worth).toBe(false);
  });
});

describe('containsBotName', () => {
  it('命中任一叫法即算被点名', () => {
    expect(containsBotName('小鲸鱼今天好安静', ['小鲸鱼'])).toBe(true);
    expect(containsBotName('今天没提到谁', ['小鲸鱼', '大肥鱼'])).toBe(false);
  });

  it('大小写不敏感，空白叫法忽略', () => {
    expect(containsBotName('DS 在吗', ['ds'])).toBe(true);
    expect(containsBotName('随便说说', ['', '   '])).toBe(false);
  });

  it('空清单恒 false', () => {
    expect(containsBotName('小鲸鱼', [])).toBe(false);
  });
});

describe('createValueScorer: botNames', () => {
  it('不打 @ 只喊名字 → 视为被点名，分数至少 NAMED_FLOOR', async () => {
    const named = createValueScorer({ enabled: false, threshold: 0.5, botNames: ['小鲸鱼'] });

    const result = await named.score({ text: '小鲸鱼今天好安静' });

    expect(result?.score).toBeGreaterThanOrEqual(NAMED_FLOOR);
    expect(result?.worth).toBe(true);
  });

  it('同一句话没喊名字 → 不达标', async () => {
    const plain = createValueScorer({ enabled: false, threshold: 0.5 });

    const result = await plain.score({ text: '小鲸鱼今天好安静' });

    expect(result?.worth).toBe(false);
  });

  it('真正的 @ 仍然拉满到 1（强于喊名字）', async () => {
    const named = createValueScorer({ enabled: false, threshold: 0.5, botNames: ['小鲸鱼'] });

    const result = await named.score({ text: '随便', mentioned: true });

    expect(result?.score).toBe(1);
  });
});
