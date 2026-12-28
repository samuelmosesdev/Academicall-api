import { prisma } from './prisma';
const normalized = (value: unknown) => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
const levelKey = (value: unknown) => normalized(value).replace(/\s*level\s*/g, '');
/** One audience policy for inbox counts, listings and read mutations. No new audience semantics. */
export async function visibleAnnouncementIds(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { role:true, faculty:true, program:true, level:true, courseRepMeta:true } });
  if (!user) return [] as string[];
  const meta = user.courseRepMeta as { program?:string; level?:string } | null;
  const program = user.role === 'courseRep' ? meta?.program : user.program;
  const level = user.role === 'courseRep' ? meta?.level : user.level;
  const rows = await prisma.announcement.findMany({ where:{published:true}, select:{id:true,audience:true,faculty:true,department:true,level:true}, orderBy:{createdAt:'desc'} });
  return rows.filter(a => {
    if (!a.audience || a.audience === 'all') return true;
    if (a.audience === 'faculty') return Boolean(a.faculty && user.faculty && normalized(a.faculty) === normalized(user.faculty));
    if (a.audience === 'level') return Boolean(a.level && level && levelKey(a.level) === levelKey(level));
    if (a.audience === 'department') return Boolean(program && normalized(program) === normalized(a.department) && (!a.level || (level && levelKey(level) === levelKey(a.level))));
    return false;
  }).map(a => a.id);
}
export async function announcementInbox(userId: string) {
  const ids = await visibleAnnouncementIds(userId);
  const [announcements, reads] = await Promise.all([
    prisma.announcement.findMany({where:{id:{in:ids.slice(0,200)}},orderBy:{createdAt:'desc'}}),
    prisma.announcementRead.findMany({where:{userId,announcementId:{in:ids}},select:{announcementId:true}}),
  ]);
  const readAnnouncementIds = reads.map(r => r.announcementId).filter(Boolean) as string[];
  return { announcements, readAnnouncementIds, unreadAnnouncementCount: ids.length - new Set(readAnnouncementIds).size };
}
