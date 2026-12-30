/** Opt-in disposable UI test server. Never point this at production. Ctrl-C cleans up. */
import { createRequire } from 'node:module';
import http from 'node:http';
const database=new URL(process.env.DATABASE_URL || 'http://missing.invalid');
if(!['localhost','127.0.0.1'].includes(database.hostname)||database.pathname!='/academicall_test') throw new Error('Disposable local academicall_test database required');
Object.assign(process.env,{NODE_ENV:'test',JWT_SECRET:'improvements-local-ui-secret-only',VAULT_ENCRYPTION_KEY:'00'.repeat(32),PAYSTACK_SECRET_KEY:'local-test-only',AUTO_SEED_INSTITUTIONS:'false'});
const require=createRequire(import.meta.url),{prisma}=require('../dist/lib/prisma'),{closeRealtime}=require('../dist/lib/realtime'),bcrypt=require('bcryptjs'),app=require('../dist/app').default;
const prefix='ui-improvements',inst=prefix+'-university', userIds=[];
if(await prisma.institution.findUnique({where:{id:inst}})) throw new Error('UI fixture already exists; stop the previous fixture server first.');
await prisma.institution.create({data:{id:inst,name:'Fixture University',displayName:'Fixture University',abbreviation:'FIXTURE'}});
await prisma.faculty.create({data:{id:prefix+'-faculty',name:'Science',institutionId:inst}});
await prisma.academicDepartment.create({data:{id:prefix+'-department',name:'Computing',facultyId:prefix+'-faculty'}});
await prisma.program.create({data:{id:prefix+'-program',name:'Computer Science',departmentId:prefix+'-department'}});
const passwordHash=await bcrypt.hash('Local-UI-test-only-2026',10);
for(const role of ['admin','user','aspirant','courseRep','editor']){
  const u=await prisma.user.create({data:{id:prefix+'-'+role,email:`${role.toLowerCase()}@improvements.invalid`,name:`Local ${role}`,role,status:'active',passwordHash,emailVerified:true,profileComplete:true,institutionId:inst,faculty:'Science',department:'Computing',program:'Computer Science',facultyId:prefix+'-faculty',departmentId:prefix+'-department',programId:prefix+'-program',level:'100 Level',...(role==='courseRep'?{courseRepMeta:{program:'Computer Science',level:'100 Level'}}:{})}});userIds.push(u.id);
}
await prisma.departmentMembership.create({data:{userId:prefix+'-user',institutionId:inst,department:'Computer Science',level:'100 Level',status:'active'}});
await prisma.materialFolder.create({data:{userId:prefix+'-user',name:'Lecture notes',color:'violet'}});
await prisma.document.create({data:{id:prefix+'-pdf',title:'CSC 101 • Local integration notes',fileName:'lecture.pdf',fileUrl:'http://localhost:4200/lecture.pdf',status:'approved',source:'courseRep',department:'Computer Science',faculty:'Science',level:'100 Level',uploadedById:prefix+'-courseRep',institutionId:inst}});
await prisma.document.create({data:{id:prefix+'-personal',title:'My local integration notes',fileName:'lecture.pdf',fileUrl:'http://localhost:4200/lecture.pdf',fileSize:1024,status:'approved',source:'personal',uploadedById:prefix+'-user',institutionId:inst}});
await prisma.course.create({data:{id:prefix+'-course',code:'CSC101',title:'Introduction to Computing',faculty:'Science',department:'Computer Science',level:'100 Level'}});
await prisma.cbtQuestion.create({data:{id:prefix+'-question',courseCode:'CSC101',courseTitle:'Introduction to Computing',faculty:'Science',department:'Computer Science',level:'100 Level',questionText:'Which device processes instructions?',options:['CPU','Monitor','Keyboard','Printer'],correctIndex:0}});
const text='BT /F1 20 Tf 60 740 Td (Academicall local integration - CSC 101) Tj 0 -35 Td (Real local API and PostgreSQL.) Tj ET';
let pdf='%PDF-1.4\n';const offsets=[0];const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',`<< /Length ${text.length} >>\nstream\n${text}\nendstream`];objects.forEach((o,i)=>{offsets.push(pdf.length);pdf+=`${i+1} 0 obj\n${o}\nendobj\n`;});const start=pdf.length;pdf+=`xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`;
const files=http.createServer((req,res)=>{res.writeHead(200,{'Content-Type':'application/pdf','Access-Control-Allow-Origin':'*'});res.end(pdf);}).listen(4200,'127.0.0.1');
const server=app.listen(4000,'127.0.0.1',()=>console.log('LOCAL UI FIXTURE READY: real API localhost:4000; PDF fixture localhost:4200; disposable PostgreSQL.'));
async function stop(){closeRealtime();server.closeAllConnections();files.closeAllConnections();await new Promise(r=>server.close(r));await new Promise(r=>files.close(r));await prisma.document.deleteMany({where:{uploadedById:{in:userIds}}});await prisma.classEvent.deleteMany({where:{createdBy:{in:userIds}}});await prisma.feedPost.deleteMany({where:{authorId:{in:userIds}}});await prisma.cbtQuestion.deleteMany({where:{id:prefix+'-question'}});await prisma.course.deleteMany({where:{id:prefix+'-course'}});await prisma.user.deleteMany({where:{id:{in:userIds}}});await prisma.institution.delete({where:{id:inst}});await prisma.$disconnect();process.exit(0);}
process.once('SIGINT',stop);process.once('SIGTERM',stop);
