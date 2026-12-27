const SENSITIVE_ENV_ASSIGNMENT = /(\b[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|KEY)[A-Z0-9_]*\b["']?\s*[:=]\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s,}\]]+)/gi;

/** Redact secret-like environment assignments before CLI output reaches logs. */
export function redactSensitiveEnvValues(output: string): string {
  return output.replace(SENSITIVE_ENV_ASSIGNMENT, (_match, assignment: string, value: string) => {
    const quote = value.startsWith('"') ? '"' : value.startsWith("'") ? "'" : '';
    return `${assignment}${quote}[REDACTED]${quote}`;
  });
}
