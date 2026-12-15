import {useEffect,useRef,type ReactNode} from 'react';
import {AlertCircle,Inbox,RefreshCw} from 'lucide-react';
import {displayError} from './api';
export function PageHeader({title,description,action}:{title:string;description:string;action?:ReactNode}){return <header className="page-header"><div><h1>{title}</h1><p>{description}</p></div>{action}</header>}
export function Empty({title='Chưa có dữ liệu',description='Dữ liệu phù hợp sẽ xuất hiện tại đây.'}:{title?:string;description?:string}){return <div className="empty"><Inbox size={26}/><strong>{title}</strong><p>{description}</p></div>}
export function Failure({error,retry}:{error:unknown;retry?:()=>void}){return <div role="alert" className="failure"><AlertCircle size={20}/><div><strong>Không thể tải dữ liệu</strong><p>{displayError(error)}</p></div>{retry&&<button className="secondary" onClick={retry}><RefreshCw size={15}/> Thử lại</button>}</div>}
export function Loading(){return <div aria-busy="true" className="skeleton-wrap"><span className="skeleton"/><span className="skeleton"/><span className="skeleton"/><span className="sr-only">Đang tải</span></div>}
export function Status({value}:{value:string}){const labels:Record<string,string>={pending:'Chờ xử lý',in_review:'Đang xem xét',needs_info:'Cần bổ sung',accepted:'Đã chấp nhận',rejected:'Đã từ chối',withdrawn:'Đã rút',active:'Hoạt động',revoked:'Đã thu hồi',expired:'Hết hạn',requested:'Đang chờ',applying:'Đang áp dụng',release_requested:'Đang giải phóng',released:'Đã giải phóng',failed_review:'Cần kiểm tra',ready:'Sẵn sàng',blocked:'Chưa sẵn sàng',confirmed:'Xác nhận',dismissed:'Bỏ qua',overturned:'Đảo quyết định',upheld:'Giữ nguyên',draft:'Bản nháp',published:'Đã xuất bản',off:'Tắt',shadow:'Shadow',assist:'Hỗ trợ',guarded_auto:'Tự động có điều kiện'};return <span className={'status status-'+value}><span aria-hidden="true" className="status-dot"/>{labels[value]??value}</span>}
export function Table({headers,children}:{headers:string[];children:ReactNode}){return <div className="table-scroll"><table><thead><tr>{headers.map((h,i)=><th key={i} scope="col">{h}</th>)}</tr></thead><tbody>{children}</tbody></table></div>}
export function Dialog({title,children,onClose}:{title:string;children:ReactNode;onClose:()=>void}){
 const ref=useRef<HTMLDialogElement>(null);
 useEffect(()=>{const d=ref.current;d?.showModal();return()=>{d?.close();};},[]);
 return <dialog ref={ref} className="dialog" onCancel={e=>{e.preventDefault();onClose();}} aria-label={title}><div className="dialog-heading"><h2>{title}</h2><button className="secondary" onClick={onClose} aria-label="Đóng">Đóng</button></div>{children}</dialog>
}
