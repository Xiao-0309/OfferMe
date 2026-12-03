import { redactSecrets } from '../../shared/redact';

/** Provider responses may echo the configured key, even without a familiar prefix. */
export function safeVisionError(message: string, configuredApiKey: string): string {
  const withoutConfiguredKey = configuredApiKey
    ? message.replaceAll(configuredApiKey, '…[redacted]')
    : message;
  return redactSecrets(withoutConfiguredKey);
}
