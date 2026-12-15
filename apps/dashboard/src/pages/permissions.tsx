import {useState,type FormEvent} from 'react';
import {permissions,snowflakeSchema,type Permission} from '@rabbit/contracts';
import {useGuild} from '../guild';
import {useGuildQuery,useGuildMutation} from '../hooks';
import {Dialog,Empty,Failure,Loading,Table} from '../components';

type Grant={roleId:string;permission:Permission};
type Grants={version:number;grants:Grant[]};
const allowed=permissions.filter(p=>p!=='guild.permissions');
const id=(g:Grant)=>g.roleId+':'+g.permission;
export function PermissionGrants(){
 const guild=useGuild(),q=useGuildQuery<Grants>('/permissions'),m=useGuildMutation<Grants>();
 const [draft,setDraft]=useState<Grants|null>(null),[confirm,setConfirm]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState(false);
 const actual=q.data?.data,current=draft??actual,stale=draft!==null&&draft.version!==actual?.version;
 function add(e:FormEvent<HTMLFormElement>){e.preventDefault();if(!current)return;const f=new FormData(e.currentTarget),roleId=String(f.get('roleId')).trim(),permission=String(f.get('permission')) as Permission;
  if(!snowflakeSchema.safeParse(roleId).success||roleId===guild.guildId||!allowed.some(p=>p===permission)){setError('Vai trò hoặc quyền không hợp lệ. Không thể cấp quyền cho @everyone.');return;}
  if(current.grants.some(g=>g.roleId===roleId&&g.permission===permission)){setError('Vai trò đã có quyền này.');return;}
  const grants=[...current.grants,{roleId,permission}];if(grants.length>500||new Set(grants.map(g=>g.roleId)).size>100){setError('Vượt giới hạn số quyền hoặc vai trò.');return;}
  setDraft({...current,grants});setSaved(false);setError('');m.reset();e.currentTarget.reset();
 }
 const additions=current?.grants.filter(g=>!actual?.grants.some(a=>id(a)===id(g)))??[],removals=actual?.grants.filter(g=>!current?.grants.some(a=>id(a)===id(g)))??[];
 return <section className="panel"><h2>Phân quyền vai trò</h2><p>Chỉ chủ máy chủ được thay đổi quyền. API kiểm tra quyền và thứ bậc vai trò trước khi lưu.</p>{q.isPending?<Loading/>:q.error?<Failure error={q.error} retry={()=>void q.refetch()}/>:current&&<><p className="muted">Phiên bản {current.version}{draft?' · Bản nháp chưa lưu':''}</p>{current.grants.length?<Table headers={['ID vai trò','Quyền','Thao tác']}>{current.grants.map(g=><tr key={id(g)}><td className="mono">{g.roleId}</td><td className="mono">{g.permission}</td><td><button className="secondary" disabled={m.isPending} aria-label={'Gỡ quyền '+g.permission+' của vai trò '+g.roleId} onClick={()=>{setDraft({...current,grants:current.grants.filter(a=>id(a)!==id(g))});setSaved(false);m.reset();}}>Gỡ</button></td></tr>)}</Table>:<Empty title="Chưa có quyền được cấp"/>}
 <form onSubmit={add}><div className="form-grid"><label>ID vai trò<input name="roleId" required pattern="[1-9][0-9]{0,19}" disabled={m.isPending}/></label><label>Quyền<select name="permission" required disabled={m.isPending}>{allowed.map(p=><option key={p} value={p}>{p}</option>)}</select></label></div><button className="secondary" disabled={m.isPending}>Thêm vào bản nháp</button></form>{error&&<p role="alert" className="negative">{error}</p>}{stale&&<p role="alert" className="notice">Danh sách quyền đã thay đổi trên máy chủ. Hủy bản nháp và xem lại.</p>}{m.error&&!confirm&&<Failure error={m.error}/ >}{saved&&!draft&&<p role="status" className="success-message">Đã lưu phân quyền.</p>}
 <div className="form-actions"><button className="secondary" disabled={!draft||m.isPending} onClick={()=>{setDraft(null);setError('');setSaved(false);m.reset();}}>Hủy bản nháp</button><button disabled={!draft||stale||m.isPending||(!additions.length&&!removals.length)} onClick={()=>setConfirm(true)}>Xem và lưu phân quyền</button></div></>}
 {confirm&&current&&<Dialog title="Xác nhận thay đổi phân quyền" onClose={()=>{if(!m.isPending)setConfirm(false);}}><p>Thêm {additions.length} quyền và gỡ {removals.length} quyền.</p>{additions.length>0&&<><h3>Quyền thêm</h3><ul>{additions.map(g=><li key={id(g)}>{g.roleId}: {g.permission}</li>)}</ul></>}{removals.length>0&&<><h3>Quyền gỡ</h3><ul>{removals.map(g=><li key={id(g)}>{g.roleId}: {g.permission}</li>)}</ul></>}{stale&&<p role="alert" className="notice">Dữ liệu đã thay đổi; không thể lưu bản nháp này.</p>}{m.error&&<Failure error={m.error}/>}<button disabled={m.isPending||stale} onClick={()=>m.mutate({path:'/permissions',method:'PATCH',body:{expectedVersion:current.version,grants:current.grants}},{onSuccess:async()=>{await q.refetch();setConfirm(false);setDraft(null);setSaved(true);}})}>Xác nhận lưu quyền</button></Dialog>}</section>;
}
