import { devNull } from 'node:os';

// The real guard rejects executable helpers such as machine-wide Git LFS filters.
export const guardGitEnv = { GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' };

// Official transcript replay spawns the guard from process.env, not deps.env.
export function isolateGuardGit(t) {
  for (const [key, value] of Object.entries(guardGitEnv)) {
    const previous = process.env[key];
    if (previous === value) continue;
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}
