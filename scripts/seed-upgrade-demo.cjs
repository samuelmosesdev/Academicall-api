// Explicit local-only fixtures. Never seed demonstration accounts into production.
if(process.env.NODE_ENV==='production'||!process.env.DATABASE_URL?.includes('127.0.0.1:55432/academicall_upgrade'))throw new Error('Demo seeding requires the isolated local upgrade database.');
const {PrismaClient}=require('@prisma/client');const bcrypt=require('bcryptjs');
const db=new PrismaClient();
(async()=>{
 const passwordHash=await bcrypt.hash('Local-demo-only-2026!',10);
 for(const [name,email,role,plan] of [['Ada Okafor','student@example.test','user','free'],['Tomi Adebayo','aspirant@example.test','aspirant','free'],['Campus Admin','admin@example.test','admin','free'],['Support Team','support@example.test','support','free'],['Content Editor','editor@example.test','editor','free'],['Campus Manager','manager@example.test','manager','free']]){
  await db.user.upsert({where:{email},create:{name,email,role,plan,passwordHash,emailVerified:true,profileComplete:true,department:'Computer Science',program:'Computer Science',faculty:'Science',level:'200',questionsPracticedCount:124,studyStreakDays:6,materialsOpenedCount:18},update:{passwordHash,role,emailVerified:true,profileComplete:true}});
 }
 console.log('Local fixture accounts seeded.');
})().finally(()=>db.$disconnect());
