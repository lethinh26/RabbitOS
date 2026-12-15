import {describe,expect,it} from 'vitest';
import {levelProgress,localDate} from './index';

describe('Level arithmetic and local dates',()=>{
  it('A-LEVEL-02/03 carries XP across multiple thresholds exactly',()=>{
    expect(levelProgress(1,95n,5n,100)).toEqual({level:2,xp:0n});
    expect(levelProgress(1,95n,510n,100)).toEqual({level:4,xp:5n});
    expect(levelProgress(4,5n,-5n,100)).toEqual({level:4,xp:0n});
    expect(levelProgress(4,0n,-1n,100)).toEqual({level:3,xp:299n});
    expect(()=>levelProgress(1,0n,-1n,100)).toThrow();
    expect(()=>levelProgress(2147483647,0n,9223372036854775807n,1)).toThrow();
  });
  it('A-COIN-01 distinguishes guild-local calendar days at midnight',()=>{
    expect(localDate(new Date('2026-01-01T16:59:59Z'),'Asia/Ho_Chi_Minh')).toBe('2026-01-01');
    expect(localDate(new Date('2026-01-01T17:00:00Z'),'Asia/Ho_Chi_Minh')).toBe('2026-01-02');
  });
});
