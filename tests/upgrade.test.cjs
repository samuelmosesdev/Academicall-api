const {test,before,after}=require('node:test');const assert=require('node:assert/strict');const {PrismaClient}=require('@prisma/client');const jwt=require('jsonwebtoken');
// Run only against the isolated demo database, never a deployment.
if(!process.env.DATABASE_URL?.includes('127.0.0.1:55432/academicall_upgrade'))throw new Error('Use the isolated upgrade database');
const db=new PrismaClient();const base=process.env.UPGRADE_API_URL||'http://127.0.0.1:4000/api/v1';let admin,student,aspirant,support;
const token=user=>jwt.sign({sub:user.id,email:user.email,role:user.role},process.env.JWT_SECRET||'dev-secret-not-for-production',{expiresIn:'10m'});
async function request(user,path,method='GET',body){const r=await fetch(base+path,{method,headers:{authorization:`Bearer ${token(user)}`,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});return {status:r.status,body:await r.json()};}
before(async()=>{[admin,student,aspirant,support]=await Promise.all(['admin','student','aspirant','support'].map(n=>db.user.findUniqueOrThrow({where:{email:n+'@example.test'}})));await db.featurePolicy.updateMany({data:{access:'free'}});});
after(async()=>{await db.featurePolicy.updateMany({data:{access:'free'}});await db.$disconnect();});
test('candidate catalog excludes inventory and static bank paths are absent',async()=>{
 const r=await request(aspirant,'/utme/catalog');assert.equal(r.status,200);assert.ok(r.body.subjects.length>0);for(const s of r.body.subjects)assert.deepEqual(Object.keys(s).sort(),['name','slug']);
 assert.equal((await request(aspirant,'/admin/utme/bank')).status,403);assert.equal((await request(aspirant,'/utme/patches')).status,403);
});
test('question quantity controls are rejected, session quantity is server owned',async()=>{
 assert.equal((await request(aspirant,'/utme/sessions','POST',{test:'focused',subject:'biology',count:1})).status,400);
 const r=await request(aspirant,'/utme/sessions','POST',{test:'focused',subject:'biology',style:'exam'});assert.equal(r.status,201);assert.equal(r.body.questions.length,40);assert.equal(r.body.timeLimitSec,1600);assert.equal(r.body.subjects[0].count,40);assert.ok(!('inventory' in r.body));
});
test('policies enforce subject selection, questions and staff permissions',async()=>{
 assert.equal((await request(support,'/admin/access/policies/utme.subjects','PUT',{access:'premium'})).status,403);
 await db.subscription.deleteMany({where:{userId:aspirant.id}});await db.user.update({where:{id:aspirant.id},data:{plan:'free'}});
 assert.equal((await request(admin,'/admin/access/policies/utme.subjects','PUT',{access:'premium'})).status,200);
 assert.equal((await request(aspirant,'/utme/catalog')).status,403);
 await request(admin,'/admin/access/policies/utme.subjects','PUT',{access:'free'});
 await request(admin,'/admin/access/policies/utme.questions','PUT',{access:'disabled'});
 assert.equal((await request(aspirant,'/utme/sessions','POST',{test:'focused',subject:'biology'})).status,403);
 await request(admin,'/admin/access/policies/utme.questions','PUT',{access:'free'});
});
test('cards are purchaser-bound, atomically redeemed and retries are idempotent',async()=>{
 const r=await request(admin,'/admin/access/cards','POST',{recipients:[student.email],plan:'pro',days:30,expiresAt:new Date(Date.now()+86400000).toISOString()});assert.equal(r.status,201);const card=r.body.items[0];assert.match(card.code,/^[A-Z0-9]{12}$/);assert.ok(!('codeHash' in card));
 assert.equal((await request(aspirant,'/access/redeem','POST',{code:card.code})).status,400);
 await db.user.update({where:{id:student.id},data:{emailVerified:false}});
 try{assert.equal((await request(student,'/access/redeem','POST',{code:card.code})).status,403);}finally{await db.user.update({where:{id:student.id},data:{emailVerified:true}});}
 const attempts=await Promise.all(Array.from({length:4},()=>request(student,'/access/redeem','POST',{code:card.code})));
 for(const r of attempts)assert.equal(r.status,200);
 assert.equal(await db.subscription.count({where:{reference:card.id}}),1);
 const stored=await db.accessCard.findUniqueOrThrow({where:{id:card.id}});assert.notEqual(stored.codeHash,card.code);assert.equal(stored.redeemedById,student.id);
 assert.equal((await request(admin,`/admin/access/cards/${card.id}/revoke`,'POST')).status,409);
 const listed=await request(admin,'/admin/access/cards');for(const c of listed.body.items){assert.ok(!('codeHash' in c));assert.ok(!('code' in c));}
});
test('revoked and expired cards cannot activate a plan',async()=>{
 for(const mode of ['revoked','expired']){
  const r=await request(admin,'/admin/access/cards','POST',{recipients:[student.email],expiresAt:new Date(Date.now()+86400000).toISOString()});const c=r.body.items[0];
  if(mode==='revoked')assert.equal((await request(admin,`/admin/access/cards/${c.id}/revoke`,'POST')).status,200);
  else await db.accessCard.update({where:{id:c.id},data:{expiresAt:new Date(Date.now()-1000)}});
  assert.equal((await request(student,'/access/redeem','POST',{code:c.code})).status,409);
 }
});
test('role hierarchy migrated and editor capabilities are constrained',async()=>{
 const editor=await db.user.findUniqueOrThrow({where:{email:'editor@example.test'}});
 assert.equal((await request(editor,'/admin/access/cards')).status,403);
 assert.equal((await request(editor,'/staff/tasks')).status,200);
 assert.equal((await request(editor,'/users')).status,403);
 assert.equal((await request(aspirant,'/settings/utme.sessionRules')).status,403);
 assert.equal((await request(editor,'/admin/utme/bank')).status,200);
 assert.equal((await request(support,'/users/'+admin.id,'PATCH',{role:'support'})).status,403);
});
test('real aggregates and notification preferences are available',async()=>{
 const r=await request(admin,'/admin/stats/overview');assert.equal(r.status,200);assert.equal(r.body.totalUsers,await db.user.count({where:{status:{not:'deleted'}}}));assert.equal(r.body.documentsUploaded,await db.document.count());
 const prefs=await request(student,'/me/notification-prefs');assert.equal(prefs.status,200);assert.equal(prefs.body.pushReady,false);assert.ok(prefs.body.groups.some(g=>g.key==='classes'));
});
test('only question-bank staff can set session quantity rules',async()=>{
 assert.equal((await request(aspirant,'/admin/utme/session-rules')).status,403);
 assert.equal((await request(support,'/admin/utme/session-rules','PUT',{english:60,other:5})).status,403);
 assert.equal((await request(admin,'/admin/utme/session-rules','PUT',{english:60,other:5})).status,200);
 try{
  const r=await request(aspirant,'/utme/sessions','POST',{test:'focused',subject:'biology'});assert.equal(r.status,201);assert.equal(r.body.questions.length,5);
 }finally{await request(admin,'/admin/utme/session-rules','PUT',{english:60,other:40});}
});
