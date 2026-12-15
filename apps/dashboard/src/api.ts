export interface Envelope<T>{data:T;meta:{requestId:string;nextCursor?:string|null}}
export class ApiFailure extends Error{constructor(readonly status:number,readonly code:string,message:string){super(message);}}
let csrfToken:string|undefined;
export function setCsrf(value:string|undefined){csrfToken=value;}
export const sessionExpiredEvent='rabbit:session-expired';
export const guildAccessEvent='rabbit:guild-access-changed';
function noteAccessFailure(path:string,status:number){
 if(status===401){setCsrf(undefined);if(path!=='/auth/me')window.dispatchEvent(new Event(sessionExpiredEvent));}
 else if(status===403&&path.startsWith('/guilds/'))window.dispatchEvent(new Event(guildAccessEvent));
}
export async function request<T>(path:string,options:{method?:string;body?:unknown;signal?:AbortSignal;key?:string;ifMatch?:number}={}):Promise<Envelope<T>>{
 const method=options.method??'GET';
 const headers:Record<string,string>={'accept':'application/json'};
 const multipart=options.body instanceof FormData;
 if(options.body!==undefined&&!multipart)headers['content-type']='application/json';
 if(options.ifMatch!==undefined)headers['if-match']=String(options.ifMatch);
 if(!['GET','HEAD'].includes(method)){
  if(!csrfToken)throw new ApiFailure(401,'UNAUTHENTICATED','Phiên đăng nhập chưa sẵn sàng');
  headers['x-csrf-token']=csrfToken;headers['idempotency-key']=options.key??crypto.randomUUID();
 }
 const response=await fetch('/api/v1'+path,{method,credentials:'same-origin',headers,signal:options.signal,...(options.body===undefined?{}:{body:multipart?options.body as FormData:JSON.stringify(options.body)})});
 const data=await response.json().catch(()=>null);
 if(!response.ok){noteAccessFailure(path,response.status);throw new ApiFailure(response.status,data?.error?.code??'UNAVAILABLE',data?.error?.message??'Không thể kết nối hệ thống');}
 if(!data||!('data' in data))throw new ApiFailure(503,'UNAVAILABLE','Phản hồi hệ thống không hợp lệ');
 return data as Envelope<T>;
}
export type Membership={guildId:string;userId:string;name:string;owner:boolean;roleIds:string[];permissions:string[]};
export type Session={userId:string;locale:'vi'|'en';csrfToken:string};
export const guildApi=(guildId:string,path:string)=>'/guilds/'+encodeURIComponent(guildId)+path;
export const guildScope=(guild:Membership)=>JSON.stringify([guild.userId,guild.owner,[...guild.permissions].sort(),[...guild.roleIds].sort()]);
// An ambiguous transport/server failure must not turn a retry into a second purchase or reward.
// Retain only a digest of the request (never credentials or report text) and the UUID in memory.
const pendingKeys=new Map<string,string>();
export function clearPendingKeys(){pendingKeys.clear();}
export async function mutationIdentity(scope:string,path:string,method:string,body:unknown){
 const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify([scope,path,method,body])));
 return Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('');
}
export function retryKey(identity:string){
 const existing=pendingKeys.get(identity);if(existing)return existing;
 if(pendingKeys.size>=256)throw new ApiFailure(503,'UNAVAILABLE','Quá nhiều giao dịch chưa xác định kết quả. Hãy kiểm tra lịch sử giao dịch trước khi tiếp tục.');
 const key=crypto.randomUUID();pendingKeys.set(identity,key);return key;
}
export function settleRetryKey(identity:string,key:string,error?:unknown){
 if(error!==undefined&&(!(error instanceof ApiFailure)||error.status>=500||error.status===429))return;
 if(pendingKeys.get(identity)===key)pendingKeys.delete(identity);
}
export async function downloadRankCard(guildId:string,theme:string,signal?:AbortSignal){
 const path=guildApi(guildId,'/rank-card/me?theme='+encodeURIComponent(theme));
 const response=await fetch('/api/v1'+path,{credentials:'same-origin',headers:{accept:'image/png'},signal});
 if(!response.ok){noteAccessFailure(path,response.status);throw new ApiFailure(response.status,'UNAVAILABLE','Không thể tải thẻ cấp bậc');}
 if(response.headers.get('content-type')?.split(';')[0]!=='image/png')throw new ApiFailure(503,'UNAVAILABLE','Ảnh thẻ cấp bậc không hợp lệ');
 return response.blob();
}
export async function uploadEvidence(guild:Membership,reportId:string,version:number,file:File,signal?:AbortSignal){
 if(!file.size||file.size>8388608||!['image/png','image/jpeg','image/webp'].includes(file.type))throw new ApiFailure(400,'VALIDATION','Chỉ hỗ trợ ảnh PNG, JPEG hoặc WebP tối đa 8 MiB.');
 const fileDigest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer())),n=>n.toString(16).padStart(2,'0')).join('');
 const path=guildApi(guild.guildId,'/reports/'+encodeURIComponent(reportId)+'/attachments');
 const identity=await mutationIdentity(guild.userId,path,'POST',[version,fileDigest,file.type]),key=retryKey(identity);
 const form=new FormData();form.append('file',file);
 try{const result=await request(path,{method:'POST',body:form,key,ifMatch:version,signal});settleRetryKey(identity,key);return result;}
 catch(error){settleRetryKey(identity,key,error);throw error;}
}
export async function downloadEvidence(guildId:string,reportId:string,assetId:string,signal?:AbortSignal){
 const path=guildApi(guildId,'/reports/'+encodeURIComponent(reportId)+'/attachments/'+encodeURIComponent(assetId));
 const {data}=await request<{token:string;expiresIn:number}>(path+'/link',{signal});
 const response=await fetch('/api/v1'+path+'?token='+encodeURIComponent(data.token),{credentials:'same-origin',signal,referrerPolicy:'no-referrer',headers:{accept:'image/png,image/jpeg,image/webp'}});
 if(!response.ok){noteAccessFailure(path,response.status);throw new ApiFailure(response.status,'UNAVAILABLE','Không thể tải bằng chứng');}
 if(!['image/png','image/jpeg','image/webp'].includes(response.headers.get('content-type')?.split(';')[0]??''))throw new ApiFailure(503,'UNAVAILABLE','Định dạng ảnh không hợp lệ');
 return response.blob();
}
export function saveBlob(blob:Blob,filename:string){const url=URL.createObjectURL(blob);const link=document.createElement('a');link.href=url;link.download=filename;document.body.appendChild(link);link.click();link.remove();window.setTimeout(()=>URL.revokeObjectURL(url),1000);}
export function displayError(error:unknown):string{
 if(error instanceof ApiFailure){
  if(error.status===401)return 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.';
  if(error.status===403)return 'Bạn không có quyền thực hiện thao tác này.';
  if(error.status===409)return 'Dữ liệu đã thay đổi hoặc chưa đủ điều kiện. Hãy tải lại và kiểm tra.';
  if(error.status===429)return 'Bạn thao tác quá nhanh. Vui lòng thử lại sau.';
  if(error.status===503)return 'Dịch vụ chưa sẵn sàng. Vui lòng thử lại sau hoặc liên hệ quản trị viên.';
  return error.message;
 }
 return 'Không thể hoàn thành yêu cầu. Hãy kiểm tra kết nối.';
}
export function formatAmount(amount:string|number|null|undefined){if(amount===null||amount===undefined)return '—';try{return BigInt(amount).toLocaleString('vi-VN');}catch{return String(amount);}}
export function formatDate(value:string|null|undefined){if(!value)return '—';const d=new Date(value);return Number.isNaN(d.getTime())?'—':d.toLocaleString('vi-VN',{dateStyle:'short',timeStyle:'short'});}
