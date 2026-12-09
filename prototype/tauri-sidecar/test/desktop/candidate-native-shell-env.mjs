// Keep the app's native Windows shell folder context, not the runner's full env.
// Candidate-specific persistent paths are chosen by Rust's real KnownFolder API;
// the sidecar receives separate HOME/APPDATA after env_clear in the Rust launcher.
export function candidateNativeShellEnv(fixture, native) {
  const profile = {};
  for (const name of ['USERPROFILE', 'LOCALAPPDATA', 'APPDATA']) {
    if (!native[name]) throw new Error('Hosted Windows shell environment is missing ' + name);
    profile[name] = native[name];
  }
  return { ...fixture, ...profile };
}
