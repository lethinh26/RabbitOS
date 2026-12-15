import pino, {type LoggerOptions} from 'pino';
const keys=['token','authorization','cookie','password','secret','apiKey','key','prompt','messages','messageContent','content','evidence','accessToken','refreshToken','body','headers','req','res','error','err'];
const paths=keys.flatMap(k=>[k,'*.'+k,'*.*.'+k,'*.*.*.'+k]);
export function createLogger(service:string,level:LoggerOptions['level']='info'){
  return pino({level,base:{service},redact:{paths,remove:true},serializers:{err:()=>({name:'Error'})}});
}
export type RabbitLogger=ReturnType<typeof createLogger>;
