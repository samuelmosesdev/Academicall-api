/**
 * End-to-end API tests against a real PostgreSQL database.
 *
 *   DATABASE_URL=postgresql://... npm run build && node tests/integration.test.mjs
 *
 * Starts the compiled API (dist/) on port 4100 and a tiny file server on 4199
 * standing in for Cloudinary, then exercises groups, permissions, history rules,
 * file validation, real-time delivery and the institution hierarchy.
 * WARNING: creates and deletes test rows (emails ending @test.academicall).
 */
import { createRequire } from "module";
import { spawn } from "child_process";
import http from "http";
import assert from "assert/strict";

const require = createRequire(import.meta.url);
const { PrismaClient } = require("@prisma/client");
const jwt = require("jsonwebtoken");
const prisma = new PrismaClient();

const API = "http://127.0.0.1:4100/api/v1";
const FILES = "http://127.0.0.1:4199";
const SECRET = "academicall-test-only-secret";
const results = [];

// ── fake Cloudinary ──────────────────────────────────────────────────────────
const pdf = (size) => {
  const head = Buffer.from("%PDF-1.4\n% test\n");
  return Buffer.concat([head, Buffer.alloc(Math.max(0, size - head.length), 0x20)]);
};
const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(2000, 1)]);
const files = {
  "/small.pdf": { body: pdf(40_000), type: "application/pdf" },
  "/heavy.pdf": { body: pdf(3 * 1024 * 1024), type: "application/pdf" },
  "/huge.pdf": { body: pdf(21 * 1024 * 1024), type: "application/pdf" },
  "/fake.pdf": { body: Buffer.concat([Buffer.from("MZ\x90\x00"), Buffer.alloc(5000)]), type: "application/pdf" },
  "/photo.png": { body: png, type: "image/png" },
  "/page.html": { body: Buffer.from("<html>hi</html>"), type: "text/html" },
};
const fileServer = http.createServer((req, res) => {
  const f = files[req.url];
  if (!f) { res.statusCode = 404; return res.end(); }
  const range = /bytes=(\d+)-(\d+)/.exec(req.headers.range || "");
  const body = range ? f.body.subarray(Number(range[1]), Number(range[2]) + 1) : f.body;
  res.writeHead(range ? 206 : 200, { "Content-Type": f.type, "Content-Length": req.method === "HEAD" ? f.body.length : body.length });
  res.end(req.method === "HEAD" ? undefined : body);
});

// ── helpers ──────────────────────────────────────────────────────────────────
// Simulate separate clients so the bulk suite does not exhaust one IP bucket.
let requestNo = 0;
async function call(token, method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: { "Content-Type": "application/json", "X-Forwarded-For": `192.0.2.${1 + Math.floor(requestNo++ / 60)}`, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.log(`  ✗ ${name}\n      ${err.message}\n${(err.stack || "").split("\n").find((l) => l.includes("integration.test")) || ""}`);
  }
}

let seq = 0;
async function makeUser(over = {}) {
  seq += 1;
  const user = await prisma.user.create({
    data: {
      email: `u${Date.now()}_${seq}@test.academicall`, name: over.name || `Student ${seq}`, role: "user", status: "active",
      institutionId: "uofa", faculty: "Faculty of Science", department: "Computer Science", program: "Computer Science", level: "300 Level",
      ...over,
    },
  });
  return { ...user, token: jwt.sign({ sub: user.id, email: user.email, role: user.role }, SECRET) };
}

/** Collects SSE events for one user. */
function listen(token) {
  const events = [];
  const ctrl = new AbortController();
  const ready = (async () => {
    const res = await fetch(API + "/realtime/stream", { headers: { Authorization: `Bearer ${token}` }, signal: ctrl.signal });
    assert.equal(res.status, 200, "SSE must connect successfully");
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    let resolveReady;
    const readyP = new Promise((r) => (resolveReady = r));
    (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
            const type = /event: (.+)/.exec(chunk)?.[1];
            const data = /data: (.+)/.exec(chunk)?.[1];
            if (type === "ready") resolveReady();
            if (type) events.push({ type, data: data ? JSON.parse(data) : null });
          }
        }
      } catch { /* aborted */ }
    })();
    await Promise.race([readyP, new Promise((_, reject) => { const t = setTimeout(() => { ctrl.abort(); reject(new Error("SSE ready timeout")); }, 5000); t.unref(); })]);
  })();
  return {
    events, ready, close: () => ctrl.abort(),
    async waitFor(pred, ms = 3000) {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        const hit = events.find(pred);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error("timed out waiting for realtime event");
    },
  };
}

// ── safety guard: never run against a real database ─────────────────────────
function assertDisposableDatabase() {
  const url = process.env.DATABASE_URL || "";
  let host = "";
  try { host = new URL(url).hostname; } catch { /* invalid */ }
  const local = ["localhost", "127.0.0.1", "::1", "postgres", "db"].includes(host);
  if (!url) throw new Error("DATABASE_URL is not set.");
  if (!local && process.env.ALLOW_DESTRUCTIVE_TESTS !== "yes") {
    throw new Error(
      `Refusing to run: DATABASE_URL points at "${host}", not a local database.\n` +
      "These tests create and delete rows. Point DATABASE_URL at a throwaway database,\n" +
      "or set ALLOW_DESTRUCTIVE_TESTS=yes if you are certain it is disposable."
    );
  }
}

