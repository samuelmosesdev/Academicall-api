import { PrismaClient } from "@prisma/client";
import { beginAuthWrite, endAuthWrite } from "./authCache";

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient };

export const prisma =
  globalForPrisma.prisma ||
  new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"],
  }).$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          const mutation = ["User", "UserSession"].includes(model) && /^(create|update|upsert|delete)/.test(operation);
          if (!mutation) return query(args);
          beginAuthWrite();
          try { return await query(args); } finally { endAuthWrite(); }
        },
      },
    },
  }) as unknown as PrismaClient;

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;
