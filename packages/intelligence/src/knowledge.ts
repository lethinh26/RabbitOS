import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Database } from '@rabbit/database';
import { AppError } from '@rabbit/contracts';
import type { AiGateway, EmbeddingRequest } from '@rabbit/ai-core';
const scopeSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('public')}).strict(),
  z.object({kind:z.literal('staff')}).strict(),
  z.object({kind:z.literal('channels'),channelIds:z.array(z.string().min(1).max(128)).min(1).max(100)}).strict(),
]);
export const knowledgeDraftSchema=z.object({title:z.string().min(1).max(200),body:z.string().min(1).max(100_000),
  source:z.string().max(500),license:z.string().max(500),accessScope:scopeSchema,allowEmbedding:z.boolean().default(false)}).strict();
export type KnowledgeDraft=z.input<typeof knowledgeDraftSchema>;
export type KnowledgeAccess=z.infer<typeof scopeSchema>;
export interface KnowledgeAudience {guildId:string;channelId?:string;staffOnly:boolean;authorize:()=>Promise<boolean>}
export interface KnowledgeHit {documentId:string;version:number;title:string;ordinal:number;text:string;contentHash:string}
type DocumentRow={id:string;title:string;body:string;source:string;license:string;access_scope:KnowledgeAccess;allow_embedding:boolean;version:number;status:'draft'|'published'|'archived'};
type ChunkRow=KnowledgeHit&{embedding?:unknown;embedding_model?:string;embedding_version?:string;embedding_dimension?:number};
const digest=(text:string)=>createHash('sha256').update(text).digest('hex');
export function chunkDocument(body:string):{ordinal:number;text:string;contentHash:string}[]{
  // Conservative byte bound approximates token limits; split by words, with 30-word overlap.
  const words=body.trim().split(/\s+/u).filter(Boolean);
  const result:{ordinal:number;text:string;contentHash:string}[]=[];
  let i=0;
  while(i<words.length){
    let end=i,bytes=0;const chunk:string[]=[];
    while(end<words.length&&chunk.length<180){
      const word=words[end]!,wordBytes=Buffer.byteLength(word,'utf8');
      if(wordBytes>1800)throw new AppError('VALIDATION','Knowledge document contains an oversized unbroken token');
      if(chunk.length&&bytes+wordBytes+1>1800)break;
      chunk.push(word);bytes+=wordBytes+1;end++;
    }
    const text=chunk.join(' ');
    result.push({ordinal:result.length,text,contentHash:digest(text)});
    if(result.length>500)throw new AppError('VALIDATION','Knowledge document has too many chunks');
    if(end===words.length)break;i=Math.max(i+1,end-30);
  }
  return result;
}
function draftFrom(row:DocumentRow){return {title:row.title,body:row.body,source:row.source,license:row.license,accessScope:row.access_scope,allowEmbedding:row.allow_embedding};}
export class PgKnowledgeStore {
  constructor(private readonly db:Database){}
  async list(guildId:string):Promise<unknown[]>{return (await this.db.query('SELECT id,title,source,license,access_scope,allow_embedding,version,status,updated_at FROM knowledge_documents WHERE guild_id=$1 ORDER BY updated_at DESC,id LIMIT 100',[guildId])).rows;}
  async createDraft(guildId:string,input:KnowledgeDraft):Promise<{id:string;version:number}>{
    const d=knowledgeDraftSchema.parse(input),id=randomUUID();
    await this.db.query('INSERT INTO knowledge_documents(guild_id,id,title,body,source,license,access_scope,allow_embedding) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [guildId,id,d.title,d.body,d.source,d.license,d.accessScope,d.allowEmbedding]);
    return {id,version:1};
  }
  async saveDraft(guildId:string,id:string,expectedVersion:number,input:KnowledgeDraft):Promise<{draftVersion:number}>{
    const d=knowledgeDraftSchema.parse(input);
    return this.db.transaction(async client=>{
      const row=(await client.query<DocumentRow>('SELECT * FROM knowledge_documents WHERE guild_id=$1 AND id=$2 FOR UPDATE',[guildId,id])).rows[0];
      if(!row||row.version!==expectedVersion||row.status==='archived')throw new AppError('CONFLICT','Knowledge version changed');
      const result=(await client.query<{draft_version:number}>(`INSERT INTO knowledge_document_drafts(guild_id,document_id,base_version,title,body,source,license,access_scope,allow_embedding)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(guild_id,document_id) DO UPDATE SET draft_version=knowledge_document_drafts.draft_version+1,
        base_version=excluded.base_version,title=excluded.title,body=excluded.body,source=excluded.source,license=excluded.license,access_scope=excluded.access_scope,allow_embedding=excluded.allow_embedding RETURNING draft_version`,
        [guildId,id,expectedVersion,d.title,d.body,d.source,d.license,d.accessScope,d.allowEmbedding])).rows[0]!;
      return {draftVersion:result.draft_version};
    });
  }
  async publish(guildId:string,id:string,expectedVersion:number,expectedDraftVersion?:number):Promise<{version:number;changedChunks:number}>{
    return this.db.transaction(async client=>{
      const current=(await client.query<DocumentRow>('SELECT * FROM knowledge_documents WHERE guild_id=$1 AND id=$2 FOR UPDATE',[guildId,id])).rows[0];
      if(!current||current.version!==expectedVersion||current.status==='archived')throw new AppError('CONFLICT','Knowledge version changed');
      const draft=(await client.query<DocumentRow&{base_version:number;draft_version:number}>('SELECT * FROM knowledge_document_drafts WHERE guild_id=$1 AND document_id=$2',[guildId,id])).rows[0];
      if(draft&&(draft.base_version!==expectedVersion||draft.draft_version!==expectedDraftVersion))throw new AppError('CONFLICT','Knowledge draft changed');
      if(!draft&&current.status==='published')throw new AppError('CONFLICT','No new draft');
      const d=knowledgeDraftSchema.parse(draftFrom(draft??current)),version=current.status==='draft'?current.version:current.version+1;
      const chunks=chunkDocument(d.body),old=(await client.query<{content_hash:string;embedding_model:string|null;embedding_version:string|null;embedding_dimension:number|null;embedding:unknown}>(
        'SELECT content_hash,embedding_model,embedding_version,embedding_dimension,embedding FROM knowledge_chunks WHERE guild_id=$1 AND document_id=$2 AND document_version=$3',[guildId,id,current.version])).rows;
      // Scope changes invalidate vectors as well; do not reuse a vector associated with a previous access classification.
      const reuse=d.allowEmbedding&&current.allow_embedding&&JSON.stringify(d.accessScope)===JSON.stringify(current.access_scope);
      const previous=new Map(old.map(row=>[row.content_hash,row]));
      await client.query(`INSERT INTO knowledge_document_revisions(guild_id,document_id,version,title,body,source,license,access_scope,allow_embedding)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[guildId,id,version,d.title,d.body,d.source,d.license,d.accessScope,d.allowEmbedding]);
      await client.query('DELETE FROM knowledge_chunks WHERE guild_id=$1 AND document_id=$2',[guildId,id]);
      let changedChunks=0;
      for(const chunk of chunks){
        const existing=reuse?previous.get(chunk.contentHash):undefined;
        if(!existing)changedChunks++;
        await client.query(`INSERT INTO knowledge_chunks(guild_id,document_id,document_version,ordinal,text,content_hash,embedding_model,embedding_version,embedding_dimension,embedding)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [guildId,id,version,chunk.ordinal,chunk.text,chunk.contentHash,existing?.embedding_model??null,existing?.embedding_version??null,existing?.embedding_dimension??null,existing?.embedding?JSON.stringify(existing.embedding):null]);
      }
      await client.query(`UPDATE knowledge_documents SET title=$3,body=$4,source=$5,license=$6,access_scope=$7,allow_embedding=$8,version=$9,status='published',updated_at=now()
        WHERE guild_id=$1 AND id=$2`,[guildId,id,d.title,d.body,d.source,d.license,d.accessScope,d.allowEmbedding,version]);
      await client.query('DELETE FROM knowledge_document_drafts WHERE guild_id=$1 AND document_id=$2',[guildId,id]);
      return {version,changedChunks};
    });
  }
  async archive(guildId:string,id:string,expectedVersion:number):Promise<void>{
    await this.db.transaction(async client=>{
      const updated=await client.query("UPDATE knowledge_documents SET status='archived',version=version+1,updated_at=now() WHERE guild_id=$1 AND id=$2 AND version=$3",[guildId,id,expectedVersion]);
      if(!updated.rowCount)throw new AppError('CONFLICT','Knowledge version changed');
      await client.query('DELETE FROM knowledge_chunks WHERE guild_id=$1 AND document_id=$2',[guildId,id]);
      await client.query('DELETE FROM knowledge_document_drafts WHERE guild_id=$1 AND document_id=$2',[guildId,id]);
    });
  }
  /** Caller supplies verified destination audience, not merely requester role. ACL is in SQL before ranking. */
  async search(audience:KnowledgeAudience,query:string,limit=5):Promise<KnowledgeHit[]>{
    if(!await audience.authorize())throw new AppError('FORBIDDEN','Knowledge access denied');
    if(!query.trim()||query.length>500||!Number.isInteger(limit)||limit<1||limit>5)throw new AppError('VALIDATION','Invalid knowledge query');
    const rows=(await this.db.query<KnowledgeHit>(`WITH allowed AS MATERIALIZED (
      SELECT c.document_id "documentId",c.document_version version,d.title,c.ordinal,c.text,c.content_hash "contentHash",c.search_vector
      FROM knowledge_chunks c JOIN knowledge_documents d ON (d.guild_id,d.id,d.version)=(c.guild_id,c.document_id,c.document_version)
      WHERE d.guild_id=$1 AND d.status='published' AND (
        d.access_scope->>'kind'='public' OR (d.access_scope->>'kind'='staff' AND $3::boolean) OR
        (d.access_scope->>'kind'='channels' AND (d.access_scope->'channelIds') ? $4::text))
      )
      SELECT "documentId",version,title,ordinal,text,"contentHash" FROM allowed
      WHERE lower(title)=lower($2) OR search_vector @@ plainto_tsquery('simple',$2)
      ORDER BY (lower(title)=lower($2)) DESC,ts_rank(search_vector,plainto_tsquery('simple',$2)) DESC,"documentId",ordinal LIMIT $5`,
      [audience.guildId,query.trim(),audience.staffOnly,audience.channelId??'',limit])).rows;
    if(!await audience.authorize())throw new AppError('FORBIDDEN','Knowledge access changed');
    return rows;
  }
  async isCurrent(audience:KnowledgeAudience,hits:readonly KnowledgeHit[]):Promise<boolean>{
    if(!await audience.authorize()||hits.length>5)return false;
    for(const hit of hits){
      const found=(await this.db.query(`SELECT 1 FROM knowledge_documents d JOIN knowledge_chunks c ON (d.guild_id,d.id,d.version)=(c.guild_id,c.document_id,c.document_version)
        WHERE d.guild_id=$1 AND d.id=$2 AND d.version=$3 AND c.ordinal=$4 AND c.content_hash=$5 AND d.status='published'
        AND (d.access_scope->>'kind'='public' OR (d.access_scope->>'kind'='staff' AND $6::boolean) OR (d.access_scope->>'kind'='channels' AND (d.access_scope->'channelIds') ? $7::text))`,
        [audience.guildId,hit.documentId,hit.version,hit.ordinal,hit.contentHash,audience.staffOnly,audience.channelId??''])).rowCount;
      if(!found)return false;
    }
    return await audience.authorize();
  }
  async embedChunk(gateway:Pick<AiGateway,'embed'>,input:{guildId:string;documentId:string;version:number;ordinal:number;scope:Omit<EmbeddingRequest,'text'|'dimensions'>;dimensions:number;modelVersion:string}):Promise<void>{
    if(input.scope.guildId!==input.guildId||input.scope.task!=='embedding'||!input.scope.scopes.includes('knowledge')||!await input.scope.authorize())throw new AppError('FORBIDDEN','Embedding scope denied');
    const query=`SELECT c.text,c.content_hash FROM knowledge_chunks c JOIN knowledge_documents d ON (d.guild_id,d.id,d.version)=(c.guild_id,c.document_id,c.document_version)
      WHERE d.guild_id=$1 AND d.id=$2 AND d.version=$3 AND c.ordinal=$4 AND d.status='published' AND d.allow_embedding`;
    const values=[input.guildId,input.documentId,input.version,input.ordinal];
    const row=(await this.db.query<{text:string;content_hash:string}>(query,values)).rows[0];if(!row)throw new AppError('FORBIDDEN','Embedding disabled or stale');
    const authorize=async()=>await input.scope.authorize()&&!!(await this.db.query(query,values)).rowCount;
    const result=await gateway.embed({...input.scope,text:row.text,dimensions:input.dimensions,authorize});
    if(!await authorize())throw new AppError('FORBIDDEN','Embedding scope changed');
    await this.db.query(`UPDATE knowledge_chunks c SET embedding=$6,embedding_model=$7,embedding_version=$8,embedding_dimension=$9 FROM knowledge_documents d
      WHERE (d.guild_id,d.id,d.version)=(c.guild_id,c.document_id,c.document_version) AND c.guild_id=$1 AND c.document_id=$2 AND c.document_version=$3 AND c.ordinal=$4
      AND c.content_hash=$5 AND d.status='published' AND d.allow_embedding`,[...values,row.content_hash,JSON.stringify(result.output),result.model,input.modelVersion,input.dimensions]);
  }
  async vectorSearch(audience:KnowledgeAudience,vector:readonly number[],model:string,modelVersion:string):Promise<KnowledgeHit[]>{
    if(!await audience.authorize()||!vector.length||vector.length>8192||vector.some(v=>!Number.isFinite(v)))throw new AppError('FORBIDDEN','Invalid vector retrieval');
    const rows=(await this.db.query<ChunkRow>(`SELECT c.document_id "documentId",c.document_version version,d.title,c.ordinal,c.text,c.content_hash "contentHash",c.embedding
      FROM knowledge_chunks c JOIN knowledge_documents d ON (d.guild_id,d.id,d.version)=(c.guild_id,c.document_id,c.document_version)
      WHERE d.guild_id=$1 AND d.status='published' AND d.allow_embedding AND c.embedding_model=$2 AND c.embedding_version=$3 AND c.embedding_dimension=$4
      AND (d.access_scope->>'kind'='public' OR (d.access_scope->>'kind'='staff' AND $5::boolean) OR (d.access_scope->>'kind'='channels' AND (d.access_scope->'channelIds') ? $6::text))
      ORDER BY c.document_id,c.ordinal LIMIT 200`,[audience.guildId,model,modelVersion,vector.length,audience.staffOnly,audience.channelId??''])).rows;
    const norm=Math.sqrt(vector.reduce((s,v)=>s+v*v,0));
    const ranked=rows.flatMap(row=>{
      const e=row.embedding;
      if(!Array.isArray(e)||e.length!==vector.length||e.some(v=>typeof v!=='number'||!Number.isFinite(v)))return [];
      const v=e as number[],n=Math.sqrt(v.reduce((s,x)=>s+x*x,0));if(!n||!norm)return [];
      return [{row,score:v.reduce((s,x,i)=>s+x*vector[i]!,0)/(n*norm)}];
    }).sort((a,b)=>b.score-a.score).slice(0,5).map(({row})=>({documentId:row.documentId,version:row.version,title:row.title,ordinal:row.ordinal,text:row.text,contentHash:row.contentHash}));
    if(!await this.isCurrent(audience,ranked))throw new AppError('FORBIDDEN','Knowledge access changed');
    return ranked;
  }
  async invalidateEmbeddings(guildId:string,model:string,modelVersion:string,dimensions:number):Promise<number>{
    return (await this.db.query(`UPDATE knowledge_chunks SET embedding=NULL,embedding_model=NULL,embedding_version=NULL,embedding_dimension=NULL
      WHERE guild_id=$1 AND embedding IS NOT NULL AND (embedding_model<>$2 OR embedding_version<>$3 OR embedding_dimension<>$4)`,[guildId,model,modelVersion,dimensions])).rowCount??0;
  }
}
export {PgKnowledgeStore as KnowledgeStore};