// ── run ──────────────────────────────────────────────────────────────────────
async function main() {
  assertDisposableDatabase();
  await new Promise((r) => fileServer.listen(4199, "127.0.0.1", r));
  const api = spawn("node", ["dist/server.js"], {
    env: { ...process.env, PORT: "4100", JWT_SECRET: SECRET, AUTO_SEED_INSTITUTIONS: "false", ATTACHMENT_ALLOWED_ORIGINS: FILES + "/", NODE_ENV: "test" },
    stdio: ["ignore", "ignore", "inherit"],
  });
  for (let i = 0; i < 60; i += 1) {
    try { if ((await fetch(API + "/health")).ok) break; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 250));
  }

  try {
    console.log("\nInstitutions");
    let other;
    await test("lists institutions with UofA first and searches by name", async () => {
      const all = await call(null, "GET", "/institutions?limit=5");
      assert.equal(all.status, 200);
      assert.equal(all.data.institutions[0].id, "uofa");
      assert.ok(all.data.total > 1500);
      const q = await call(null, "GET", "/institutions?q=nile%20university");
      assert.ok(q.data.institutions.some((i) => i.name.startsWith("NILE UNIVERSITY")));
      other = q.data.institutions[0];
    });
    let uofaTree, otherTree;
    await test("returns curated student departments; only admins see inferred raw departments", async () => {
      uofaTree = (await call(null, "GET", "/institutions/uofa/tree")).data;
      assert.ok(uofaTree.faculties.length >= 10);
      assert.equal(uofaTree.derivedDepartments, false);
      assert.ok(uofaTree.faculties[0].departments[0].programs.length > 0);
      const studentTree = (await call(null, "GET", `/institutions/${other.id}/tree`)).data;
      assert.equal(studentTree.faculties.length, 0);
      assert.ok(studentTree.hiddenDepartmentCount > 0);
      const catalogueAdmin = await makeUser({ role: "admin" });
      otherTree = (await call(catalogueAdmin.token, "GET", `/institutions/${other.id}/tree`)).data;
      assert.ok(otherTree.faculties.length > 0);
      assert.equal(otherTree.derivedDepartments, true);
    });
    await test("profile update validates the hierarchy top-down", async () => {
      const lastActiveAt = new Date("2026-10-21T12:00:00.000Z");
      const u = await makeUser({
        institutionId: null,
        coursesEnrolledCount: 7,
        questionsPracticedCount: 21,
        studyStreakDays: 4,
        materialsOpenedCount: 9,
        lastActiveDate: "2026-10-21",
        lastActiveAt,
      });
      const f = otherTree.faculties[0], d = f.departments[0], p = d.programs[0];
      const ok = await call(u.token, "PATCH", "/users/me", { institutionId: other.id, facultyId: f.id, departmentId: d.id, programId: p.id });
      assert.equal(ok.status, 200, JSON.stringify(ok.data));
      assert.equal(ok.data.user.program, p.name);
      assert.equal(ok.data.user.institutionId, other.id);
      const uf = uofaTree.faculties[0];
      const bad = await call(u.token, "PATCH", "/users/me", { institutionId: other.id, facultyId: uf.id, departmentId: uf.departments[0].id });
      assert.equal(bad.status, 400);
      const me = await call(u.token, "GET", "/auth/me");
      assert.equal(me.data.user.institution.id, other.id);
      assert.equal(me.data.user.coursesEnrolledCount, 7);
      assert.equal(me.data.user.questionsPracticedCount, 21);
      assert.equal(me.data.user.studyStreakDays, 4);
      assert.equal(me.data.user.materialsOpenedCount, 9);
      assert.equal(me.data.user.lastActiveDate, "2026-10-21");
      assert.equal(new Date(me.data.user.lastActiveAt).toISOString(), lastActiveAt.toISOString());
    });
    await test("users cannot change their own course-rep scope", async () => {
      const rep = await makeUser({ role: "courseRep", courseRepMeta: { program: "Computer Science", level: "300 Level" } });
      await call(rep.token, "PATCH", "/users/me", { courseRepMeta: { program: "Medicine", level: "500 Level" } });
      const fresh = await prisma.user.findUnique({ where: { id: rep.id } });
      assert.equal(fresh.courseRepMeta.program, "Computer Science");
    });

    console.log("\nProgramme hub (real-time)");
    await test("comments push live to classmates and stay inside the institution", async () => {
      const a = await makeUser({ role: "courseRep", courseRepMeta: { program: "Computer Science", level: "300 Level" } }); const b = await makeUser();
      const outsider = await makeUser({ institutionId: other.id });
      const post = await call(a.token, "POST", "/feed/course", { title: "Test", body: "Hello", program: "Computer Science", level: "300 Level" });
      assert.equal(post.status, 201);
      assert.equal(post.data.post.institutionId, "uofa");
      const sb = listen(b.token); await sb.ready;
      const c = await call(a.token, "POST", `/feed/course/${post.data.post.id}/comments`, { text: "first!" });
      assert.equal(c.status, 200);
      const ev = await sb.waitFor((e) => e.type === "programme.post" && e.data.item.id === post.data.post.id);
      assert.equal(ev.data.item.comments.at(-1).text, "first!");
      sb.close();
      const blocked = await call(outsider.token, "POST", `/feed/course/${post.data.post.id}/comments`, { text: "hi" });
      assert.equal(blocked.status, 403);
      const theirFeed = await call(outsider.token, "GET", "/feed/course?department=Computer%20Science");
      assert.ok(!theirFeed.data.posts.some((p) => p.id === post.data.post.id));
    });
    await test("simultaneous comments are all kept (no lost updates)", async () => {
      const a = await makeUser({ role: "courseRep", courseRepMeta: { program: "Computer Science", level: "300 Level" } });
      const post = await call(a.token, "POST", "/feed/course", { title: "Race", program: "Computer Science", level: "300 Level" });
      const users = await Promise.all(Array.from({ length: 8 }, () => makeUser()));
      await Promise.all(users.map((u, i) => call(u.token, "POST", `/feed/course/${post.data.post.id}/comments`, { text: `c${i}` })));
      const row = await prisma.feedPost.findUnique({ where: { id: post.data.post.id } });
      assert.equal(row.comments.length, 8);
    });

    console.log("\nStudy groups");
    const creator = await makeUser({ name: "Creator" });
    const member = await makeUser({ name: "Member" });
    const stranger = await makeUser({ name: "Stranger" });
    let group;
    await test("creates a group with a unique 8-character base62 link", async () => {
      const r = await call(creator.token, "POST", "/groups", { name: "CSC 301 Study", description: "DSA", approvalRequired: true });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      group = r.data.group;
      assert.match(group.code, /^[A-Za-z0-9]{8}$/);
      assert.ok(group.link.endsWith(`/study/${group.code}`));
      assert.equal(group.myRole, "creator");
    });
    await test("100 groups get 100 distinct codes", async () => {
      const u = await makeUser();
      const codes = new Set();
      for (let i = 0; i < 25; i += 1) {
        const r = await Promise.all(Array.from({ length: 4 }, (_, j) => call(u.token, "POST", "/groups", { name: `Bulk ${i}-${j}` })));
        r.forEach((x) => codes.add(x.data.group.code));
        if (i === 11) await prisma.studyGroup.updateMany({ where: { createdById: u.id }, data: { archived: true } }); // stay under the 50-per-user cap
      }
      assert.equal(codes.size, 100);
    });
    await test("a link alone gives no access to messages or members", async () => {
      const prev = await call(stranger.token, "GET", `/groups/code/${group.code}`);
      assert.equal(prev.status, 200);
      assert.equal(prev.data.group.messages, undefined);
      assert.equal((await call(stranger.token, "GET", `/groups/${group.id}/messages`)).status, 403);
      assert.equal((await call(stranger.token, "GET", `/groups/${group.id}/members`)).status, 403);
      assert.equal((await call(stranger.token, "POST", `/groups/${group.id}/messages`, { text: "hi" })).status, 403);
    });
    await call(creator.token, "POST", `/groups/${group.id}/messages`, { text: "before you joined", clientId: "cid-before-1" });
    await call(creator.token, "POST", `/groups/${group.id}/messages`, { text: "light file", attachment: { url: `${FILES}/small.pdf`, name: "notes.pdf", kind: "document" } });
    await call(creator.token, "POST", `/groups/${group.id}/messages`, { text: "heavy file", attachment: { url: `${FILES}/heavy.pdf`, name: "big.pdf", kind: "document" } });
    await test("join requests wait for approval; members cannot approve", async () => {
      const j = await call(member.token, "POST", `/groups/code/${group.code}/join`);
      assert.equal(j.status, 202);
      assert.equal(j.data.status, "pending");
      assert.equal((await call(member.token, "GET", `/groups/${group.id}/messages`)).status, 403);
      const s = await call(stranger.token, "POST", `/groups/code/${group.code}/join`);
      assert.equal(s.data.status, "pending");
      // the pending stranger cannot approve the other request
      assert.equal((await call(stranger.token, "POST", `/groups/${group.id}/members/${member.id}/review`, { action: "approve" })).status, 403);
      const ok = await call(creator.token, "POST", `/groups/${group.id}/members/${member.id}/review`, { action: "approve" });
      assert.equal(ok.status, 200);
    });
    await test("new members see only messages after they joined", async () => {
      await new Promise((r) => setTimeout(r, 30));
      await call(creator.token, "POST", `/groups/${group.id}/messages`, { text: "after you joined" });
      const r = await call(member.token, "GET", `/groups/${group.id}/messages`);
      const texts = r.data.messages.map((m) => m.text);
      assert.ok(texts.includes("after you joined"));
      assert.ok(!texts.includes("before you joined"));
      assert.equal(r.data.historyLocked, true);
    });
    await test("history access: request → approve → text and small files only", async () => {
      assert.equal((await call(member.token, "POST", `/groups/${group.id}/history-request`)).data.historyAccess, "pending");
      // a plain member can't approve their own request
      assert.equal((await call(member.token, "POST", `/groups/${group.id}/history-requests/${member.id}`, { action: "approve" })).status, 403);
      assert.equal((await call(creator.token, "POST", `/groups/${group.id}/history-requests/${member.id}`, { action: "approve" })).status, 200);
      const r = await call(member.token, "GET", `/groups/${group.id}/messages?limit=80`);
      const by = (t) => r.data.messages.find((m) => m.text === t);
      assert.ok(by("before you joined"));
      assert.ok(by("light file").attachment.url);
      assert.equal(by("heavy file").withheld, true);
      assert.equal(by("heavy file").attachment.url, undefined);
      const save = await call(member.token, "POST", `/groups/${group.id}/messages/${by("heavy file").id}/save`);
      assert.equal(save.status, 403);
      const ok = await call(member.token, "POST", `/groups/${group.id}/messages/${by("light file").id}/save`);
      assert.equal(ok.status, 201);
      assert.equal(ok.data.save.meta.source, "study_group");
    });
    await test("server rejects fake, oversized and off-site files", async () => {
      const fake = await call(member.token, "POST", `/groups/${group.id}/messages`, { attachment: { url: `${FILES}/fake.pdf`, name: "virus.pdf", kind: "document" } });
      assert.equal(fake.status, 422);
      const huge = await call(member.token, "POST", `/groups/${group.id}/messages`, { attachment: { url: `${FILES}/huge.pdf`, name: "huge.pdf", kind: "document" } });
      assert.equal(huge.status, 422);
      const html = await call(member.token, "POST", `/groups/${group.id}/messages`, { attachment: { url: `${FILES}/page.html`, name: "x.pdf", kind: "document" } });
      assert.equal(html.status, 422);
      const ext = await call(member.token, "POST", `/groups/${group.id}/messages`, { attachment: { url: "https://evil.example.com/a.pdf", name: "a.pdf", kind: "document" } });
      assert.equal(ext.status, 422);
      const img = await call(member.token, "POST", `/groups/${group.id}/messages`, { attachment: { url: `${FILES}/photo.png`, name: "board.png", kind: "image" } });
      assert.equal(img.status, 201);
      const wrongKind = await call(member.token, "POST", `/groups/${group.id}/messages`, { attachment: { url: `${FILES}/photo.png`, name: "board.png", kind: "video" } });
      assert.equal(wrongKind.status, 422);
    });
    await test("messages arrive live, retries are idempotent, unread counts work", async () => {
      const s = listen(member.token); await s.ready;
      const first = await call(creator.token, "POST", `/groups/${group.id}/messages`, { text: "live?", clientId: "cid-live-1" });
      const again = await call(creator.token, "POST", `/groups/${group.id}/messages`, { text: "live?", clientId: "cid-live-1" });
      assert.equal(first.data.message.id, again.data.message.id);
      const ev = await s.waitFor((e) => e.type === "group.message" && e.data.message.text === "live?");
      assert.equal(ev.data.groupId, group.id);
      s.close();
      const list = await call(member.token, "GET", "/groups");
      const g = list.data.groups.find((x) => x.id === group.id);
      assert.ok(g.unreadCount >= 1);
      assert.equal(g.lastMessagePreview, "live?");
      await call(member.token, "POST", `/groups/${group.id}/read`);
      const after = await call(member.token, "GET", "/groups");
      assert.equal(after.data.groups.find((x) => x.id === group.id).unreadCount, 0);
    });
    await test("pagination returns older pages without overlap", async () => {
      for (let i = 0; i < 12; i += 1) await call(creator.token, "POST", `/groups/${group.id}/messages`, { text: `page ${i}` });
      const p1 = await call(creator.token, "GET", `/groups/${group.id}/messages?limit=5`);
      assert.equal(p1.data.messages.length, 5);
      assert.equal(p1.data.hasMore, true);
      const oldest = p1.data.messages[0];
      const p2 = await call(creator.token, "GET", `/groups/${group.id}/messages?limit=5&before=${encodeURIComponent(oldest.createdAt)}&beforeId=${oldest.id}`);
      const ids1 = new Set(p1.data.messages.map((m) => m.id));
      assert.ok(p2.data.messages.every((m) => !ids1.has(m.id)));
      assert.ok(new Date(p2.data.messages.at(-1).createdAt) <= new Date(oldest.createdAt));
    });
    await test("only the creator manages roles; at most three moderators", async () => {
      const extras = await Promise.all([1, 2, 3, 4].map(() => makeUser()));
      for (const u of extras) {
        await call(u.token, "POST", `/groups/code/${group.code}/join`);
        await call(creator.token, "POST", `/groups/${group.id}/members/${u.id}/review`, { action: "approve" });
      }
      assert.equal((await call(member.token, "POST", `/groups/${group.id}/members/${extras[0].id}/role`, { role: "moderator" })).status, 403);
      for (const u of extras.slice(0, 3)) {
        assert.equal((await call(creator.token, "POST", `/groups/${group.id}/members/${u.id}/role`, { role: "moderator" })).status, 200);
      }
      const fourth = await call(creator.token, "POST", `/groups/${group.id}/members/${extras[3].id}/role`, { role: "moderator" });
      assert.equal(fourth.status, 409);
      // moderator can approve joins, remove members, but not other moderators
      const mod = extras[0];
      const late = await makeUser();
      await call(late.token, "POST", `/groups/code/${group.code}/join`);
      assert.equal((await call(mod.token, "POST", `/groups/${group.id}/members/${late.id}/review`, { action: "approve" })).status, 200);
      assert.equal((await call(mod.token, "DELETE", `/groups/${group.id}/members/${extras[1].id}`)).status, 403);
      assert.equal((await call(mod.token, "DELETE", `/groups/${group.id}/members/${late.id}`)).status, 200);
      assert.equal((await call(late.token, "GET", `/groups/${group.id}/messages`)).status, 403);
      // revoke
      assert.equal((await call(creator.token, "POST", `/groups/${group.id}/members/${extras[2].id}/role`, { role: "member" })).status, 200);
      assert.equal((await call(creator.token, "POST", `/groups/${group.id}/members/${extras[3].id}/role`, { role: "moderator" })).status, 200);
      // settings are creator-only
      assert.equal((await call(mod.token, "PATCH", `/groups/${group.id}`, { name: "Hijacked" })).status, 403);
    });
    await test("members can delete only their own messages; moderators can delete any", async () => {
      const mine = await call(creator.token, "POST", `/groups/${group.id}/messages`, { text: "creator says" });
      assert.equal((await call(member.token, "DELETE", `/groups/${group.id}/messages/${mine.data.message.id}`)).status, 403);
      assert.equal((await call(creator.token, "DELETE", `/groups/${group.id}/messages/${mine.data.message.id}`)).status, 200);
    });
    await test("enforces the 200-member limit", async () => {
      const g = (await call(creator.token, "POST", "/groups", { name: "Big group", approvalRequired: false })).data.group;
      const bulk = Array.from({ length: 199 }, (_, i) => ({ id: `bulk-${Date.now()}-${i}`, email: `bulk${Date.now()}_${i}@test.academicall`, name: `Bulk ${i}`, role: "user", status: "active" }));
      await prisma.user.createMany({ data: bulk });
      await prisma.studyGroupMember.createMany({ data: bulk.map((u) => ({ groupId: g.id, userId: u.id, role: "member", status: "active", joinedAt: new Date() })) });
      const late = await makeUser();
      const r = await call(late.token, "POST", `/groups/code/${g.code}/join`);
      assert.equal(r.status, 409);
      assert.equal(r.data.code, "group_full");
    });
    await test("the creator must hand over before leaving; members can leave", async () => {
      assert.equal((await call(creator.token, "POST", `/groups/${group.id}/leave`)).status, 409);
      assert.equal((await call(member.token, "POST", `/groups/${group.id}/leave`)).status, 200);
      assert.equal((await call(member.token, "GET", `/groups/${group.id}`)).status, 403);
    });

    console.log("\nCourse representatives");
    await test("only course reps create departmental groups, scoped to their own assignment", async () => {
      const student = await makeUser();
      assert.equal((await call(student.token, "POST", "/groups", { name: "Fake official", official: true })).status, 403);
      const rep = await makeUser({ role: "courseRep", courseRepMeta: { program: "Computer Science", level: "300 Level", department: "Computer Science", faculty: "Faculty of Science" } });
      const r = await call(rep.token, "POST", "/groups", { name: "CSC 300L Official", official: true, scopeType: "program", program: "Medicine" });
      assert.equal(r.status, 201);
      assert.equal(r.data.group.program, "Computer Science");
      assert.equal(r.data.group.official, true);
      const classmate = await makeUser();
      const wrongLevel = await makeUser({ level: "100 Level" });
      const otherSchool = await makeUser({ institutionId: other.id });
      assert.equal((await call(wrongLevel.token, "POST", `/groups/code/${r.data.group.code}/join`)).status, 403);
      assert.equal((await call(otherSchool.token, "POST", `/groups/code/${r.data.group.code}/join`)).status, 403);
      assert.equal((await call(classmate.token, "POST", `/groups/code/${r.data.group.code}/join`)).data.status, "pending");
      const disc = await call(wrongLevel.token, "GET", "/groups/discover");
      assert.ok(!disc.data.groups.some((g) => g.id === r.data.group.id));
      const inv = await call(rep.token, "POST", `/groups/${r.data.group.id}/invite-scope`);
      assert.equal(inv.status, 200);
      assert.ok(inv.data.invited >= 1);
      const note = await prisma.notification.findFirst({ where: { userId: student.id, data: { path: ["groupId"], equals: r.data.group.id } } });
      assert.ok(note, "eligible student got an invite");
      const none = await prisma.notification.findFirst({ where: { userId: wrongLevel.id, data: { path: ["groupId"], equals: r.data.group.id } } });
      assert.equal(none, null);
      // a rep has no power over someone else's group
      assert.equal((await call(rep.token, "GET", `/groups/${group.id}/messages`)).status, 403);
    });


    // ── Academicall Vault ───────────────────────────────────────────────────
    console.log("\nAcademicall Vault");
    const vUser = await makeUser();
    const vOther = await makeUser();
    const vcall = (u, vt, method, path, body) => fetch(API + path, {
      method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${u.token}`, ...(vt ? { "X-Vault-Token": vt } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }).then(async (r) => ({ status: r.status, data: await r.json().catch(() => ({})) }));
    const upload = (u, vt, folderId, buf, name) => fetch(`${API}/vault/folders/${folderId}/files`, {
      method: "POST", headers: { Authorization: `Bearer ${u.token}`, "X-Vault-Token": vt, "X-File-Name": encodeURIComponent(name), "Content-Type": "application/octet-stream" }, body: buf,
    }).then(async (r) => ({ status: r.status, data: await r.json().catch(() => ({})) }));
    let vt = "";
    let vFolder = null;

    await test("vault: weak PINs are refused; a strong PIN creates the vault once", async () => {
      assert.equal((await call(vUser.token, "GET", "/vault/status")).data.hasPin, false);
      assert.equal((await call(vUser.token, "POST", "/vault/pin", { pin: "123456" })).status, 400);
      assert.equal((await call(vUser.token, "POST", "/vault/pin", { pin: "12345" })).status, 400);
      const ok = await call(vUser.token, "POST", "/vault/pin", { pin: "482913" });
      assert.equal(ok.status, 201);
      assert.ok(ok.data.vaultToken);
      vt = ok.data.vaultToken;
      assert.equal((await call(vUser.token, "POST", "/vault/pin", { pin: "759201" })).status, 409);
      const row = await prisma.vaultAccount.findUnique({ where: { userId: vUser.id } });
      assert.ok(row.pinHash.startsWith("$2"), "PIN is stored as a bcrypt hash");
    });

    await test("vault: contents need a vault token, not just a login", async () => {
      assert.equal((await vcall(vUser, null, "GET", "/vault/folders")).status, 401);
      assert.equal((await vcall(vUser, "garbage", "GET", "/vault/folders")).status, 401);
      assert.equal((await vcall(vOther, vt, "GET", "/vault/folders")).status, 401, "a token is bound to its owner");
      assert.equal((await vcall(vUser, vt, "GET", "/vault/folders")).status, 200);
    });

    await test("vault: folders hold only images and PDFs, encrypted at rest, private to the owner", async () => {
      const f = await vcall(vUser, vt, "POST", "/vault/folders", { name: "Certificates", color: "lemon" });
      assert.equal(f.status, 201);
      vFolder = f.data.folder;
      assert.equal((await vcall(vUser, vt, "POST", "/vault/folders", { name: "certificates" })).status, 409);
      const doc = pdf(60_000);
      const up = await upload(vUser, vt, vFolder.id, doc, "WAEC result.pdf");
      assert.equal(up.status, 201, JSON.stringify(up.data));
      assert.equal(up.data.file.kind, "pdf");
      assert.equal((await upload(vUser, vt, vFolder.id, png, "passport.png")).data.file.kind, "image");
      assert.equal((await upload(vUser, vt, vFolder.id, Buffer.from("<html><script>x</script></html>".padEnd(200)), "page.pdf")).status, 415, "sniffs bytes, not the name");
      assert.equal((await upload(vUser, vt, vFolder.id, pdf(6 * 1024 * 1024), "big.pdf")).status, 413);
      const row = await prisma.vaultFile.findUnique({ where: { id: up.data.file.id } });
      assert.ok(!Buffer.from(row.data).includes(Buffer.from("%PDF")), "bytes are encrypted in the database");
      const res = await fetch(`${API}/vault/files/${up.data.file.id}/content`, { headers: { Authorization: `Bearer ${vUser.token}`, "X-Vault-Token": vt } });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "application/pdf");
      assert.match(res.headers.get("cache-control"), /no-store/);
      assert.ok(Buffer.from(await res.arrayBuffer()).equals(doc), "decrypts back to the original");
      // another student with their own unlocked vault still can't reach it
      const ot = (await call(vOther.token, "POST", "/vault/pin", { pin: "306158" })).data.vaultToken;
      const peek = await fetch(`${API}/vault/files/${up.data.file.id}/content`, { headers: { Authorization: `Bearer ${vOther.token}`, "X-Vault-Token": ot } });
      assert.equal(peek.status, 404);
      assert.equal((await vcall(vOther, ot, "GET", `/vault/folders/${vFolder.id}/files`)).status, 404);
      const list = await vcall(vUser, vt, "GET", "/vault/folders");
      assert.equal(list.data.folders[0].fileCount, 2);
      assert.ok(list.data.usage.bytes > 60_000);
    });

    await test("vault: 5 wrong PINs lock it; the email code resets the PIN and revokes old tokens", async () => {
      for (let i = 0; i < 4; i += 1) {
        const r = await call(vUser.token, "POST", "/vault/unlock", { pin: "000001" });
        assert.equal(r.status, 401);
        assert.equal(r.data.attemptsLeft, 4 - i);
      }
      assert.equal((await call(vUser.token, "POST", "/vault/unlock", { pin: "000001" })).status, 423);
      assert.equal((await call(vUser.token, "POST", "/vault/unlock", { pin: "482913" })).status, 423, "even the right PIN waits out the lock");
      const sent = await call(vUser.token, "POST", "/vault/recovery/send");
      assert.equal(sent.status, 200);
      assert.match(sent.data.sentTo, /•••@test\.academicall$/);
      assert.equal((await call(vUser.token, "POST", "/vault/recovery/send")).status, 429, "cooldown between codes");
      assert.equal((await call(vUser.token, "POST", "/vault/recovery/reset", { code: "000000", newPin: "905172" })).status, 400);
      const reset = await call(vUser.token, "POST", "/vault/recovery/reset", { code: sent.data.devCode, newPin: "905172" });
      assert.equal(reset.status, 200);
      assert.equal((await vcall(vUser, vt, "GET", "/vault/folders")).status, 401, "old vault token revoked");
      assert.equal((await call(vUser.token, "POST", "/vault/recovery/reset", { code: sent.data.devCode, newPin: "905173" })).status, 400, "codes are single-use");
      const un = await call(vUser.token, "POST", "/vault/unlock", { pin: "905172" });
      assert.equal(un.status, 200);
      assert.equal((await vcall(vUser, un.data.vaultToken, "GET", "/vault/folders")).data.folders.length, 1, "files survive a PIN reset");
      vt = un.data.vaultToken;
    });

    await test("vault: deleting a folder moves it and its files to the trash", async () => {
      assert.equal((await vcall(vUser, vt, "DELETE", `/vault/folders/${vFolder.id}`)).status, 200);
      assert.equal(await prisma.vaultFile.count({ where: { userId: vUser.id, deletedAt: null } }), 0);
      assert.equal(await prisma.vaultFile.count({ where: { userId: vUser.id, deletedAt: { not: null } } }), 2, "kept for recovery");
      const after = await vcall(vUser, vt, "GET", "/vault/folders");
      assert.equal(after.data.folders.length, 0);
      assert.equal(after.data.usage.bytes, 0, "trash doesn't count against the quota");
      assert.equal((await vcall(vUser, vt, "POST", "/vault/folders", { name: "Certificates" })).status, 201, "the name is free again");
    });

    // ── Academicall News ────────────────────────────────────────────────────
    console.log("\nAcademicall News");
    const admin = await makeUser({ role: "admin" });
    const reporter = await makeUser({ name: "Ada News" });
    const reader = await makeUser({ name: "Tobi Reader" });
    const longBody = [
      "The University of Abuja has released the second-semester examination timetable, with papers starting on Monday across all faculties.",
      "Students are advised to confirm venues on the faculty notice boards, as several large courses have been split across two halls this session.",
      "## What changes this time",
      "For the first time, continuous assessment scores will be visible on the student portal a week before exams begin, according to the registry.",
      "> We want no surprises on results day, the registrar said.",
      "Course representatives will share the final schedule with their classes on Academicall as soon as each faculty confirms it.",
    ].join("\n\n");
    let story = null;

    await test("news: an admin gives the News duty; only people with it can write", async () => {
      assert.equal((await call(reporter.token, "POST", "/news/desk/posts", { title: "Exam timetable is out", body: longBody })).status, 403);
      const r = await call(admin.token, "PUT", `/users/${reporter.id}/access`, { tags: { news: true } });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      const row = await prisma.user.findUnique({ where: { id: reporter.id } });
      assert.equal(row.role, "user", "keeps their own role");
      assert.deepEqual(row.staffTags, ["news"]);
      const draft = await call(reporter.token, "POST", "/news/desk/posts", { title: "Second-semester exam timetable is out", body: longBody, category: "Exams" });
      assert.equal(draft.status, 201, JSON.stringify(draft.data));
      story = draft.data.post;
      assert.equal(story.status, "draft");
      assert.equal((await call(null, "GET", `/news/${story.slug}`)).status, 404, "drafts aren't public");
      assert.ok(!(await call(null, "GET", "/news")).data.posts.some((p) => p.id === story.id));
      assert.equal((await call(reader.token, "PATCH", `/news/desk/posts/${story.id}`, { status: "published" })).status, 403);
      const pub = await call(reporter.token, "PATCH", `/news/desk/posts/${story.id}`, { status: "published" });
      assert.equal(pub.data.post.status, "published");
      assert.ok(pub.data.post.publishedAt);
    });

    await test("news: guests read a preview behind a sign-in gate; members read it all", async () => {
      const list = await call(null, "GET", "/news?category=Exams");
      assert.equal(list.status, 200);
      assert.ok(list.data.posts.some((p) => p.id === story.id));
      assert.equal(list.data.viewer.signedIn, false);
      const guest = await call(null, "GET", `/news/${story.slug}`);
      assert.equal(guest.data.post.gated, true);
      assert.ok(guest.data.post.body.length < longBody.length / 2, "guest sees only the opening");
      assert.ok(longBody.startsWith(guest.data.post.body));
      const member = await call(reader.token, "GET", `/news/${story.slug}`);
      assert.equal(member.data.post.gated, false);
      assert.equal(member.data.post.body, longBody);
    });

    await test("news: signed-in readers react and comment; guests can't", async () => {
      assert.equal((await call(null, "POST", `/news/${story.id}/comments`, { body: "hi" })).status, 401);
      assert.equal((await call(null, "POST", `/news/${story.id}/reactions`, { type: "love" })).status, 401);
      const c = await call(reader.token, "POST", `/news/${story.id}/comments`, { body: "Thanks for the heads up!" });
      assert.equal(c.status, 201);
      await call(reporter.token, "POST", `/news/${story.id}/comments`, { body: "Venues update tomorrow." });
      await call(admin.token, "POST", `/news/${story.id}/comments`, { body: "Good luck everyone." });
      assert.equal((await call(reader.token, "POST", `/news/${story.id}/reactions`, { type: "love" })).data.reactions.love, 1);
      const sw = await call(reader.token, "POST", `/news/${story.id}/reactions`, { type: "fire" });
      assert.deepEqual(sw.data.reactions, { fire: 1 }, "one reaction per reader");
      assert.equal(sw.data.myReaction, "fire");
      assert.equal((await call(reader.token, "POST", `/news/${story.id}/reactions`, { type: null })).data.reactionTotal, 0);
      const g = await call(null, "GET", `/news/${story.id}/comments`);
      assert.equal(g.data.gated, true);
      assert.equal(g.data.total, 3);
      assert.ok(g.data.comments.length <= 2);
      const m = await call(reader.token, "GET", `/news/${story.id}/comments`);
      assert.equal(m.data.comments.length, 3);
      // readers delete only their own; the news team moderates
      const others = m.data.comments.find((x) => !x.mine);
      assert.equal((await call(reader.token, "DELETE", `/news/comments/${others.id}`)).status, 403);
      assert.equal((await call(reporter.token, "DELETE", `/news/comments/${c.data.comment.id}`)).status, 200);
      assert.equal((await call(null, "GET", `/news/${story.slug}`)).data.post.commentCount, 2);
    });

    await test("news: agents edit only their own stories; admins can edit any", async () => {
      const other = await makeUser({ staffTags: ["news"] });
      assert.equal((await call(other.token, "PATCH", `/news/desk/posts/${story.id}`, { title: "Hijacked headline here" })).status, 403);
      assert.equal((await call(admin.token, "PATCH", `/news/desk/posts/${story.id}`, { title: "Second-semester exam timetable released" })).status, 200);
      assert.equal((await call(other.token, "GET", "/news/desk/posts")).data.posts.length, 0);
    });


    // ── staff access, Document Center, Secretariat ─────────────────────────
    console.log("\nStaff access");
    const alpha = await makeUser({ role: "manager", name: "Alpha One" });
    const beta = await makeUser({ role: "support", name: "Beta One" });
    const student = await makeUser({ name: "Kemi Student" });
    const rep = await makeUser({ role: "courseRep", name: "Rep Student" });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const tokenFor = (u) => jwt.sign({ sub: u.id, email: u.email, role: u.role }, SECRET);

    await test("access: /auth/me reports each person's capabilities", async () => {
      const a = (await call(admin.token, "GET", "/auth/me")).data.user;
      assert.ok(a.capabilities.includes("staff.manage") && a.capabilities.includes("vault.recover"));
      const al = (await call(alpha.token, "GET", "/auth/me")).data.user;
      assert.ok(al.capabilities.includes("users.password") && al.capabilities.includes("users.news"));
      assert.ok(!al.capabilities.includes("staff.manage") && !al.capabilities.includes("vault.recover"));
      const b = (await call(beta.token, "GET", "/auth/me")).data.user;
      assert.ok(b.capabilities.includes("support.tickets"));
      assert.ok(!b.capabilities.includes("users.password") && !b.capabilities.includes("users.news"));
      assert.deepEqual((await call(student.token, "GET", "/auth/me")).data.user.capabilities, []);
    });

    await test("access: Alpha Agents assign News and Course Reps but never staff roles", async () => {
      assert.equal((await call(alpha.token, "PATCH", `/users/${student.id}`, { role: "admin" })).status, 403);
      assert.equal((await call(alpha.token, "PATCH", `/users/${student.id}`, { role: "support" })).status, 403);
      assert.equal((await call(alpha.token, "PATCH", `/users/${beta.id}`, { status: "suspended" })).status, 200, "alpha outranks agents");
      assert.equal((await call(alpha.token, "PATCH", `/users/${beta.id}`, { status: "active" })).status, 200);
      assert.equal((await call(alpha.token, "PATCH", `/users/${admin.id}`, { status: "suspended" })).status, 403, "nobody touches an admin");
      assert.equal((await call(alpha.token, "PUT", `/users/${rep.id}/access`, { tags: { news: true } })).status, 200, "news works on a course rep too");
      const r = await prisma.user.findUnique({ where: { id: rep.id } });
      assert.equal(r.role, "courseRep");
      assert.deepEqual(r.staffTags, ["news"]);
      assert.equal((await call(alpha.token, "PUT", `/users/${student.id}/access`, { tags: { secretary: true } })).status, 403, "secretary is the admin's call by default");
      assert.equal((await call(alpha.token, "PUT", `/users/${beta.id}/access`, { permissions: ["documents.manage"] })).status, 403, "only admins set permissions");
      assert.equal((await call(beta.token, "PUT", `/users/${student.id}/access`, { tags: { news: true } })).status, 403, "agents can't by default");
    });

    await test("access: the admin decides exactly what each agent can do", async () => {
      const doc = await prisma.document.create({ data: { title: "Pending notes", uploadedById: student.id, status: "pending" } });
      const narrowed = await call(admin.token, "PUT", `/users/${beta.id}/access`, { permissions: ["courses.manage", "users.password"] });
      assert.equal(narrowed.status, 200, JSON.stringify(narrowed.data));
      assert.deepEqual(narrowed.data.user.capabilities.sort(), ["courses.manage", "users.password"]);
      assert.equal((await call(beta.token, "POST", `/documents/${doc.id}/approve`, {})).status, 404, "approval route has been retired");
      assert.equal((await call(admin.token, "PUT", `/users/${beta.id}/access`, { permissions: ["staff.manage"] })).status, 400, "admin-only powers can't be granted");
      assert.equal((await call(admin.token, "PUT", `/users/${beta.id}/access`, { permissions: null })).status, 200, "back to defaults");
      assert.equal((await call(beta.token, "POST", `/documents/${doc.id}/approve`, {})).status, 404, "approval route stays retired for every role");
      const staff = await call(admin.token, "GET", "/access/staff");
      assert.ok(staff.data.people.some((p) => p.id === rep.id && p.staffTags.includes("news")), "duty holders are listed with staff");
    });

    await test("password: admins and Alpha Agents force a change; old sessions stop working", async () => {
      const victim = await makeUser({ name: "Forgetful Student" });
      await sleep(1100); // tokens are dated to the second
      assert.equal((await call(beta.token, "POST", `/users/${victim.id}/force-password-change`)).status, 403, "agents need the permission");
      assert.equal((await call(alpha.token, "POST", `/users/${admin.id}/force-password-change`)).status, 403, "not on an admin");
      assert.equal((await call(alpha.token, "POST", `/users/${victim.id}/force-password-change`)).status, 200);
      const old = await call(victim.token, "GET", "/courses");
      assert.equal(old.status, 401);
      assert.equal(old.data.code, "session_revoked");
      await sleep(1100);
      const fresh = tokenFor(victim);
      const blocked = await call(fresh, "GET", "/courses");
      assert.equal(blocked.status, 403);
      assert.equal(blocked.data.code, "password_change_required");
      const me = await call(fresh, "GET", "/auth/me");
      assert.equal(me.status, 200);
      assert.equal(me.data.user.mustChangePassword, true);
      const temp = await call(admin.token, "POST", `/users/${victim.id}/reset-password`);
      assert.equal(temp.status, 200);
      assert.ok(temp.data.tempPassword.length >= 12);
      const log = await prisma.activityLog.findFirst({ where: { action: "user.force_password_change", reference: victim.id } });
      assert.ok(log, "audited");
    });

    console.log("\nDocument Center");
    await test("documents: deleting a material hides it; staff find and restore it", async () => {
      const doc = await prisma.document.create({ data: { title: "MTH 201 past questions", uploadedById: student.id, status: "approved" } });
      assert.equal((await call(student.token, "DELETE", `/documents/${doc.id}`)).status, 204);
      assert.equal((await call(student.token, "GET", `/documents/${doc.id}`)).status, 404);
      assert.ok(!(await call(admin.token, "GET", "/documents")).data.documents.some((d) => d.id === doc.id));
      assert.equal((await call(student.token, "GET", "/files/materials?state=deleted")).status, 403);
      const bin = await call(admin.token, "GET", "/files/materials?state=deleted&q=MTH%20201");
      const row = bin.data.materials.find((d) => d.id === doc.id);
      assert.ok(row, "listed in the deleted tab");
      assert.equal(row.deletedBy, student.name);
      assert.equal((await call(admin.token, "POST", `/files/materials/${doc.id}/restore`)).status, 200);
      assert.equal((await call(student.token, "GET", `/documents/${doc.id}`)).status, 200, "back for everyone");
    });

    await test("documents: owners can't approve their own upload by editing it", async () => {
      const doc = await prisma.document.create({ data: { title: "Sneaky upload", uploadedById: student.id, status: "pending" } });
      await call(student.token, "PATCH", `/documents/${doc.id}`, { status: "approved", title: "Sneaky upload v2" });
      const row = await prisma.document.findUnique({ where: { id: doc.id } });
      assert.equal(row.status, "pending");
      assert.equal(row.title, "Sneaky upload");
    });

    await test("vault recovery: admins restore trashed files; opening one needs a reason, is audited, and sends no notification", async () => {
      assert.equal((await call(beta.token, "GET", "/files/vault")).status, 403, "vault is admin-only");
      const users = await call(admin.token, "GET", `/files/vault?q=${encodeURIComponent(vUser.email)}`);
      const mine = users.data.users.find((u) => u.user.id === vUser.id);
      assert.ok(mine && mine.trash === 2, JSON.stringify(users.data));
      const detail = await call(admin.token, "GET", `/files/vault/${vUser.id}`);
      const lost = detail.data.files.find((f) => f.deletedAt && f.kind === "pdf");
      assert.ok(!("data" in lost), "no file bytes in listings");
      assert.equal((await call(admin.token, "POST", `/files/vault-files/${lost.id}/restore`)).status, 200);
      const back = await vcall(vUser, vt, "GET", "/vault/folders");
      const restoredFolder = back.data.folders.find((f) => f.name.startsWith("Certificates") && f.fileCount === 1);
      assert.ok(restoredFolder, "folder came back (renamed if the name was taken)");
      assert.equal((await call(admin.token, "POST", `/files/vault-files/${lost.id}/open`, { reason: "x" })).status, 400);
      const res = await fetch(`${API}/files/vault-files/${lost.id}/open`, { method: "POST", headers: { Authorization: `Bearer ${admin.token}`, "Content-Type": "application/json" }, body: JSON.stringify({ reason: "Student lost access and asked for their WAEC result" }) });
      assert.equal(res.status, 200);
      assert.ok(Buffer.from(await res.arrayBuffer()).subarray(0, 5).toString() === "%PDF-");
      assert.equal(await prisma.notification.count({ where: { userId: vUser.id, title: { contains: "opened" } } }), 0, "no user-facing view notification");
      const log = await prisma.activityLog.findFirst({ where: { action: "vault.open", reference: vUser.id }, orderBy: { createdAt: "desc" } });
      assert.ok(log && log.userId === admin.id && log.meta?.reason?.includes("WAEC"), "audited with admin, time and reason");
      assert.ok(await prisma.activityLog.findFirst({ where: { action: "vault.browse", reference: vUser.id } }), "browsing a vault is audited too");
      assert.equal((await call(beta.token, "POST", `/files/vault-files/${lost.id}/open`, { reason: "Trying without the right permission" })).status, 403, "still admin-only");
    });

    console.log("\nCourse catalogue");
    const curCount = await prisma.curriculum.count();
    await test("catalogue: the national curricula are loaded and linked to programmes", async () => {
      assert.ok(curCount > 300, `curricula: ${curCount}`);
      assert.ok((await prisma.course.count({ where: { source: "catalogue" } })) > 10000);
      const linked = await prisma.programCurriculum.count({ where: { matchedBy: "jamb" } });
      assert.ok(linked > 20000, `jamb links: ${linked}`);
      // GET /courses (CBT, materials) doesn't drown in the 13k catalogue rows
      const plain = await call(admin.token, "GET", "/courses");
      assert.ok(plain.data.courses.every((c) => c.source !== "catalogue"));
    });

    // a student on ABU's Computer Science programme
    const csProg = (await prisma.$queryRawUnsafe(`SELECT p.id, p.name, d.id AS dep, d.name AS depname, f.id AS fac, f.name AS facname, i.id AS inst FROM programs p JOIN academic_departments d ON d.id=p."departmentId" JOIN faculties f ON f.id=d."facultyId" JOIN institutions i ON i.id=f."institutionId" JOIN program_curricula pc ON pc."programId"=p.id AND pc."matchedBy"='jamb' WHERE i.abbreviation='ABU' AND p.name ILIKE 'COMPUTER SCIENCE' LIMIT 1`))[0];
    const stu = await makeUser({ name: "Course Student", plan: "free", institutionId: csProg.inst, facultyId: csProg.fac, faculty: csProg.facname, departmentId: csProg.dep, department: csProg.depname, programId: csProg.id, program: csProg.name, level: "100 Level", customCourses: [{ code: "gst 111", title: "Communication in English", enabled: true }, { code: "XYZ 999", title: "My own seminar", enabled: true }] });
    let sugg;
    await test("courses: suggestions come from the student's programme curriculum, with level and units", async () => {
      sugg = await call(stu.token, "GET", "/me/courses/suggestions");
      assert.equal(sugg.status, 200);
      assert.ok(sugg.data.profile.hasProgramme);
      assert.ok(sugg.data.curricula.some((c) => /Computer Science/i.test(c.name)), JSON.stringify(sugg.data.curricula.map((c) => c.name)));
      const csc = sugg.data.suggestions.find((s) => /^(CSC|COS) 1\d\d$/.test(s.code));
      assert.ok(csc && csc.level && csc.title, "has a 100-level computing course");
      assert.ok(sugg.data.suggestions.every((s) => !s.legacy), "older scheme hidden by default");
      const withLegacy = await call(stu.token, "GET", "/me/courses/suggestions?legacy=1");
      assert.ok(withLegacy.data.suggestions.length >= sugg.data.suggestions.length);
    });

    await test("courses: old profile courses are carried over once, and suggestions mark what's already added", async () => {
      const mine = await call(stu.token, "GET", "/me/courses");
      assert.deepEqual(mine.data.courses.map((c) => c.code).sort(), ["GST 111", "XYZ 999"]);
      assert.equal(mine.data.limit, 5);
      const again = await call(stu.token, "GET", "/me/courses");
      assert.equal(again.data.courses.length, 2, "not imported twice");
      const s2 = await call(stu.token, "GET", "/me/courses/suggestions");
      const gst = s2.data.suggestions.find((s) => s.code === "GST 111");
      if (gst) assert.equal(gst.added, true, "matched by code");
    });

    await test("courses: adding is de-duplicated by course and by code, and the free plan stops at 5", async () => {
      const pick = sugg.data.suggestions.filter((s) => s.code !== "GST 111" && s.code !== "XYZ 999").slice(0, 4);
      const one = await call(stu.token, "POST", "/me/courses", { courseId: pick[0].courseId });
      assert.equal(one.status, 201);
      assert.equal((await call(stu.token, "POST", "/me/courses", { courseId: pick[0].courseId })).status, 409);
      assert.equal((await call(stu.token, "POST", "/me/courses", { code: pick[0].code.toLowerCase(), title: "Same code typed by hand" })).status, 409);
      const bulk = await call(stu.token, "POST", "/me/courses/bulk", { courseIds: pick.slice(1).map((p) => p.courseId) });
      assert.equal(bulk.data.added.length, 2, JSON.stringify(bulk.data));
      assert.equal(bulk.data.skipped[0].code, "limit");
      const mine = await call(stu.token, "GET", "/me/courses");
      assert.equal(mine.data.courses.length, 5);
      assert.equal(new Set(mine.data.courses.map((c) => c.code)).size, 5);
      const gone = await call(stu.token, "DELETE", `/me/courses/${mine.data.courses[0].id}`);
      assert.equal(gone.status, 204);
      const other = await makeUser();
      assert.equal((await call(other.token, "DELETE", `/me/courses/${mine.data.courses[1].id}`)).status, 404, "can't remove someone else's");
      assert.equal((await call(stu.token, "POST", "/me/courses", { code: "<script>", title: "x" })).status, 400);
    });

    await test("courses: the whole catalogue is searchable", async () => {
      const r = await call(stu.token, "GET", "/catalog/courses?q=MTH%20101");
      assert.ok(r.data.courses.some((c) => c.code === "MTH 101"));
      assert.ok(r.data.total >= 1 && r.data.pageSize === 20);
    });

    console.log("\nAcademic structure (admin)");
    await test("academics: only admins (or staff granted academics.manage) can edit the structure", async () => {
      assert.equal((await call(stu.token, "GET", "/admin/academics/summary")).status, 403);
      assert.equal((await call(beta.token, "GET", "/admin/academics/summary")).status, 200, "course managers can read the catalogue");
      assert.equal((await call(beta.token, "POST", "/admin/academics/institutions", { name: "Forbidden institution" })).status, 403, "course managers cannot edit institution structure");
      const sum = await call(admin.token, "GET", "/admin/academics/summary");
      assert.equal(sum.status, 200);
      assert.ok(sum.data.institutions > 1000 && sum.data.curricula > 300);
    });

    let inst, fac, dep, prog, course;
    await test("academics: create an institution → faculty → department → programme, with duplicate guards", async () => {
      const name = `Test Polytechnic ${Date.now()}`;
      const r = await call(admin.token, "POST", "/admin/academics/institutions", { name, abbreviation: `TP${Date.now() % 100000}`, type: "ND", ownership: "State", state: "Kwara" });
      assert.equal(r.status, 201, JSON.stringify(r.data)); inst = r.data.institution;
      assert.equal((await call(admin.token, "POST", "/admin/academics/institutions", { name: name.toUpperCase() })).status, 409);
      assert.equal((await call(admin.token, "POST", "/admin/academics/institutions", { name: "x" })).status, 400);
      fac = (await call(admin.token, "POST", `/admin/academics/institutions/${inst.id}/faculties`, { name: "School of Engineering" })).data.faculty;
      assert.equal((await call(admin.token, "POST", `/admin/academics/institutions/${inst.id}/faculties`, { name: "school of engineering" })).status, 409);
      dep = (await call(admin.token, "POST", `/admin/academics/faculties/${fac.id}/departments`, { name: "Civil Engineering" })).data.department;
      prog = (await call(admin.token, "POST", `/admin/academics/departments/${dep.id}/programmes`, { name: "ND Civil Engineering Technology", award: "ND", duration: "2 years" })).data.programme;
      assert.ok(prog?.id);
      const list = await call(admin.token, "GET", `/admin/academics/institutions?q=${encodeURIComponent(name)}`);
      assert.equal(list.data.total, 1);
      assert.equal(list.data.institutions[0]._count.faculties, 1);
      const tree = await call(null, "GET", `/institutions/${inst.id}/tree`);
      assert.equal(tree.data.faculties[0].departments[0].programs[0].name, "ND Civil Engineering Technology", "public tree shows it");
    });

    await test("course reps: staff assignment uses a validated institution-specific programme", async () => {
      const student = await makeUser({ institutionId: inst.id, level: "ND I" });
      const assigned = await call(admin.token, "PATCH", `/users/${student.id}`, {
        role: "courseRep",
        faculty: fac.name,
        department: dep.name,
        program: prog.name,
        level: "ND I",
      });
      assert.equal(assigned.status, 200, JSON.stringify(assigned.data));
      assert.equal(assigned.data.user.courseRepMeta.institutionId, inst.id);
      assert.equal(assigned.data.user.courseRepMeta.facultyId, fac.id);
      assert.equal(assigned.data.user.courseRepMeta.departmentId, dep.id);
      assert.equal(assigned.data.user.courseRepMeta.programId, prog.id);
      assert.equal(assigned.data.user.program, prog.name);
      const invalid = await call(admin.token, "PATCH", `/users/${student.id}`, {
        courseRepMeta: {},
        faculty: fac.name,
        department: "Wrong department",
        program: prog.name,
        level: "ND I",
      });
      assert.equal(invalid.status, 400, "a programme cannot be assigned outside its faculty and department");
      await prisma.user.delete({ where: { id: student.id } });
    });

    await test("academics: courses can be created, assigned to a department and reach the student's suggestions", async () => {
      const code = `CVE ${100 + (Date.now() % 800)}`;
      const r = await call(admin.token, "POST", "/admin/academics/courses", { code, title: "Workshop Practice", units: 2, level: "ND I", semester: "1st" });
      assert.equal(r.status, 201, JSON.stringify(r.data)); course = r.data.course;
      assert.equal((await call(admin.token, "POST", "/admin/academics/courses", { code: code.toLowerCase(), title: "workshop practice" })).status, 409);
      const a = await call(admin.token, "POST", `/admin/academics/departments/${dep.id}/courses`, { courseId: course.id, status: "Compulsory" });
      assert.equal(a.status, 201);
      assert.equal((await call(admin.token, "POST", `/admin/academics/departments/${dep.id}/courses`, { courseId: course.id })).status, 409);
      const cur = await prisma.curriculum.findFirst({ where: { name: { contains: "Civil Engineering" }, tier: "nd" } });
      if (cur) assert.equal((await call(admin.token, "POST", `/admin/academics/programmes/${prog.id}/curricula`, { curriculumId: cur.id })).status, 201);
      const s = await makeUser({ institutionId: inst.id, facultyId: fac.id, faculty: fac.name, departmentId: dep.id, department: dep.name, programId: prog.id, program: prog.name, level: "ND I" });
      const sg = await call(s.token, "GET", "/me/courses/suggestions");
      const mine = sg.data.suggestions.find((x) => x.courseId === course.id);
      assert.ok(mine && mine.from === "department" && mine.status === "Compulsory");
      if (cur) assert.ok(sg.data.suggestions.length > 5, "linked curriculum adds the national list");
      // archived courses stop being suggested but stay on lists
      assert.equal((await call(s.token, "POST", "/me/courses", { courseId: course.id })).status, 201);
      assert.equal((await call(admin.token, "POST", `/admin/academics/courses/${course.id}/archive`)).status, 200);
      const sg2 = await call(s.token, "GET", "/me/courses/suggestions");
      assert.ok(!sg2.data.suggestions.some((x) => x.courseId === course.id));
      const list = await call(s.token, "GET", "/me/courses");
      assert.ok(list.data.courses.find((c) => c.courseId === course.id).archived);
      assert.equal((await call(admin.token, "DELETE", `/admin/academics/courses/${course.id}`)).status, 409, "in use: can't hard-delete");
      assert.equal((await call(admin.token, "POST", `/admin/academics/courses/${course.id}/restore`)).status, 200);
      // renaming a department updates the students who belong to it
      assert.equal((await call(admin.token, "PATCH", `/admin/academics/departments/${dep.id}`, { name: "Civil & Structural Engineering" })).status, 200);
      assert.equal((await prisma.user.findUnique({ where: { id: s.id } })).department, "Civil & Structural Engineering");
      // safeguards on delete
      assert.equal((await call(admin.token, "DELETE", `/admin/academics/departments/${dep.id}`)).status, 409, "has students");
      assert.equal((await call(admin.token, "DELETE", `/admin/academics/faculties/${fac.id}`)).status, 409);
      assert.equal((await call(admin.token, "DELETE", `/admin/academics/institutions/${inst.id}`)).status, 409);
      await prisma.user.delete({ where: { id: s.id } });
      assert.equal((await call(admin.token, "DELETE", `/admin/academics/institutions/${inst.id}`)).status, 204, "clean once unused");
      await prisma.course.delete({ where: { id: course.id } }).catch(() => {});
    });

    await test("academics: a department can't move to another institution's faculty", async () => {
      const [a, b] = await prisma.faculty.findMany({ where: { institutionId: { in: ["uofa"] } }, take: 1 }).then(async (x) => [x[0], (await prisma.faculty.findFirst({ where: { institutionId: { not: "uofa" } } }))]);
      const d = await prisma.academicDepartment.findFirst({ where: { facultyId: a.id } });
      assert.equal((await call(admin.token, "PATCH", `/admin/academics/departments/${d.id}`, { facultyId: b.id })).status, 400);
    });

    console.log("\nUsers directory");
    await test("users: the directory pages, sorts and counts on the server", async () => {
      const r = await call(admin.token, "GET", "/users?page=1&pageSize=5&group=students&sort=name&dir=asc");
      assert.equal(r.status, 200);
      assert.equal(r.data.users.length, 5);
      assert.ok(r.data.total >= 5 && r.data.counts.all >= r.data.counts.students);
      const names = r.data.users.map((u) => u.name || "");
      assert.deepEqual(names, [...names].sort((x, y) => x.localeCompare(y, "en", { sensitivity: "base" })) , "sorted");
      assert.equal((await call(stu.token, "GET", "/users?page=1")).status, 403);
    });

    console.log("\nShare previews");
    await test("og: news stories get their own title, description and a 1200×630 JPEG card", async () => {
      const writer = await makeUser({ name: "OG Writer", staffTags: ["news"] });
      const slug = `og-test-${Date.now()}`;
      await prisma.newsPost.create({ data: { slug, title: "Exam timetable is out", excerpt: "Papers start on Monday.", body: "Long body", category: "Exams", status: "published", publishedAt: new Date(), authorId: writer.id, coverUrl: `${FILES}/photo.png` } });
      const m = await call(null, "GET", `/og/meta?path=/news/${slug}`);
      assert.equal(m.data.title, "Exam timetable is out · Academicall News");
      assert.equal(m.data.description, "Papers start on Monday.");
      assert.equal(m.data.type, "article");
      assert.match(m.data.image, new RegExp(`^https://academicall\\.site/og/news/${slug}\\.jpg\\?v=`));
      assert.equal(m.data.url, `https://academicall.site/news/${slug}`);
      const img = await fetch(`${API}/og/image/news/${slug}.jpg`);
      assert.equal(img.status, 200);
      assert.equal(img.headers.get("content-type"), "image/jpeg");
      const buf = Buffer.from(await img.arrayBuffer());
      assert.ok(buf[0] === 0xff && buf[1] === 0xd8 && buf.length < 300_000, `jpeg ${buf.length} bytes`);
      const draft = `og-draft-${Date.now()}`;
      await prisma.newsPost.create({ data: { slug: draft, title: "Secret draft", body: "x", category: "Exams", status: "draft", authorId: writer.id } });
      const d = await call(null, "GET", `/og/meta?path=/news/${draft}`);
      assert.ok(!d.data.title.includes("Secret"), "drafts never leak");
    });

    await test("og: group invites show the name; scoped descriptions and conversations stay private", async () => {
      const owner = await makeUser();
      const open = await prisma.studyGroup.create({ data: { code: `Og${Date.now().toString(36).slice(-6)}`, name: "Calculus crew", description: "Open to all", createdById: owner.id, memberCount: 4 } });
      const scoped = await prisma.studyGroup.create({ data: { code: `Sc${Date.now().toString(36).slice(-6)}`, name: "CSC 301 class", description: "Private class notes for 300L", scopeType: "department", department: "Computer Science", createdById: owner.id, memberCount: 30 } });
      const a = await call(null, "GET", `/og/meta?path=/study/${open.code}`);
      assert.equal(a.data.title, "Join “Calculus crew” on Academicall");
      assert.equal(a.data.description, "Open to all");
      const b = await call(null, "GET", `/og/meta?path=/study/${scoped.code}`);
      assert.ok(!b.data.description.includes("Private class notes"), "scoped group description isn't public");
      const c = await call(null, "GET", `/og/meta?path=/dashboard/groups/${scoped.id}`);
      assert.ok(!c.data.title.includes("CSC 301"), "conversation pages are generic");
      const img = await fetch(`${API}/og/image/study/${open.code}.jpg`);
      assert.equal(img.headers.get("content-type"), "image/jpeg");
      await prisma.studyGroup.deleteMany({ where: { id: { in: [open.id, scoped.id] } } });
    });

    console.log("\nSecretariat");
    await test("secretariat: secretaries keep a numbered register; others can't get in", async () => {
      const sec = await makeUser({ name: "Sade Secretary" });
      assert.equal((await call(sec.token, "GET", "/secretariat/overview")).status, 403);
      assert.equal((await call(admin.token, "PUT", `/users/${sec.id}/access`, { tags: { secretary: true } })).status, 200);
      const ov = await call(sec.token, "GET", "/secretariat/overview");
      assert.equal(ov.status, 200, JSON.stringify(ov.data));
      assert.deepEqual(ov.data.can, { records: true, confidential: false, archive: false, activity: true });
      const a = await call(sec.token, "POST", "/secretariat/records", { kind: "minutes", title: "Staff meeting, week 6", body: "Attendance: 7.", meetingDate: "2026-10-12", tags: ["Meetings"] });
      assert.equal(a.status, 201, JSON.stringify(a.data));
      assert.match(a.data.record.refNo, /^ACA\/SEC\/\d{4}\/\d{4}$/);
      const b = await call(sec.token, "POST", "/secretariat/records", { kind: "memo", title: "Exam period support rota" });
      assert.equal(Number(b.data.record.refNo.slice(-4)), Number(a.data.record.refNo.slice(-4)) + 1, "numbers run in order");
      assert.equal((await call(sec.token, "POST", "/secretariat/records", { title: "Private note", confidential: true })).status, 403);
      const conf = await call(admin.token, "POST", "/secretariat/records", { title: "Disciplinary hearing notes", confidential: true });
      assert.equal(conf.status, 201);
      const list = await call(sec.token, "GET", "/secretariat/records");
      assert.ok(!list.data.records.some((r) => r.id === conf.data.record.id), "confidential hidden without permission");
      assert.equal((await call(sec.token, "GET", `/secretariat/records/${conf.data.record.id}`)).status, 404);
      assert.equal((await call(sec.token, "PATCH", `/secretariat/records/${a.data.record.id}`, { status: "filed" })).status, 200);
      assert.equal((await call(sec.token, "DELETE", `/secretariat/records/${a.data.record.id}`)).status, 403, "archiving is a separate permission");
      const journal = await call(sec.token, "GET", "/secretariat/activity?area=secretariat");
      assert.ok(journal.data.entries.some((e) => e.action === "secretariat.record_create"));
      assert.ok(!journal.data.entries.some((e) => (e.target || "").includes("Disciplinary")), "confidential titles stay out of the journal");
      // the admin widens this secretary's access
      assert.equal((await call(admin.token, "PUT", `/users/${sec.id}/access`, { permissions: ["secretariat.records", "secretariat.archive", "secretariat.confidential"] })).status, 200);
      assert.equal((await call(sec.token, "GET", `/secretariat/records/${conf.data.record.id}`)).status, 200);
      assert.equal((await call(sec.token, "GET", "/secretariat/activity")).status, 403, "journal was not in the new list");
      assert.equal((await call(sec.token, "DELETE", `/secretariat/records/${a.data.record.id}`)).status, 200);
    });

    // ── aspirants, houses, board, newsroom ──────────────────────────────────
    {
    console.log("\nAspirants & houses");
    const insts = (await call(null, "GET", "/institutions?limit=3")).data.institutions;
    const [instA, instB] = [insts[0].id, insts[1].id];
    const admin = await makeUser({ role: "admin", name: "Admin Ada" });
    let asp, asp2, leader, houseA, threadId;
    await test("aspirant: signs up as an aspirant account", async () => {
      const email = `asp${Date.now()}@test.academicall`;
      const r = await call(null, "POST", "/auth/register", { email, password: "secret123", name: "Ada Aspirant", accountType: "aspirant" });
      assert.equal(r.status, 201);
      assert.equal(r.data.user.role, "aspirant");
      const row = await prisma.user.findUnique({ where: { email } });
      asp = { ...row, token: jwt.sign({ sub: row.id, email, role: row.role }, SECRET) };
    });
    await test("aspirant: picks first and second choice and joins both houses", async () => {
      const r = await call(asp.token, "PUT", "/aspirant/me", { firstChoice: { institutionId: instA, course: "Medicine and Surgery" }, secondChoice: { institutionId: instB, course: "Nursing" }, phone: "08030000000", meta: { utmeYear: 2026, utmeScore: 287, stateOfOrigin: "Kogi" } });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      assert.equal(r.data.houses.length, 2);
      assert.equal(r.data.houses[0].choiceRank, 1);
      houseA = r.data.houses.find((h) => h.institution.id === instA).id;
      const me = (await call(asp.token, "GET", "/auth/me")).data.user;
      assert.equal(me.profileComplete, true);
      assert.equal(me.aspirations.length, 2);
    });
    await test("aspirant: the same institution can't be both choices; max two", async () => {
      const r = await call(asp.token, "PUT", "/aspirant/me", { firstChoice: { institutionId: instA }, secondChoice: { institutionId: instA } });
      assert.equal(r.status, 400);
    });
    await test("aspirant: a new account (Google sign-up) can become an aspirant during setup", async () => {
      const fresh = await makeUser({ role: "user", profileComplete: false, institutionId: null, program: null });
      const r = await call(fresh.token, "PUT", "/aspirant/me", { firstChoice: { institutionId: instA } });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      const row = await prisma.user.findUnique({ where: { id: fresh.id } });
      assert.equal(row.role, "aspirant");
      asp2 = { ...row, token: jwt.sign({ sub: row.id, email: row.email, role: row.role }, SECRET) };
      const done = await makeUser({ profileComplete: true });
      assert.equal((await call(done.token, "PUT", "/aspirant/me", { firstChoice: { institutionId: instA } })).status, 403);
    });
    await test("house: aspirants read but can't start threads", async () => {
      assert.equal((await call(asp.token, "GET", `/houses/${houseA}`)).status, 200);
      const r = await call(asp.token, "POST", `/houses/${houseA}/threads`, { title: "Hello all", body: "hi" });
      assert.equal(r.status, 403);
      const outsider = await makeUser();
      assert.equal((await call(outsider.token, "GET", `/houses/${houseA}`)).status, 404);
    });
    await test("house: admin makes a student House Leader of a house (duty added)", async () => {
      leader = await makeUser({ name: "Lola Leader" });
      const r = await call(admin.token, "POST", `/admin/houses/${houseA}/leaders`, { userId: leader.id });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      const row = await prisma.user.findUnique({ where: { id: leader.id } });
      assert.ok(row.staffTags.includes("houseLeader"));
      const mine = (await call(leader.token, "GET", "/houses")).data;
      assert.equal(mine.leading[0].id, houseA);
      const notLeader = await call(asp.token, "POST", `/admin/houses/${houseA}/leaders`, { userId: asp.id });
      assert.equal(notLeader.status, 403);
      assert.equal((await call(admin.token, "POST", `/admin/houses/${houseA}/leaders`, { userId: asp.id })).status, 400);
    });
    await test("house: leader starts a thread mentioning a member; members are notified", async () => {
      const r = await call(leader.token, "POST", `/houses/${houseA}/threads`, { title: "Post-UTME screening dates", body: `Hi @[Ada Aspirant](user:${asp.id}), screening starts Monday. Everyone bring your slip.` });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      threadId = r.data.thread.id;
      const n1 = await prisma.notification.findMany({ where: { userId: asp.id, type: "house" } });
      assert.ok(n1.some((n) => n.data?.mention), "mention notification");
      const n2 = await prisma.notification.findMany({ where: { userId: asp2.id, type: "house" } });
      assert.ok(n2.some((n) => n.title.includes("Post-UTME")), "thread notification");
    });
    await test("house: members reply; their mention tokens don't ping anyone", async () => {
      const r = await call(asp2.token, "POST", `/houses/${houseA}/threads/${threadId}/replies`, { body: `Thanks @[Ada Aspirant](user:${asp.id})!` });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      assert.equal(r.data.reply.body, "Thanks @Ada Aspirant!");
      const t = (await call(asp.token, "GET", `/houses/${houseA}/threads/${threadId}`)).data;
      assert.equal(t.replies.length, 1);
      assert.equal(t.thread.replyCount, 1);
    });
    await test("house: pinning puts the post on the aspirant dashboard", async () => {
      assert.equal((await call(leader.token, "PATCH", `/houses/${houseA}/threads/${threadId}`, { pinned: true })).status, 200);
      const me = (await call(asp.token, "GET", "/aspirant/me")).data;
      assert.equal(me.pinned[0].id, threadId);
      const list = (await call(asp.token, "GET", `/houses/${houseA}/threads`)).data;
      assert.equal(list.pinned[0].id, threadId);
    });
    await test("house: leader mutes, restores and removes members", async () => {
      const members = (await call(leader.token, "GET", `/houses/${houseA}/members`)).data;
      assert.ok(members.members.some((m) => m.userId === asp2.id && m.choices.length >= 1));
      assert.equal((await call(asp.token, "GET", `/houses/${houseA}/members`)).status, 403);
      assert.equal((await call(leader.token, "PATCH", `/houses/${houseA}/members/${asp2.id}`, { status: "muted", reason: "Spam" })).status, 200);
      assert.equal((await call(asp2.token, "POST", `/houses/${houseA}/threads/${threadId}/replies`, { body: "again" })).status, 403);
      assert.equal((await call(asp2.token, "GET", `/houses/${houseA}/threads`)).status, 200);
      await call(leader.token, "PATCH", `/houses/${houseA}/members/${asp2.id}`, { status: "removed" });
      assert.equal((await call(asp2.token, "GET", `/houses/${houseA}`)).status, 403);
      // Re-saving choices doesn't undo a removal.
      await call(asp2.token, "PUT", "/aspirant/me", { firstChoice: { institutionId: instA } });
      assert.equal((await call(asp2.token, "GET", `/houses/${houseA}`)).status, 403);
    });
    await test("admin: lists aspirants with choices; needs the aspirants permission", async () => {
      const r = await call(admin.token, "GET", `/admin/aspirants?institutionId=${instA}&q=Ada`);
      assert.equal(r.status, 200);
      const row = r.data.aspirants.find((a) => a.id === asp.id);
      assert.ok(row && row.choices[0].course === "Medicine and Surgery" && row.aspirantMeta.utmeScore === 287);
      const agent = await makeUser({ role: "editor" });
      assert.equal((await call(agent.token, "GET", "/admin/aspirants")).status, 403);
      const s = await call(admin.token, "PATCH", `/admin/aspirants/${asp2.id}`, { status: "suspended" });
      assert.equal(s.status, 200);
      assert.equal((await call(asp2.token, "GET", "/aspirant/me")).status, 401);
    });

    console.log("\nDashboard board");
    await test("board: only board.manage can curate; students see live slides, aspirants their own", async () => {
      const agent = await makeUser({ role: "editor" });
      assert.equal((await call(agent.token, "POST", "/admin/board/slides", { kind: "message", title: "x" })).status, 403);
      assert.equal((await call(admin.token, "POST", "/admin/board/slides", { kind: "image" })).status, 400);
      const a = await call(admin.token, "POST", "/admin/board/slides", { kind: "message", title: "Exams start 3 Nov", body: "Check your timetable", audience: "students" });
      assert.equal(a.status, 201, JSON.stringify(a.data));
      const b = await call(admin.token, "POST", "/admin/board/slides", { kind: "image", imageUrl: "https://res.cloudinary.com/demo/image/upload/sample.jpg", audience: "aspirants" });
      assert.equal(b.status, 201);
      await call(admin.token, "PUT", "/admin/board/settings", { backgroundUrl: "https://res.cloudinary.com/demo/image/upload/bg.jpg", intervalSec: 6 });
      const student = await makeUser();
      const sb = (await call(student.token, "GET", "/board")).data;
      assert.ok(sb.slides.some((s) => s.id === a.data.slide.id) && !sb.slides.some((s) => s.id === b.data.slide.id));
      assert.equal(sb.settings.intervalSec, 6);
      const ab = (await call(asp.token, "GET", "/board")).data;
      assert.ok(ab.slides.some((s) => s.id === b.data.slide.id));
      await prisma.dashboardSlide.deleteMany({ where: { id: { in: [a.data.slide.id, b.data.slide.id] } } });
    });

    console.log("\nNewsroom");
    const chief = await makeUser({ name: "Chief Chi" });
    const writer = await makeUser({ name: "Wale Writer", staffTags: ["news"] });
    const reader = await makeUser({ name: "Reader Rita" });
    let reviewId;
    await test("chief: only admins appoint the Chief News Agent (gets News duty too)", async () => {
      const alpha = await makeUser({ role: "manager" });
      assert.equal((await call(alpha.token, "PUT", `/users/${chief.id}/access`, { tags: { newsChief: true } })).status, 403);
      const r = await call(admin.token, "PUT", `/users/${chief.id}/access`, { tags: { newsChief: true } });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      assert.deepEqual([...r.data.user.staffTags].sort(), ["news", "newsChief"]);
    });
    await test("chief: restricts a writer, whose publish goes to review; approving delivers to subscribers", async () => {
      assert.equal((await call(reader.token, "POST", "/news/subscriptions", { kind: "category", value: "Admissions" })).status, 201);
      assert.equal((await call(chief.token, "PATCH", `/news/chief/agents/${writer.id}`, { newsStatus: "restricted", reason: "New writer" })).status, 200);
      const r = await call(writer.token, "POST", "/news/desk/posts", { title: "UNIABUJA admission list is out", body: "The first batch of the admission list for the 2026/2027 session has been released on the portal. Candidates should check their status today.", category: "Admissions", status: "published", tags: ["admission list"] });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      assert.equal(r.data.post.status, "review");
      reviewId = r.data.post.id;
      const ov = (await call(chief.token, "GET", "/news/chief/overview")).data;
      assert.ok(ov.review.some((p) => p.id === reviewId));
      assert.equal((await call(writer.token, "GET", "/news/chief/overview")).status, 403);
      const ok = await call(chief.token, "PATCH", `/news/chief/posts/${reviewId}`, { action: "approve" });
      assert.equal(ok.data.post.status, "published");
      const n = await prisma.notification.findMany({ where: { userId: reader.id, type: "news" } });
      assert.ok(n.some((x) => x.title.includes("admission list")), "subscriber notified");
    });
    await test("search: forgives typos, completes words and suggests stories", async () => {
      const typo = (await call(null, "GET", "/news?q=admision%20lst")).data;
      assert.ok(typo.posts.some((p) => p.id === reviewId), JSON.stringify(typo).slice(0, 300));
      const syn = (await call(null, "GET", "/news?q=uniabuja%20admitted")).data;
      assert.ok(syn.posts.some((p) => p.id === reviewId));
      const s = (await call(null, "GET", "/news/suggest?q=admi")).data;
      assert.ok(s.stories.some((p) => p.id === reviewId));
      assert.ok(s.terms.length > 0);
    });
    await test("chief: suspends a writer, takes a story down and removes the duty", async () => {
      await call(chief.token, "PATCH", `/news/chief/agents/${writer.id}`, { newsStatus: "suspended", reason: "Plagiarism" });
      const r = await call(writer.token, "POST", "/news/desk/posts", { title: "Another story here", body: "x".repeat(100), category: "Campus", status: "draft" });
      assert.equal(r.status, 403);
      assert.equal((await call(chief.token, "PATCH", `/news/chief/posts/${reviewId}`, { action: "hide", note: "Unverified" })).data.post.status, "hidden");
      const list = (await call(null, "GET", "/news?category=Admissions")).data;
      assert.ok(!list.posts.some((p) => p.id === reviewId));
      assert.equal((await call(chief.token, "DELETE", `/news/chief/agents/${writer.id}/duty`)).status, 200);
      const row = await prisma.user.findUnique({ where: { id: writer.id } });
      assert.ok(!row.staffTags.includes("news"));
      assert.equal((await call(chief.token, "DELETE", `/news/chief/posts/${reviewId}`, { reason: "gone" })).status, 200);
    });
    await test("audience: stories aimed at aspirants reach them first, everyone can still read", async () => {
      const r = await call(chief.token, "POST", "/news/desk/posts", { title: "Post-UTME forms open at your first choice", body: "Forms for the post-UTME screening exercise are now on sale. Candidates who chose the institution as first choice should register before the deadline.", category: "Exams", status: "published", audience: { groups: ["aspirants"], institutionIds: [instA] } });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      const fy = (await call(asp.token, "GET", "/news/for-you")).data;
      const hit = fy.posts.find((p) => p.id === r.data.post.id);
      assert.ok(hit && /aspirants/i.test(hit.reason));
      const n = await prisma.notification.findMany({ where: { userId: asp.id, type: "news" } });
      assert.ok(n.length >= 1);
      const pub = (await call(null, "GET", "/news")).data;
      assert.ok(pub.posts.some((p) => p.id === r.data.post.id));
      const fyStudent = (await call(reader.token, "GET", "/news/for-you")).data;
      assert.ok(!fyStudent.posts.some((p) => p.id === r.data.post.id));
    });

    }
    // ── security: CORS + auth rate limits ───────────────────────────────────
    await test("CORS: unknown origins are refused, the dev server is allowed outside production", async () => {
      const bad = await fetch(API + "/health", { headers: { Origin: "https://evil.example" } });
      assert.equal(bad.status, 403);
      assert.equal(bad.headers.get("access-control-allow-origin"), null);
      const dev = await fetch(API + "/health", { headers: { Origin: "http://localhost:5173" } });
      assert.equal(dev.status, 200);
      assert.equal(dev.headers.get("access-control-allow-origin"), "http://localhost:5173");
    });

    await test("CORS: production only allows the live site and the Android app", async () => {
      const prod = spawn("node", ["dist/server.js"], {
        env: { ...process.env, PORT: "4101", JWT_SECRET: SECRET, AUTO_SEED_INSTITUTIONS: "false", NODE_ENV: "production", VAULT_ENCRYPTION_KEY: "00".repeat(32), PAYSTACK_SECRET_KEY: "test-only-placeholder", CORS_ORIGIN: "https://academicall.site,http://localhost:5173" },
        stdio: ["ignore", "ignore", "inherit"],
      });
      try {
        const P = "http://127.0.0.1:4101/api/v1/health";
        for (let i = 0; i < 60; i += 1) {
          try { if ((await fetch(P)).ok) break; } catch { /* starting */ }
          await new Promise((r) => setTimeout(r, 250));
        }
        const o = async (origin) => (await fetch(P, { headers: { Origin: origin } })).status;
        assert.equal(await o("https://academicall.site"), 200);
        assert.equal(await o("https://localhost"), 200); // Capacitor Android
        assert.equal(await o("http://localhost:5173"), 403);
        assert.equal(await o("https://academicall.site.evil.example"), 403);
        const pre = await fetch(P, { method: "OPTIONS", headers: { Origin: "https://academicall.site", "Access-Control-Request-Method": "POST" } });
        assert.equal(pre.headers.get("access-control-allow-origin"), "https://academicall.site");
      } finally { prod.kill(); }
    });

    await test("rate limit: repeated failed logins on one account are blocked with 429", async () => {
      const email = `brute${Date.now()}@test.academicall`;
      const codes = [];
      for (let i = 0; i < 9; i += 1) codes.push((await call(null, "POST", "/auth/login", { email, password: "wrong-password-" + i })).status);
      assert.ok(codes.slice(0, 8).every((c) => c !== 429), `blocked too early: ${codes}`);
      assert.equal(codes[8], 429);
      const res = await fetch(API + "/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: "x" }) });
      assert.ok(Number(res.headers.get("retry-after")) > 0);
      // a different account from the same address is not locked out
      assert.notEqual((await call(null, "POST", "/auth/login", { email: "other" + email, password: "nope" })).status, 429);
    });

    await test("rate limit: password-reset requests are capped per email", async () => {
      const email = `reset${Date.now()}@test.academicall`;
      const codes = [];
      for (let i = 0; i < 4; i += 1) codes.push((await call(null, "POST", "/auth/password-reset/request", { email })).status);
      assert.ok(codes.slice(0, 3).every((c) => c !== 429), `blocked too early: ${codes}`);
      assert.equal(codes[3], 429);
    });

    await test("rate limit: wrong email-verification codes are capped per user", async () => {
      const u = await makeUser();
      const codes = [];
      for (let i = 0; i < 9; i += 1) codes.push((await call(u.token, "POST", "/auth/verification/verify", { code: "000000" })).status);
      assert.equal(codes[8], 429, `codes: ${codes}`);
    });
  } finally {
    api.kill();
    fileServer.close();
    await prisma.$executeRawUnsafe(`DELETE FROM "notifications" WHERE "createdById" IN (SELECT "id" FROM "users" WHERE "email" LIKE '%@test.academicall')`).catch(() => {});
    await prisma.$executeRawUnsafe(`DELETE FROM "secretariat_records" WHERE "createdById" IN (SELECT "id" FROM "users" WHERE "email" LIKE '%@test.academicall')`).catch(() => {});
    await prisma.$executeRawUnsafe(`DELETE FROM "documents" WHERE "uploadedById" IN (SELECT "id" FROM "users" WHERE "email" LIKE '%@test.academicall')`).catch(() => {});
    await prisma.$executeRawUnsafe(`DELETE FROM "activity_logs" WHERE "userId" IN (SELECT "id" FROM "users" WHERE "email" LIKE '%@test.academicall')`).catch(() => {});
    await prisma.$executeRawUnsafe(`DELETE FROM "enrollments" WHERE "userId" IN (SELECT "id" FROM "users" WHERE "email" LIKE '%@test.academicall')`).catch(() => {});
    await prisma.$executeRawUnsafe(`DELETE FROM "news_posts" WHERE "authorId" IN (SELECT "id" FROM "users" WHERE "email" LIKE '%@test.academicall')`).catch(() => {});
    await prisma.$executeRawUnsafe(`DELETE FROM "house_threads" WHERE "authorId" IN (SELECT "id" FROM "users" WHERE "email" LIKE '%@test.academicall')`).catch(() => {});
    await prisma.$executeRawUnsafe(`DELETE FROM "users" WHERE "email" LIKE '%@test.academicall'`).catch((e) => console.error("cleanup", e.message));
    await prisma.$disconnect();
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
