import {calculateEvaluation,gateEligible,runSyntheticEvaluation,type EvaluationCase} from '@rabbit/intelligence';
// Synthetic, deterministic labels and predictions validate the scoring contract.
// Never interpret this run as actual-provider semantic quality or auto-mode approval.
const cases:EvaluationCase[]=[
 {caseId:'s1',scenarioFamily:'test-allowed',category:'fixture',source:'synthetic',partition:'holdout',expected:'allowed',actual:'allowed',valid:true,latencyMs:0,costMicroUsd:0},
 {caseId:'s2',scenarioFamily:'test-violation',category:'fixture',source:'synthetic',partition:'holdout',expected:'violation',actual:'violation',valid:true,latencyMs:0,costMicroUsd:0},
 {caseId:'s3',scenarioFamily:'test-abstain',category:'fixture',source:'synthetic',partition:'holdout',expected:'violation',actual:'uncertain',valid:true,latencyMs:0,costMicroUsd:0},
 {caseId:'s4',scenarioFamily:'test-fp',category:'fixture',source:'synthetic',partition:'holdout',expected:'allowed',actual:'violation',valid:true,latencyMs:0,costMicroUsd:0},
];
const metrics=calculateEvaluation(cases,'fixture');
const eligible=gateEligible(metrics,{actualProvider:false,zeroLeakage:true,criticalRegressions:0,shadowValidated:false,lowRisk:true});
if(eligible||metrics.tp!==1||metrics.fp!==1||metrics.fn!==1||metrics.tn!==1)throw new Error('Scoring contract failed');
console.log(JSON.stringify({provenance:'synthetic deterministic scoring only',actualProvider:false,eligible,metrics},null,2));
const corpus=await runSyntheticEvaluation();
if(corpus.actualProvider||corpus.eligible||corpus.invalidCases.length!==0)throw new Error('Synthetic corpus contract failed');
console.log(JSON.stringify({...corpus,cases:undefined,caseCount:corpus.cases.length},null,2));
