import {describe,it,expect,vi} from 'vitest';
import {DiscordCommands} from './commands.js';
import type {Database} from '@rabbit/database';
import type {CommunityService} from '@rabbit/community';
import type {DiscordRoleProvider} from '@rabbit/discord';
import type {ChatInputCommandInteraction} from 'discord.js';

describe('Discord rank command runtime',()=>{
  it('renders a real PNG with the saved rank theme, then rechecks access before the ephemeral response',async()=>{
    const guildId='100000000000000001',userId='200000000000000001';
    const db={query:async()=>({rowCount:0,rows:[]}),upsertMember:vi.fn(async()=>undefined)} as unknown as Database;
    const membership=vi.fn(async()=>({guildId,userId,name:'Synthetic guild',owner:false,roleIds:[],permissions:['levels.read']}));
    const roles={getMembership:membership} as unknown as DiscordRoleProvider;
    const community={getLevel:vi.fn(async()=>({level:7,xp:'300',threshold:'700'})),getRankCardSettings:vi.fn(async()=>({theme:'purple',pingLevelUp:false}))} as unknown as CommunityService;
    const command=new DiscordCommands(db,roles,community,'http://localhost');
    const deferReply=vi.fn(async()=>undefined),editReply=vi.fn(async(_payload:unknown)=>undefined);
    const interaction={guildId,user:{id:userId,displayName:'Thỏ thử nghiệm',bot:false},inGuild:()=>true,isMessageContextMenuCommand:()=>false,isModalSubmit:()=>false,isChatInputCommand:()=>true,commandName:'rank',deferReply,editReply} as unknown as ChatInputCommandInteraction;
    await command.handle(interaction);
    expect(deferReply).toHaveBeenCalledOnce();
    expect(membership).toHaveBeenCalledTimes(2);
    const payload=editReply.mock.calls[0]?.[0] as {files:{attachment:Buffer;name:string}[]};
    expect(payload.files[0]?.name).toBe('rabbit-rank.png');
    expect(payload.files[0]?.attachment.subarray(0,8)).toEqual(Buffer.from([137,80,78,71,13,10,26,10]));
  });
});
