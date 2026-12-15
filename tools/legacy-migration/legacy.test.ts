import {describe,it,expect} from 'vitest';
import {validateLegacy} from './index';
const guild='100000000000000001';
const fixture={synthetic:true,guildId:guild,sourceNamespace:'fixture',snapshotAt:'2026-01-01T00:00:00Z',timezone:'UTC',members:[{sourceId:'a',userId:'100000000000000002',level:2,xp:'5',balance:'150',pingOnLevelUp:'No'}]};
describe('legacy synthetic manifest',()=>{it('normalizes explicit bool and preserves exact bigint',()=>{const r=validateLegacy(fixture,guild);expect(r.accepted[0]?.pingOnLevelUp).toBe(false);expect(r.summary.coin).toBe('150');});it('quarantines duplicate and invalid rows',()=>{const r=validateLegacy({...fixture,members:[...fixture.members,...fixture.members,{...fixture.members[0],sourceId:'bad',userId:'100000000000000003',balance:'-1'}]},guild);expect(r.quarantine).toHaveLength(3);expect(r.accepted).toHaveLength(0);});it('blocks non-synthetic or cross-guild manifest',()=>{expect(()=>validateLegacy({...fixture,synthetic:false},guild)).toThrow();expect(()=>validateLegacy(fixture,'100000000000000009')).toThrow();});});

describe('A-MIG-01 legacy quarantine and provenance',()=>{
  const member=fixture.members[0]!;
  const arrays={count:2,sourceIds:['w2','w1'],reasons:['Synthetic warning two','Synthetic warning one'],
    actorIds:['100000000000000003','100000000000000003'],timestamps:['2025-01-01T07:00:00+07:00','2025-01-02T00:00:00Z'],
    active:['No','true'],proofs:[null,null]};
  const historical={sourceId:'j1',actorId:'100000000000000003',reason:'Synthetic historical jail',
    startsAt:'2025-02-01T00:00:00Z',releasedAt:'2025-02-01T00:05:00Z',status:'released'};
  it('aligns parallel arrays, normalizes explicit offsets and sorts stable warning identities',()=>{
    const r=validateLegacy({...fixture,members:[{...member,warnings:arrays,jails:[historical]}]},guild);
    expect(r.quarantine).toEqual([]);
    expect(r.accepted[0]?.warnings.map(w=>[w.sourceId,w.active,w.createdAt])).toEqual([
      ['w1',true,'2025-01-02T00:00:00.000Z'],['w2',false,'2025-01-01T00:00:00.000Z'],
    ]);
    expect(r.summary).toMatchObject({unknownLifetime:1,openingEntries:1,warnings:2,activeWarnings:1,historicalJails:1});
  });
  it('quarantines mismatched arrays, malformed dates/decimal/snowflakes, unknown booleans and external proofs',()=>{
    const bad=[
      {warnings:{...arrays,reasons:['one']}},
      {warnings:{...arrays,timestamps:['2025-02-30T00:00:00Z','2025-01-01T00:00:00Z']}},
      {warnings:{...arrays,timestamps:['2025-01-01 00:00:00','2025-01-01T00:00:00Z']}},
      {warnings:{...arrays,proofs:['unapproved-reference',null]}},
      {warnings:{...arrays,sourceIds:['w1','w1']}},
      {balance:'not-a-number'},{userId:'bad'},{pingOnLevelUp:'maybe'},
      {jails:[{...historical,releasedAt:'2024-01-01T00:00:00Z'}]},
    ];
    for(const invalid of bad){
      const r=validateLegacy({...fixture,members:[{...member,...invalid}]},guild);
      expect(r.accepted).toHaveLength(0);
      expect(r.quarantine).toHaveLength(1);
    }
  });
  it('blocks active jail and future records until owner verifies state; zero wallet gets no opening entry',()=>{
    const active=validateLegacy({...fixture,members:[{...member,jails:[{...historical,status:'active',releasedAt:null}]}]},guild);
    expect(active.quarantine[0]?.reason).toContain('owner approval');
    const future=validateLegacy({...fixture,members:[{...member,warnings:{...arrays,timestamps:['2027-01-01T00:00:00Z','2025-01-01T00:00:00Z']}}]},guild);
    expect(future.quarantine[0]?.reason).toContain('outside snapshot');
    const zero=validateLegacy({...fixture,members:[{...member,balance:'0',lifetimeProvenance:'reconstructed'}]},guild);
    expect(zero.summary).toMatchObject({openingEntries:0,unknownLifetime:0,coin:'0'});
  });
});
