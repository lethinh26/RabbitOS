import sharp from 'sharp';
import {z} from 'zod';
import {AppError,nonnegativeDecimalSchema} from '@rabbit/contracts';
const themes={rose:{bg:'#FFF1F3',accent:'#B83D58',ink:'#292326'},blue:{bg:'#EEF5FC',accent:'#245C91',ink:'#142D49'},purple:{bg:'#F4EEFF',accent:'#704BA2',ink:'#30234A'},dark:{bg:'#25212B',accent:'#F0A0B3',ink:'#FFFFFF'}} as const;
export const rankThresholds=[{level:5,title:'Thỏ Đá'},{level:10,title:'Thỏ Than'},{level:20,title:'Thỏ Đồng'},{level:30,title:'Thỏ Sắt'},{level:40,title:'Thỏ Vàng'},{level:50,title:'Thỏ Kim Cương'},{level:60,title:'Thỏ Ruby'},{level:70,title:'Thỏ Ngọc Lục Bảo'},{level:80,title:'Thỏ Netherite'},{level:90,title:'Thỏ Enchanted Netherite'}] as const;
export const rankCardSchema=z.object({displayName:z.string().min(1).max(200),level:z.number().int().positive().max(2147483647),xp:nonnegativeDecimalSchema,threshold:nonnegativeDecimalSchema,theme:z.enum(['rose','blue','purple','dark']).default('rose')}).strict();
export type RankCardInput=z.input<typeof rankCardSchema>;
function escapeXml(value:string){return value.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]!));}
function trimName(value:string,max:number){const parts=[...new Intl.Segmenter('vi',{granularity:'grapheme'}).segment(value.normalize('NFC').replace(/[\p{Cc}\p{Cf}]/gu,''))].map(p=>p.segment);return parts.length>max?parts.slice(0,max-1).join('')+'…':parts.join('');}
export function xpProgress(xp:bigint,threshold:bigint){if(threshold<=0n)throw new AppError('VALIDATION','Invalid XP threshold');return Number((xp<0n?0n:xp>threshold?threshold:xp)*10000n/threshold)/10000;}
let busy=false;
export async function renderRankCard(input:RankCardInput,avatar?:Buffer):Promise<Buffer>{
  if(busy)throw new AppError('RATE_LIMITED','Rank card rendering busy',2);
  busy=true;
  try{
    const data=rankCardSchema.parse(input);const ratio=xpProgress(BigInt(data.xp),BigInt(data.threshold));const t=themes[data.theme];
    const name=escapeXml(trimName(data.displayName,30));const rank=rankThresholds.filter(x=>x.level<=data.level).at(-1)?.title??'Thỏ Mới';
    const next=rankThresholds.find(x=>x.level>data.level);
    let avatarTag='<circle cx="130" cy="180" r="75" fill="'+t.accent+'" opacity=".2"/><text x="130" y="194" text-anchor="middle" font-size="42" font-weight="700" fill="'+t.accent+'">'+escapeXml(trimName(data.displayName,2).slice(0,2))+'</text>';
    if(avatar){
      if(avatar.length>8*1024*1024)throw new AppError('VALIDATION','Avatar too large');
      const probe=sharp(avatar,{limitInputPixels:1024*1024,failOn:'error'});
      const meta=await probe.metadata();
      if(!meta.width||!meta.height||!['png','jpeg','webp'].includes(meta.format??'')||meta.width>1024||meta.height>1024)throw new AppError('VALIDATION','Unsupported avatar');
      const png=await probe.resize(150,150,{fit:'cover'}).png().toBuffer();
      avatarTag='<defs><clipPath id="avatar"><circle cx="130" cy="180" r="75"/></clipPath></defs><image x="55" y="105" width="150" height="150" clip-path="url(#avatar)" href="data:image/png;base64,'+png.toString('base64')+'"/>';
    }
    const svg='<svg xmlns="http://www.w3.org/2000/svg" width="960" height="360" viewBox="0 0 960 360"><rect width="960" height="360" rx="24" fill="'+t.bg+'"/><g font-family="Noto Sans,Arial,sans-serif">'+avatarTag+'<text x="245" y="75" font-size="20" font-weight="600" fill="'+t.accent+'">RABBIT AI · RANK</text><text x="245" y="125" font-size="32" font-weight="700" fill="'+t.ink+'">'+name+'</text><text x="245" y="168" font-size="24" fill="'+t.ink+'">Level '+data.level+' · '+escapeXml(rank)+'</text><rect x="245" y="205" width="645" height="20" rx="10" fill="'+t.accent+'" opacity=".16"/><rect x="245" y="205" width="'+Math.round(645*ratio)+'" height="20" rx="10" fill="'+t.accent+'"/><text x="245" y="258" font-size="21" fill="'+t.ink+'">'+escapeXml(data.xp)+' / '+escapeXml(data.threshold)+' XP</text><text x="245" y="305" font-size="18" fill="'+t.ink+'">'+escapeXml(next?'Mốc tiếp theo: '+next.title+' (Lv '+next.level+')':'Đã đạt mốc rank cao nhất')+'</text></g></svg>';
    return await sharp(Buffer.from(svg),{limitInputPixels:960*360}).png().toBuffer();
  }finally{busy=false;}
}
