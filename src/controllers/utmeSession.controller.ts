import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomInt, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { handle, HttpError } from '../lib/http';
import { enforcePolicy } from './upgrade.controller';
const slug=z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(60);
const root=path.resolve(process.env.UTME_BANK_DIR||'assets/utme-bank');
async function file(name:string){try{return JSON.parse(await readFile(path.join(root,name+'.json'),'utf8'));}catch{throw new HttpError(503,'The test service is being prepared. Please try again later.');}}
async function subject(name:string){
 const base=await file(slug.parse(name));
 const patches=await prisma.utmeQuestionPatch.findMany({where:{slug:name}});
 const qs=new Map<string,any>(base.questions.map((q:any)=>[String(q.id),q]));
 for(const p of patches){if(p.status==='removed')qs.delete(p.qid);else if(p.data)qs.set(p.qid,{...(qs.get(p.qid)||{}),...(p.data as any),id:p.qid});}
 return {...base,questions:[...qs.values()]};
}
/** Inventory is deliberately projected out at the API boundary. */
export const catalog=handle(async(req,res)=>{
 await enforcePolicy(req.user!.id,'utme.subjects');
 const index=await file('index');
 res.setHeader('Cache-Control','private, no-store');
 res.json({subjects:index.subjects.map((s:any)=>({slug:s.slug,name:s.name}))});
});
export const adminBank=handle(async(req,res)=>res.json(await subject(slug.parse(req.params.slug))));
export const adminIndex=handle(async(_req,res)=>res.json(await file('index')));
const config=z.object({
 test:z.enum(['focused','full']),subject:slug.optional(),others:z.array(slug).length(3).optional(),
 style:z.enum(['exam','practice']).default('exam'),
}).strict(); // count, limit, questionCount etc. are rejected rather than trusted.
export const start=handle(async(req,res)=>{
 await enforcePolicy(req.user!.id,'utme.subjects');
 await enforcePolicy(req.user!.id,'utme.questions');
 const b=config.parse(req.body);
 const chosen=b.test==='full'?['use-of-english',...(b.others||[])]:[b.subject||''];
 if((b.test==='full'&&chosen.length!==4)||new Set(chosen).size!==chosen.length)throw new HttpError(400,'Choose a valid subject combination.');
 const index=await file('index');
 if(chosen.some(s=>!index.subjects.some((m:any)=>m.slug===s)))throw new HttpError(400,'Choose an available subject.');
 const questions:any[]=[];const subjects:any[]=[];const passages:Record<string,any>={};const topicNames:Record<string,any>={};
 for(const name of chosen){
   const sub=await subject(name);const pool=[...sub.questions];
   // Quantity is a server-owned rule; there is no bank or quantity DTO for candidates.
   const take=name==='use-of-english'?60:40;
   for(let i=pool.length-1;i>0;i--){const j=randomInt(i+1);[pool[i],pool[j]]=[pool[j],pool[i]];}
   const picked=pool.slice(0,take);
   if(!picked.length)throw new HttpError(409,'This subject is temporarily unavailable. Choose another subject.');
   for(const q of picked){questions.push({...q,slug:name,key:`${name}:${q.id}`});if(q.p!=null)passages[`${name}:${q.p}`]=sub.passages?.[q.p];}
   subjects.push({slug:name,name:sub.subject||name,rtl:sub.rtl||false,count:picked.length,topicNames:[]});topicNames[name]=sub.topics||[];
 }
 res.setHeader('Cache-Control','private, no-store');
 res.status(201).json({id:randomUUID(),mode:'mixed',style:b.style,countMode:'standard',subjects,questions,passages,topicNames,timeLimitSec:b.style==='exam'?Math.round(questions.length*40):null,startedAt:Date.now(),answers:{},flags:[],current:0});
});
