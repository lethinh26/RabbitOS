import {useState,type FormEvent} from 'react';
import {useGuild} from '../guild';
import {useGuildQuery,useGuildMutation} from '../hooks';
import {Dialog,Empty,Failure,Loading,Status,Table} from '../components';
import {formatDate} from '../api';
type Case={id:string;targetId:string;origin:string;status:string;severity:string|null;ruleId:string|null;version:number;createdAt:string;evidenceRefs?:{channelId:string;messageId:string;revision:number}[]};
export function CaseInbox(){
 const g=useGuild(),q=useGuildQuery<Case[]>('/moderation/cases'),m=useGuildMutation();
 const [selection,setSelection]=useState<{row:Case;verdict:'confirm'|'dismiss'}|null>(null);
 const rows=q.data?.data.filter(r=>['semantic','deterministic'].includes(r.origin))??[];
 const current=rows.find(r=>r.id===selection?.row.id);
 const stale=selection!=null&&(!current||current.version!==selection.row.version||current.status!=='pending');
 const canReview=g.permissions.includes('reports.review'),canWarn=g.permissions.includes('warnings.write');
 function submit(e:FormEvent<HTMLFormElement>){
  e.preventDefault();if(!selection||stale||!canReview)return;
  const f=new FormData(e.currentTarget),confirm=selection.verdict==='confirm';
  if(confirm&&!current?.evidenceRefs?.length)return;
  m.mutate({path:'/moderation/cases/'+selection.row.id+'/review',body:{expectedVersion:selection.row.version,verdict:selection.verdict,reason:String(f.get('reason')),confirmWarning:confirm&&canWarn&&f.get('warn')==='on',...(confirm?{ruleId:String(f.get('ruleId'))}:{})}},{onSuccess:()=>setSelection(null)});
 }
 return <section className="panel"><h2>Hộp thư kiểm duyệt</h2><p>Kết quả phát hiện chỉ hỗ trợ nhân viên xem xét. Quyết định và cảnh cáo yêu cầu quyền hiện tại và quy tắc đã công bố.</p>{q.isPending?<Loading/>:q.error?<Failure error={q.error} retry={()=>void q.refetch()}/>:rows.length?<Table headers={['Thành viên','Nguồn','Mức độ','Trạng thái','Ngày tạo',...(canReview?['Xử lý']:[])]}>{rows.map(row=><tr key={row.id}><td className="mono">{row.targetId}</td><td>{row.origin==='semantic'?'Ngữ nghĩa':'Quy tắc'}</td><td>{row.severity??'Chưa xác định'}</td><td><Status value={row.status}/></td><td>{formatDate(row.createdAt)}</td>{canReview&&<td>{row.status==='pending'&&row.targetId!==g.userId?<div className="actions"><button className="secondary" onClick={()=>{m.reset();setSelection({row,verdict:'confirm'});}}>Xem xét</button><button className="secondary" onClick={()=>{m.reset();setSelection({row,verdict:'dismiss'});}}>Bỏ qua</button></div>:<span className="muted">—</span>}</td>}</tr>)}</Table>:<Empty title="Chưa có vụ việc kiểm duyệt"/>}
 {selection&&<Dialog title={selection.verdict==='confirm'?'Xác nhận vi phạm':'Bỏ qua vụ việc'} onClose={()=>{if(!m.isPending)setSelection(null)}}><dl><dt>Thành viên</dt><dd>{selection.row.targetId}</dd><dt>Vụ việc</dt><dd>{selection.row.id}</dd><dt>Phiên bản</dt><dd>{selection.row.version}</dd><dt>Quy tắc đề xuất</dt><dd>{selection.row.ruleId??'Chưa xác định'}</dd></dl><h3>Tham chiếu bằng chứng</h3>{current?.evidenceRefs?.length?<ul>{current.evidenceRefs.map(ref=><li className="mono" key={ref.channelId+':'+ref.messageId+':'+ref.revision}><a href={'https://discord.com/channels/'+g.guildId+'/'+ref.channelId+'/'+ref.messageId} target="_blank" rel="noreferrer noopener">Xem tin nhắn gốc</a> · phiên bản {ref.revision}</li>)}</ul>:<p className="notice">Bằng chứng chưa có hoặc không được phép truy cập. Không thể xác nhận vi phạm.</p>}<form onSubmit={submit}>{selection.verdict==='confirm'&&<><label>ID quy tắc đã công bố<input name="ruleId" required defaultValue={selection.row.ruleId??''} maxLength={128}/></label>{canWarn&&<label className="inline"><input name="warn" type="checkbox"/> Tạo cảnh cáo theo quy tắc máy chủ (có thể dẫn đến Jail)</label>}</>}<label>Lý do<textarea name="reason" required maxLength={2000}/></label>{stale&&<p className="notice" role="alert">Vụ việc đã thay đổi. Đóng cửa sổ và xem lại thông tin.</p>}{m.error&&<Failure error={m.error}/>}<button disabled={m.isPending||stale||(selection.verdict==='confirm'&&!current?.evidenceRefs?.length)}>Xác nhận quyết định</button></form></Dialog>}</section>;
}
