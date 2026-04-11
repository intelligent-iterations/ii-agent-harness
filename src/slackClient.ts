import fs from "node:fs";
import path from "node:path";

import dotenv from "dotenv";
import { WebClient } from "@slack/web-api";

export interface SlackWebClientLike {
  apiCall?(method: string, options?: Record<string, unknown>): Promise<Record<string, unknown>>;
  chat: {
    postMessage(args: {
      channel: string;
      thread_ts?: string;
      text: string;
      blocks?: Array<Record<string, unknown>>;
    }): Promise<{ ts?: string }>;
    update(args: {
      channel: string;
      ts: string;
      text: string;
      blocks?: Array<Record<string, unknown>>;
    }): Promise<unknown>;
  };
  files?: {
    uploadV2(args: {
      channel_id: string;
      thread_ts?: string;
      filename?: string;
      title?: string;
      file: Buffer;
    }): Promise<unknown>;
  };
  views?: {
    open(args: { trigger_id: string; view: unknown }): Promise<unknown>;
  };
  conversations?: {
    join(args: { channel: string }): Promise<unknown>;
  };
}

function readEnvFile(envFilePath: string): Record<string, string> {
  try {
    return dotenv.parse(fs.readFileSync(envFilePath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw error;
  }
}

export function resolveHeroEnvFilePath(args: {
  env?: NodeJS.ProcessEnv;
  fallbackPath?: string;
} = {}): string {
  const env = args.env ?? process.env;
  const configured = env.HERO_ENV_FILE?.trim();
  if (configured) {
    return path.resolve(configured);
  }
  return path.resolve(args.fallbackPath ?? ".env");
}

export function resolveEnvValue(args: {
  key: string;
  env?: NodeJS.ProcessEnv;
  envFilePath?: string;
  fallbackValue?: string;
}): string {
  const env = args.env ?? process.env;
  const envFilePath = args.envFilePath ?? resolveHeroEnvFilePath({ env });
  const fileEnv = readEnvFile(envFilePath);
  return fileEnv[args.key]?.trim() || env[args.key]?.trim() || args.fallbackValue?.trim() || "";
}

export function resolveHeroSlackBotToken(args: {
  env?: NodeJS.ProcessEnv;
  envFilePath?: string;
  fallbackValue?: string;
} = {}): string {
  return resolveEnvValue({
    key: "HERO_SLACK_BOT_TOKEN",
    env: args.env,
    envFilePath: args.envFilePath,
    fallbackValue: args.fallbackValue
  });
}

export function createFileBackedSlackWebClient(args: {
  env?: NodeJS.ProcessEnv;
  envFilePath?: string;
  fallbackToken?: string;
  createClient?: (token: string) => SlackWebClientLike;
} = {}): SlackWebClientLike {
  const env = args.env ?? process.env;
  const envFilePath = args.envFilePath ?? resolveHeroEnvFilePath({ env });
  const createClient =
    args.createClient ?? ((token: string) => new WebClient(token) as unknown as SlackWebClientLike);

  const withClient = async <T>(callback: (client: SlackWebClientLike) => Promise<T>): Promise<T> => {
    const token = resolveHeroSlackBotToken({
      env,
      envFilePath,
      fallbackValue: args.fallbackToken
    });
    if (!token) {
      throw new Error("Missing required environment variable: HERO_SLACK_BOT_TOKEN");
    }
    return callback(createClient(token));
  };

  return {
    apiCall: (method, options) =>
      withClient((client) => {
        if (!client.apiCall) {
          throw new Error("Slack client does not support apiCall");
        }
        return client.apiCall(method, options);
      }),
    chat: {
      postMessage: (message) => withClient((client) => client.chat.postMessage(message)),
      update: (message) => withClient((client) => client.chat.update(message))
    },
    files: {
      uploadV2: (payload) =>
        withClient((client) => {
          if (!client.files?.uploadV2) {
            throw new Error("Slack client does not support files.uploadV2");
          }
          return client.files.uploadV2(payload);
        })
    },
    views: {
      open: (payload) =>
        withClient((client) => {
          if (!client.views?.open) {
            throw new Error("Slack client does not support views.open");
          }
          return client.views.open(payload);
        })
    },
    conversations: {
      join: (payload) =>
        withClient((client) => {
          if (!client.conversations?.join) {
            throw new Error("Slack client does not support conversations.join");
          }
          return client.conversations.join(payload);
        })
    }
  };
}
