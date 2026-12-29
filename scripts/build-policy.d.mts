export interface BuildApiModeInput {
  mode?: string;
  env?: Record<string, string | undefined>;
  fileEnv?: Record<string, string | undefined>;
}

export function assertBuildApiMode(input?: BuildApiModeInput): 'server' | 'mock';
