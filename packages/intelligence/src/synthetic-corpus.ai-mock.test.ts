import { describe,expect,it } from 'vitest';
import { runSyntheticEvaluation,syntheticModerationCorpus,syntheticDatasetVersion } from './index.js';
describe('R8 synthetic evaluation corpus, offline contract runner',()=>{
  it('runs >100 independently written fictional scenarios through validated mock gateway, separates holdout and never authorizes semantic auto',async()=>{
    expect(syntheticModerationCorpus.length).toBeGreaterThanOrEqual(100);
    const tune=new Set(syntheticModerationCorpus.filter(f=>f.partition==='tune').map(f=>f.scenarioFamily));
    expect(syntheticModerationCorpus.filter(f=>f.partition==='holdout').every(f=>!tune.has(f.scenarioFamily))).toBe(true);
    const report=await runSyntheticEvaluation();
    expect(report).toMatchObject({provenance:'synthetic_mock_contract',actualProvider:false,eligible:false,datasetVersion:syntheticDatasetVersion});
    expect(report.providerCalls).toBe(syntheticModerationCorpus.length);
    expect(report.invalidCases).toEqual([]);
    expect(report.cases.length).toBe(syntheticModerationCorpus.length);
    expect(report.metrics.personal_insult?.positives).toBe(20);
    expect(report.metrics.personal_insult?.negatives).toBe(20);
    expect(report.localGate.positiveCases).toBeGreaterThan(0);
    expect(report.localGate.positiveFlagged).toBeLessThanOrEqual(report.localGate.positiveCases);
  },20_000);
  it('records invalid or wrong mock output rather than fabricating passing accuracy',async()=>{
    const fixture=syntheticModerationCorpus.find(f=>f.partition==='holdout'&&f.expected==='violation')!;
    const report=await runSyntheticEvaluation({fixtures:[fixture],mutateMock:(_f,o)=>({...o,decisions:[{...o.decisions[0],message_id:'invented'}]})});
    expect(report.invalidCases).toEqual([fixture.caseId]);
    expect(report.metrics[fixture.category]?.recall).toBe(0);
    expect(report.eligible).toBe(false);
  });
});
