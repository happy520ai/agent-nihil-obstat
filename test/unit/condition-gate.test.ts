import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  evaluateConditionConflicts,
  extractExplicitChannels,
  extractExplicitModelCodes,
  extractExplicitRegions,
  filterByConditionGate,
  type ConditionGateCandidate,
  type ConditionGateVocabulary,
} from '../../src/memory/condition-gate.ts';

const VOCAB: ConditionGateVocabulary = {
  knownPlatforms: ['淘系', '拼多多', '抖店', '京东'],
  knownRegions: ['江浙沪', '京津冀', '珠三角', '偏远地区'],
};

describe('C0 deterministic condition-conflict gate', () => {
  it('extracts normalized alphanumeric SKU/model codes without duplicates', () => {
    assert.deepEqual(
      extractExplicitModelCodes('对比 mz-200-pro 和 MZ-200-Pro 与 LX-500A 以及 BX-12V'),
      ['MZ-200-PRO', 'LX-500A', 'BX-12V'],
    );
    assert.deepEqual(extractExplicitModelCodes('普通中文查询没有型号'), []);
  });

  it('extracts explicit known channels, leading unknown channels, and known regions', () => {
    assert.deepEqual(extractExplicitChannels('拼多多发往偏远地区的运费标准', VOCAB.knownPlatforms), ['拼多多']);
    assert.deepEqual(extractExplicitChannels('小红书渠道发往澳门地区的运费标准', VOCAB.knownPlatforms), ['小红书']);
    assert.deepEqual(extractExplicitChannels('电商渠道运费标准总览', VOCAB.knownPlatforms), []);
    assert.deepEqual(extractExplicitRegions('淘系发往京津冀与江浙沪的运费', VOCAB.knownRegions), ['江浙沪', '京津冀']);
  });

  it('rejects explicit model/SKU mismatches and accepts exact matches', () => {
    const pro: ConditionGateCandidate = {
      id: 'C-PRO',
      skuModel: 'MZ-200-Pro',
      text: 'MZ-200-Pro 加密支架款成本42.5元/件，不支持水洗。',
      platform: '全渠道',
      region: '全国',
    };
    const lite: ConditionGateCandidate = {
      id: 'C-LITE',
      skuModel: 'MZ-200-Lite',
      text: 'MZ-200-Lite 轻便款成本26.0元/件，支持机洗。',
      platform: '全渠道',
      region: '全国',
    };
    assert.equal(evaluateConditionConflicts('MZ-200-Pro能不能水洗', pro, VOCAB).conflict, false);
    const mismatch = evaluateConditionConflicts('MZ-200-Pro能不能水洗', lite, VOCAB);
    assert.equal(mismatch.conflict, true);
    assert.deepEqual(mismatch.reasons, ['explicit-model-mismatch:MZ-200-PRO']);
    // Missing SKU OOD rejects every card that lacks that SKU (including cards with undefined skuModel)
    const missing = evaluateConditionConflicts('型号MZ-999-Ultra成本是多少', pro, VOCAB);
    assert.equal(missing.conflict, true);
    assert.deepEqual(missing.reasons, ['explicit-model-mismatch:MZ-999-ULTRA']);
    const withoutSkuField: ConditionGateCandidate = { id: 'NO-SKU', text: '仅正文里提到 MZ-200-Pro 规格' };
    assert.equal(evaluateConditionConflicts('MZ-200-Pro参数', withoutSkuField, VOCAB).conflict, false);
  });

  it('rejects platform and region conflicts while preserving universal cards', () => {
    const pddRemote: ConditionGateCandidate = { id: 'FR-PDD-REM', text: '拼多多偏远地区', platform: '拼多多', region: '偏远地区' };
    const tbRemote: ConditionGateCandidate = { id: 'FR-TB-REM', text: '淘系偏远地区', platform: '淘系', region: '偏远地区' };
    const pddEast: ConditionGateCandidate = { id: 'FR-PDD-EAST', text: '拼多多江浙沪', platform: '拼多多', region: '江浙沪' };
    const universal: ConditionGateCandidate = { id: 'GEN', text: '通用运费说明', platform: '全渠道', region: '全国' };
    const noFacets: ConditionGateCandidate = { id: 'PLAIN', text: '无平台地区字段说明' };

    assert.equal(evaluateConditionConflicts('拼多多发往偏远地区运费', pddRemote, VOCAB).conflict, false);
    assert.equal(evaluateConditionConflicts('拼多多发往偏远地区运费', universal, VOCAB).conflict, false);
    assert.equal(evaluateConditionConflicts('拼多多发往偏远地区运费', noFacets, VOCAB).conflict, false);

    const platErr = evaluateConditionConflicts('拼多多发往偏远地区运费', tbRemote, VOCAB);
    assert.equal(platErr.conflict, true);
    assert.match(platErr.reasons[0]!, /^platform-conflict:/);

    const regErr = evaluateConditionConflicts('拼多多发往偏远地区运费', pddEast, VOCAB);
    assert.equal(regErr.conflict, true);
    assert.match(regErr.reasons[0]!, /^region-conflict:/);

    // Unknown leading channel ("小红书渠道") conflicts with any specific platform card
    const oodCh = evaluateConditionConflicts('小红书渠道发往澳门运费', pddRemote, VOCAB);
    assert.equal(oodCh.conflict, true);
    assert.match(oodCh.reasons[0]!, /^platform-conflict:小红书!=拼多多$/);

    // Custom universal vocabulary override
    const custom = evaluateConditionConflicts('拼多多发往偏远地区', { id: 'U', text: 'x', platform: 'global', region: 'worldwide' }, {
      ...VOCAB,
      universalPlatforms: ['global'],
      universalRegions: ['worldwide'],
    });
    assert.equal(custom.conflict, false);
  });

  it('filterByConditionGate preserves surviving order and reports structured rejections', () => {
    const items = [
      { id: '1', text: '淘系江浙沪', platform: '淘系', region: '江浙沪' },
      { id: '2', text: '拼多多江浙沪', platform: '拼多多', region: '江浙沪' },
      { id: '3', text: '拼多多偏远地区', platform: '拼多多', region: '偏远地区' },
      { id: '4', text: '通用说明', platform: '全渠道', region: '全国' },
    ];
    const report = filterByConditionGate('拼多多江浙沪运费', items, (item) => item, VOCAB);
    assert.deepEqual(report.eligible.map((item) => item.id), ['2', '4']);
    assert.deepEqual(report.rejected.map((item) => item.id), ['1', '3']);
    assert.ok(report.rejected[0]!.reasons.some((r) => r.startsWith('platform-conflict:')));
    assert.ok(report.rejected[1]!.reasons.some((r) => r.startsWith('region-conflict:')));
  });
});
