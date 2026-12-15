import {describe,expect,it} from 'vitest';
import {snowflakeSchema,nonnegativeDecimalSchema,parseNonnegative,guildSettingsSchema,developmentGuildSettings,idempotencyKeySchema,AppError,ok} from './index';
describe('shared contracts',()=>{
 it('keeps Discord snowflakes and bigint amounts exact',()=>{expect(snowflakeSchema.parse('18446744073709551615')).toBe('18446744073709551615');expect(snowflakeSchema.safeParse('18446744073709551616').success).toBe(false);expect(snowflakeSchema.safeParse(123).success).toBe(false);expect(parseNonnegative('9007199254740993')).toBe(9007199254740993n);expect(nonnegativeDecimalSchema.safeParse('-1').success).toBe(false);});
 it('defaults to no feature scope and explicit consent',()=>{const s=developmentGuildSettings();expect(s.features.chat).toBe(false);expect(s.features.moderation).toBe('off');expect(s.channels.xpEnabled).toEqual([]);expect(s.privacy.requireExplicitOptIn).toBe(true);expect(guildSettingsSchema.safeParse({...s,timezone:'invalid'}).success).toBe(false);});
 it('bounds untrusted request keys and returns stable envelopes',()=>{expect(idempotencyKeySchema.safeParse('a'.repeat(129)).success).toBe(false);expect(new AppError('CONFLICT','Conflict').statusCode).toBe(409);expect(ok({balance:'10'},'request')).toEqual({data:{balance:'10'},meta:{requestId:'request'}});});
});
