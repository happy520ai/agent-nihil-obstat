import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { extractExplicitEntities } from '../../scripts/bench/post-rag-c0-ablation.ts';

describe('C0 entity warehouse mentions', () => {
  const knownPlatforms = ['淘系', '拼多多', '抖店'];
  const knownRegions = ['江浙沪', '京津冀', '珠三角', '偏远地区'];

  it('does not interpret generic compound terms as named warehouse constraints', () => {
    assert.deepEqual(extractExplicitEntities('卖不动的压仓货如何降价处理', knownPlatforms, knownRegions).warehouses, []);
    assert.deepEqual(extractExplicitEntities('跨境保税仓清关异常的滞港费谁来承担', knownPlatforms, knownRegions).warehouses, []);
  });

  it('preserves explicitly named regional warehouse and cold-storage constraints', () => {
    assert.deepEqual(extractExplicitEntities('汇总华东仓所有现行库存告警规则', knownPlatforms, knownRegions).warehouses, ['华东仓']);
    assert.deepEqual(extractExplicitEntities('汇总华南仓所有现行库存告警规则', knownPlatforms, knownRegions).warehouses, ['华南仓']);
    assert.deepEqual(extractExplicitEntities('东北沈阳冷库羽绒服安全库存告警阈值是多少', knownPlatforms, knownRegions).warehouses, ['东北沈阳冷库']);
  });

  it('keeps literal frozen false-positive compounds out of warehouse matching', () => {
    const synonym = '卖不动的压仓货如何降价处理';
    const linkedFee = '跨境保税仓清关异常的滞港费谁来承担';
    assert.deepEqual(extractExplicitEntities(synonym, knownPlatforms, knownRegions).warehouses, []);
    assert.deepEqual(extractExplicitEntities(linkedFee, knownPlatforms, knownRegions).warehouses, []);
  });
});
