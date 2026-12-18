import { registerAs } from '@nestjs/config';

// La web conserva Sonnet 4.6 si una instalación todavía declara Sonnet 4 retirado.
export function supportedClaude(value?: string): string {
  const id = value?.trim();
  return !id ||
    /^(claude-sonnet-4(?:-20250514)?|claude-4-sonnet-20250514)$/.test(id)
    ? 'claude-sonnet-4-6'
    : id;
}
export default registerAs('anthropic', () => ({
  apiKey: process.env.ANTHROPIC_API_KEY,
  model: supportedClaude(process.env.ANTHROPIC_MODEL),
  analyticsModel: supportedClaude(
    process.env.ANTHROPIC_ANALYTICS_MODEL?.trim() ||
      process.env.ANTHROPIC_MODEL,
  ),
}));
