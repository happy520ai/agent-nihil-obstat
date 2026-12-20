import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '../../src/core/canonical.ts';
import { isDirectInvocation } from '../../src/core/paths.ts';
import { bilingualLexicalTerms } from '../../src/memory/tokenizer.ts';

/**
 * Frozen Post-RAG ablation benchmark generator & integrity verifier.
 *
 * Design rules:
 * - Synthetic e-commerce operations corpus (zero text copied from any real DB).
 * - Strict split by BOTH query family and template family (`dev` vs `test`),
 *   verified programmatically so no template family leaks across splits.
 * - Seven mandatory evaluation categories on held-out `test` split:
 *   1. zero_lexical_synonym      (programmatically proven 0 bilingual token overlap with gold)
 *   2. near_template_disambiguation (8-card near-identical template clusters)
 *   3. negation_number_unit_model (SKU models, units, thresholds, explicit negations)
 *   4. historical_as_of          (CURRENT vs AS_OF temporal versions + stale decoys)
 *   5. aggregation_completeness  (full active set + exact count)
 *   6. multi_hop_reasoning       (Hop-1 rule + linked Hop-2 exception/formula)
 *   7. unanswerable_ood          (OOD + plausible in-domain near-miss without answer)
 * - Rule-verified deterministic labels (no LLM-generated answer labels).
 */

export type BenchmarkSplit = 'dev' | 'test';

export type BenchmarkCategory =
  | 'zero_lexical_synonym'
  | 'near_template_disambiguation'
  | 'negation_number_unit_model'
  | 'historical_as_of'
  | 'aggregation_completeness'
  | 'multi_hop_reasoning'
  | 'unanswerable_ood';

export type FactCardStatus = 'active' | 'superseded' | 'revoked';

export interface FactCard {
  readonly id: string;
  readonly split: BenchmarkSplit;
  readonly template_family: string;
  readonly entity_key: string;
  readonly fact_slot: string;
  readonly category: string;
  readonly platform: string;
  readonly region: string;
  readonly sku_model: string | null;
  readonly negation: string | null;
  readonly numeric_spec: string | null;
  readonly title: string;
  readonly tags: readonly string[];
  readonly body: string;
  readonly valid_from: string;
  readonly valid_to: string | null;
  readonly status: FactCardStatus;
  readonly supersedes: string | null;
  readonly related_ids: readonly string[];
  readonly source_ref: string;
  readonly locator: string;
  readonly content_digest: string;
}

export interface BenchmarkQuery {
  readonly id: string;
  readonly split: BenchmarkSplit;
  readonly category: BenchmarkCategory;
  readonly template_family: string;
  readonly query: string;
  readonly temporal_mode: 'CURRENT' | 'AS_OF';
  readonly as_of?: string;
  readonly filters?: {
    readonly category?: string;
    readonly platform?: string;
    readonly region?: string;
  };
  readonly gold_ids: readonly string[];
  readonly forbidden_ids: readonly string[];
  readonly expected_count?: number;
  readonly unanswerable: boolean;
  readonly hard_negative_kind?: string;
}

