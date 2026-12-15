import {useEffect,useRef,useState,type FormEvent} from 'react';
import {formatAmount,formatDate,displayError,downloadRankCard,saveBlob} from '../api';
import {useGuild} from '../guild';
import {useGuildQuery,useGuildMutation} from '../hooks';
import {Dialog,Empty,Failure,Loading,Table} from '../components';

type Theme='rose'|'blue'|'purple'|'dark';
type RankSettings={theme:Theme;pingLevelUp:boolean;version:number};
type Season={id:string;name:string;startsAt:string;endsAt:string};
type Page<T>={items:T[];nextCursor:string|null};
type RankRow={userId:string;displayName:string|null;level?:number;xp?:string;score?:string};
type Period='all'|'weekly'|'monthly'|'season';
type RankPage=Page<RankRow>&{startsAt?:string;endsAt?:string};

export function RankSettingsControls(){
 const guild=useGuild(),q=useGuildQuery<RankSettings>('/rank-card/settings'),m=useGuildMutation<RankSettings>();
 const [draft,setDraft]=useState<RankSettings|null>(null),[downloading,setDownloading]=useState(false),[downloadError,setDownloadError]=useState<unknown>(null),[saved,setSaved]=useState(false);
 const controller=useRef<AbortController|null>(null);
 useEffect(()=>()=>controller.current?.abort(),[]);
 const current=draft??q.data?.data,stale=draft!==null&&draft.version!==q.data?.data.version;
 async function download(){
  if(!current)return;
  const request=new AbortController();controller.current=request;setDownloading(true);setDownloadError(null);
  try{const blob=await downloadRankCard(guild.guildId,current.theme,request.signal);if(!request.signal.aborted)saveBlob(blob,'rabbit-rank-'+current.theme+'.png');}catch(error){if(!request.signal.aborted)setDownloadError(error);}finally{if(!request.signal.aborted)setDownloading(false);}
 }
 function change(next:Partial<RankSettings>){if(current){setDraft({...current,...next});setSaved(false);m.reset();}}
 if(q.isPending)return <Loading/>;
 if(q.error)return <Failure error={q.error} retry={()=>void q.refetch()}/>;
 if(!current)return null;
 return <div><div className="rank-download"><label>Giao diện thẻ<select value={current.theme} disabled={m.isPending||downloading} onChange={e=>change({theme:e.target.value as Theme})}><option value="rose">Rose</option><option value="blue">Blue</option><option value="purple">Purple</option><option value="dark">Dark</option></select></label><button className="secondary" disabled={downloading} onClick={()=>void download()}>{downloading?'Đang tạo ảnh…':'Tải thẻ PNG'}</button></div>
 <label className="inline"><input type="checkbox" checked={current.pingLevelUp} disabled={m.isPending} onChange={e=>change({pingLevelUp:e.target.checked})}/> Ưu tiên nhận thông báo lên cấp</label><p className="muted">Tùy chọn lưu trên máy chủ; việc gửi thông báo phụ thuộc cấu hình Discord.</p>
 <div className="form-actions"><button className="secondary" disabled={!draft||m.isPending} onClick={()=>{setDraft(null);setSaved(false);m.reset();}}>Hủy thay đổi</button><button disabled={!draft||stale||m.isPending} onClick={()=>m.mutate({path:'/rank-card/settings',method:'PATCH',body:{theme:current.theme,pingLevelUp:current.pingLevelUp,expectedVersion:current.version}},{onSuccess:async()=>{await q.refetch();setDraft(null);setSaved(true);}})}>Lưu tùy chọn</button></div>
 {stale&&<p role="alert" className="notice">Tùy chọn đã thay đổi trên máy chủ. Hủy thay đổi để tải phiên bản mới.</p>}{m.error&&<Failure error={m.error}/>}{downloadError!=null&&<p className="error-note" role="alert">{displayError(downloadError)}</p>}{saved&&!draft&&<p className="success-message" role="status">Đã lưu tùy chọn thẻ.</p>}</div>;
}

