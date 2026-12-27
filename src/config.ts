import { z } from 'zod';

const settings = z.object({
  MONGODB_URI: z.string().regex(/^mongodb(\+srv)?:\/\//),
  DB_NAME: z
    .string()
    .regex(/^[a-zA-Z0-9_-]+$/)
    .default('tomato_live'),
  JWT_SECRET: z.string().min(32),
  WEBHOOK_SECRET: z.string().min(12),
  ENABLE_EVAL: z.enum(['true', 'false']).default('false'),
  ADMIN_EMAIL: z.email().optional(),
  ADMIN_PASSWORD: z.string().min(16).max(128).optional(),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000)
});

export function config(env: NodeJS.ProcessEnv) {
  const result = settings.safeParse(env);
  if (!result.success) {
    throw new Error(
      'Check environment variables: ' + result.error.issues.map((i) => i.path.join('.')).join(', ')
    );
  }
  const { ADMIN_EMAIL, ADMIN_PASSWORD } = result.data;
  if (Boolean(ADMIN_EMAIL) !== Boolean(ADMIN_PASSWORD)) {
    throw new Error('Set ADMIN_EMAIL and ADMIN_PASSWORD together.');
  }
  return result.data;
}

export type Config = ReturnType<typeof config>;
