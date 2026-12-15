import {useEffect,useRef,useState,type FormEvent} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import {useGuild} from '../guild';
import {useGuildQuery} from '../hooks';
import {downloadEvidence,uploadEvidence,saveBlob,guildScope,formatDate} from '../api';
import {Empty,Failure,Loading} from '../components';
type Asset={id:string;mime:string;width:number;height:number;byteCount:number;createdAt:string};
export function EvidenceAttachments({reportId,version,canUpload}:{reportId:string;version:number;canUpload:boolean}){
 const guild=useGuild(),client=useQueryClient();
 const q=useGuildQuery<Asset[]>('/reports/'+reportId+'/attachments');
 const [selection,setSelection]=useState<{file:File;version:number}|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState<unknown>(null),[notice,setNotice]=useState('');
 const input=useRef<HTMLInputElement>(null),controller=useRef<AbortController|null>(null);
 useEffect(()=>()=>controller.current?.abort(),[]);
 async function upload(e:FormEvent){
  e.preventDefault();if(!selection||selection.version!==version)return;
  const task=new AbortController();controller.current=task;setBusy(true);setError(null);setNotice('');
  try{await uploadEvidence(guild,reportId,selection.version,selection.file,task.signal);if(task.signal.aborted)return;setSelection(null);if(input.current)input.current.value='';setNotice('Đã lưu ảnh bằng chứng.');await client.invalidateQueries({queryKey:['guild',guild.guildId,guildScope(guild)]});}
  catch(err){if(!task.signal.aborted)setError(err);}finally{if(!task.signal.aborted)setBusy(false);}
 }
 async function download(asset:Asset){
  const task=new AbortController();controller.current=task;setBusy(true);setError(null);
  try{const blob=await downloadEvidence(guild.guildId,reportId,asset.id,task.signal);if(!task.signal.aborted)saveBlob(blob,'rabbit-evidence-'+asset.id+'.'+(blob.type==='image/jpeg'?'jpg':blob.type==='image/webp'?'webp':'png'));}
  catch(err){if(!task.signal.aborted)setError(err);}finally{if(!task.signal.aborted)setBusy(false);}
 }
 return <section className="attachment-section"><h3>Ảnh bằng chứng riêng tư</h3><p>Chỉ người có quyền truy cập hiện tại mới được tải ảnh.</p>{q.isPending?<Loading/>:q.error?<Failure error={q.error} retry={()=>void q.refetch()}/>:q.data?.data.length?q.data.data.map(asset=><div className="shop-item" key={asset.id}><div><strong>{asset.width} × {asset.height} · {Math.ceil(asset.byteCount/1024)} KiB</strong><p>{formatDate(asset.createdAt)}</p></div><button className="secondary" disabled={busy} onClick={()=>void download(asset)}>Tải ảnh</button></div>):<Empty title="Chưa có ảnh đính kèm"/>}
 {canUpload&&!q.error&&!q.isPending&&(q.data?.data.length??0)<3&&<form onSubmit={upload}><label>Thêm ảnh (PNG, JPEG, WebP, tối đa 8 MiB)<input ref={input} type="file" accept="image/png,image/jpeg,image/webp" required disabled={busy} onChange={e=>{const file=e.target.files?.[0];setSelection(file?{file,version}:null);setError(null);setNotice('');}}/></label>{selection&&selection.version!==version&&<p role="alert" className="notice">Báo cáo đã thay đổi. Kiểm tra danh sách ảnh và chọn lại tệp trước khi gửi.</p>}<p className="muted">Máy chủ sẽ kiểm tra ảnh, quyền và cấu hình lưu trữ trước khi nhận.</p><button disabled={busy||!selection||selection.version!==version}>Tải lên</button></form>}
 {notice&&<p className="success-message" role="status">{notice}</p>}{error!=null&&<Failure error={error}/>}</section>;
}
