import { Request, Response } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { publishToScope } from "../lib/realtime";
import { DEFAULT_INSTITUTION_ID, institutionOf, norm, normLevel, programmeScope, programmeScopeKey } from "../lib/scope";
import { hasCap } from "../lib/access";
import { MY_MATERIALS_LIMITS, personalUploadAccess } from "./myMaterials.controller";

function isStaff(role?: string) {
  return ["admin", "manager", "support", "editor"].includes(role || "");
}

function hasGlobalInstitutionAccess(role?: string) {
  return role === "admin" || role === "manager";
}

async function canAccessInstitution(
  userId: string | undefined,
  role: string | undefined,
  institutionId: string | null,
) {
  if (hasGlobalInstitutionAccess(role)) return true;
  if (!userId) return false;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { institutionId: true },
  });
  return Boolean(
    user &&
    (institutionId || DEFAULT_INSTITUTION_ID) === institutionOf(user),
  );
}

export async function listDocuments(req: Request, res: Response) {
  if (!req.user) return res.status(401).json({ error: "Unauthenticated" });
  const courseId = req.query.courseId as string | undefined;
  const q = req.query.q as string | undefined;
  const status = req.query.status as string | undefined;
  const staff = isStaff(req.user?.role);
  const canReview = hasCap(req.user, "documents.review") || hasCap(req.user, "documents.manage");
  const requestedInstitution = String(req.query.institutionId || "").trim();
  const globalAccess = hasGlobalInstitutionAccess(req.user.role);
  const requester = globalAccess
    ? null
    : await prisma.user.findUnique({ where: { id: req.user.id }, select: { institutionId: true } });
  if (!requester && !globalAccess) return res.status(401).json({ error: "User not found" });
  if (
    staff &&
    !globalAccess &&
    requestedInstitution &&
    requestedInstitution !== institutionOf(requester)
  ) {
    return res.status(403).json({ error: "Wrong institution scope" });
  }
  const requesterInstitution = requester ? institutionOf(requester) : DEFAULT_INSTITUTION_ID;
  const institutionId = globalAccess ? requestedInstitution || undefined : requesterInstitution;
  const documents = await prisma.document.findMany({
    where: {
      deletedAt: null,
      ...(!globalAccess
        ? {
            OR: [
              { institutionId: requesterInstitution },
              ...(requesterInstitution === DEFAULT_INSTITUTION_ID
                ? [{ institutionId: null }]
                : []),
            ],
          }
        : globalAccess && institutionId
          ? { institutionId }
          : {}),
      ...(courseId ? { courseId } : {}),
      ...(q ? { title: { contains: q, mode: "insensitive" } } : {}),
      ...(!canReview
        ? {
            status: "approved",
            AND: [{ OR: [{ source: null }, { source: { not: "personal" } }] }],
          }
        : status
          ? { status }
          : {}),
    },
    include: {
      uploadedBy: { select: { id: true, name: true, email: true } },
      course: { select: { id: true, title: true, code: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  res.json({ documents });
}

export async function listMyDocuments(req: Request, res: Response) {
  if (!req.user) return res.status(401).json({ error: "Unauthenticated" });
  const documents = await prisma.document.findMany({
    where: { uploadedById: req.user.id, source: "personal", deletedAt: null },
    include: { course: { select: { id: true, title: true, code: true } } },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  res.json({ documents });
}

export async function getDocument(req: Request, res: Response) {
  const document = await prisma.document.findUnique({
    where: { id: String(req.params.id) },
    include: { uploadedBy: { select: { id: true, name: true, email: true } }, course: true },
  });
  if (!document || document.deletedAt) return res.status(404).json({ error: "Document not found" });
  if (!req.user) return res.status(401).json({ error: "Unauthenticated" });
  const canAccess = await canAccessInstitution(req.user.id, req.user.role, document.institutionId);
  if (!canAccess) {
    return res.status(404).json({ error: "Document not found" });
  }
  if (
    document.source === "personal" &&
    document.uploadedById !== req.user?.id &&
    !hasCap(req.user, "documents.manage")
  ) {
    return res.status(404).json({ error: "Document not found" });
  }
  if (!hasCap(req.user, "documents.review") && !hasCap(req.user, "documents.manage") && document.status !== "approved") {
    return res.status(403).json({ error: "Material not yet approved" });
  }
  res.json({ document });
}

const createSchema = z.object({
  title: z.string().trim().min(1),
  description: z.string().optional().nullable(),
  fileUrl: z.string().url().optional().nullable(),
  thumbnailUrl: z.string().url().optional().nullable(),
  courseId: z.string().min(1).optional().nullable(),
  source: z.string().optional(),
  fileName: z.string().optional().nullable(),
  fileSize: z.number().int().nonnegative().optional().nullable(),
  tags: z.array(z.string()).optional().nullable(),
  faculty: z.string().optional().nullable(),
  department: z.string().optional().nullable(),
  program: z.string().trim().min(1).optional().nullable(),
  programId: z.string().trim().min(1).optional().nullable(),
  level: z.string().optional().nullable(),
  status: z.enum(["pending", "approved", "rejected"]).optional(),
  institutionId: z.string().min(1).optional(),
  folderId: z.string().min(1).optional().nullable(), // personal uploads only
});

function normalizeScope(value: unknown) {
  return String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function levelsMatch(first: unknown, second: unknown) {
  const normalizeLevel = (value: unknown) => normalizeScope(value).replace(/\s*level\s*/g, "");
  return Boolean(normalizeLevel(first) && normalizeLevel(first) === normalizeLevel(second));
}

function broadcastMaterial(document: {
  id: string;
  department: string | null;
  institutionId: string | null;
  level: string | null;
  source: string | null;
  status: string;
}, action: "created" | "updated" | "deleted") {
  if (document.source !== "courseRep" || document.status !== "approved" || !document.department) return;
  publishToScope(programmeScopeKey(document.institutionId, document.department), {
    type: "programme.material",
    data: { action, item: action === "deleted" ? { id: document.id } : document, level: document.level },
  });
}

const materialReactionSchema = z.object({ type: z.enum(["like", "haha", "love"]) }).strict();

export async function reactToDocument(req: Request, res: Response) {
  if (!req.user) return res.status(401).json({ error: "Unauthenticated" });
  const parsed = materialReactionSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Unknown reaction" });

  const user = await prisma.user.findUnique({
    where: { id: req.user.id },
    select: {
      id: true,
      name: true,
      nickname: true,
      role: true,
      institutionId: true,
      department: true,
      program: true,
      level: true,
      courseRepMeta: true,
    },
  });
  if (!user) return res.status(401).json({ error: "User not found" });

  try {
    const document = await prisma.$transaction(async (tx) => {
      const id = String(req.params.id);
      await tx.$queryRawUnsafe('SELECT "id" FROM "documents" WHERE "id" = $1 FOR UPDATE', id);
      const existing = await tx.document.findUnique({ where: { id } });
      if (!existing || existing.deletedAt || existing.source === "personal") {
        throw Object.assign(new Error("Document not found"), { status: 404 });
      }
      if (!(await canAccessInstitution(user.id, user.role, existing.institutionId))) {
        throw Object.assign(new Error("Document not found"), { status: 404 });
      }
      if (!isStaff(user.role)) {
        if (existing.status !== "approved") {
          throw Object.assign(new Error("Document not found"), { status: 404 });
        }
        const scope = programmeScope(user);
        if (existing.department && norm(existing.department) !== norm(scope)) {
          throw Object.assign(new Error("Document not found"), { status: 404 });
        }
        const meta = user.courseRepMeta as { level?: string } | null;
        const level = meta?.level || user.level || "";
        if (existing.level && normLevel(existing.level) !== normLevel(level)) {
          throw Object.assign(new Error("Document not found"), { status: 404 });
        }
      }

      const reactions: any[] = Array.isArray(existing.reactions) ? [...existing.reactions] : [];
      const index = reactions.findIndex((reaction) => reaction?.uid === user.id);
      if (index >= 0) {
        if (reactions[index].type === parsed.data.type) reactions.splice(index, 1);
        else reactions[index] = { uid: user.id, type: parsed.data.type, name: user.nickname || user.name || "Student" };
      } else {
        reactions.push({ uid: user.id, type: parsed.data.type, name: user.nickname || user.name || "Student" });
      }
      return tx.document.update({
        where: { id: existing.id },
        data: { reactions: reactions as Prisma.InputJsonValue },
      });
    });
    broadcastMaterial(document, "updated");
    return res.json({ document });
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status) return res.status(status).json({ error: (error as Error).message });
    console.error("[documents] Failed to update material reaction:", error);
    return res.status(500).json({ error: "Could not save reaction" });
  }
}

async function repCourseAllowed(courseId: string, program: string, level: string, institutionId: string) {
  const course = await prisma.course.findUnique({
    where: { id: courseId },
    select: { department: true, level: true, published: true, archivedAt: true,
      departmentLinks: { select: { department: { select: { faculty: { select: { institutionId: true } } } } } } },
  });
  return Boolean(course && course.published && !course.archivedAt
    && normalizeScope(course.department) === normalizeScope(program) && levelsMatch(course.level, level)
    && (course.departmentLinks.length
      ? course.departmentLinks.some((link) => link.department.faculty.institutionId === institutionId)
      : institutionId === DEFAULT_INSTITUTION_ID));
}

export async function createDocument(req: Request, res: Response) {
  if (!req.user) return res.status(401).json({ error: "Unauthenticated" });
  try {
    const body = createSchema.parse(req.body);
    const staff = isStaff(req.user.role);
    const isCourseRep = req.user.role === "courseRep";
    const isStudent = req.user.role === "user";
    if (isStudent && body.source && body.source !== "personal") return res.status(403).json({ error: "Students cannot publish programme materials" });
    const isPersonalUpload = isStudent || body.source === "personal";
    if ((isCourseRep || isPersonalUpload) && !body.fileUrl) {
      return res.status(400).json({ error: "A file URL is required to upload a material" });
    }
    const uploader = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { plan: true, courseRepMeta: true, autoPublish: true, institutionId: true, faculty: true },
    });
    if (!uploader) return res.status(401).json({ error: "User not found" });
    if (isPersonalUpload) {
      const access = await personalUploadAccess(req.user.id, req.user.role);
      if (access.featureOff) return res.status(403).json({ error: "Library uploads are not available.", code: "feature_off", feature: "materialUploads", upgrade: { path: "/dashboard/upgrade" } });
      if (!access.allowed) {
        return res.status(402).json({ error: "Uploading your own materials is a premium feature.", code: "premium_required", feature: "materialUploads" });
      }
      const used = await prisma.document.count({ where: { uploadedById: req.user.id, source: "personal", deletedAt: null } });
      if (used >= MY_MATERIALS_LIMITS.maxFiles) {
        return res.status(400).json({ error: `You've reached ${MY_MATERIALS_LIMITS.maxFiles} files. Delete some to upload more.` });
      }
      if (body.fileSize && body.fileSize > MY_MATERIALS_LIMITS.maxFileMb * 1048576) {
        return res.status(400).json({ error: `Files can be up to ${MY_MATERIALS_LIMITS.maxFileMb} MB.` });
      }
      if (body.folderId) {
        const folder = await prisma.materialFolder.findFirst({ where: { id: body.folderId, userId: req.user.id }, select: { id: true } });
        if (!folder) return res.status(400).json({ error: "Folder not found" });
      }
    }
    if (!staff && !isCourseRep && !isStudent) {
      return res.status(403).json({ error: "You don't have permission to upload materials" });
    }
    const institutionId = staff
      ? body.institutionId || institutionOf(uploader)
      : institutionOf(uploader);
    if (staff && body.institutionId) {
      const institution = await prisma.institution.findUnique({
        where: { id: body.institutionId },
        select: { id: true },
      });
      if (!institution) return res.status(400).json({ error: "Institution not found" });
      if (
        !hasGlobalInstitutionAccess(req.user.role) &&
        body.institutionId !== institutionOf(uploader)
      ) {
        return res.status(403).json({ error: "Wrong institution scope" });
      }
    }
    let assignedProgram: string | null = null;
    let level: string | null = null;
    if (isCourseRep) {
      const meta = uploader.courseRepMeta as { program?: string; level?: string } | null;
      assignedProgram = String(meta?.program || "").trim() || null;
      level = String(meta?.level || "").trim() || null;
      if (
        (body.institutionId && body.institutionId !== institutionOf(uploader)) ||
        (!body.program && body.department && normalizeScope(body.department) !== normalizeScope(assignedProgram)) ||
        !assignedProgram ||
        !level ||
        (body.program && normalizeScope(body.program) !== normalizeScope(assignedProgram)) ||
        (body.level && !levelsMatch(body.level, level))
      ) {
        return res.status(403).json({ error: "Course Reps can only upload materials for their assigned program and level" });
      }
      if (body.programId) {
        const selectedProgram = await prisma.program.findFirst({ where: { id: body.programId, active: true, name: assignedProgram, department: { active: true, faculty: { active: true, institutionId } } }, select: { id: true } });
        if (!selectedProgram) return res.status(403).json({ error: "Programme ID does not match your assigned institution and programme" });
      }
      if (body.courseId && !(await repCourseAllowed(body.courseId, assignedProgram, level, institutionId))) {
        return res.status(403).json({ error: "Course Reps can only attach materials to active courses in their assigned institution, program and level" });
      }
    }
    const { program: requestedProgram, programId: _programId, folderId: _folderId, ...documentBody } = body;
    const status = isPersonalUpload || isCourseRep
      ? "approved"
      : body.status || (staff || uploader.autoPublish ? "approved" : "pending");
    const document = await prisma.document.create({
      data: {
        ...documentBody,
        institutionId,
        ...(isPersonalUpload
          ? { courseId: null, faculty: null, department: null, level: null, source: "personal", folderId: body.folderId || null }
          : isCourseRep
            ? { department: assignedProgram, level, faculty: uploader.faculty, source: "courseRep" }
            : requestedProgram
              ? { department: requestedProgram }
              : {}),
        tags: body.tags === null ? Prisma.JsonNull : body.tags,
        uploadedById: req.user.id,
        source: isPersonalUpload
          ? "personal"
          : isCourseRep
            ? "courseRep"
            : body.source || "staff",
        status,
        ...(status === "approved" && !isPersonalUpload && !isCourseRep
          ? { approvedById: req.user.id, approvedAt: new Date() }
          : {}),
        ...(isPersonalUpload || isCourseRep ? { approvedAt: new Date() } : {}),
      },
    });
    broadcastMaterial(document, "created");
    res.status(201).json({ document });
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: err.errors });
    console.error(err);
    res.status(500).json({ error: "Create failed" });
  }
}

export async function updateDocument(req: Request, res: Response) {
  if (!req.user) return res.status(401).json({ error: "Unauthenticated" });
  const existing = await prisma.document.findUnique({ where: { id: String(req.params.id) } });
  if (!existing || existing.deletedAt) return res.status(404).json({ error: "Document not found" });
  if (!(await canAccessInstitution(req.user.id, req.user.role, existing.institutionId))) {
    return res.status(404).json({ error: "Document not found" });
  }
  if (existing.uploadedById !== req.user.id && !isStaff(req.user.role)) return res.status(403).json({ error: "Forbidden" });
  let data: Record<string, unknown>;
  if (!isStaff(req.user.role)) {
    if (existing.source !== "personal") {
      if (req.user.role !== "courseRep" || existing.source !== "courseRep") return res.status(403).json({ error: "Only assigned Course Reps can edit programme materials" });
      const rep = await prisma.user.findUnique({ where: { id: req.user.id }, select: { courseRepMeta: true, institutionId: true } });
      const meta = rep?.courseRepMeta as { program?: string; level?: string } | null;
      if (!meta?.program || !meta?.level || normalizeScope(existing.department) !== normalizeScope(meta.program)
        || !levelsMatch(existing.level, meta.level) || institutionOf(rep) !== (existing.institutionId || DEFAULT_INSTITUTION_ID)
        || (existing.courseId && !(await repCourseAllowed(existing.courseId, meta.program, meta.level, institutionOf(rep))))) {
        return res.status(403).json({ error: "This material is outside your current Course Rep assignment" });
      }
    }
    const parsed = z.object({
      title: z.string().trim().min(1).optional(),
      description: z.string().nullable().optional(),
      fileUrl: z.string().url().nullable().optional(),
      thumbnailUrl: z.string().url().nullable().optional(),
      fileName: z.string().nullable().optional(),
      fileSize: z.number().int().nonnegative().nullable().optional(),
      tags: z.array(z.string()).nullable().optional(),
    }).strict().safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.errors });
    if (existing.source === "courseRep" && parsed.data.fileUrl === null) return res.status(400).json({ error: "A programme material must keep its file URL" });
    data = { ...parsed.data, ...(existing.source === "courseRep" ? { status: "approved", approvedAt: new Date() } : {}) };
  } else if (isStaff(req.user.role)) {
    const parsed = createSchema.partial().safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.errors });
    if (Object.keys(parsed.data).some((key) => key !== "status") && !hasCap(req.user, "documents.manage")) {
      return res.status(403).json({ error: "You need the documents.manage permission to edit materials" });
    }
    if (parsed.data.status !== undefined && !hasCap(req.user, "documents.review")) {
      return res.status(403).json({ error: "You need the documents.review permission to change material status" });
    }
    const { programId: _programId, ...documentData } = parsed.data;
    data = documentData;
    if (parsed.data.institutionId) {
      const institution = await prisma.institution.findUnique({
        where: { id: parsed.data.institutionId },
        select: { id: true },
      });
      if (!institution) return res.status(400).json({ error: "Institution not found" });
      if (!hasGlobalInstitutionAccess(req.user.role)) {
        const uploader = await prisma.user.findUnique({
          where: { id: req.user.id },
          select: { institutionId: true },
        });
        if (!uploader) return res.status(401).json({ error: "User not found" });
        if (parsed.data.institutionId !== institutionOf(uploader)) {
          return res.status(403).json({ error: "Wrong institution scope" });
        }
      }
    }
  } else {
    return res.status(403).json({ error: "Forbidden" });
  }
  if (data.tags === null) data.tags = Prisma.JsonNull;
  const document = await prisma.document.update({ where: { id: existing.id }, data: data as Prisma.DocumentUpdateInput });
  broadcastMaterial(existing, "deleted");
  broadcastMaterial(document, "updated");
  res.json({ document });
}

