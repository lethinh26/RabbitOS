import { createServer } from 'node:http';
import { describe,expect,it } from 'vitest';
import { isPublicAddress,resolvePublicAddress,providerEndpoint,OpenAICompatibleTransport, encryptProviderKey,decryptProviderKey,type ProviderConfig } from './index.js';
const p=(baseUrl:string,approvedHost:string):ProviderConfig=>({guildId:'g',id:'p',model:'fixture',tier:'FAST',baseUrl,credential:'synthetic',enabled:true,approvalVersion:1,configVersion:1,priceVersion:1,approvedHost,approvedScopes:['synthetic'],capabilities:{jsonSchema:false,jsonMode:true,tools:false,vision:false,embeddings:false},contextLimit:4096,outputLimit:100,inputPriceMicroUsdPerMillion:1,outputPriceMicroUsdPerMillion:1,concurrency:1,rpm:10,tpm:10000});
describe('A-SEC-04/05 SSRF and encrypted keys',()=>{
  it('rejects local, private, link-local, mapped, documented and special IPs',async()=>{
    for(const ip of ['127.0.0.1','10.0.0.1','192.168.1.1','172.16.0.1','169.254.169.254','100.64.1.1','192.0.2.3','198.51.100.3','0.0.0.0','::1','::ffff:127.0.0.1','fc00::1','fe80::1','2001:db8::1','2002:7f00:1::1'])
      expect(isPublicAddress(ip),ip).toBe(false);
    expect(isPublicAddress('8.8.8.8')).toBe(true);
    expect(isPublicAddress('2606:4700:4700::1111')).toBe(true);
    await expect(resolvePublicAddress('provider.example',async()=>[{address:'8.8.8.8',family:4},{address:'127.0.0.1',family:4}])).rejects.toMatchObject({code:'SECURITY'});
    for(const url of ['http://provider.example/v1','https://user:password@provider.example/v1','https://provider.example:8443/v1','https://provider.example/v1?x=1','https://127.0.0.1/v1','https://provider.example./v1'])
      expect(()=>providerEndpoint(p(url,new URL(url).hostname),'chat/completions')).toThrow();
    expect(()=>providerEndpoint(p('https://attacker.example','provider.example'),'chat/completions')).toThrow();
  });
  it('local synthetic mock only, rejects redirect without following it; production refuses mock',async()=>{
    let requests=0;
    const server=createServer((req,res)=>{requests++;req.resume();res.writeHead(302,{Location:'http://127.0.0.1/metadata'});res.end();});
    await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>resolve());});
    try{
      const address=server.address();if(!address||typeof address==='string')throw new Error('missing local address');
      const url='http://127.0.0.1:'+address.port+'/v1';
      const request={path:'chat/completions' as const,body:{model:'fixture'},signal:AbortSignal.timeout(3000),authorize:async()=>{}};
      await expect(new OpenAICompatibleTransport({environment:'production',devMockUrl:url}).send(p(url,'127.0.0.1'),request)).rejects.toMatchObject({code:'SECURITY'});
      await expect(new OpenAICompatibleTransport({environment:'test',devMockUrl:url}).send(p(url,'127.0.0.1'),request)).rejects.toMatchObject({code:'SECURITY'});
      expect(requests).toBe(1);
    }finally{await new Promise<void>((resolve,reject)=>server.close(err=>err?reject(err):resolve()));}
  });
  it('AES-GCM credentials bind guild/provider/version, nonces are unique, tamper fails',()=>{
    const keyring=new Map([[1,Buffer.alloc(32,7)],[2,Buffer.alloc(32,8)]]);
    const a=encryptProviderKey(keyring,1,'g','p','fixture-only'),b=encryptProviderKey(keyring,1,'g','p','fixture-only');
    expect(a.nonce.equals(b.nonce)).toBe(false);
    expect(a.ciphertext.toString()).not.toContain('fixture-only');
    expect(decryptProviderKey(keyring,'g','p',a)).toBe('fixture-only');
    expect(()=>decryptProviderKey(keyring,'other','p',a)).toThrow();
    expect(()=>decryptProviderKey(keyring,'g','p',{...a,key_version:2})).toThrow();
    expect(()=>decryptProviderKey(keyring,'g','p',{...a,tag:Buffer.alloc(16)})).toThrow();
  });
});
