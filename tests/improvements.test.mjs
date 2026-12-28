import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';

// Writes are permitted only to this explicitly named disposable local database.
const database = new URL(process.env.DATABASE_URL || 'http://missing.invalid');
if (!['127.0.0.1', 'localhost'].includes(database.hostname) || database.pathname !== '/academicall_test') throw new Error('Set DATABASE_URL to a disposable local academicall_test database.');
Object.assign(process.env, { NODE_ENV: 'test', JWT_SECRET: 'improvements-local-test-secret-only', VAULT_ENCRYPTION_KEY: '00'.repeat(32), PAYSTACK_SECRET_KEY: 'local-test-only', AUTO_SEED_INSTITUTIONS: 'false' });
const require = createRequire(import.meta.url);
const { prisma } = require('../dist/lib/prisma');
const { closeRealtime } = require('../dist/lib/realtime');
const jwt = require('jsonwebtoken');
const app = require('../dist/app').default;
const key = 'improvements-'+randomUUID();
let server, base, admin, aspirant, student, reviewer, outsider, doc, rep, published;
const userIds = [], institutions = [key+'-a', key+'-b'];
async function makeUser(role, institutionId = institutions[0], permissions) {
  const user = await prisma.user.create({ data: { email: `${key}-${userIds.length}@example.invalid`, role, status: 'active', emailVerified: true, profileComplete: true, institutionId, ...(permissions ? { permissions } : {}) } });
  userIds.push(user.id);
  return { ...user, token: jwt.sign({ sub:user.id, email:user.email, role:user.role },process.env.JWT_SECRET) };
}
async function request(path, actor, body, method = 'POST') {
  const response = await fetch(base+path, { method, headers: { 'Content-Type': 'application/json', ...(actor ? { Authorization: 'Bearer '+actor.token } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, data: await response.json() };
}
const choice = (extra = {}) => ({ firstChoice: { institutionId: institutions[0], programId: key+'-program', course: 'Computer Science', ...extra }, secondChoice: null });
before(async () => {
  for (const id of institutions) await prisma.institution.create({ data: { id, name: id, abbreviation: id } });
  await prisma.faculty.create({ data: { id:key+'-faculty', name:'Science', institutionId:institutions[0] } });
  await prisma.academicDepartment.create({ data: { id:key+'-department', name:'Computing', facultyId:key+'-faculty' } });
  await prisma.program.create({ data: { id:key+'-program', name:'Computer Science', departmentId:key+'-department' } });
  admin = await makeUser('admin'); aspirant = await makeUser('aspirant'); student = await makeUser('user');
  rep = await makeUser('courseRep');
  await prisma.user.update({where:{id:rep.id},data:{autoPublish:false,courseRepMeta:{program:'Computer Science',level:'100 Level'}}});
  await prisma.user.update({where:{id:student.id},data:{program:'Computer Science',level:'100 Level'}});
  await prisma.course.create({data:{id:key+'-course',title:'Computer Science',code:'CSC101',department:'Computer Science',level:'100 Level'}});
  await prisma.departmentCourse.create({data:{departmentId:key+'-department',courseId:key+'-course'}});
  reviewer = await makeUser('agent',institutions[0],['documents.review']); outsider = await makeUser('agent',institutions[1],['documents.review']);
  doc = await prisma.document.create({ data: { title:'Local improvement regression material', fileName:'lecture.pdf', fileUrl:'https://example.invalid/lecture.pdf', status:'pending', uploadedById:admin.id, institutionId:institutions[0] } });
  server = app.listen(0,'127.0.0.1'); await new Promise(resolve => server.once('listening',resolve)); base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
after(async () => {
  closeRealtime();
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  await prisma.document.deleteMany({where:{uploadedById:{in:userIds}}});
  await prisma.feedPost.deleteMany({where:{authorId:{in:userIds}}});
  await prisma.course.deleteMany({where:{id:key+'-course'}});
  await prisma.user.deleteMany({where:{id:{in:userIds}}});
  await prisma.institution.deleteMany({where:{id:{in:institutions}}});
  await prisma.$disconnect();
});
test('aspirant accepts a supplied programme and stores the canonical name',async () => {
  const result=await request('/aspirant/me',aspirant,choice(),'PUT'); assert.equal(result.status,200,JSON.stringify(result.data));
  const saved=await prisma.aspiration.findFirst({where:{userId:aspirant.id,rank:1}}); assert.equal(saved.course,'Computer Science'); assert.equal(saved.programId,key+'-program');
});
test('invalid courses, forged institutions and cross-institution programmes fail before replacing choices',async () => {
  for (const extra of [{ programId:null, course:'Anything typed' }, {programId:'nonexistent'}, {course:'Medicine'}, {institutionId:institutions[1]}, {institutionId:'forged-institution'}]) {
    const result=await request('/aspirant/me',aspirant,choice(extra),'PUT'); assert.equal(result.status,400,JSON.stringify(result.data));
    const saved=await prisma.aspiration.findFirst({where:{userId:aspirant.id,rank:1}}); assert.equal(saved.institutionId,institutions[0]); assert.equal(saved.course,'Computer Science');
  }
});
test('course is optional and duplicate institutions are rejected',async () => {
  const result=await request('/aspirant/me',aspirant,choice({course:null,programId:null}),'PUT'); assert.equal(result.status,200);
  const body=choice(); body.secondChoice=body.firstChoice; assert.equal((await request('/aspirant/me',aspirant,body,'PUT')).status,400);
});
test('self-service requires authentication and aspirant role; admin edits share validation',async () => {
  assert.equal((await request('/aspirant/me',null,choice(),'PUT')).status,401);
  assert.equal((await request('/aspirant/me',student,choice(),'PUT')).status,403);
  assert.equal((await request('/admin/aspirants/'+aspirant.id,student,choice(),'PATCH')).status,403);
  assert.equal((await request('/admin/aspirants/'+aspirant.id,admin,choice({course:'Forged course'}),'PATCH')).status,400);
  assert.equal((await request('/admin/aspirants/'+aspirant.id,admin,choice(),'PATCH')).status,200);
});
test('document review rejects unauthenticated, unprivileged and cross-institution requests',async () => {
  const path='/documents/'+doc.id+'/approve';
  assert.equal((await request(path,null,{status:'approved'})).status,401);
  assert.equal((await request(path,student,{status:'approved'})).status,403);
  assert.equal((await request(path,outsider,{status:'approved'})).status,404);
  assert.equal((await prisma.document.findUnique({where:{id:doc.id}})).status,'pending');
});
test('malformed review status never silently approves',async () => {
  for (const body of [{}, {status:'typo'}, {status:null}, {status:'pending'}, {status:'approved',extra:true}]) {
    assert.equal((await request('/documents/'+doc.id+'/approve',admin,body)).status,400);
    assert.equal((await prisma.document.findUnique({where:{id:doc.id}})).status,'pending');
  }
});
test('authorized document review supports rejection and reversal with attribution',async () => {
  const path='/documents/'+doc.id+'/approve';
  assert.equal((await request(path,reviewer,{status:'rejected'})).status,200);
  assert.equal((await prisma.document.findUnique({where:{id:doc.id}})).status,'rejected');
  assert.equal((await request(path,admin,{status:'approved'})).status,200);
  const row=await prisma.document.findUnique({where:{id:doc.id}}); assert.equal(row.status,'approved'); assert.equal(row.approvedById,admin.id); assert.ok(row.approvedAt);
});

const material = (extra = {}) => ({ title:'Published by assigned Course Rep',fileName:'lecture.pdf',fileUrl:'https://example.invalid/lecture.pdf',source:'courseRep',programId:key+'-program',program:'Computer Science',department:'Computer Science',level:'100 Level',courseId:key+'-course',...extra });
test('Course Rep upload publishes immediately even with autoPublish false and pending requested',async()=>{
  const result=await request('/documents',rep,material({status:'pending'}));assert.equal(result.status,201,JSON.stringify(result.data));published=result.data.document;
  assert.equal(published.status,'approved');assert.equal(published.institutionId,institutions[0]);assert.equal(published.source,'courseRep');
  const read=await request('/documents/'+published.id,student,undefined,'GET');assert.equal(read.status,200);assert.equal(read.data.document.title,published.title);
  const list=await request('/documents',student,undefined,'GET');assert.ok(list.data.documents.some(d=>d.id===published.id));
});
test('Course Rep content edits remain immediately visible without an approval action',async()=>{
  const changed=await request('/documents/'+published.id,rep,{title:'Updated rep notes',description:'Revised by Course Rep'},'PATCH');assert.equal(changed.status,200,JSON.stringify(changed.data));assert.equal(changed.data.document.status,'approved');
  const read=await request('/documents/'+published.id,student,undefined,'GET');assert.equal(read.status,200);assert.equal(read.data.document.title,'Updated rep notes');
});
test('students cannot forge a rep role or publish/edit programme materials',async()=>{
  const forged={...student,token:jwt.sign({sub:student.id,email:student.email,role:'admin'},process.env.JWT_SECRET)};
  assert.equal((await request('/documents',student,material())).status,403);
  assert.equal((await request('/documents',forged,material())).status,403);
  assert.equal((await request('/documents/'+published.id,student,{title:'Forged edit'},'PATCH')).status,403);
});
test('rep scope, course and malformed requests are enforced before publication',async()=>{
  for(const extra of [{institutionId:institutions[1]},{program:'Medicine'},{program:undefined,department:'Medicine'},{level:'200 Level'},{courseId:'unknown-course'},{programId:'forged-program-id'}]) assert.equal((await request('/documents',rep,material(extra))).status,403);
  for(const extra of [{title:'   '},{fileUrl:null},{fileUrl:'invalid-url'},{fileSize:-1}]) assert.equal((await request('/documents',rep,material(extra))).status,400);
  assert.equal((await request('/documents/'+published.id,rep,{department:'Medicine'},'PATCH')).status,400);
  assert.equal((await request('/documents/'+published.id,rep,{fileUrl:null},'PATCH')).status,400);
  await prisma.user.update({where:{id:rep.id},data:{courseRepMeta:{program:'Medicine',level:'100 Level'}}});
  assert.equal((await request('/documents/'+published.id,rep,{title:'Out of assignment'},'PATCH')).status,403);
  await prisma.user.update({where:{id:rep.id},data:{courseRepMeta:{program:'Computer Science',level:'100 Level'}}});
});
test('rep announcements publish to the assigned institution feed and are immediately readable',async()=>{
  const result=await request('/announcements',rep,{title:'Immediate rep message',body:'Read this before class',audience:'department',program:'Computer Science',department:'Computer Science',level:'100 Level',published:false});
  assert.equal(result.status,201,JSON.stringify(result.data));assert.equal(result.data.announcement.institutionId,institutions[0]);
  const posts=await request('/feed/course?program=Computer%20Science',student,undefined,'GET');assert.equal(posts.status,200);assert.ok(posts.data.posts.some(p=>p.id===result.data.announcement.id));
  assert.equal((await request('/announcements',student,{title:'Forbidden',body:'Student',audience:'department',program:'Computer Science',level:'100 Level'})).status,403);
  assert.equal((await request('/announcements',rep,{title:'Wrong scope',audience:'department',program:'Medicine',level:'100 Level'})).status,403);
});

test('notification totals exceed page cap; mark-all persists broadcasts and enforces audience',async () => {
  const all = key+'-broadcast', hidden=key+'-hidden', faculty=key+'-faculty-ann';
  try {
    await prisma.announcement.createMany({data:[
      {id:all,title:'Broadcast regression',published:true,audience:'all'},
      {id:hidden,title:'Unrelated programme',published:true,audience:'department',department:'Other programme'},
      {id:faculty,title:'Missing faculty must not match',published:true,audience:'faculty'},
    ]});
    await prisma.notification.createMany({data:Array.from({length:61},(_,i)=>({id:key+'-notice-'+i,userId:student.id,title:'Notification '+i}))});
    const before=await request('/notifications',student,undefined,'GET');
    assert.equal(before.status,200); assert.equal(before.data.notifications.length,50); assert.equal(before.data.unreadCount,61);
    assert.ok(before.data.totalUnreadCount >= 62);
    assert.ok(before.data.announcements.some(a=>a.id===all)); assert.ok(!before.data.announcements.some(a=>a.id===hidden || a.id===faculty));
    assert.equal((await request('/announcements/'+hidden+'/read',student,{},'POST')).status,404);
    assert.equal((await request('/announcements/nonexistent/read',student,{},'POST')).status,404);
    const marked=await request('/notifications/all/read',student,{},'PATCH'); assert.equal(marked.status,200); assert.equal(marked.data.updated,61);
    const after=await request('/notifications',student,undefined,'GET'); assert.equal(after.data.totalUnreadCount,0); assert.ok(after.data.readAnnouncementIds.includes(all));
    assert.equal(await prisma.announcementRead.count({where:{userId:student.id,announcementId:hidden}}),0);
  } finally {
    await prisma.announcementRead.deleteMany({where:{userId:student.id}});
    await prisma.announcement.deleteMany({where:{id:{in:[all,hidden,faculty]}}});
    await prisma.notification.deleteMany({where:{id:{startsWith:key+'-notice-'}}});
  }
});
test('notification archive validation, owner isolation and actual staff read endpoint',async () => {
  const personal=await prisma.notification.create({data:{userId:student.id,title:'Private regression'}});
  const staff=await prisma.notification.create({data:{userId:admin.id,title:'Staff regression'}});
  try {
    for(const body of [{archived:'false'},{deleted:'false'},{unexpected:true}]) assert.equal((await request('/notifications/'+personal.id+'/archive',student,body,'PATCH')).status,400);
    assert.equal((await request('/notifications/'+personal.id+'/archive',aspirant,{archived:true},'PATCH')).status,404);
    assert.equal((await request('/notifications/'+personal.id+'/read',reviewer,{},'PATCH')).status,404);
    assert.equal((await request('/notifications/'+personal.id+'/read?as=admin',admin,{},'PATCH')).status,404);
    assert.equal((await request('/notifications/'+staff.id+'/read?as=admin',reviewer,{},'PATCH')).status,200);
    assert.equal((await prisma.notification.findUnique({where:{id:staff.id}})).readByAdmin,true);
    assert.equal((await request('/notifications/'+personal.id+'/archive',student,{archived:true},'PATCH')).status,200);
    const archive=await request('/notifications?archived=true',student,undefined,'GET'); assert.ok(archive.data.notifications.some(n=>n.id===personal.id));
    const inbox=await request('/notifications',student,undefined,'GET'); assert.ok(!inbox.data.notifications.some(n=>n.id===personal.id));
    assert.equal((await request('/notifications/'+personal.id+'/archive',student,{archived:false},'PATCH')).status,200);
    assert.equal((await request('/notifications/'+personal.id+'/archive',student,{deleted:true},'PATCH')).status,200);
    assert.equal((await request('/notifications/'+personal.id+'/read',student,{},'PATCH')).status,404);
  } finally { await prisma.notification.deleteMany({where:{id:{in:[personal.id,staff.id]}}}); }
});
