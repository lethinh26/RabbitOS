import {useQuery,useMutation,useQueryClient} from '@tanstack/react-query';
import {useGuild} from './guild';
import {request,guildApi,guildScope,mutationIdentity,retryKey,settleRetryKey} from './api';
export function useGuildQuery<T>(path:string,enabled=true){
 const g=useGuild();
 return useQuery({queryKey:['guild',g.guildId,guildScope(g),path],queryFn:({signal})=>request<T>(guildApi(g.guildId,path),{signal}),enabled,retry:false,staleTime:0});
}
export function useGuildMutation<T=unknown>(){
 const g=useGuild();const client=useQueryClient();
 return useMutation({mutationFn:async(input:{path:string;method?:string;body?:unknown;key?:string})=>{
  const method=input.method??'POST',body=input.body??{},path=guildApi(g.guildId,input.path);
  const identity=await mutationIdentity(g.userId,path,method,body),key=input.key??retryKey(identity);
  try{const result=await request<T>(path,{method,body,key});settleRetryKey(identity,key);return result;}
  catch(error){settleRetryKey(identity,key,error);throw error;}
 },onSuccess:()=>{void client.invalidateQueries({queryKey:['guild',g.guildId,guildScope(g)]});}});
}
