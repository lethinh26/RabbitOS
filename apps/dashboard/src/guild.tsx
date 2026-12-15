import {createContext,useContext,useEffect,useRef,useState,type ReactNode,type KeyboardEvent} from 'react';
import {NavLink,Outlet,useNavigate,useParams,useLocation} from 'react-router-dom';
import {useQueryClient} from '@tanstack/react-query';
import {LayoutDashboard,Trophy,Wallet,ClipboardList,Shield,Users,Settings,LogOut,Menu,X,ScrollText,Brain,BookOpen,SlidersHorizontal,Server,CalendarDays,Ticket,Bot,ChartNoAxesCombined} from 'lucide-react';
import {type Membership,request,guildApi,guildScope,displayError} from './api';
const context=createContext<Membership|null>(null);
export function useGuild(){const g=useContext(context);if(!g)throw new Error('Guild context missing');return g;}
export function GuildProvider({guild,children}:{guild:Membership;children:ReactNode}){return <context.Provider value={guild}>{children}</context.Provider>}
const groups=[
 {name:'Không gian làm việc',items:[{path:'overview',label:'Tổng quan',icon:LayoutDashboard,permission:'guild.read'},{path:'memory',label:'Bộ nhớ',icon:Brain,permission:'memory.self'},{path:'knowledge',label:'Kho kiến thức',icon:BookOpen,permission:'knowledge.manage'},{path:'personality',label:'Tính cách',icon:SlidersHorizontal,permission:'personality.manage'}]},
 {name:'Cộng đồng',items:[{path:'leveling',label:'Level & Rank',icon:Trophy,permission:'levels.read'},{path:'economy',label:'Rabbit Coin',icon:Wallet,permission:'economy.read'},{path:'reports',label:'Báo cáo',icon:ClipboardList,permission:'guild.read'},{path:'moderation',label:'Kiểm duyệt',icon:Shield,permission:'guild.read'},{path:'members',label:'Thành viên',icon:Users,permission:'members.read'},{path:'events',label:'Sự kiện',icon:CalendarDays,permission:'guild.read'},{path:'tickets',label:'Hỗ trợ',icon:Ticket,permission:'guild.read'}]},
 {name:'Hệ thống',items:[{path:'ai/control',label:'AI Control Center',icon:ChartNoAxesCombined,permission:'ai.usage'},{path:'ai/models',label:'Model & Provider',icon:Bot,permission:'ai.manage'},{path:'learning',label:'Đánh giá AI',icon:Brain,permission:'learning.manage'},{path:'audit',label:'Nhật ký',icon:ScrollText,permission:'audit.read'},{path:'system',label:'Trạng thái hệ thống',icon:Server,permission:'system.read'},{path:'settings',label:'Cài đặt',icon:Settings,permission:'guild.configure'}]}
];
export function canAccessRoute(guild:Membership,path:string){
 try{path=path.split('/').map(decodeURIComponent).join('/').toLowerCase();}catch{return false;}
 if(path==='personality')return guild.permissions.includes('personality.manage')||guild.permissions.includes('rules.manage');
 if(path==='reports')return guild.permissions.includes('reports.create');
 const item=groups.flatMap(g=>g.items).find(i=>i.path===path);
 return !item||guild.permissions.includes(item.permission);
}
export function Brand(){return <div className="brand"><svg width="35" height="35" viewBox="0 0 40 40" aria-hidden="true"><rect x="0" y="0" width="40" height="40" rx="11" fill="#FCE4EA"/><path d="M13 15 11 6Q16 2 19 14H21Q24 2 29 6L27 15Q33 18 32 25Q30 33 20 33Q10 33 8 25Q7 18 13 15Z" fill="none" stroke="#B83D58" strokeWidth="2.2" strokeLinejoin="round"/><circle cx="15.7" cy="23" r="1.6" fill="#B83D58"/><circle cx="24.3" cy="23" r="1.6" fill="#B83D58"/><path d="M18.5 26.8Q20 28.5 21.5 26.8" stroke="#B83D58" fill="none" strokeLinecap="round"/></svg><div><strong>Rabbit AI</strong><small>Community OS</small></div></div>}
export function GuildShell({guilds}:{guilds:Membership[]}){
 const {guildId}=useParams();const guild=guilds.find(g=>g.guildId===guildId);const navigate=useNavigate();const queryClient=useQueryClient();
 const scope=guild?JSON.stringify([guild.guildId,guildScope(guild)]):null;
 const previous=useRef<{guildId:string;scope:string}|null>(null);
 useEffect(()=>{
  const old=previous.current;
  if(old&&old.scope!==scope){const filters={queryKey:['guild',old.guildId],predicate:(q:{queryKey:readonly unknown[]})=>!guild||guild.guildId!==old.guildId||q.queryKey[2]!==guildScope(guild)};void queryClient.cancelQueries(filters);queryClient.removeQueries(filters);}
  previous.current=guild&&scope?{guildId:guild.guildId,scope}:null;
 },[guild,scope,queryClient]);
 if(!guild)return <main className="standalone"><Brand/><h1>Không tìm thấy máy chủ</h1><p>Máy chủ không tồn tại hoặc bạn không còn quyền truy cập.</p><button onClick={()=>navigate('/')}>Chọn máy chủ</button></main>;
 return <GuildContent key={scope} guild={guild} guilds={guilds}/>;
}
function GuildContent({guild,guilds}:{guild:Membership;guilds:Membership[]}){
 const navigate=useNavigate(),location=useLocation(),queryClient=useQueryClient();
 const [mobileOpen,setMobileOpen]=useState(false),[connected,setConnected]=useState(false),[accessChecking,setAccessChecking]=useState(false),[logoutError,setLogoutError]=useState(''),[loggingOut,setLoggingOut]=useState(false);
 const sidebar=useRef<HTMLElement>(null),menu=useRef<HTMLButtonElement>(null),close=useRef<HTMLButtonElement>(null),wasOpen=useRef(false);
 const scope=guildScope(guild),guildId=guild.guildId;
 const route=location.pathname.split('/').slice(3).join('/').replace(/\/$/,'');
 useEffect(()=>{
  let live=true;let running:Promise<void>|null=null;
  const sse=new EventSource('/api/v1'+guildApi(guildId,'/events/stream'),{withCredentials:true});
  const refresh=()=>{
   if(running)return running;
   running=(async()=>{
    await Promise.all([queryClient.invalidateQueries({queryKey:['session']},{cancelRefetch:false}),queryClient.invalidateQueries({queryKey:['guilds']},{cancelRefetch:false})]);
    if(live){setAccessChecking(false);const memberships=queryClient.getQueryData<Membership[]>(['guilds',guild.userId]);if(memberships?.some(g=>g.guildId===guildId&&guildScope(g)===scope))await queryClient.invalidateQueries({queryKey:['guild',guildId,scope]},{cancelRefetch:false});}
   })().finally(()=>{running=null;});return running;
  };
  sse.addEventListener('invalidate',()=>{void refresh();});
  sse.onopen=()=>{setConnected(true);void refresh();};
  sse.onerror=()=>{setConnected(false);setAccessChecking(true);void refresh();};
  return()=>{live=false;sse.close();};
 },[guildId,scope,guild.userId,queryClient]);
 useEffect(()=>{const media=window.matchMedia('(max-width: 767px)');const change=()=>{if(!media.matches)setMobileOpen(false);};media.addEventListener('change',change);return()=>media.removeEventListener('change',change);},[]);
 useEffect(()=>{
  if(mobileOpen){wasOpen.current=true;close.current?.focus();const old=document.body.style.overflow;document.body.style.overflow='hidden';return()=>{document.body.style.overflow=old;};}
  if(wasOpen.current){wasOpen.current=false;menu.current?.focus();}
 },[mobileOpen]);
 function drawerKeys(e:KeyboardEvent<HTMLElement>){
  if(!mobileOpen)return;
  if(e.key==='Escape'){e.preventDefault();setMobileOpen(false);return;}
  if(e.key!=='Tab')return;
  const elements=Array.from(sidebar.current?.querySelectorAll<HTMLElement>('a[href],button:not(:disabled),select:not(:disabled),input:not(:disabled)')??[]).filter(el=>el.getClientRects().length>0);
  const first=elements[0],last=elements.at(-1);
  if(e.shiftKey&&document.activeElement===first){e.preventDefault();last?.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first?.focus();}
 }
 const logout=async()=>{setLoggingOut(true);setLogoutError('');try{await request('/auth/logout',{method:'POST'});window.location.replace('/');}catch(error){setLogoutError(displayError(error));setLoggingOut(false);}};
 return <GuildProvider guild={guild}><div className="app-shell">
  {mobileOpen&&<div className="mobile-overlay" aria-hidden="true" onClick={()=>setMobileOpen(false)}/>}
  <aside id="guild-navigation" ref={sidebar} className={'sidebar '+(mobileOpen?'sidebar-open':'')} role={mobileOpen?'dialog':undefined} aria-modal={mobileOpen||undefined} aria-label="Điều hướng máy chủ" onKeyDown={drawerKeys}><div className="sidebar-brand"><Brand/><button ref={close} className="icon-button mobile-menu" aria-label="Đóng menu" onClick={()=>setMobileOpen(false)}><X size={20}/></button></div><div className="guild-field"><label htmlFor="guild-switch">Máy chủ</label><select id="guild-switch" value={guildId} onChange={e=>{navigate('/g/'+e.target.value+'/overview');setMobileOpen(false);}}>{guilds.map(g=><option value={g.guildId} key={g.guildId}>{g.name}</option>)}</select></div>
  <nav aria-label="Menu chính">{groups.map(group=>{const visible=group.items.filter(i=>canAccessRoute(guild,i.path));return visible.length>0&&<div className="nav-group" key={group.name}><p>{group.name}</p>{visible.map(({path,label,icon:Icon})=><NavLink key={path} to={'/g/'+guildId+'/'+path} className={({isActive})=>'nav-link '+(isActive?'active':'')} onClick={()=>setMobileOpen(false)}><Icon size={17} strokeWidth={1.8}/><span>{label}</span></NavLink>)}</div>})}</nav>
  {logoutError&&<p role="alert" className="negative">{logoutError}</p>}<div className="sidebar-bottom"><div className="avatar-initial">{guild.owner?'O':'M'}</div><div className="sidebar-profile"><strong>{guild.owner?'Chủ máy chủ':'Thành viên'}</strong><small>{guild.name}</small></div><button className="icon-button" aria-label="Đăng xuất" disabled={loggingOut} onClick={()=>void logout()}><LogOut size={17}/></button></div></aside>
  <div className="workspace" inert={mobileOpen}><header className="topbar"><button ref={menu} className="icon-button mobile-menu" aria-label="Mở menu" aria-controls="guild-navigation" aria-expanded={mobileOpen} onClick={()=>setMobileOpen(true)}><Menu size={20}/></button><span className="breadcrumb">Rabbit AI <span>/</span> {guild.name}</span><span className="topbar-role">{guild.owner?'Chủ máy chủ':'Thành viên'}</span></header><main className="page">{!connected&&<p className="connection-notice" aria-live="polite">Kết nối cập nhật trực tiếp chưa sẵn sàng. {accessChecking?'Đang kiểm tra quyền truy cập…':'Dữ liệu có thể chưa được cập nhật.'}</p>}<div className="page-content" hidden={accessChecking} inert={accessChecking}>{canAccessRoute(guild,route)?<Outlet/>:<section className="panel"><h1>Không có quyền truy cập</h1><p>Bạn không có quyền sử dụng trang này tại máy chủ hiện tại.</p><NavLink className="text-link" to={'/g/'+guildId+'/overview'}>Về tổng quan</NavLink></section>}</div></main></div>
 </div></GuildProvider>
}
