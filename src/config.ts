import 'dotenv/config';
import { z } from 'zod';

const boolFromEnv = (defaultValue: boolean) =>
  z
    .string()
    .optional()
    .transform((val) => {
      if (val === undefined || val.trim() === '') return defaultValue;
      return val.trim().toLowerCase() === 'true';
    });

const envSchema = z
  .object({
    TELEGRAM_BOT_TOKEN: z.string().min(1, 'TELEGRAM_BOT_TOKEN is required'),
    POLLING: boolFromEnv(true),
    WEBHOOK_URL: z.string().optional().default(''),
    WEBHOOK_SECRET: z.string().optional().default(''),
    GOOGLE_GENERATIVE_AI_API_KEY: z
      .string()
      .min(1, 'GOOGLE_GENERATIVE_AI_API_KEY is required'),
    PORT: z.coerce.number().int().positive().default(3000),
    PUBLIC_BASE_URL: z.string().url().default('http://localhost:3000'),
    USE_MOCK_DB: boolFromEnv(false),
    DATABASE_URL: z.string().optional().default(''),
    PAYSTACK_SECRET_KEY: z.string().optional().default(''),
  })
  .superRefine((data, ctx) => {
    if (!data.USE_MOCK_DB && !data.DATABASE_URL.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['DATABASE_URL'],
        message: 'DATABASE_URL is required when USE_MOCK_DB is false',
      });
    }
    if (!data.POLLING && !data.WEBHOOK_URL.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['WEBHOOK_URL'],
        message: 'WEBHOOK_URL is required when POLLING is false',
      });
    }
  });

export type EnvConfig = z.infer<typeof envSchema>;

export function parseConfig(env: NodeJS.ProcessEnv = process.env): EnvConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  return parsed.data;
}

let cachedConfig: EnvConfig | null = null;

export function getConfig(): EnvConfig {
  if (!cachedConfig) {
    cachedConfig = parseConfig(process.env);
  }
  return cachedConfig;
}