export async function approveDocument(req: Request, res: Response) {
  if (!req.user) return res.status(401).json({ error: "Unauthenticated" });
  if (!hasCap(req.user, "documents.review")) return res.status(403).json({ error: "Forbidden" });
  const existing = await prisma.document.findUnique({ where: { id: String(req.params.id) } });
  if (!existing || existing.deletedAt) return res.status(404).json({ error: "Document not found" });
  if (!(await canAccessInstitution(req.user.id, req.user.role, existing.institutionId))) {
    return res.status(404).json({ error: "Document not found" });
  }
  const parsed = z.object({ status: z.enum(["approved", "rejected"]) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.errors });
  const { status } = parsed.data;
  const document = await prisma.document.update({
    where: { id: existing.id },
    data: { status, approvedById: req.user.id, approvedAt: new Date() },
  });
  broadcastMaterial(existing, "deleted");
  broadcastMaterial(document, "updated");
  res.json({ document });
}

export async function deleteDocument(req: Request, res: Response) {
  if (!req.user) return res.status(401).json({ error: "Unauthenticated" });
  const existing = await prisma.document.findUnique({ where: { id: String(req.params.id) } });
  if (!existing || existing.deletedAt) return res.status(404).json({ error: "Document not found" });
  if (!(await canAccessInstitution(req.user.id, req.user.role, existing.institutionId))) {
    return res.status(404).json({ error: "Document not found" });
  }
  if (existing.uploadedById !== req.user.id && !isStaff(req.user.role)) return res.status(403).json({ error: "Forbidden" });
  if (existing.uploadedById !== req.user.id && !hasCap(req.user, "documents.manage")) return res.status(403).json({ error: "Forbidden" });
  await prisma.document.update({ where: { id: existing.id }, data: { deletedAt: new Date(), deletedById: req.user.id } });
  broadcastMaterial(existing, "deleted");
  res.status(204).send();
}
