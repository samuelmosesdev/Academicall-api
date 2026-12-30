/** Product upgrade: policies, purchaser-bound cards, staff responsibilities. */
import { randomInt, randomUUID, createHash } from 'crypto';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { handle, HttpError } from '../lib/http';
import { premiumStatus } from '../lib/billing';
import { hasCap, isStaffRole } from '../lib/access';

export const POLICY_DEFAULTS: Record<string, {label:string; group:string; access:string}> = {
  'utme.subjects': { label:'Choose a UTME subject', group:'Aspirants', access:'free' },
  'utme.questions': { label:'Start a UTME session', group:'Aspirants', access:'free' },
  'library.read': { label:'Read course materials', group:'Learning', access:'free' },
  'practice.start': { label:'Start a course practice', group:'Learning', access:'free' },
  'timetable.view': { label:'View class timetable', group:'Planning', access:'free' },
};
export async function policyRows() {
  const rows = await prisma.featurePolicy.findMany();
  const by = new Map(rows.map(r=>[r.key,r]));
  return Object.entries(POLICY_DEFAULTS).map(([key,d])=>({key,...d,...(by.get(key)||{})}));
}
export async function enforcePolicy(userId:string, key:string) {
  const row = await prisma.featurePolicy.findUnique({where:{key}});
  const access = row?.access || POLICY_DEFAULTS[key]?.access || 'free';
  const user = await prisma.user.findUniqueOrThrow({where:{id:userId}});
  if (isStaffRole(user.role)) return;
  if (access==='disabled') throw new HttpError(403,'This feature is currently unavailable.','feature_disabled');
  if (access==='premium') {
    if (!(await premiumStatus(userId)).active) throw new HttpError(403,'Activate a plan to use this feature.','premium_required',{feature:key});
  }
}
export const policies = handle(async (_req,res)=>res.json({items:await policyRows()}));
export const savePolicy = handle(async (req,res)=>{
  const key=String(req.params.key); if(!POLICY_DEFAULTS[key]) throw new HttpError(400,'Unknown feature');
  const body=z.object({access:z.enum(['free','premium','disabled'])}).strict().parse(req.body);
  const item=await prisma.featurePolicy.upsert({where:{key},create:{key,...body},update:body});
  await prisma.activityLog.create({data:{userId:req.user!.id,userName:req.user!.name||req.user!.email,status:'success',action:'feature_policy.updated',meta:{key,...body}}});
  res.json({item});
});
const alphabet='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const digest=(code:string)=>createHash('sha256').update(code).digest('hex');
const publicCard=(c:any)=>{const {codeHash,...rest}=c;return rest;};
export const listCards=handle(async (_req,res)=>{
  const items=await prisma.accessCard.findMany({orderBy:{createdAt:'desc'},take:250});
  res.json({items:items.map(publicCard)});
});
const cardBody=z.object({
  recipients:z.array(z.string().trim().email().max(254).transform(v=>v.toLowerCase())).min(1).max(100),
  plan:z.enum(['pro','annual']).default('pro'),days:z.number().int().min(1).max(730).default(30),
  expiresAt:z.string().datetime().refine(v=>Date.parse(v)>Date.now(),'Expiry must be in the future'),
}).strict();
export const createCards=handle(async(req,res)=>{
  const b=cardBody.parse(req.body);
  const generated=b.recipients.map(email=>{const code=Array.from({length:12},()=>alphabet[randomInt(alphabet.length)]).join('');return {code,email};});
  const items=await prisma.$transaction(async tx=>{
    const result=[];
    for(const {code,email} of generated){
      const c=await tx.accessCard.create({data:{id:randomUUID(),codeHash:digest(code),lastFour:code.slice(-4),assignedEmail:email,plan:b.plan,days:b.days,expiresAt:new Date(b.expiresAt),createdById:req.user!.id}});
      result.push({...publicCard(c),code});
    }
    return result;
  });
  res.status(201).json({items}); // Full codes are returned once and never stored in plaintext.
});
export const revokeCard=handle(async(req,res)=>{
  const result=await prisma.accessCard.updateMany({where:{id:String(req.params.id),status:'issued'},data:{status:'revoked'}});
  if(!result.count) throw new HttpError(409,'Only an unused card can be revoked.');
  res.json({ok:true});
});
export const redeemCard=handle(async(req,res)=>{
  const {code}=z.object({code:z.string().trim().toUpperCase().regex(/^[A-Z0-9]{12}$/)}).strict().parse(req.body);
  const id=req.user!.id;
  const result=await prisma.$transaction(async tx=>{
    // Row lock serialises different requests using the same card. A conditional
    // update below also protects the status transition in every isolation level.
    const rows=await tx.$queryRaw<any[]>`SELECT * FROM access_cards WHERE "codeHash"=${digest(code)} FOR UPDATE`;
    const c=rows[0];
    if(!c||c.assignedEmail!==req.user!.email.toLowerCase()) throw new HttpError(400,'This card is invalid or assigned to another account.');
    if(c.status==='redeemed'&&c.redeemedById===id) return {ok:true,alreadyRedeemed:true,plan:c.plan};
    if(c.status!=='issued'||new Date(c.expiresAt)<=new Date()) throw new HttpError(409,'This card is expired or no longer available.');
    // Lock the purchaser too, so two different cards extend rather than overwrite.
    const purchaser=await tx.$queryRaw<Array<{id:string;emailVerified:boolean}>>`SELECT id, "emailVerified" FROM users WHERE id=${id} FOR UPDATE`;
    if(!purchaser[0]?.emailVerified)throw new HttpError(403,'Verify your account email before redeeming this card.','email_verification_required');
    const current=await tx.subscription.findFirst({where:{userId:id,status:'active',endsAt:{gt:new Date()}},orderBy:{endsAt:'desc'}});
    const startsAt=new Date(); const endsAt=new Date(Math.max(Date.now(),current?.endsAt?.getTime()||0)+c.days*86400000);
    const updated=await tx.accessCard.updateMany({where:{id:c.id,status:'issued'},data:{status:'redeemed',redeemedById:id,redeemedAt:startsAt}});
    if(updated.count!==1) throw new HttpError(409,'This card has already been used.');
    await tx.subscription.create({data:{userId:id,plan:c.plan,status:'active',provider:'access_card',reference:c.id,startsAt,endsAt}});
    await tx.user.update({where:{id},data:{plan:c.plan}});
    await tx.activityLog.create({data:{userId:id,userName:req.user!.name||req.user!.email,status:'success',action:'access_card.redeemed',meta:{cardId:c.id,endsAt:endsAt.toISOString()}}});
    return {ok:true,plan:c.plan,endsAt};
  });
  res.json(result);
});
export const tasks=handle(async(req,res)=>{
 const where=hasCap(req.user!,'staff.manage')?{}:{assigneeId:req.user!.id};
 res.json({items:await prisma.staffTask.findMany({where,orderBy:{createdAt:'desc'},take:100})});
});
export const createTask=handle(async(req,res)=>{
 const b=z.object({title:z.string().trim().min(3).max(200),assigneeId:z.string().uuid(),dueAt:z.string().datetime().optional()}).strict().parse(req.body);
 const user=await prisma.user.findUnique({where:{id:b.assigneeId}});if(!user||user.status!=='active'||!isStaffRole(user.role))throw new HttpError(400,'Choose an active staff account');
 res.status(201).json({item:await prisma.staffTask.create({data:{...b,dueAt:b.dueAt?new Date(b.dueAt):null,createdById:req.user!.id}})});
});
export const updateTask=handle(async(req,res)=>{
 const b=z.object({status:z.enum(['todo','in_progress','done'])}).strict().parse(req.body);
 const task=await prisma.staffTask.findUnique({where:{id:String(req.params.id)}});
 if(!task)throw new HttpError(404,'Task not found');
 if(task.assigneeId!==req.user!.id&&!hasCap(req.user!,'staff.manage'))throw new HttpError(403,'Not your responsibility');
 res.json({item:await prisma.staffTask.update({where:{id:task.id},data:b})});
});

