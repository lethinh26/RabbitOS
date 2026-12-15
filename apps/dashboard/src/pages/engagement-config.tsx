import {useState,type FormEvent} from 'react';
import {useGuild} from '../guild';
import {useGuildQuery,useGuildMutation} from '../hooks';
import {Dialog,Empty,Failure,Loading,Status,Table} from '../components';
const names={afk:'AFK',counting:'Đếm số',welcome:'Chào thành viên',interaction:'Tương tác',event:'Sự kiện',poll:'Bình chọn',giveaway:'Giveaway',ticket:'Hỗ trợ',trivia:'Đố vui',confession:'Tâm sự'};
type Module=keyof typeof names;
type Setting={module:Module;enabled:boolean;version:number;channelIds?:string[];config?:Record<string,unknown>};
function value(config:Record<string,unknown>,key:string,fallback:string|number){const v=config[key];return typeof v==='string'||typeof v==='number'?v:fallback;}
function ModuleFields({setting}:{setting:Setting}){
 const c=setting.config??{};
 switch(setting.module){
 case 'afk':case 'interaction':return <label>Thời gian chờ (giây)<input name="cooldownSeconds" type="number" min={setting.module==='afk'?30:5} max="3600" required defaultValue={value(c,'cooldownSeconds',setting.module==='afk'?60:15)}/></label>;
 case 'counting':return <label className="inline"><input name="alternateUsers" type="checkbox" defaultChecked={c.alternateUsers!==false}/> Luân phiên người tham gia</label>;
 case 'welcome':return <label>Mẫu lời chào<textarea name="template" required maxLength={500} defaultValue={value(c,'template','')}/></label>;
 case 'giveaway':case 'trivia':return <label>Giới hạn Coin mỗi phần thưởng<input name="maxCoinReward" type="number" min="0" max="100000" required defaultValue={value(c,'maxCoinReward',0)}/></label>;
 case 'ticket':return <><label>ID danh mục hỗ trợ<input name="categoryId" pattern="[1-9][0-9]{0,19}" required defaultValue={value(c,'categoryId','')}/></label><label>Thời hạn lưu (ngày)<input name="retentionDays" type="number" min="1" max="30" required defaultValue={value(c,'retentionDays',30)}/></label></>;
 case 'confession':return <label>Thời hạn lưu (ngày)<input name="retentionDays" type="number" min="1" max="30" required defaultValue={value(c,'retentionDays',7)}/></label>;
 default:return null;
 }
}
function configBody(module:Module,f:FormData):Record<string,unknown>{
 switch(module){case 'afk':case 'interaction':return {cooldownSeconds:Number(f.get('cooldownSeconds'))};case 'counting':return {alternateUsers:f.get('alternateUsers')==='on'};case 'welcome':return {template:String(f.get('template'))};case 'giveaway':case 'trivia':return {maxCoinReward:Number(f.get('maxCoinReward'))};case 'ticket':return {categoryId:String(f.get('categoryId')),retentionDays:Number(f.get('retentionDays'))};case 'confession':return {retentionDays:Number(f.get('retentionDays'))};default:return {};}
}
export function EngagementConfig(){
 const g=useGuild(),q=useGuildQuery<Setting[]>('/engagement'),m=useGuildMutation();
 const canManage=g.owner&&g.permissions.includes('engagement.manage');
 const capabilities=useGuildQuery<{enableAllowed:boolean}>('/engagement/capabilities',canManage);const canEnable=capabilities.data?.data.enableAllowed===true&&!capabilities.error;
 const [selected,setSelected]=useState<Setting|null>(null),[error,setError]=useState('');
 const latest=q.data?.data.find(r=>r.module===selected?.module);const stale=selected!=null&&latest?.version!==selected.version;
 function submit(e:FormEvent<HTMLFormElement>){
  e.preventDefault();if(!selected||stale)return;
  const f=new FormData(e.currentTarget),channelIds=String(f.get('channels')??'').split(/[\s,]+/).filter(Boolean);
  const enabled=f.get('enabled')==='on';
  if(channelIds.some(id=>!/^([1-9][0-9]{0,19})$/.test(id)||BigInt(id)>18446744073709551615n)||new Set(channelIds).size!==channelIds.length||channelIds.length>100){setError('ID kênh không hợp lệ, trùng lặp hoặc vượt giới hạn.');return;}
  if(enabled&&(!canEnable||!channelIds.length||(['welcome','confession'].includes(selected.module)&&channelIds.length!==1))){setError('Chưa đủ điều kiện kích hoạt hoặc phạm vi kênh không hợp lệ.');return;}
  setError('');m.mutate({path:'/engagement/configure',body:{module:selected.module,enabled,channelIds,config:configBody(selected.module,f),expectedVersion:selected.version}},{onSuccess:()=>setSelected(null)});
 }
 return <section className="panel"><h2>Cấu hình tính năng cộng đồng</h2><p>Trạng thái được lấy trực tiếp từ máy chủ. Chỉ chủ máy chủ có quyền lưu cấu hình.</p>{canManage&&capabilities.error&&<Failure error={capabilities.error} retry={()=>void capabilities.refetch()}/ >}{q.isPending?<Loading/>:q.error?<Failure error={q.error} retry={()=>void q.refetch()}/>:q.data?.data.length?<Table headers={['Tính năng','Trạng thái',...(canManage?['Phiên bản','Thao tác']:[])]}>{q.data.data.map(r=><tr key={r.module}><td>{names[r.module]}</td><td><Status value={r.enabled?'active':'off'}/></td>{canManage&&<><td>v{r.version}</td><td><button className="secondary" onClick={()=>{m.reset();setError('');setSelected(r);}}>{r.enabled&&!canEnable?'Xem / tắt':'Cấu hình'}</button></td></>}</tr>)}</Table>:<Empty/>}
 {selected&&<Dialog title={'Cấu hình '+names[selected.module]} onClose={()=>{if(!m.isPending)setSelected(null)}}>{selected.enabled&&!canEnable?<><p className="notice">Máy chủ chưa cho phép lưu cấu hình ở trạng thái bật. Bạn có thể tắt tính năng; việc kích hoạt lại cần phê duyệt.</p><button disabled={m.isPending||stale} onClick={()=>m.mutate({path:'/engagement/configure',body:{module:selected.module,enabled:false,channelIds:selected.channelIds??[],config:selected.config??{},expectedVersion:selected.version}},{onSuccess:()=>setSelected(null)})}>Xác nhận tắt tính năng</button></>:<form className="engagement-config-form" onSubmit={submit}><label>ID kênh, phân cách bằng dấu phẩy<textarea name="channels" defaultValue={(selected.channelIds??[]).join(', ')}/></label><ModuleFields setting={selected}/><label className="inline"><input type="checkbox" name="enabled" disabled={!canEnable} defaultChecked={selected.enabled&&canEnable}/> Kích hoạt</label>{!canEnable&&<p className="notice">Chỉ có thể lưu cấu hình ở trạng thái tắt. Kích hoạt cần được máy chủ cho phép.</p>}<button disabled={m.isPending||stale}>Lưu cấu hình</button></form>}{stale&&<p role="alert" className="notice">Cấu hình đã thay đổi. Đóng và mở lại để kiểm tra phiên bản mới.</p>}{error&&<p role="alert" className="negative">{error}</p>}{m.error&&<Failure error={m.error}/>}</Dialog>}</section>;
}