export function RankLeaderboard(){
 const guild=useGuild(),seasons=useGuildQuery<Page<Season>>('/seasons?limit=100'),m=useGuildMutation<Season>();
 const [period,setPeriod]=useState<Period>('all'),[seasonId,setSeasonId]=useState(''),[cursor,setCursor]=useState(''),[pageIndex,setPageIndex]=useState(0),[history,setHistory]=useState<string[]>([]),[creating,setCreating]=useState(false),[error,setError]=useState('');
 const query=period==='all'?'/leaderboard':'/leaderboard/period?period='+period+(period==='season'?'&seasonId='+encodeURIComponent(seasonId):'');
 const list=useGuildQuery<RankPage>(query+(cursor?(query.includes('?')?'&':'?')+'cursor='+encodeURIComponent(cursor):''),period!=='season'||!!seasonId);
 const rows=list.data?.data.items??[],next=list.data?.data.nextCursor;
 function resetPage(){setCursor('');setHistory([]);setPageIndex(0);}
 function create(e:FormEvent<HTMLFormElement>){e.preventDefault();const fields=new FormData(e.currentTarget),start=new Date(String(fields.get('startsAt'))),end=new Date(String(fields.get('endsAt')));if(!Number.isFinite(+start)||!Number.isFinite(+end)||start<=new Date()||end<=start||+end-+start>366*86400000){setError('Mùa giải phải bắt đầu trong tương lai và kéo dài tối đa 366 ngày.');return;}setError('');m.mutate({path:'/seasons',body:{name:String(fields.get('name')).trim(),startsAt:start.toISOString(),endsAt:end.toISOString()}},{onSuccess:result=>{setCreating(false);setPeriod('season');setSeasonId(result.data.id);resetPage();}});}
 return <section className="panel"><div className="section-heading"><h2>Bảng xếp hạng</h2>{guild.permissions.includes('levels.configure')&&<button className="secondary" onClick={()=>{m.reset();setError('');setCreating(true);}}>Tạo mùa giải</button>}</div><div className="form-grid"><label>Khoảng thời gian<select value={period} onChange={e=>{setPeriod(e.target.value as Period);resetPage();}}><option value="all">Tất cả thời gian</option><option value="weekly">Tuần này</option><option value="monthly">Tháng này</option><option value="season">Mùa giải</option></select></label>{period==='season'&&<label>Mùa giải<select value={seasonId} onChange={e=>{setSeasonId(e.target.value);resetPage();}}><option value="">Chọn mùa giải</option>{seasons.data?.data.items.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select></label>}</div>
 {period==='season'&&seasons.error&&<Failure error={seasons.error} retry={()=>void seasons.refetch()}/ >}{period!=='all'&&<p className="muted">Xếp hạng theo XP kiếm được trong kỳ, không bao gồm điều chỉnh thủ công.</p>}
 {period==='season'&&!seasonId?<Empty title="Chưa chọn mùa giải" description="Chọn một mùa giải hiện có để xem bảng xếp hạng."/>:list.isPending?<Loading/>:list.error?<Failure error={list.error} retry={()=>void list.refetch()}/>:<>{list.data?.data.startsAt&&<p className="muted">{formatDate(list.data.data.startsAt)} – {formatDate(list.data.data.endsAt)}</p>}{rows.length?<Table headers={period==='all'?['Hạng','Thành viên','Level','XP']:['Hạng','Thành viên','XP trong kỳ']}>{rows.map((r,i)=><tr key={r.userId}><td>{pageIndex+i+1}</td><td>{r.displayName??r.userId}</td>{period==='all'&&<td>{r.level}</td>}<td>{formatAmount(period==='all'?r.xp:r.score)}</td></tr>)}</Table>:<Empty/>}<div className="form-actions"><button className="secondary" disabled={!history.length} onClick={()=>{setCursor(history.at(-1)??'');setHistory(history.slice(0,-1));setPageIndex(Math.max(0,pageIndex-25));}}>Trang trước</button><button className="secondary" disabled={!next} onClick={()=>{if(next){setHistory([...history,cursor]);setCursor(next);setPageIndex(pageIndex+rows.length);}}}>Trang tiếp</button></div></>}
 {creating&&<Dialog title="Tạo mùa giải" onClose={()=>{if(!m.isPending)setCreating(false);}}><form onSubmit={create}><label>Tên mùa giải<input name="name" required maxLength={100}/></label><p className="muted">Thời gian nhập theo múi giờ thiết bị ({Intl.DateTimeFormat().resolvedOptions().timeZone}).</p><label>Bắt đầu<input name="startsAt" type="datetime-local" required/></label><label>Kết thúc<input name="endsAt" type="datetime-local" required/></label>{error&&<p role="alert" className="negative">{error}</p>}{m.error&&<Failure error={m.error}/>}<button disabled={m.isPending}>Lưu mùa giải</button></form></Dialog>}</section>;
}
