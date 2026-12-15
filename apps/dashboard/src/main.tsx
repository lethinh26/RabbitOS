import React,{useEffect,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {BrowserRouter,Routes,Route,Navigate,Link} from 'react-router-dom';
import {QueryClient,QueryClientProvider,useQuery} from '@tanstack/react-query';
import {Brand,GuildShell} from './guild';
import {request,setCsrf,ApiFailure,sessionExpiredEvent,guildAccessEvent,clearPendingKeys,type Membership,type Session} from './api';
import {Loading,Failure,Empty} from './components';
import {OverviewPage,LevelingPage,EconomyPage,SettingsPage,MembersPage,AuditPage} from './pages/core';
import {ReportsPage,ModerationPage} from './pages/moderation';
import {MemoryPage,KnowledgePage,PersonalityPage,ProvidersPage,UsagePage,LearningPage,SystemPage} from './pages/ai';
import {EventsPage,TicketsPage} from './pages/engagement';
import './styles.css';
import './responsive.css';
const client=new QueryClient({defaultOptions:{queries:{staleTime:15000,retry:false}}});
function Login(){return <main className="login-page"><div className="login-card"><Brand/><h1>Chào mừng đến với Rabbit AI</h1><p>Không gian quản lý cộng đồng Discord của bạn.</p><a className="primary-link" href="/api/v1/auth/discord/start">Đăng nhập với Discord</a><small>Quyền truy cập được kiểm tra tại từng máy chủ.</small></div></main>}
function App(){
 const [expired,setExpired]=useState(false);
 const session=useQuery({queryKey:['session'],enabled:!expired,queryFn:async({signal})=>{const s=await request<Session>('/auth/me',{signal});setCsrf(s.data.csrfToken);return s.data;}});
 const guilds=useQuery({queryKey:['guilds',session.data?.userId],enabled:!expired&&!!session.data&&!session.error,queryFn:async({signal})=>(await request<Membership[]>('/guilds',{signal})).data});
 useEffect(()=>{const logout=()=>{setCsrf(undefined);clearPendingKeys();setExpired(true);void client.cancelQueries();};const refresh=()=>{void client.invalidateQueries({queryKey:['guilds']},{cancelRefetch:false});};window.addEventListener(sessionExpiredEvent,logout);window.addEventListener(guildAccessEvent,refresh);return()=>{window.removeEventListener(sessionExpiredEvent,logout);window.removeEventListener(guildAccessEvent,refresh);};},[]);
 const unauthorized=session.error instanceof ApiFailure&&session.error.status===401;
 useEffect(()=>{if(expired||unauthorized){setCsrf(undefined);clearPendingKeys();client.removeQueries({queryKey:['guild']});client.removeQueries({queryKey:['guilds']});}},[expired,unauthorized]);
 if(expired||unauthorized)return <Login/>;
 if(session.isPending)return <main className="standalone"><Brand/><Loading/></main>;
 if(session.error)return <main className="standalone"><Brand/><Failure error={session.error} retry={()=>void session.refetch()}/></main>;
 if(guilds.isPending)return <main className="standalone"><Brand/><Loading/></main>;
 if(guilds.error)return <main className="standalone"><Brand/><Failure error={guilds.error} retry={()=>void guilds.refetch()}/></main>;
 const gs=guilds.data??[];
 return <Routes><Route path="/" element={<main className="standalone"><Brand/><h1>Chọn máy chủ</h1><p>Máy chủ mà bạn hiện có quyền truy cập.</p>{gs.length?<div className="guild-list">{gs.map(g=><Link key={g.guildId} to={'/g/'+g.guildId+'/overview'} className="guild-option"><strong>{g.name}</strong><span>{g.owner?'Owner':'Member'}</span></Link>)}</div>:<Empty title="Chưa có máy chủ"/>}</main>}/>
 <Route path="/g/:guildId" element={<GuildShell guilds={gs}/>}><Route index element={<Navigate to="overview" replace/>}/><Route path="overview" element={<OverviewPage/>}/><Route path="leveling" element={<LevelingPage/>}/><Route path="economy" element={<EconomyPage/>}/><Route path="reports" element={<ReportsPage/>}/><Route path="moderation" element={<ModerationPage/>}/><Route path="members" element={<MembersPage/>}/><Route path="settings" element={<SettingsPage/>}/><Route path="audit" element={<AuditPage/>}/><Route path="memory" element={<MemoryPage/>}/><Route path="knowledge" element={<KnowledgePage/>}/><Route path="personality" element={<PersonalityPage/>}/><Route path="ai/models" element={<ProvidersPage/>}/><Route path="ai/control" element={<UsagePage/>}/><Route path="learning" element={<LearningPage/>}/><Route path="system" element={<SystemPage/>}/><Route path="events" element={<EventsPage/>}/><Route path="tickets" element={<TicketsPage/>}/><Route path="*" element={<Navigate to="overview" replace/>}/></Route><Route path="*" element={<Navigate to="/" replace/>}/></Routes>;
}
const root=document.getElementById('root');if(!root)throw new Error('Missing root');
createRoot(root).render(<React.StrictMode><QueryClientProvider client={client}><BrowserRouter><App/></BrowserRouter></QueryClientProvider></React.StrictMode>);
