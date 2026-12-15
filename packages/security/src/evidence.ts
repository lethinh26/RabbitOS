import {createHash,createHmac} from 'node:crypto';
import sharp from 'sharp';
import {AppError,snowflakeSchema,uuidSchema} from '@rabbit/contracts';
import {secureEqual} from './session.js';

const MAX_BYTES=8*1024*1024, MAX_EDGE=4096, MAX_PIXELS=MAX_EDGE*MAX_EDGE;
const formats={'image/jpeg':'jpeg','image/png':'png','image/webp':'webp'} as const;
type ImageMime=keyof typeof formats;
export interface SanitizedEvidence {
  bytes:Buffer;mime:ImageMime;width:number;height:number;sha256:string;
}
function matchesSignature(bytes:Buffer,mime:ImageMime):boolean{
  if(mime==='image/jpeg')return bytes.length>=3&&bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff;
  if(mime==='image/png')return bytes.length>=8&&bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  return bytes.length>=12&&bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP';
}
// The caller must also enforce the body limit before buffering and the
// maximum 3 attachments per report. No network or arbitrary path input.
export async function sanitizeEvidence(bytes:Buffer,claimedMime:string):Promise<SanitizedEvidence> {
  if(bytes.length===0||bytes.length>MAX_BYTES||!Object.hasOwn(formats,claimedMime))throw new AppError('VALIDATION','Unsupported or oversized evidence image');
  const mime=claimedMime as ImageMime;
  if(!matchesSignature(bytes,mime))throw new AppError('VALIDATION','Evidence image type does not match contents');
  try {
    const image=sharp(bytes,{limitInputPixels:MAX_PIXELS,failOn:'warning',animated:false});
    const metadata=await image.metadata();
    if(metadata.format!==formats[mime]||!metadata.width||!metadata.height||
      metadata.width>MAX_EDGE||metadata.height>MAX_EDGE||metadata.width*metadata.height>MAX_PIXELS||
      (metadata.pages??1)!==1)throw new Error('Invalid image');
    // Re-encode decoded pixels and omit source metadata, including EXIF.
    const {data,info}=await image.rotate().toFormat(formats[mime]).toBuffer({resolveWithObject:true});
    if(data.length>MAX_BYTES||info.width>MAX_EDGE||info.height>MAX_EDGE)throw new Error('Image exceeds limits');
    return {bytes:data,mime,width:info.width,height:info.height,sha256:createHash('sha256').update(data).digest('hex')};
  }catch{throw new AppError('VALIDATION','Invalid or unsupported evidence image');}
}
interface EvidenceClaims {guildId:string;actorId:string;assetId:string;expiresAt:number}
function validClaims(value:unknown):value is EvidenceClaims {
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const c=value as Record<string,unknown>;
  return Object.keys(c).length===4&&snowflakeSchema.safeParse(c.guildId).success&&snowflakeSchema.safeParse(c.actorId).success&&
    uuidSchema.safeParse(c.assetId).success&&typeof c.expiresAt==='number'&&Number.isSafeInteger(c.expiresAt);
}
function sign(payload:string,secret:Buffer):string {
  if(secret.length<32)throw new Error('Evidence signing key must have at least 32 bytes');
  return createHmac('sha256',secret).update('rabbit-evidence-v1\0').update(payload).digest('base64url');
}
export async function issueEvidenceLink(input:{
  guildId:string;actorId:string;assetId:string;secret:Buffer;now:Date;ttlSeconds?:number;
  authorize:(claims:Pick<EvidenceClaims,'guildId'|'actorId'|'assetId'>)=>Promise<boolean>;
}):Promise<string> {
  const ttl=input.ttlSeconds??60;
  const claims={guildId:input.guildId,actorId:input.actorId,assetId:input.assetId,expiresAt:input.now.getTime()+ttl*1000};
  if(!Number.isInteger(ttl)||ttl<1||ttl>300||!validClaims(claims))throw new AppError('VALIDATION','Invalid evidence link request');
  if(!await input.authorize(claims))throw new AppError('FORBIDDEN','Evidence not accessible');
  const payload=Buffer.from(JSON.stringify(claims)).toString('base64url');
  return payload+'.'+sign(payload,input.secret);
}
export async function authorizeEvidenceDownload(input:{
  token:string;guildId:string;actorId:string;assetId:string;secret:Buffer;now:Date;
  authorize:(claims:Pick<EvidenceClaims,'guildId'|'actorId'|'assetId'>)=>Promise<boolean>;
}):Promise<void> {
  const deny=()=>new AppError('FORBIDDEN','Evidence not accessible');
  if(input.token.length>1024||!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(input.token))throw deny();
  const [payload,signature]=input.token.split('.');
  if(!payload||!signature||!secureEqual(signature,sign(payload,input.secret)))throw deny();
  let claims:unknown;
  try{claims=JSON.parse(Buffer.from(payload,'base64url').toString('utf8'));}catch{throw deny();}
  if(!validClaims(claims)||claims.guildId!==input.guildId||claims.actorId!==input.actorId||claims.assetId!==input.assetId||
      claims.expiresAt<=input.now.getTime()||claims.expiresAt>input.now.getTime()+300000||!await input.authorize(claims))throw deny();
}
