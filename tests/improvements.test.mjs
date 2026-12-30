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
  return { status: response.status, data: response.status === 204 ? null : await response.json() };
}
const choice = (extra = {}) => ({ firstChoice: { institutionId: institutions[0], programId: key+'-program', course: 'Computer Science', ...extra }, secondChoice: null });
before(async () => {
  for (const id of institutions) await prisma.institution.create({ data: { id, name: id, abbreviation: id } });
  await prisma.faculty.create({ data: { id:key+'-faculty', name:'Science', institutionId:institutions[0] } });
  await prisma.academicDepartment.create({ data: { id:key+'-department', name:'Computing', facultyId:key+'-faculty' } });
  await prisma.program.create({ data: { id:key+'-program', name:'Computer Science', departmentId:key+'-department' } });
  admin = await makeUser('admin'); aspirant = await makeUser('aspirant'); student = await makeUser('user');
  rep = await makeUser('courseRep');
  await prisma.user.update({where:{id:rep.id},data:{courseRepMeta:{program:'Computer Science',level:'100 Level'}}});
  await prisma.user.update({where:{id:student.id},data:{program:'Computer Science',level:'100 Level'}});
  await prisma.course.create({data:{id:key+'-course',title:'Computer Science',code:'CSC101',department:'Computer Science',level:'100 Level'}});
  await prisma.departmentCourse.create({data:{departmentId:key+'-department',courseId:key+'-course'}});
  reviewer = await makeUser('editor',institutions[0],['documents.manage']); outsider = await makeUser('editor',institutions[1],['documents.manage']);
  doc = await prisma.document.create({ data: { title:'Local improvement regression material', fileName:'lecture.pdf', fileUrl:'https://example.invalid/lecture.pdf', status:'pending', uploadedById:admin.id, institutionId:institutions[0] } });
  server = app.listen(0,'127.0.0.1'); await new Promise(resolve => server.once('listening',resolve)); base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
after(async () => {
  closeRealtime();
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  await prisma.document.deleteMany({where:{uploadedById:{in:userIds}}});
  await prisma.feedPost.deleteMany({where:{authorId:{in:userIds}}});
  await prisma.course.deleteMany({where:{id:key+'-course'}});
  await prisma.request.deleteMany({where:{requesterUid:{in:userIds}}});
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
test('both approval endpoints are removed and cannot mutate legacy visibility', async () => {
  for (const path of ['/documents/'+doc.id+'/approve', '/files/materials/'+doc.id+'/status']) {
    for (const actor of [admin, reviewer, outsider, student]) {
      assert.equal((await request(path,actor,{status:'approved'})).status,404);
    }
  }
  assert.equal((await prisma.document.findUnique({where:{id:doc.id}})).status,'pending');
  assert.equal((await request('/documents/'+doc.id,admin,{status:'approved'},'PATCH')).status,400);
  assert.equal((await request('/documents/'+doc.id,student,undefined,'GET')).status,403);
});
test('retired capabilities and generic approval requests cannot recreate the workflow', async () => {
  const catalog=await request('/access/catalog',admin,undefined,'GET');
  assert.equal(JSON.stringify(catalog.data).includes('documents.review'),false);
  for (const type of ['material','document_delete']) {
    assert.equal((await request('/requests',rep,{type,title:'Obsolete approval'})).status,400);
  }
  assert.equal((await request('/documents',outsider,{title:'Forbidden publication',fileUrl:'https://example.invalid/file.pdf'})).status,201);
  const noPermission=await makeUser('support');
  assert.equal((await request('/documents',noPermission,{title:'No permission'})).status,403);
});

const material = (extra = {}) => ({ title:'Published by assigned Course Rep',fileName:'lecture.pdf',fileUrl:'https://example.invalid/lecture.pdf',source:'courseRep',programId:key+'-program',program:'Computer Science',department:'Computer Science',level:'100 Level',courseId:key+'-course',...extra });
test('Course Rep upload publishes directly regardless of legacy status input',async()=>{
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

test('rep deletion is direct, scoped, soft and remains recoverable',async()=>{
  assert.equal((await request('/documents/'+published.id,student,undefined,'DELETE')).status,403);
  await prisma.user.update({where:{id:rep.id},data:{courseRepMeta:{program:'Medicine',level:'100 Level'}}});
  assert.equal((await request('/documents/'+published.id,rep,undefined,'DELETE')).status,403);
  await prisma.user.update({where:{id:rep.id},data:{courseRepMeta:{program:'Computer Science',level:'100 Level'}}});
  assert.equal((await request('/documents/'+published.id,rep,undefined,'DELETE')).status,204);
  assert.equal((await request('/documents/'+published.id,student,undefined,'GET')).status,404);
  const deleted=await prisma.document.findUnique({where:{id:published.id}});assert.ok(deleted.deletedAt);assert.equal(deleted.deletedById,rep.id);
  assert.equal((await request('/files/materials/'+published.id+'/restore',admin,{})).status,200);
  assert.equal((await request('/documents/'+published.id,student,undefined,'GET')).status,200);
});

test('course request drafts survive storage and reviewer loading without trusting client approval', async()=>{
  const payload={courseDraft:{code:'CSC201',title:'Data structures',department:'Computer Science'}};
  const result=await request('/requests',rep,{type:'course',title:'Add course',details:'Draft notes',payload,status:'approved',reviewedBy:admin.id,requesterRole:'admin'});
  assert.equal(result.status,201);assert.equal(result.data.request.status,'pending');assert.equal(result.data.request.requesterRole,'courseRep');assert.equal(result.data.request.reviewedBy,null);
  const listed=await request('/requests',admin,undefined,'GET');const row=listed.data.requests.find(r=>r.id===result.data.request.id);
  assert.deepEqual(row.payload,payload);assert.equal(row.details,'Draft notes');
});
test('retired CGPA editor endpoints are gone',async()=>{
  for(const [path,method] of [['/me/results','GET'],['/me/results/semester','PUT'],['/me/results/settings','PUT']]) {
    assert.equal((await request(path,student,method==='GET'?undefined:{},method)).status,404);
  }
});

test('data export retains archive arrays after runtime model retirement',async()=>{
  const result=await request('/me/data-export',student,undefined,'GET');
  assert.equal(result.status,200,JSON.stringify(result.data));
  assert.ok(Array.isArray(result.data.results));assert.ok(Array.isArray(result.data.tests));
});
