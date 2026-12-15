import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AiError, type AiRequest, type AiResult, type AdmissionStore, type ConcurrencyGate, type EmbeddingRequest, type ProviderConfig, type ProviderRegistry, type ProviderTransport, type RequestScope, type Reservation, type Usage, type TransportRequest } from './types.js';

const maxAttempts = 3;
const maxDeadlineMs = 30_000;
const finiteInt = (value: number, min: number, max: number) => Number.isSafeInteger(value) && value >= min && value <= max;
const idValid = (s: string) => typeof s === 'string' && s.length > 0 && s.length <= 128;
const usageSchema = z.object({
  prompt_tokens: z.number().int().nonnegative().max(10_000_000),
  completion_tokens: z.number().int().nonnegative().max(10_000_000).optional(),
  prompt_tokens_details: z.object({ cached_tokens: z.number().int().nonnegative().max(10_000_000).optional() }).optional(),
});
const completionSchema = z.object({ choices: z.array(z.object({ finish_reason: z.literal('stop'), message: z.object({ content: z.string().max(524_288), refusal: z.string().nullable().optional(), tool_calls: z.array(z.unknown()).optional() }) })).length(1) });
const embeddingSchema = z.object({ data: z.array(z.object({ index: z.literal(0), embedding: z.array(z.number().finite()).min(1).max(8192) })).length(1) });
function usageOf(raw: unknown, embedding: boolean): Usage | null {
  if (typeof raw !== 'object' || raw === null || !('usage' in raw)) return null;
  const p = usageSchema.safeParse(raw.usage);
  if (!p.success || (!embedding && p.data.completion_tokens === undefined) || (p.data.prompt_tokens_details?.cached_tokens ?? 0) > p.data.prompt_tokens) return null;
  return { inputTokens: p.data.prompt_tokens, outputTokens: p.data.completion_tokens ?? 0, ...(p.data.prompt_tokens_details?.cached_tokens === undefined ? {} : { cachedTokens: p.data.prompt_tokens_details.cached_tokens }) };
}
function cost(provider: ProviderConfig, input: number, output: number): number {
  const n = (BigInt(input) * BigInt(provider.inputPriceMicroUsdPerMillion) + BigInt(output) * BigInt(provider.outputPriceMicroUsdPerMillion) + 999_999n) / 1_000_000n;
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new AiError('BUDGET');
  return Number(n);
}
function validateScope(r: RequestScope, now: number) {
  if (![r.guildId,r.userId,r.requestId,r.promptVersion].every(idValid) || !finiteInt(r.configVersion,0,Number.MAX_SAFE_INTEGER) ||
      !finiteInt(r.policyVersion,0,Number.MAX_SAFE_INTEGER) || !r.scopes.length || r.scopes.length > 6 ||
      r.scopes.some(s => !['synthetic','public_chat','private_chat','case_evidence','knowledge','preferences'].includes(s)) ||
      !['FAST','BALANCED','ADVANCED'].includes(r.tier) || !['chat','moderation','report','summary','admin','embedding','evaluation','probe'].includes(r.task) ||
      typeof r.authorize !== 'function' || Object.values(r.budget).some(n => !finiteInt(n,0,Number.MAX_SAFE_INTEGER))) throw new AiError('FORBIDDEN');
  if ((r.task === 'probe' || r.task === 'evaluation') && r.scopes.some(s => s !== 'synthetic')) throw new AiError('FORBIDDEN');
  if (!finiteInt(r.deadlineAt,now+1,now+maxDeadlineMs)) throw new AiError('DEADLINE');
}
function providerEligible(p: ProviderConfig, r: RequestScope, inputTokens: number, outputTokens: number, embedding: boolean, dimensions?: number, requires: AiRequest<unknown>['requires'] = []): boolean {
  return p.enabled && p.guildId === r.guildId && p.tier === r.tier && idValid(p.id) && idValid(p.model) &&
    p.approvalVersion > 0 && finiteInt(p.configVersion,0,Number.MAX_SAFE_INTEGER) && finiteInt(p.priceVersion,0,Number.MAX_SAFE_INTEGER) &&
    typeof p.credential === 'string' && p.credential.length > 0 && r.scopes.every(s=>p.approvedScopes.includes(s)) &&
    finiteInt(p.contextLimit,1,10_000_000) && finiteInt(p.outputLimit,1,10_000_000) && p.contextLimit >= inputTokens + outputTokens && p.outputLimit >= outputTokens &&
    finiteInt(p.concurrency,1,4) && finiteInt(p.rpm,1,1_000_000) && finiteInt(p.tpm,1,100_000_000) &&
    finiteInt(p.inputPriceMicroUsdPerMillion,0,1_000_000_000_000) && finiteInt(p.outputPriceMicroUsdPerMillion,0,1_000_000_000_000) &&
    requires.every(c=>p.capabilities[c]) && (!embedding || (p.capabilities.embeddings && p.embeddingDimensions === dimensions));
}
function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new AiError('DEADLINE'));
  return new Promise((resolve,reject) => {
    const abort = () => { clearTimeout(timer); reject(new AiError('DEADLINE')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort',abort); resolve(); }, ms);
    signal.addEventListener('abort',abort,{once:true});
  });
}
function safeError(err: unknown): AiError { return err instanceof AiError ? err : new AiError('UPSTREAM'); }
interface Circuit { failures: number[]; openUntil: number; probing: boolean }

export class AiGateway {
  private readonly clock: () => number;
  private readonly inFlight = new Set<string>();
  private readonly circuits = new Map<string,Circuit>();
  constructor(private readonly options: { registry: ProviderRegistry; admission: AdmissionStore; transport: ProviderTransport; concurrency?: ConcurrencyGate; clock?: () => number }) {
    this.clock = options.clock ?? Date.now;
  }
  async complete<T>(r: AiRequest<T>, signal?: AbortSignal): Promise<AiResult<T>> {
    if (r.task === 'embedding' || !finiteInt(r.maxOutputTokens,1,8192) || r.messages.length === 0 || r.messages.length > 32 ||
        r.messages.some(m => !['system','user','assistant'].includes(m.role) || typeof m.content !== 'string' || m.content.length > 100_000)) throw new AiError('FORBIDDEN');
    const schema = r.jsonSchema ?? z.toJSONSchema(r.schema) as Record<string,unknown>;
    // Conservative upper bound without provider tokenizer: at most one token per UTF-8 byte plus frame overhead.
    const inputTokens = Buffer.byteLength(JSON.stringify({messages:r.messages,schema}),'utf8') + 128;
    if (inputTokens > 131_072) throw new AiError('BUDGET');
    return this.run(r,inputTokens,r.maxOutputTokens,'chat/completions',false,
      p=>({ model:p.model,messages:r.messages,max_tokens:r.maxOutputTokens,stream:false,
        ...(p.capabilities.jsonSchema ? { response_format:{type:'json_schema',json_schema:{name:'rabbit_response',strict:true,schema}} } :
          p.capabilities.jsonMode ? {response_format:{type:'json_object'}} : {}) }),
      raw=>{
        const parsed=completionSchema.safeParse(raw);
        if (!parsed.success) throw new AiError('INVALID_OUTPUT');
        const msg=parsed.data.choices[0]!.message;
        if (msg.refusal || msg.tool_calls?.length) throw new AiError('INVALID_OUTPUT');
        let decoded:unknown;
        try { decoded=JSON.parse(msg.content); } catch { throw new AiError('INVALID_OUTPUT'); }
        const valid=r.schema.safeParse(decoded);
        if (!valid.success) throw new AiError('INVALID_OUTPUT');
        return valid.data;
      },signal,undefined,r.requires);
  }
  async embed(r: EmbeddingRequest, signal?: AbortSignal): Promise<AiResult<number[]>> {
    if (r.task !== 'embedding' || !finiteInt(r.dimensions,1,8192) || typeof r.text !== 'string' || r.text.length < 1 || r.text.length > 32_768 || r.scopes.some(s=>s!=='synthetic'&&s!=='knowledge')) throw new AiError('FORBIDDEN');
    return this.run(r,Buffer.byteLength(r.text,'utf8')+128,0,'embeddings',true,
      p=>({model:p.model,input:r.text,dimensions:r.dimensions,encoding_format:'float'}),
      raw=>{
        const parsed=embeddingSchema.safeParse(raw);
        if (!parsed.success || parsed.data.data[0]!.embedding.length !== r.dimensions) throw new AiError('INVALID_OUTPUT');
        return parsed.data.data[0]!.embedding;
      },signal,r.dimensions);
  }
  private key(p: ProviderConfig) { return JSON.stringify([p.guildId,p.id,p.configVersion,p.approvalVersion]); }
  private getCircuit(p: ProviderConfig): Circuit {
    const key=this.key(p), now=this.clock();
    if (this.circuits.size >= 1024) for (const [k,c] of this.circuits) if (c.openUntil < now && !c.probing && c.failures.every(t=>t<now-60_000)) this.circuits.delete(k);
    let c=this.circuits.get(key);
    if (!c) { c={failures:[],openUntil:0,probing:false}; if(this.circuits.size >= 4096) throw new AiError('BUSY'); this.circuits.set(key,c); }
    return c;
  }
  private async run<T>(r: RequestScope, inputTokens: number, outputTokens: number, path: TransportRequest['path'], embedding: boolean,
    body: (p:ProviderConfig)=>Record<string,unknown>, validate:(raw:unknown)=>T, external?:AbortSignal, dimensions?:number, requires?:AiRequest<unknown>['requires']):Promise<AiResult<T>> {
    const start=this.clock(); validateScope(r,start);
    const key=JSON.stringify([r.guildId,r.requestId]);
    if(this.inFlight.has(key)) throw new AiError('DUPLICATE');
    if(this.inFlight.size>=1000) throw new AiError('BUSY');
    this.inFlight.add(key);
    const deadline=AbortSignal.timeout(Math.max(1,r.deadlineAt-start));
    const signal=external?AbortSignal.any([external,deadline]):deadline;
    const guard = async(p?:ProviderConfig) => {
      if(signal.aborted || this.clock()>=r.deadlineAt) throw new AiError('DEADLINE');
      if(!await r.authorize() || (p && !await this.options.registry.isCurrent(p,r))) throw new AiError('FORBIDDEN');
      if(signal.aborted || this.clock()>=r.deadlineAt) throw new AiError('DEADLINE');
    };
    let attempts=0, formatRetried=false, last=new AiError('UNSUPPORTED');
    try {
      await guard();
      const candidates=(await this.options.registry.list(r)).filter(p=>providerEligible(p,r,inputTokens,outputTokens,embedding,dimensions,requires));
      if (!candidates.length) throw last;
      const eligible=r.fallbackEnabled?candidates:candidates.slice(0,1);
      for(const p of eligible) {
        const circuit=this.getCircuit(p);
        if(circuit.openUntil>this.clock() || circuit.probing) { last=new AiError('UPSTREAM'); continue; }
        if(circuit.openUntil>0) circuit.probing=true;
        try {
          while(attempts<maxAttempts) {
            await guard(p);
            const now=this.clock();
            const reservation:Reservation={
              id:createHash('sha256').update(JSON.stringify([r.guildId,r.requestId,attempts])).digest('hex'),
              requestId:r.requestId,guildId:r.guildId,userId:r.userId,providerId:p.id,task:r.task,attempt:attempts,
              priceVersion:p.priceVersion,now,deadlineAt:r.deadlineAt,estimatedCost:cost(p,inputTokens,outputTokens),estimatedTokens:inputTokens+outputTokens,
              budget:r.budget,urgent:r.urgent===true && r.task==='moderation',concurrency:p.concurrency,rpm:p.rpm,tpm:p.tpm,
            };
            let reserved=false, acquired=false, usage:Usage|null=null, actualCost:number|null=null;
            let status:string='unknown';
            try {
              if(this.options.concurrency) { await this.options.concurrency.acquire(reservation); acquired=true; }
              await this.options.admission.reserve(reservation); reserved=true; attempts++;
              // The transport rechecks authorization once more after DNS and before connecting.
              await guard(p);
              const raw=await this.options.transport.send(p,{path,body:body(p),signal,authorize:()=>guard(p)});
              usage=usageOf(raw,embedding);
              actualCost=usage?cost(p,usage.inputTokens,usage.outputTokens):null;
              const output=validate(raw);
              await guard(p);
              status='completed'; circuit.failures=[]; circuit.openUntil=0;
              return {output,providerId:p.id,model:p.model,approvalVersion:p.approvalVersion,usage,usageEstimated:usage===null,costMicroUsd:actualCost??reservation.estimatedCost,attempts,latencyMs:this.clock()-start,
                ...(p.modelId&&Number.isSafeInteger(p.modelVersion)?{providerBinding:{providerId:p.id,model:p.model,modelId:p.modelId,modelVersion:p.modelVersion!,approvalVersion:p.approvalVersion,providerVersion:p.configVersion,priceVersion:p.priceVersion}}:{})};
            } catch(err) {
              last=safeError(err); status=last.code;
              if(last.code==='PROVIDER_AUTH') {
                await this.options.registry.disable?.(p);
                circuit.openUntil=this.clock()+60_000;
              } else if(['UPSTREAM','TIMEOUT','RATE_LIMITED','INVALID_OUTPUT'].includes(last.code) && reserved) {
                circuit.failures=circuit.failures.filter(t=>t>this.clock()-60_000);
                circuit.failures.push(this.clock());
                if(circuit.failures.length>=5 || circuit.probing) circuit.openUntil=this.clock()+60_000;
              }
            } finally {
              try {
                if(reserved) await this.options.admission.settle(reservation,{costMicroUsd:actualCost,usage,status});
              } finally {
                if(acquired) await this.options.concurrency?.release(reservation);
              }
            }
            // A budget/revocation/duplicate denial is not a reason to try another provider.
            if(['FORBIDDEN','DEADLINE','BUDGET','BUSY','DUPLICATE','SECURITY','DISABLED'].includes(last.code)) throw last;
            if(!reserved || last.code==='PROVIDER_AUTH' || last.code==='UNSUPPORTED' || circuit.openUntil>this.clock()) break;
            if(last.code==='INVALID_OUTPUT') { if(formatRetried) break; formatRetried=true; }
            else if(!['UPSTREAM','TIMEOUT','RATE_LIMITED'].includes(last.code)) break;
            if(attempts>=maxAttempts) break;
            const wait=last.retryAfterMs??Math.min(1000,100*2**(attempts-1));
            if(this.clock()+wait>=r.deadlineAt || signal.aborted) throw new AiError('DEADLINE');
            await delay(wait,signal);
          }
        } finally { circuit.probing=false; }
        if(attempts>=maxAttempts) break;
      }
      throw last;
    } catch(err) { throw safeError(err); }
    finally { this.inFlight.delete(key); }
  }
}