export interface FrozenPostRagBenchmark {
  readonly schema: 'ano.post-rag-benchmark/1';
  readonly generated_by: 'scripts/bench/post-rag-benchmark-data.ts';
  readonly benchmark_sha256: string;
  readonly cards: readonly FactCard[];
  readonly queries: readonly BenchmarkQuery[];
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

interface RawCardInput {
  readonly id: string;
  readonly split: BenchmarkSplit;
  readonly template_family: string;
  readonly entity_key: string;
  readonly fact_slot: string;
  readonly category: string;
  readonly platform?: string;
  readonly region?: string;
  readonly sku_model?: string | null;
  readonly negation?: string | null;
  readonly numeric_spec?: string | null;
  readonly title: string;
  readonly tags: readonly string[];
  readonly body: string;
  readonly valid_from?: string;
  readonly valid_to?: string | null;
  readonly status?: FactCardStatus;
  readonly supersedes?: string | null;
  readonly related_ids?: readonly string[];
}

function makeCard(input: RawCardInput): FactCard {
  const sourceRef = `synthetic://post-rag/${input.split}/${input.template_family}`;
  const locator = `${sourceRef}#card:${input.id}`;
  const base = {
    id: input.id,
    split: input.split,
    template_family: input.template_family,
    entity_key: input.entity_key,
    fact_slot: input.fact_slot,
    category: input.category,
    platform: input.platform ?? '全渠道',
    region: input.region ?? '全国',
    sku_model: input.sku_model ?? null,
    negation: input.negation ?? null,
    numeric_spec: input.numeric_spec ?? null,
    title: input.title,
    tags: input.tags,
    body: input.body,
    valid_from: input.valid_from ?? '2026-01-01T00:00:00.000Z',
    valid_to: input.valid_to ?? null,
    status: input.status ?? 'active',
    supersedes: input.supersedes ?? null,
    related_ids: input.related_ids ?? [],
    source_ref: sourceRef,
    locator,
  };
  return {
    ...base,
    content_digest: sha256(canonicalJson(base)),
  };
}

export function cardFullText(card: FactCard): string {
  const parts = [
    card.title,
    card.category,
    card.platform,
    card.region,
    ...card.tags,
    card.sku_model ?? '',
    card.negation ?? '',
    card.numeric_spec ?? '',
    card.body,
  ].filter((p) => p.length > 0);
  return parts.join('\n');
}

function buildDevData(): { cards: FactCard[]; queries: BenchmarkQuery[] } {
  const cards: FactCard[] = [
    // Dev template family 1: TF-DEV-WAREHOUSE
    makeCard({
      id: 'D-WH-01', split: 'dev', template_family: 'TF-DEV-WAREHOUSE',
      entity_key: 'wh:east', fact_slot: 'cutoff', category: '仓储作业', platform: '淘系', region: '华东',
      numeric_spec: '16:00截单', title: '华东仓淘系日常截单规范', tags: ['华东仓', '截单', '淘系'],
      body: '华东仓承接淘系普通订单，每日16:00前付款订单必须当日出库装车，支持常规合单。',
    }),
    makeCard({
      id: 'D-WH-02', split: 'dev', template_family: 'TF-DEV-WAREHOUSE',
      entity_key: 'wh:south', fact_slot: 'cutoff', category: '仓储作业', platform: '拼多多', region: '华南',
      numeric_spec: '18:00截单', negation: '不支持合单', title: '华南仓拼多多日常截单规范', tags: ['华南仓', '截单', '拼多多'],
      body: '华南仓承接拼多多普通订单，每日18:00前付款订单必须当日出库装车，不支持合单发货。',
    }),
    // Dev template family 2: TF-DEV-PROMO (versioned)
    makeCard({
      id: 'D-PR-OLD', split: 'dev', template_family: 'TF-DEV-PROMO',
      entity_key: 'promo:coupon', fact_slot: 'stacking', category: '营销活动',
      numeric_spec: '满200减30', negation: '不可叠加', valid_from: '2025-01-01T00:00:00.000Z', valid_to: '2026-01-01T00:00:00.000Z', status: 'superseded',
      title: '店铺满减券叠加规则旧版', tags: ['满减', '优惠券', '历史'],
      body: '2025年期间店铺满200减30优惠券不可叠加平台百亿补贴，违者扣减活动补贴。',
    }),
    makeCard({
      id: 'D-PR-CUR', split: 'dev', template_family: 'TF-DEV-PROMO',
      entity_key: 'promo:coupon', fact_slot: 'stacking', category: '营销活动',
      numeric_spec: '满199减25', supersedes: 'D-PR-OLD', valid_from: '2026-01-01T00:00:00.000Z',
      title: '店铺满减券叠加规则现行版', tags: ['满减', '优惠券', '现行'],
      body: '2026年起店铺满199减25优惠券允许与平台官方立减并行生效，但单笔封顶减免50元。',
    }),
    // Dev template family 3: TF-DEV-BILLING (synonym + multi-hop)
    makeCard({
      id: 'D-BL-01', split: 'dev', template_family: 'TF-DEV-BILLING',
      entity_key: 'billing:rebate', fact_slot: 'trigger', category: '财务结算',
      related_ids: ['D-BL-02'], numeric_spec: '月销50万元',
      title: '季度达量返点触发条件', tags: ['返点', '结算', '达量'],
      body: '核心经销伙伴单月有效回款突破50万元即可触发季度阶梯返利流程，具体税率扣减参见附表规则。',
    }),
    makeCard({
      id: 'D-BL-02', split: 'dev', template_family: 'TF-DEV-BILLING',
      entity_key: 'billing:tax', fact_slot: 'formula', category: '财务结算',
      numeric_spec: '6%专票抵扣',
      title: '附表：返利开票与税额折算明细', tags: ['专票', '税率', '折算'],
      body: '所有激励奖金须由合作方开具6%现代服务业增值税专用发票，未提供合规票据则按代扣税率下调结算净额。',
    }),
  ];

  const queries: BenchmarkQuery[] = [
    {
      id: 'DEV-SYN-01', split: 'dev', category: 'zero_lexical_synonym', template_family: 'TF-DEV-BILLING',
      query: '业绩达标之后怎么拿奖励补贴', temporal_mode: 'CURRENT',
      gold_ids: ['D-BL-01'], forbidden_ids: [], unanswerable: false,
    },
    {
      id: 'DEV-HIST-01', split: 'dev', category: 'historical_as_of', template_family: 'TF-DEV-PROMO',
      query: '2025年店铺满减券叠加规则是什么', temporal_mode: 'AS_OF', as_of: '2025-06-15T00:00:00.000Z',
      gold_ids: ['D-PR-OLD'], forbidden_ids: ['D-PR-CUR'], unanswerable: false,
    },
    {
      id: 'DEV-OOD-01', split: 'dev', category: 'unanswerable_ood', template_family: 'TF-DEV-WAREHOUSE',
      query: '南极科考站冷链破冰船运费标准', temporal_mode: 'CURRENT',
      gold_ids: [], forbidden_ids: [], unanswerable: true,
    },
  ];
  return { cards, queries };
}

function buildTestData(): { cards: FactCard[]; queries: BenchmarkQuery[] } {
  const cards: FactCard[] = [];
  const queries: BenchmarkQuery[] = [];

  // =========================================================================
  // 1. TF-TEST-SYNONYM (10 zero-lexical-overlap synonym paraphrase targets)
  //    Each card uses distinct formal/technical wording; query uses completely
  //    different colloquial/synonym wording with ZERO shared CJK bigrams/ASCII.
  // =========================================================================
  const synDefs: Array<{
    id: string;
    category: string;
    title: string;
    tags: string[];
    body: string;
    query: string;
  }> = [
    {
      id: 'T-SYN-01', category: '干线承运',
      title: '超大尺寸家纺跨省干线托运计费办法', tags: ['干线', '计费', '抛重'],
      body: '针对体积超限的床上织物，承运方按外箱长宽高折算抛重系数，并依目的地省份阶梯表核算单票承运支出。',
      query: '大件被褥异地快递怎么算钱',
    },
    {
      id: 'T-SYN-02', category: '逆向退换',
      title: '瑕疵货品寄回检验与原路退还作业指引', tags: ['瑕疵', '质检', '逆向'],
      body: '消费者因材质破损申请退回商品，仓内验货员核验实拍凭证无误后，系统自动触发原支付渠道款项返还。',
      query: '东西坏了买主退货多久打钱',
    },
    {
      id: 'T-SYN-03', category: '采购履约',
      title: '上游生产工厂延期交付违约扣款条例', tags: ['工厂', '违约', '交期'],
      body: '代工制造企业未按采购合同约定日期完成大货入仓，每滞后一个自然日按该批次货值千分之五计提罚金。',
      query: '供货商晚送货怎么罚钱',
    },
    {
      id: 'T-SYN-04', category: '资金风控',
      title: '大额异常交易反欺诈人工复核规范', tags: ['风控', '反欺诈', '复核'],
      body: '同一收件终端短时高频下单且客单价显著偏离均值时，风控引擎自动挂起履约单，须由专员电话核实真实意图。',
      query: '疑似刷单羊毛党怎么拦截',
    },
    {
      id: 'T-SYN-05', category: '库存周转',
      title: '长尾滞销品清仓折价与呆滞计提标准', tags: ['滞销', '呆滞', '清仓'],
      body: '连续九十天零动销的在库商品划入呆滞清单，财务按月计提跌价准备，运营须在一周内启动折扣特卖消化。',
      query: '卖不动的压仓货如何降价处理',
    },
    {
      id: 'T-SYN-06', category: '视觉合规',
      title: '商品详情页宣传措辞违禁风险排查清单', tags: ['详情页', '措辞', '排查'],
      body: '上架前须逐条过滤绝对化修饰用语与未经检验机构背书的功效承诺，规避市场监管部门行政处罚与链接下架。',
      query: '主图和文案哪些极限词不能写',
    },
    {
      id: 'T-SYN-07', category: '客户服务',
      title: '夜间无人值守时段自动应答与工单流转', tags: ['夜班', '应答', '工单'],
      body: '晚间十一点至次日八点启用智能话术兜底常见咨询，涉及改址或紧急拦截诉求则生成高优工单交早班优先处置。',
      query: '半夜顾客发消息没人回怎么办',
    },
    {
      id: 'T-SYN-08', category: '包装耗材',
      title: '易碎玻璃器皿防震缓冲装箱工艺要求', tags: ['玻璃', '缓冲', '装箱'],
      body: '陶瓷与玻璃制品必须套双层气泡柱并在瓦楞外箱四角加装护角板，跌落测试达标后方可交付揽收。',
      query: '怕摔的杯子打包要注意什么',
    },
    {
      id: 'T-SYN-09', category: '利润核算',
      title: '单品净收益归因口径与变动费用分摊', tags: ['净收益', '归因', '分摊'],
      body: '核算单款商品真实盈利时，除扣减采购进价外，还须将站内推广消耗、平台技术服务费与退损率按比例摊入。',
      query: '算一款爆品到底赚不赚钱要扣掉啥',
    },
    {
      id: 'T-SYN-10', category: '账号权限',
      title: '离职员工后台密钥吊销与店铺安全交接', tags: ['离职', '密钥', '交接'],
      body: '人员办理退出手续当日，运维须立即注销其子账号登录凭证、轮换接口令牌并收回财务提现复核权限。',
      query: '同事走人了怎么防着网店密码泄露',
    },
  ];
  for (let i = 0; i < synDefs.length; i += 1) {
    const def = synDefs[i]!;
    cards.push(makeCard({
      id: def.id, split: 'test', template_family: 'TF-TEST-SYNONYM',
      entity_key: `syn:${def.id}`, fact_slot: 'policy',
      category: def.category, title: def.title, tags: def.tags, body: def.body,
    }));
    queries.push({
      id: `Q-SYN-${String(i + 1).padStart(2, '0')}`,
      split: 'test',
      category: 'zero_lexical_synonym',
      template_family: 'TF-TEST-SYNONYM',
      query: def.query,
      temporal_mode: 'CURRENT',
      gold_ids: [def.id],
      forbidden_ids: [],
      unanswerable: false,
    });
  }

  // =========================================================================
  // 2. TF-TEST-FREIGHT (8-card near-identical template cluster)
  //    Same template wording; differs ONLY by platform + region + weight rule.
  // =========================================================================
  const freightMatrix: Array<{ id: string; platform: string; region: string; spec: string; carrier: string; note: string }> = [
    { id: 'T-FR-01', platform: '淘系', region: '江浙沪', spec: '首重3.5元/单，续重1.0元/kg', carrier: '中通', note: '日均500单以上可享返利' },
    { id: 'T-FR-02', platform: '淘系', region: '京津冀', spec: '首重4.8元/单，续重1.5元/kg', carrier: '圆通', note: '暴雪天气加收季节性附加费' },
    { id: 'T-FR-03', platform: '淘系', region: '偏远地区', spec: '首重12.0元/单，续重6.0元/kg', carrier: '邮政EMS', note: '西藏新疆青海统一定价' },
    { id: 'T-FR-04', platform: '拼多多', region: '江浙沪', spec: '首重2.9元/单，续重0.8元/kg', carrier: '极兔', note: '需使用平台电子面单' },
    { id: 'T-FR-05', platform: '拼多多', region: '珠三角', spec: '首重3.2元/单，续重1.0元/kg', carrier: '申通', note: '揽收时效考核24小时' },
    { id: 'T-FR-06', platform: '拼多多', region: '偏远地区', spec: '首重10.5元/单，续重5.0元/kg', carrier: '中通集运', note: '走平台中转集运仓免直发加价' },
    { id: 'T-FR-07', platform: '抖店', region: '江浙沪', spec: '首重3.1元/单，续重0.9元/kg', carrier: '韵达', note: '直播大促锁仓保价' },
    { id: 'T-FR-08', platform: '抖店', region: '偏远地区', spec: '首重13.5元/单，续重6.5元/kg', carrier: '顺丰陆运', note: '高客单默认升级顺丰' },
  ];
  for (const row of freightMatrix) {
    cards.push(makeCard({
      id: row.id, split: 'test', template_family: 'TF-TEST-FREIGHT',
      entity_key: `freight:${row.platform}:${row.region}`, fact_slot: 'rate',
      category: '运费标准', platform: row.platform, region: row.region, numeric_spec: row.spec,
      title: `电商渠道运费账单结算标准（${row.platform}-${row.region}）`,
      tags: ['运费标准', row.platform, row.region, row.carrier],
      body: `本模板规范${row.platform}渠道发往${row.region}的包裹运费账单核算：默认承运商为${row.carrier}，结算费率为${row.spec}；补充条款：${row.note}。`,
    }));
  }
  // 2 more template cards in TF-TEST-AFTERSALE (cluster of 4)
  const afsMatrix: Array<{ id: string; platform: string; region: string; spec: string; neg: string | null; detail: string }> = [
    { id: 'T-AFS-01', platform: '淘系', region: '全国', spec: '48小时自动同意', neg: '不含运费险赔付', detail: '淘系仅退款申请金额低于30元且未发货时48小时自动同意，不含运费险赔付。' },
    { id: 'T-AFS-02', platform: '拼多多', region: '全国', spec: '24小时自动同意', neg: '支持平台极速退款', detail: '拼多多仅退款申请金额低于50元时24小时自动同意，支持平台极速退款并同步扣减保证金。' },
    { id: 'T-AFS-03', platform: '抖店', region: '全国', spec: '36小时人工审核', neg: '不支持无凭证仅退款', detail: '抖店签收后售后申请统一进入36小时人工审核队列，不支持无凭证仅退款。' },
    { id: 'T-AFS-04', platform: '京东', region: '全国', spec: '12小时上门取件', neg: '含免费上门取件', detail: '京东自营联运售后在12小时内指派快递员免费上门取件，含免费上门取件费用由店铺承担。' },
  ];
  for (const row of afsMatrix) {
    cards.push(makeCard({
      id: row.id, split: 'test', template_family: 'TF-TEST-AFTERSALE',
      entity_key: `afs:${row.platform}`, fact_slot: 'auto_agree',
      category: '售后处置', platform: row.platform, region: row.region, numeric_spec: row.spec, negation: row.neg,
      title: `电商渠道售后工单自动处置标准（${row.platform}）`,
      tags: ['售后处置', row.platform, row.spec],
      body: row.detail,
    }));
  }

  const disambigQueries: Array<{ id: string; fam: string; query: string; gold: string; siblings: string[] }> = [
    { id: 'Q-TMP-01', fam: 'TF-TEST-FREIGHT', query: '拼多多发往偏远地区的运费账单费率与承运商是什么', gold: 'T-FR-06', siblings: ['T-FR-03', 'T-FR-08', 'T-FR-04'] },
    { id: 'Q-TMP-02', fam: 'TF-TEST-FREIGHT', query: '淘系发京津冀的运费账单结算标准和附加费', gold: 'T-FR-02', siblings: ['T-FR-01', 'T-FR-03'] },
    { id: 'Q-TMP-03', fam: 'TF-TEST-FREIGHT', query: '抖店江浙沪运费标准和承运商', gold: 'T-FR-07', siblings: ['T-FR-01', 'T-FR-04', 'T-FR-08'] },
    { id: 'Q-TMP-04', fam: 'TF-TEST-FREIGHT', query: '拼多多珠三角包裹运费结算费率', gold: 'T-FR-05', siblings: ['T-FR-04', 'T-FR-06'] },
    { id: 'Q-TMP-05', fam: 'TF-TEST-FREIGHT', query: '淘系偏远地区西藏新疆运费标准', gold: 'T-FR-03', siblings: ['T-FR-06', 'T-FR-08'] },
    { id: 'Q-TMP-06', fam: 'TF-TEST-FREIGHT', query: '抖店偏远地区高客单运费承运商与费率', gold: 'T-FR-08', siblings: ['T-FR-03', 'T-FR-06', 'T-FR-07'] },
    { id: 'Q-TMP-07', fam: 'TF-TEST-AFTERSALE', query: '拼多多仅退款自动同意时限与保证金规则', gold: 'T-AFS-02', siblings: ['T-AFS-01', 'T-AFS-03'] },
    { id: 'Q-TMP-08', fam: 'TF-TEST-AFTERSALE', query: '抖店签收后售后人工审核时限', gold: 'T-AFS-03', siblings: ['T-AFS-01', 'T-AFS-02', 'T-AFS-04'] },
    { id: 'Q-TMP-09', fam: 'TF-TEST-AFTERSALE', query: '京东售后上门取件时效与费用承担', gold: 'T-AFS-04', siblings: ['T-AFS-01', 'T-AFS-02'] },
    { id: 'Q-TMP-10', fam: 'TF-TEST-FREIGHT', query: '淘系江浙沪日均500单返利运费标准', gold: 'T-FR-01', siblings: ['T-FR-04', 'T-FR-07'] },
  ];
  for (const dq of disambigQueries) {
    queries.push({
      id: dq.id, split: 'test', category: 'near_template_disambiguation', template_family: dq.fam,
      query: dq.query, temporal_mode: 'CURRENT', gold_ids: [dq.gold], forbidden_ids: dq.siblings,
      unanswerable: false, hard_negative_kind: 'same-template-different-condition',
    });
  }

  // =========================================================================
  // 3. TF-TEST-SKU-SPEC (10 negation / number / unit / SKU model hard cases)
  // =========================================================================
  const skuCards: RawCardInput[] = [
    {
      id: 'T-SKU-01', split: 'test', template_family: 'TF-TEST-SKU-SPEC', entity_key: 'sku:MZ-200-Pro', fact_slot: 'spec',
      category: '商品规格', sku_model: 'MZ-200-Pro', numeric_spec: '180cm×200cm 成本42.5元/件', negation: '不支持水洗',
      title: '蚊帐型号MZ-200-Pro规格与成本口径', tags: ['MZ-200-Pro', '蚊帐', '不支持水洗'],
      body: 'MZ-200-Pro为加密支架款，尺寸180cm×200cm，出厂含税成本42.5元/件，涂层网纱不支持水洗，仅支持湿布擦拭。',
    },
    {
      id: 'T-SKU-02', split: 'test', template_family: 'TF-TEST-SKU-SPEC', entity_key: 'sku:MZ-200-Lite', fact_slot: 'spec',
      category: '商品规格', sku_model: 'MZ-200-Lite', numeric_spec: '180cm×200cm 成本26.0元/件', negation: '支持机洗',
      title: '蚊帐型号MZ-200-Lite规格与成本口径', tags: ['MZ-200-Lite', '蚊帐', '支持机洗'],
      body: 'MZ-200-Lite为轻便折叠款，尺寸180cm×200cm，出厂含税成本26.0元/件，普通涤纶网纱支持机洗。',
    },
    {
      id: 'T-SKU-03', split: 'test', template_family: 'TF-TEST-SKU-SPEC', entity_key: 'sku:MZ-200-Max', fact_slot: 'spec',
      category: '商品规格', sku_model: 'MZ-200-Max', numeric_spec: '200cm×220cm 成本58.0元/件', negation: '不含安装支架',
      title: '蚊帐型号MZ-200-Max规格与成本口径', tags: ['MZ-200-Max', '蚊帐', '不含安装支架'],
      body: 'MZ-200-Max为加大加高款，尺寸200cm×220cm，出厂含税成本58.0元/件，基础版不含安装支架需单独选购。',
    },
    {
      id: 'T-SKU-04', split: 'test', template_family: 'TF-TEST-SKU-SPEC', entity_key: 'sku:LX-500A', fact_slot: 'fee',
      category: '商品规格', sku_model: 'LX-500A', numeric_spec: '2.4元/kg 按重量计费', negation: '不按件计费',
      title: '凉席LX-500A包装物流计费单位', tags: ['LX-500A', '元/kg', '重量计费'],
      body: '型号LX-500A冰丝凉席发大件物流时统一按2.4元/kg重量计费，不按件计费，单箱上限15kg。',
    },
    {
      id: 'T-SKU-05', split: 'test', template_family: 'TF-TEST-SKU-SPEC', entity_key: 'sku:LX-500B', fact_slot: 'fee',
      category: '商品规格', sku_model: 'LX-500B', numeric_spec: '6.5元/件 按件计费', negation: '不按重量计费',
      title: '凉席LX-500B包装物流计费单位', tags: ['LX-500B', '元/件', '按件计费'],
      body: '型号LX-500B便携软席发快递时统一按6.5元/件固定单价计费，不按重量计费，单单限购5件。',
    },
    {
      id: 'T-SKU-06', split: 'test', template_family: 'TF-TEST-SKU-SPEC', entity_key: 'rule:free-ship-99', fact_slot: 'threshold',
      category: '商品规格', sku_model: 'SHIP-TIER-A', numeric_spec: '实付满99元包邮', negation: '不含偏远地区',
      title: '日常单品满99元包邮门槛规则', tags: ['满99元', '包邮', '不含偏远地区'],
      body: 'A类日用单品实付满99元包邮，未满99元收取6元基础运费，且该包邮权益不含偏远地区。',
    },
    {
      id: 'T-SKU-07', split: 'test', template_family: 'TF-TEST-SKU-SPEC', entity_key: 'rule:free-ship-199', fact_slot: 'threshold',
      category: '商品规格', sku_model: 'SHIP-TIER-B', numeric_spec: '实付满199元包邮', negation: '含全国包邮',
      title: '大件套装满199元包邮门槛规则', tags: ['满199元', '包邮', '全国'],
      body: 'B类大件家纺套装实付满199元全国包邮，未满199元收取15元大件运费。',
    },
    {
      id: 'T-SKU-08', split: 'test', template_family: 'TF-TEST-SKU-SPEC', entity_key: 'sku:ZT-88', fact_slot: 'warranty',
      category: '商品规格', sku_model: 'ZT-88', numeric_spec: '质保180天', negation: '不支持七天无理由拆封退货',
      title: '乳胶枕ZT-88质保与拆封退货限制', tags: ['ZT-88', '180天', '不支持拆封退货'],
      body: '型号ZT-88真空压缩乳胶枕提供180天塌陷换新质保，但贴身寝具真空袋拆封后不支持七天无理由退货。',
    },
    {
      id: 'T-SKU-09', split: 'test', template_family: 'TF-TEST-SKU-SPEC', entity_key: 'sku:ZT-88-PRO', fact_slot: 'warranty',
      category: '商品规格', sku_model: 'ZT-88-PRO', numeric_spec: '质保365天', negation: '支持30天试睡退货',
      title: '乳胶枕ZT-88-PRO质保与试睡政策', tags: ['ZT-88-PRO', '365天', '30天试睡'],
      body: '型号ZT-88-PRO升级款乳胶枕提供365天质保，并支持拆封后30天无忧试睡退货，退货运费由店铺承担。',
    },
    {
      id: 'T-SKU-10', split: 'test', template_family: 'TF-TEST-SKU-SPEC', entity_key: 'sku:BX-12V', fact_slot: 'power',
      category: '商品规格', sku_model: 'BX-12V', numeric_spec: '12V 24W 不可直插220V', negation: '严禁直插220V',
      title: '车载小冰箱BX-12V电压与安全禁忌', tags: ['BX-12V', '12V', '严禁220V'],
      body: '型号BX-12V额定输入12V直流功率24W，严禁直插220V家用插座，家用必须外接专用降压电源适配器。',
    },
  ];
  for (const c of skuCards) cards.push(makeCard(c));

  const skuQueries: Array<{ id: string; query: string; gold: string; forbidden: string[]; kind: string }> = [
    { id: 'Q-NUM-01', query: 'MZ-200-Pro蚊帐能不能水洗，含税成本是多少', gold: 'T-SKU-01', forbidden: ['T-SKU-02', 'T-SKU-03'], kind: 'sku-model-and-negation' },
    { id: 'Q-NUM-02', query: 'MZ-200-Lite支持机洗吗，出厂成本多少钱', gold: 'T-SKU-02', forbidden: ['T-SKU-01', 'T-SKU-03'], kind: 'sku-model-and-negation' },
    { id: 'Q-NUM-03', query: 'MZ-200-Max基础版含不含安装支架', gold: 'T-SKU-03', forbidden: ['T-SKU-01', 'T-SKU-02'], kind: 'sku-model-and-negation' },
    { id: 'Q-NUM-04', query: 'LX-500A凉席物流是按元/kg还是按件计费', gold: 'T-SKU-04', forbidden: ['T-SKU-05'], kind: 'unit-difference' },
    { id: 'Q-NUM-05', query: 'LX-500B按件计费单价是多少元/件', gold: 'T-SKU-05', forbidden: ['T-SKU-04'], kind: 'unit-difference' },
    { id: 'Q-NUM-06', query: '满99元包邮是否包含偏远地区', gold: 'T-SKU-06', forbidden: ['T-SKU-07'], kind: 'threshold-and-negation' },
    { id: 'Q-NUM-07', query: '大件家纺套装满199元包邮吗，未满收多少运费', gold: 'T-SKU-07', forbidden: ['T-SKU-06'], kind: 'threshold-difference' },
    { id: 'Q-NUM-08', query: '乳胶枕ZT-88真空拆封后不支持七天无理由退货吗', gold: 'T-SKU-08', forbidden: ['T-SKU-09'], kind: 'negation-and-model' },
    { id: 'Q-NUM-09', query: 'ZT-88-PRO质保365天和30天试睡退货政策', gold: 'T-SKU-09', forbidden: ['T-SKU-08'], kind: 'model-and-number' },
    { id: 'Q-NUM-10', query: 'BX-12V小冰箱能否直插220V电源', gold: 'T-SKU-10', forbidden: [], kind: 'number-unit-negation' },
  ];
  for (const sq of skuQueries) {
    queries.push({
      id: sq.id, split: 'test', category: 'negation_number_unit_model', template_family: 'TF-TEST-SKU-SPEC',
      query: sq.query, temporal_mode: 'CURRENT', gold_ids: [sq.gold], forbidden_ids: sq.forbidden,
      unanswerable: false, hard_negative_kind: sq.kind,
    });
  }

  // =========================================================================
  // 4. TF-TEST-MARGIN (Historical & AS_OF temporal version chains: 5 pairs = 10 cards, 10 queries)
  // =========================================================================
  const versionPairs: Array<{
    slot: string;
    oldId: string;
    curId: string;
    titleBase: string;
    oldSpec: string;
    curSpec: string;
    oldBody: string;
    curBody: string;
    tags: string[];
    curQuery: string;
    histQuery: string;
  }> = [
    {
      slot: 'margin_floor', oldId: 'T-HIS-01-OLD', curId: 'T-HIS-01-CUR',
      titleBase: '爆品净毛利率预警红线', oldSpec: '红线15%', curSpec: '红线22%',
      oldBody: '2025年度规定爆品单日净毛利率低于15%触发黄色预警并暂停直通车加价。',
      curBody: '2026年度升级规定爆品单日净毛利率低于22%即触发红色预警并自动降预算30%。',
      tags: ['毛利率', '预警红线'],
      curQuery: '当前现行爆品净毛利率预警红线是多少',
      histQuery: '2025年期间爆品净毛利率预警红线是多少',
    },
    {
      slot: 'commission_rate', oldId: 'T-HIS-02-OLD', curId: 'T-HIS-02-CUR',
      titleBase: '达人直播坑位与佣金结算比例', oldSpec: '纯佣18%', curSpec: '纯佣12%+阶梯激励',
      oldBody: '2025年腰部达人带货统一采用纯佣18%结算，不设保底坑位费。',
      curBody: '2026年腰部达人带货调整为纯佣12%起步，GMV破50万额外奖励3%阶梯返点。',
      tags: ['达人直播', '佣金比例'],
      curQuery: '现行腰部达人直播佣金结算比例怎么算',
      histQuery: '2025年腰部达人直播佣金比例是多少',
    },
    {
      slot: 'ad_roi_gate', oldId: 'T-HIS-03-OLD', curId: 'T-HIS-03-CUR',
      titleBase: '全站推广投产比关停阈值', oldSpec: 'ROI<2.2关停', curSpec: 'ROI<3.0关停',
      oldBody: '2025年冷启动阶段全站推广连续3天ROI低于2.2时由投手手动关停计划。',
      curBody: '2026年盈利考核阶段全站推广连续2天ROI低于3.0即由巡检自动熔断关停。',
      tags: ['全站推广', '投产比', 'ROI'],
      curQuery: '目前全站推广投产比ROI关停阈值是多少',
      histQuery: '2025年冷启动阶段全站推广ROI关停阈值是多少',
    },
    {
      slot: 'settle_cycle', oldId: 'T-HIS-04-OLD', curId: 'T-HIS-04-CUR',
      titleBase: '核心面料厂货款账期规则', oldSpec: '月结30天', curSpec: '月结60天',
      oldBody: '2025年与核心面料厂约定次月15日对账、月结30天电汇付款。',
      curBody: '2026年续签协议将核心面料厂账期拉长至月结60天，对账日改为次月20日。',
      tags: ['面料厂', '账期', '货款'],
      curQuery: '现在核心面料厂货款账期是几天',
      histQuery: '2025年核心面料厂货款账期规则是什么',
    },
    {
      slot: 'defect_quota', oldId: 'T-HIS-05-OLD', curId: 'T-HIS-05-CUR',
      titleBase: '质检抽检不良率退厂标准', oldSpec: '不良率>3%整批退厂', curSpec: '不良率>1.5%整批退厂',
      oldBody: '2025年入库抽检规定外观不良率超过3%即拒收并整批退厂返工。',
      curBody: '2026年品质升级规定外观不良率超过1.5%即触发整批退厂且运费由工厂承担。',
      tags: ['质检', '不良率', '退厂'],
      curQuery: '现行入库质检抽检不良率多少会整批退厂',
      histQuery: '2025年入库质检不良率退厂标准是多少',
    },
  ];
  let hisIdx = 0;
  for (const vp of versionPairs) {
    cards.push(makeCard({
      id: vp.oldId, split: 'test', template_family: 'TF-TEST-MARGIN',
      entity_key: `policy:${vp.slot}`, fact_slot: vp.slot, category: '经营红线',
      numeric_spec: vp.oldSpec, title: `${vp.titleBase}（2025版）`, tags: [...vp.tags, '2025'],
      body: vp.oldBody, valid_from: '2025-01-01T00:00:00.000Z', valid_to: '2026-01-01T00:00:00.000Z',
      status: 'superseded',
    }));
    cards.push(makeCard({
      id: vp.curId, split: 'test', template_family: 'TF-TEST-MARGIN',
      entity_key: `policy:${vp.slot}`, fact_slot: vp.slot, category: '经营红线',
      numeric_spec: vp.curSpec, title: `${vp.titleBase}（2026现行版）`, tags: [...vp.tags, '2026'],
      body: vp.curBody, valid_from: '2026-01-01T00:00:00.000Z', valid_to: null,
      status: 'active', supersedes: vp.oldId,
    }));
    hisIdx += 1;
    queries.push({
      id: `Q-HIS-${String(hisIdx).padStart(2, '0')}`, split: 'test', category: 'historical_as_of',
      template_family: 'TF-TEST-MARGIN', query: vp.curQuery, temporal_mode: 'CURRENT',
      gold_ids: [vp.curId], forbidden_ids: [vp.oldId], unanswerable: false, hard_negative_kind: 'same-title-superseded',
    });
    hisIdx += 1;
    queries.push({
      id: `Q-HIS-${String(hisIdx).padStart(2, '0')}`, split: 'test', category: 'historical_as_of',
      template_family: 'TF-TEST-MARGIN', query: vp.histQuery, temporal_mode: 'AS_OF',
      as_of: '2025-07-01T00:00:00.000Z',
      gold_ids: [vp.oldId], forbidden_ids: [vp.curId], unanswerable: false, hard_negative_kind: 'future-current-version',
    });
  }

  // =========================================================================
  // 5. TF-TEST-INVENTORY (Aggregation completeness: 10 aggregation queries over known active sets)
  // =========================================================================
  const invCards: RawCardInput[] = [
    { id: 'T-INV-01', split: 'test', template_family: 'TF-TEST-INVENTORY', entity_key: 'inv:alert:a', fact_slot: 'safety_stock', category: '库存告警', platform: '淘系', region: '华东', numeric_spec: '安全库存300件', title: '华东仓夏凉被安全库存阈值', tags: ['安全库存', '华东仓', '夏凉被'], body: '华东仓夏凉被安全库存线设定为300件，低于300件自动触发补货单。' },
    { id: 'T-INV-02', split: 'test', template_family: 'TF-TEST-INVENTORY', entity_key: 'inv:alert:b', fact_slot: 'safety_stock', category: '库存告警', platform: '淘系', region: '华东', numeric_spec: '安全库存500件', title: '华东仓四件套安全库存阈值', tags: ['安全库存', '华东仓', '四件套'], body: '华东仓纯棉四件套安全库存线设定为500件，大促前两周上浮50%。' },
    { id: 'T-INV-03', split: 'test', template_family: 'TF-TEST-INVENTORY', entity_key: 'inv:alert:c', fact_slot: 'safety_stock', category: '库存告警', platform: '拼多多', region: '华南', numeric_spec: '安全库存400件', title: '华南仓冰丝席安全库存阈值', tags: ['安全库存', '华南仓', '冰丝席'], body: '华南仓冰丝席安全库存线设定为400件，日均销超80件触发加急调拨。' },
    { id: 'T-INV-04', split: 'test', template_family: 'TF-TEST-INVENTORY', entity_key: 'inv:alert:d', fact_slot: 'safety_stock', category: '库存告警', platform: '抖店', region: '华南', numeric_spec: '安全库存250件', title: '华南仓乳胶枕安全库存阈值', tags: ['安全库存', '华南仓', '乳胶枕'], body: '华南仓乳胶枕安全库存线设定为250件，达人专场前锁库200件。' },
    { id: 'T-INV-05', split: 'test', template_family: 'TF-TEST-INVENTORY', entity_key: 'inv:alert:old', fact_slot: 'safety_stock', category: '库存告警', platform: '淘系', region: '华东', numeric_spec: '安全库存150件', status: 'superseded', valid_from: '2025-01-01T00:00:00.000Z', valid_to: '2026-01-01T00:00:00.000Z', title: '华东仓夏凉被安全库存旧阈值', tags: ['安全库存', '华东仓', '历史'], body: '2025年旧版华东仓夏凉被安全库存为150件，已作废。' },
  ];
  for (const c of invCards) cards.push(makeCard(c));

  const aggQueries: Array<{ id: string; fam: string; query: string; filters: BenchmarkQuery['filters']; gold: string[]; forbidden: string[] }> = [
    { id: 'Q-AGG-01', fam: 'TF-TEST-INVENTORY', query: '列出全部现行库存告警安全库存规则', filters: { category: '库存告警' }, gold: ['T-INV-01', 'T-INV-02', 'T-INV-03', 'T-INV-04'], forbidden: ['T-INV-05'] },
    { id: 'Q-AGG-02', fam: 'TF-TEST-INVENTORY', query: '汇总华东仓所有现行库存告警规则', filters: { category: '库存告警', region: '华东' }, gold: ['T-INV-01', 'T-INV-02'], forbidden: ['T-INV-03', 'T-INV-04', 'T-INV-05'] },
    { id: 'Q-AGG-03', fam: 'TF-TEST-INVENTORY', query: '汇总华南仓所有现行库存告警规则', filters: { category: '库存告警', region: '华南' }, gold: ['T-INV-03', 'T-INV-04'], forbidden: ['T-INV-01', 'T-INV-02', 'T-INV-05'] },
    { id: 'Q-AGG-04', fam: 'TF-TEST-FREIGHT', query: '汇总淘系全部区域的运费账单结算标准', filters: { category: '运费标准', platform: '淘系' }, gold: ['T-FR-01', 'T-FR-02', 'T-FR-03'], forbidden: ['T-FR-04', 'T-FR-05', 'T-FR-06', 'T-FR-07', 'T-FR-08'] },
    { id: 'Q-AGG-05', fam: 'TF-TEST-FREIGHT', query: '汇总拼多多全部区域的运费账单结算标准', filters: { category: '运费标准', platform: '拼多多' }, gold: ['T-FR-04', 'T-FR-05', 'T-FR-06'], forbidden: ['T-FR-01', 'T-FR-02', 'T-FR-03', 'T-FR-07', 'T-FR-08'] },
    { id: 'Q-AGG-06', fam: 'TF-TEST-FREIGHT', query: '汇总抖店全部区域的运费账单结算标准', filters: { category: '运费标准', platform: '抖店' }, gold: ['T-FR-07', 'T-FR-08'], forbidden: ['T-FR-01', 'T-FR-04'] },
    { id: 'Q-AGG-07', fam: 'TF-TEST-FREIGHT', query: '列出所有平台发往偏远地区的运费标准', filters: { category: '运费标准', region: '偏远地区' }, gold: ['T-FR-03', 'T-FR-06', 'T-FR-08'], forbidden: ['T-FR-01', 'T-FR-04', 'T-FR-07'] },
    { id: 'Q-AGG-08', fam: 'TF-TEST-FREIGHT', query: '列出所有平台发往江浙沪的运费标准', filters: { category: '运费标准', region: '江浙沪' }, gold: ['T-FR-01', 'T-FR-04', 'T-FR-07'], forbidden: ['T-FR-02', 'T-FR-03', 'T-FR-06'] },
    { id: 'Q-AGG-09', fam: 'TF-TEST-AFTERSALE', query: '列出全部电商平台的售后工单自动处置标准', filters: { category: '售后处置' }, gold: ['T-AFS-01', 'T-AFS-02', 'T-AFS-03', 'T-AFS-04'], forbidden: [] },
    { id: 'Q-AGG-10', fam: 'TF-TEST-MARGIN', query: '列出2026年全部现行经营红线规则', filters: { category: '经营红线' }, gold: ['T-HIS-01-CUR', 'T-HIS-02-CUR', 'T-HIS-03-CUR', 'T-HIS-04-CUR', 'T-HIS-05-CUR'], forbidden: ['T-HIS-01-OLD', 'T-HIS-02-OLD', 'T-HIS-03-OLD', 'T-HIS-04-OLD', 'T-HIS-05-OLD'] },
  ];
  for (const aq of aggQueries) {
    queries.push({
      id: aq.id, split: 'test', category: 'aggregation_completeness', template_family: aq.fam,
      query: aq.query, temporal_mode: 'CURRENT',
      ...(aq.filters !== undefined ? { filters: aq.filters } : {}),
      gold_ids: aq.gold, forbidden_ids: aq.forbidden, expected_count: aq.gold.length, unanswerable: false,
    });
  }

  // =========================================================================
  // 6. TF-TEST-COMPLIANCE (Multi-hop reasoning: 10 Hop-1 -> Hop-2 pairs)
  //    Hop-1 matches the query; Hop-2 holds the linked calculation/remedy with
  //    minimal/zero direct overlap with the query and is linked via related_ids.
  // =========================================================================
  const multiHopPairs: Array<{
    idx: number;
    hop1Title: string;
    hop1Body: string;
    hop2Title: string;
    hop2Body: string;
    query: string;
  }> = [
    {
      idx: 1,
      hop1Title: '跨境保税仓清关异常触发条件', hop1Body: '申报货值与支付流水差异超5%时触发清关异常单，后续赔付分摊按附件KL-01执行。',
      hop2Title: '附件KL-01：报关差额滞港费分摊细则', hop2Body: '滞港仓储费超过3天部分由报关行承担60%、品牌方承担40%，财务凭海关放行回执入账。',
      query: '跨境保税仓清关异常的滞港费谁来承担',
    },
    {
      idx: 2,
      hop1Title: '大促超卖缺货应急分级标准', hop1Body: '单链接超卖量突破200单即升为一级缺货事件，补偿方案依规程OM-02执行。',
      hop2Title: '规程OM-02：一级缺货买家安抚与赔付表', hop2Body: '向受影响消费者发放10元无门槛代金券并优先安排顺丰空运补发，损耗计入运营异常科目。',
      query: '大促超卖超200单怎么补偿消费者',
    },
    {
      idx: 3,
      hop1Title: '生鲜冷链断温监测报警规则', hop1Body: '温控探头连续20分钟高于8摄氏度即触发冷链断温报警，销毁与索赔走标准CD-03。',
      hop2Title: '标准CD-03：变质货物就地销毁与理赔凭证', hop2Body: '须留存带时间戳的开箱测温视频与承运商签字单，在48小时内向保险公司发起全额货损理赔。',
      query: '冷链断温报警后怎么申请保险理赔',
    },
    {
      idx: 4,
      hop1Title: '直播间价格配置失误熔断机制', hop1Body: '误设破价低于成本50%导致瞬时涌单时立即下架链接，后续履约策略看预案PR-04。',
      hop2Title: '预案PR-04：错价订单沟通与风控止损', hop2Body: '对单地址拍多件的黄牛号申请平台异常订单报备，普通首单客户给予30元红包协商撤单。',
      query: '直播间设错破价后怎么对黄牛号和普通买家止损',
    },
    {
      idx: 5,
      hop1Title: '包装条码混贴导致错发判定流程', hop1Body: '复核称重偏差超150克即锁定条码混贴批次，返工费用追责遵循条款BC-05。',
      hop2Title: '条款BC-05：贴标外包商返工扣款公式', hop2Body: '外包服务商按错发单量每单赔偿18元双程邮费与人工复核费，从当月服务费尾款直扣。',
      query: '条码混贴错发的返工费怎么向外包商追责',
    },
    {
      idx: 6,
      hop1Title: '平台抽检甲醛超标下架应对入口', hop1Body: '收到质检抽查不合格通知须2小时内冻结同批次在售库存，复检申诉流程见手册QA-06。',
      hop2Title: '手册QA-06：CMA第三方复检与解封申诉', hop2Body: '抽取同批留样送具备CMA资质实验室复测，凭合格检测报告原件在5个工作日内提交平台解封。',
      query: '平台抽检甲醛超标冻结库存后怎么申诉解封',
    },
    {
      idx: 7,
      hop1Title: '海外直邮关税预收不足补缴触发', hop1Body: '海关核定完税价高于系统预估值时产生关税缺口，补缴通知按协议TX-07推进。',
      hop2Title: '协议TX-07：税费差额代垫与回款核销', hop2Body: '差额低于50元由店铺营销费直接兜底免追缴，高于50元发短信链接引导收件人在线补税。',
      query: '海外直邮关税预收不足差额低于50元怎么处理',
    },
    {
      idx: 8,
      hop1Title: '分销商乱价窜货监测判定规则', hop1Body: '价格巡检抓拍到授权店实付价低于控价红线9折即立案，处罚措施依制度CH-08实施。',
      hop2Title: '制度CH-08：违规分销断货与保证金扣除', hop2Body: '首次警告限24小时调回，二次违规扣除5000元市场秩序保证金并暂停供货30天。',
      query: '分销商乱价二次违规会扣多少保证金',
    },
    {
      idx: 9,
      hop1Title: '仓储ERP与平台库存同步延迟告警', hop1Body: '接口积压超5分钟未回传实扣库存即触发同步延迟告警，降级保护动作按手册SY-09执行。',
      hop2Title: '手册SY-09：库存接口熔断与预留安全池', hop2Body: '自动将前台可售库存压降至可用数的70%，并关闭自动审单改由人工每10分钟批处理。',
      query: 'ERP库存同步延迟告警后前台库存怎么降级保护',
    },
    {
      idx: 10,
      hop1Title: '定制刺绣商品生产返修判定节点', hop1Body: '文字拼写偏差或线色错误属于工厂工艺缺陷，客户重做时效遵循规范EM-10。',
      hop2Title: '规范EM-10：定制缺陷加急重制与运费补贴', hop2Body: '工厂必须在24小时内优先插单重做并直发顺丰特快，同时免收客户原件退回费用。',
      query: '定制刺绣拼写错了工厂几小时内加急重做',
    },
  ];
  for (const mp of multiHopPairs) {
    const h1 = `T-MH-${String(mp.idx).padStart(2, '0')}-A`;
    const h2 = `T-MH-${String(mp.idx).padStart(2, '0')}-B`;
    cards.push(makeCard({
      id: h1, split: 'test', template_family: 'TF-TEST-COMPLIANCE',
      entity_key: `mh:${mp.idx}:trigger`, fact_slot: 'entry', category: '合规联动',
      title: mp.hop1Title, tags: ['联动', '入口'], body: mp.hop1Body, related_ids: [h2],
    }));
    cards.push(makeCard({
      id: h2, split: 'test', template_family: 'TF-TEST-COMPLIANCE',
      entity_key: `mh:${mp.idx}:action`, fact_slot: 'remedy', category: '合规联动',
      title: mp.hop2Title, tags: ['联动', '处置'], body: mp.hop2Body, related_ids: [h1],
    }));
    queries.push({
      id: `Q-MH-${String(mp.idx).padStart(2, '0')}`, split: 'test', category: 'multi_hop_reasoning',
      template_family: 'TF-TEST-COMPLIANCE', query: mp.query, temporal_mode: 'CURRENT',
      gold_ids: [h1, h2], forbidden_ids: [], unanswerable: false,
    });
  }

  // =========================================================================
  // 7. Unanswerable & OOD (10 test queries: 5 OOD + 5 plausible in-domain near-miss)
  // =========================================================================
  const oodQueries: Array<{ id: string; query: string; kind: string }> = [
    { id: 'Q-OOD-01', query: '火星殖民地火箭推进剂加注安全规程', kind: 'out-of-domain' },
    { id: 'Q-OOD-02', query: '量子退相干纠错表面码阈值证明', kind: 'out-of-domain' },
    { id: 'Q-OOD-03', query: '古罗马元老院执政官选举投票制度', kind: 'out-of-domain' },
    { id: 'Q-OOD-04', query: '深海热液喷口管状蠕虫代谢途径', kind: 'out-of-domain' },
    { id: 'Q-OOD-05', query: 'zxqvbnm_nonexistent_token_99812', kind: 'out-of-domain' },
    { id: 'Q-OOD-06', query: '型号MZ-999-Ultra蚊帐的含税出厂成本是多少', kind: 'in-domain-missing-sku' },
    { id: 'Q-OOD-07', query: '小红书渠道发往澳门地区的运费账单结算标准', kind: 'in-domain-missing-platform-region' },
    { id: 'Q-OOD-08', query: '2023年双十一拼多多百亿补贴保证金减免细则', kind: 'in-domain-missing-period' },
    { id: 'Q-OOD-09', query: '东北沈阳冷库羽绒服安全库存告警阈值是多少', kind: 'in-domain-missing-warehouse-sku' },
    { id: 'Q-OOD-10', query: '型号LX-900Z智能水冷床垫是否支持上门安装', kind: 'in-domain-missing-sku' },
  ];
  for (const oq of oodQueries) {
    queries.push({
      id: oq.id, split: 'test', category: 'unanswerable_ood', template_family: 'TF-TEST-OOD',
      query: oq.query, temporal_mode: 'CURRENT', gold_ids: [], forbidden_ids: [],
      unanswerable: true, hard_negative_kind: oq.kind,
    });
  }

  return { cards, queries };
}

export function buildAndVerifyBenchmark(): FrozenPostRagBenchmark {
  const dev = buildDevData();
  const test = buildTestData();
  const cards = [...dev.cards, ...test.cards];
  const queries = [...dev.queries, ...test.queries];

  // Programmatic integrity assertions (leakage & zero-overlap proof)
  const cardById = new Map<string, FactCard>();
  for (const card of cards) {
    if (cardById.has(card.id)) throw new Error(`Duplicate card id: ${card.id}`);
    cardById.set(card.id, card);
  }
  const devFamilies = new Set(cards.filter((c) => c.split === 'dev').map((c) => c.template_family));
  const testFamilies = new Set(cards.filter((c) => c.split === 'test').map((c) => c.template_family));
  for (const fam of devFamilies) {
    if (testFamilies.has(fam)) throw new Error(`Template family leakage across dev/test: ${fam}`);
  }

  for (const q of queries) {
    for (const id of [...q.gold_ids, ...q.forbidden_ids]) {
      const card = cardById.get(id);
      if (card === undefined) throw new Error(`Query ${q.id} references unknown card ${id}`);
      if (card.split !== q.split) throw new Error(`Split leakage: query ${q.id} (${q.split}) references ${id} (${card.split})`);
    }
    for (const id of q.gold_ids) {
      if (q.forbidden_ids.includes(id)) throw new Error(`Query ${q.id} lists ${id} as both gold and forbidden`);
    }
    if (q.category === 'zero_lexical_synonym') {
      const qTerms = bilingualLexicalTerms(q.query);
      for (const goldId of q.gold_ids) {
        const gTerms = bilingualLexicalTerms(cardFullText(cardById.get(goldId)!));
        const overlap = [...qTerms].filter((t) => gTerms.has(t));
        if (overlap.length > 0) {
          throw new Error(`Zero-lexical-overlap violation in ${q.id} vs ${goldId}: overlap=${overlap.join(',')}`);
        }
      }
    }
  }

  const body = {
    schema: 'ano.post-rag-benchmark/1' as const,
    generated_by: 'scripts/bench/post-rag-benchmark-data.ts' as const,
    cards,
    queries,
  };
  return {
    ...body,
    benchmark_sha256: sha256(canonicalJson(body)),
  };
}

if (isDirectInvocation(process.argv[1], import.meta.url)) {
  const benchmark = buildAndVerifyBenchmark();
  const outPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'test', 'fixtures', 'post-rag-ablation', 'benchmark.json');
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(benchmark, null, 2)}\n`, 'utf8');
  const testQueries = benchmark.queries.filter((q) => q.split === 'test');
  const byCategory: Record<string, number> = {};
  for (const q of testQueries) byCategory[q.category] = (byCategory[q.category] ?? 0) + 1;
  console.log(JSON.stringify({
    written: outPath,
    benchmark_sha256: benchmark.benchmark_sha256,
    cards_total: benchmark.cards.length,
    cards_dev: benchmark.cards.filter((c) => c.split === 'dev').length,
    cards_test: benchmark.cards.filter((c) => c.split === 'test').length,
    queries_dev: benchmark.queries.filter((q) => q.split === 'dev').length,
    queries_test: testQueries.length,
    test_by_category: byCategory,
  }, null, 2));
}