/** Whole-table aggregates; no page-limited document or user counts. */
export const overview=handle(async(_req,res)=>{
 const [totalUsers,activeStaff,documentsUploaded,activeSubscriptions,free,paid]=await Promise.all([
  prisma.user.count({where:{status:{not:'deleted'}}}),
  prisma.user.count({where:{status:'active',role:{in:['admin','manager','support','editor']}}}),
  prisma.document.count(),
  prisma.subscription.groupBy({by:['userId'],where:{status:'active',endsAt:{gt:new Date()}}}),
  prisma.user.count({where:{status:{not:'deleted'},plan:'free'}}),
  prisma.user.count({where:{status:{not:'deleted'},plan:{not:'free'}}}),
 ]);
 res.json({totalUsers,activeStaff,documentsUploaded,activeSubscriptions:activeSubscriptions.length,free,paid});
});
export const growth=handle(async(req,res)=>{
 const months=Math.min(12,Math.max(1,Number(req.query.months)||6));const now=new Date();
 const start=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()-months+1,1));
 const rows=await prisma.$queryRaw<Array<{month:string;count:bigint}>>`SELECT TO_CHAR("createdAt", 'YYYY-MM') AS month, COUNT(*)::bigint AS count FROM users WHERE status <> 'deleted' AND "createdAt">=${start} GROUP BY 1 ORDER BY 1`;
 res.json({months:Array.from({length:months},(_,i)=>{const month=new Date(Date.UTC(start.getUTCFullYear(),start.getUTCMonth()+i,1)).toISOString().slice(0,7);return {month,count:Number(rows.find(r=>r.month===month)?.count||0)};})});
});
