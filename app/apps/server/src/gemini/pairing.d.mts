type CodeRequest = { client: string; redirect: string; challenge: string; method: string; state: string; resource: string };
type Setup = { pin: string; client: string; secret: string };
declare function createPairing(options: {
  issuer: string; db: string; acceptRedirect: (url: string) => boolean; pinStyle: "grouped";
}): Promise<{
  arm(options: { manual: true }): Promise<Setup>;
  inspectAuthorization(request: CodeRequest): Promise<Record<string, boolean>>;
  authorize(request: CodeRequest, pin: string): Promise<string>;
  exchange(request: { client: string; secret: string; authMethod: string; code: string; verifier: string; redirect: string; resource: string }): Promise<unknown>;
  refresh(request: { client: string; secret: string; authMethod: string; token: string; resource: string }): Promise<unknown>;
  verify(token: string): Promise<boolean>;
  canResume(): Promise<boolean>;
  revoke(): Promise<void>;
}>;
export { createPairing, type CodeRequest };
